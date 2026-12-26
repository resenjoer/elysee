// loop.mjs —— 回合编排（P1 拆瘦：工具在 loop-tools.mjs，预算/附言在 loop-budget.mjs）
// 对外接口 100% 兼容：constructor / pin / lastProjection / buildMessages / runTurn / resume

import fs from 'node:fs'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { toolCallToRecord } from './adapt.mjs'
import { projectViewport, recordToText } from './viewport.mjs'
import { recoverOrphans, createLifecycle } from './lifecycle.mjs'
import { buildIndex, recall, renderRecallBlock } from './recall.mjs'
import { listRules, renderRulesBlock } from './rules.mjs'
import { renderPrompt } from './prompt.mjs'
import { classifyResult, SESSION_EVENTS } from './reminders.mjs'
import { renderProfileBlock } from './profile.mjs'
import { installArtifactReader, createTooling, callModel } from './loop-tools.mjs'
import { nextStopReason, isLastStep, makeAnnotators, sessionStartChecks, endTurnAnnotations, turnEndRecord, createLoopDetector } from './loop-budget.mjs'
import { visible } from './branch.mjs'

const DEFAULT_BUDGET = { maxSteps: 8, maxToolCalls: 16 }

export class Loop {
  #store
  #model
  #tools
  #budget
  #artifactDir
  #turnSeq = 0
  #window
  #budgetTokens = 32000
  #pins = []
  #lastProjection = null
  #policy
  #lifecycle = null
  #recallOn = false
  #recallBudget = 800
  #recallIndex = null
  #lastRecall = []
  #lastRules = []
  #promptOn = true
  #promptCompact = false
  #promptOpt = null
  #remindersOn = true
  #currentStep = 0
  #warnedBudget = false
  #pinsInPrefix = true
  #usage = null
  #modelMs = 0
  #dedupeLimit = 3
  #maxCycleLen = 6
  #projectionFormat = 'structured'
  #approve = null
  #fullAccess = false
  #destructiveMode = 'ask'
  #branch = null
  #tooling
  #ann

  /** @param {{store:ElysStore, model:{complete:Function}, tools:Record<string,object>, budget?:object, artifactDir?:string, lifecycle?:object}} o */
  constructor({ store, model, tools, budget, artifactDir, lifecycle }) {
    this.#store = store
    this.#model = model
    this.#tools = tools || {}
    this.#budget = { ...DEFAULT_BUDGET, ...(budget || {}) }
    this.#artifactDir = artifactDir || path.join(path.dirname(store.file), 'artifacts')
    this.#window = this.#budget.window ?? 4000
    this.#budgetTokens = this.#budget.tokens ?? 32000
    // D5：默认 fail-closed —— 写操作放行但记证据，破坏性操作默认拦截
    this.#policy = { allowWrite: true, allowDestructive: false, allowUndeclared: false, ...(budget?.policy || {}) }
    this.#lifecycle = lifecycle || (budget?.consolidateEvery > 0 ? createLifecycle({ consolidateEvery: budget.consolidateEvery }) : null)
    this.#recallOn = budget?.recall !== false
    this.#recallBudget = budget?.recallBudget ?? 800
    this.#promptOn = budget?.prompt !== false
    this.#promptOpt = budget?.prompt && typeof budget.prompt === 'object' ? budget.prompt : null
    this.#promptCompact = budget?.promptCompact === true
    this.#remindersOn = budget?.reminders !== false
    this.#pinsInPrefix = budget?.pinsInPrefix !== false
    fs.mkdirSync(this.#artifactDir, { recursive: true })
    installArtifactReader({ store: this.#store, tools: this.#tools })
    this.#dedupeLimit = budget?.dedupeLimit ?? 3
    this.#maxCycleLen = budget?.maxCycleLen ?? 6
    this.#projectionFormat = budget?.projectionFormat || 'structured'
    this.#approve = budget?.approve || null
    this.#fullAccess = budget?.fullAccess === true
    this.#destructiveMode = budget?.destructive || 'ask'

    this.#tooling = createTooling({
      store: this.#store, tools: this.#tools, policy: this.#policy,
      fullAccess: this.#fullAccess, destructiveMode: this.#destructiveMode, approve: this.#approve,
      getBudgetTokens: () => this.#budgetTokens, getArtifactDir: () => this.#artifactDir,
      append: (rec, opt) => this.#append(rec, opt),
    })
    this.#ann = makeAnnotators({ store: this.#store, remindersOn: this.#remindersOn, append: (rec, opt) => this.#append(rec, opt) })
  }

  /** 写记录的统一入口：分支模式下自动打 br */
  #append(rec, opt) {
    if (this.#branch && this.#branch !== 'main') rec = { ...rec, br: this.#branch }
    return this.#store.append(rec, opt)
  }

  /** 当前可见的记录（分支过滤；无分支时原样） */
  #viewable() {
    const recs = this.#store.readAll()
    return this.#branch && this.#branch !== 'main' ? visible(recs, this.#branch) : recs
  }

  get store() { return this.#store }

  /** 钉住一条记录，让它常驻上下文（书架） */
  pin(seq) { if (!this.#pins.includes(seq)) this.#pins.push(seq); return this.#pins }

  /** 最近一次投影的统计（供观测/实验用） */
  get lastProjection() { return this.#lastProjection }

  /**
   * 上下文投影：账本 → 视窗 → 散文
   * 顺序：prompt → rules → profile → pin → recall → recent
   */
  buildMessages(turnId, query = '') {
    const recs = this.#viewable()
    let recallTail = ''
    const rules = listRules(recs)
    const promptOpts = typeof this.#promptOpt === 'object' && this.#promptOpt ? { ...this.#promptOpt, compact: this.#promptCompact } : { compact: this.#promptCompact }
    const promptBlock = this.#promptOn ? renderPrompt(promptOpts) : ''
    let pinBlock = ''
    if (this.#pinsInPrefix && this.#pins.length) {
      const pinned = recs.filter((r) => this.#pins.includes(r.seq)).sort((a, b) => a.seq - b.seq)
      if (pinned.length) pinBlock = '【工作目标】\n' + pinned.map(recordToText).join('\n')
    }
    const blocks = [promptBlock, renderRulesBlock(rules), renderProfileBlock(recs), pinBlock].filter(Boolean)
    this.#lastRules = rules
    if (this.#recallOn && query) {
      const ver = recs.length ? recs.at(-1).seq : 0
      if (!this.#recallIndex || this.#recallIndex.version !== ver) {
        this.#recallIndex = buildIndex(recs, { file: this.#store.file })
      }
      const items = recall(query, { index: this.#recallIndex, budgetTokens: this.#recallBudget })
      recallTail = renderRecallBlock(items)
      this.#lastRecall = items
    }
    const proj = projectViewport(recs, { turnId, window: this.#window, budgetTokens: this.#budgetTokens, pins: this.#pinsInPrefix ? [] : this.#pins, blocks, tail: recallTail, format: this.#projectionFormat })
    this.#lastProjection = { records: proj.windowSize, pinned: proj.pinnedCount ?? this.#pins.length, tokens: proj.tokens, total: recs.length }
    return proj.messages
  }

  /**
   * @param {string} userText
   * @param {{signal?:AbortSignal, onEvent?:Function, branch?:string}} [opts]
   */
  async runTurn(userText, { signal, onEvent, branch } = {}) {
    const prevBranch = this.#branch
    if (branch) this.#branch = branch
    const startedAt = Date.now()
    const emit = (e) => { if (onEvent) { try { onEvent(e) } catch { /* 回调异常不影响回合 */ } } }

    try {
      const turnId = 't' + (this.#store.lastSeq + 1)
      const written = []

      written.push(this.#append({ cls: 'msg', id: turnId, role: 'user' }, { validate: true }))
      written.push(this.#append({ cls: 'note', in: turnId, role: 'user', val: userText }, { validate: true }))
      this.#turnSeq = written[0]

      written.push(...sessionStartChecks({
        records: this.#viewable(), turnId, window: this.#window, budgetTokens: this.#budgetTokens,
        pins: this.#pins, annotateSession: this.#ann.session,
      }))

      this.#usage = { prompt: 0, completion: 0, cacheHit: 0, cacheMiss: 0 }
      this.#modelMs = 0
      let steps = 0
      let toolCalls = 0
      let stopReason = 'completed'
      const detector = createLoopDetector({ dedupeLimit: this.#dedupeLimit, maxCycleLen: this.#maxCycleLen })
      let loopBreakTool = ''

      while (true) {
        const stop = nextStopReason({ steps, toolCalls, budget: this.#budget, signal })
        if (stop) { stopReason = stop; break }
        if (isLastStep(steps, this.#budget) && !this.#warnedBudget) {
          this.#warnedBudget = true
          const ann = this.#ann.session(turnId, SESSION_EVENTS.BUDGET_EXHAUSTED, { reason: 'approaching max_steps' })
          if (ann) written.push(ann)
        }
        steps++
        this.#currentStep = steps
        emit({ type: 'step', step: steps })

        const messages = this.buildMessages(turnId, userText)
        let out
        try {
          out = await callModel({ model: this.#model, messages, tools: this.#tools, signal, onEvent: emit })
        } catch (e) {
          written.push(this.#append({
            cls: 'ev', id: 'model-err-' + steps, kind: 'limit', src: 'model', detail: String(e.message || e),
          }, { validate: true }))
          stopReason = signal?.aborted ? 'aborted' : 'model_error'
          break
        }

        if (signal?.aborted) { stopReason = 'aborted'; break }

        // 用量累加（含提示词缓存命中）
        if (out?.usage) {
          const u = out.usage
          this.#usage.prompt += Number(u.prompt_tokens || 0)
          this.#usage.completion += Number(u.completion_tokens || 0)
          this.#usage.cacheHit += Number(u.prompt_cache_hit_tokens || 0)
          this.#usage.cacheMiss += Number(u.prompt_cache_miss_tokens || 0)
        }
        this.#modelMs += Number(out?.latencyMs || 0)

        if (out?.text) {
          written.push(this.#append({ cls: 'note', in: turnId, role: 'assistant', val: String(out.text) }, { validate: true }))
        }

        const calls = out?.toolCalls || []
        if (!calls.length) break

        // 先把调用写成 call 记录（保持模型给出的顺序），再整批执行
        const batch = []
        for (const c of calls) {
          if (signal?.aborted) { stopReason = 'aborted'; break }
          const dup = detector.checkCall(c.name, c.arguments)
          if (dup.hit) {
            written.push(this.#append({
              cls: 'ev', id: 'ev-loop-' + (this.#store.lastSeq + 1), kind: 'limit', src: 'loop',
              detail: `repeat detected: ${c.name} ×${dup.count}`,
            }, { validate: true }))
            loopBreakTool = c.name
            stopReason = 'loop_detected'
            break
          }
          const callId = c.id || `c${this.#store.lastSeq + 1}`
          written.push(this.#append(toolCallToRecord({ name: c.name, arguments: c.arguments || {} }, { id: callId, in: turnId }), { validate: true }))
          toolCalls++
          batch.push({ id: callId, name: c.name, arguments: c.arguments || {} })
          emit({ type: 'tool_call', id: callId, name: c.name, arguments: c.arguments || {} })
          if (Number.isFinite(this.#budget.maxToolCalls) && this.#budget.maxToolCalls > 0 && toolCalls >= this.#budget.maxToolCalls) break
        }

        if (batch.length && !signal?.aborted) {
          const segStart = this.#store.lastSeq + 1
          const outcomes = await this.#tooling.runBatch(batch, signal)
          for (const o of outcomes) written.push(o)
          const fresh = this.#store.readAll().filter((r) => r.seq >= segStart && r.cls === 'ret')
          for (const ret of fresh) {
            const callName = batch.find((b) => b.id === ret.of)?.name
            let truncated = false
            let bytes = ret.bytes
            let returned
            if (typeof ret.val === 'string' && ret.val.startsWith('{')) {
              try {
                const parsed = JSON.parse(ret.val)
                if (parsed && typeof parsed === 'object') {
                  if (parsed.truncated === true) truncated = true
                  if (bytes === undefined) bytes = parsed.totalBytes ?? parsed.total ?? parsed.bytes
                  if (bytes === undefined && typeof parsed.note === 'string') {
                    const m = parsed.note.match(/共\s*(\d+)\s*字符/)
                    if (m) bytes = Number(m[1])
                  }
                  if (typeof parsed.content === 'string') returned = parsed.content.length
                  else if (typeof parsed.output === 'string') returned = parsed.output.length
                }
              } catch { /* 非 JSON 结果忽略 */ }
            }
            const info = classifyResult({
              tool: callName, status: ret.status, error: ret.val, code: ret.code,
              result: truncated ? (returned ?? String(ret.val || '').length) : ret.val,
              artifactRef: ret.ref, truncated, bytes,
            })
            const ann = this.#ann.event(turnId, info)
            if (ann) written.push(ann)
            emit({ type: 'tool_ret', id: ret.of, name: callName, status: ret.status, code: ret.code })
          }
          if (signal?.aborted) stopReason = 'aborted'
          if (stopReason === 'completed') {
            const verdict = detector.observeStep({
              calls: batch,
              results: fresh,
              assistantText: out?.text || '',
            })
            if (verdict?.action === 'warn') {
              const ann = this.#ann.session(turnId, SESSION_EVENTS.LOOP_WARNING, verdict)
              if (ann) written.push(ann)
              emit({ type: 'loop_warning', ...verdict })
            } else if (verdict?.action === 'break') {
              written.push(this.#append({
                cls: 'ev', id: 'ev-loop-' + (this.#store.lastSeq + 1), kind: 'limit', src: 'loop',
                detail: `cycle detected (${verdict.kind}, k=${verdict.cycleLen}): ${verdict.tools.join('->')}`,
              }, { validate: true }))
              loopBreakTool = verdict.tools.join(' → ')
              stopReason = 'loop_detected'
            }
          }
        }
        if (stopReason !== 'completed') break
      }

      written.push(...endTurnAnnotations({ annotateSession: this.#ann.session, turnId, stopReason, lastSig: loopBreakTool || detector.lastSig }))
      written.push(this.#append(turnEndRecord({ turnId, stopReason, steps, toolCalls, usage: this.#usage, modelMs: this.#modelMs }), { validate: true }))

      this.#store.sync()
      if (this.#lifecycle) await this.#lifecycle.onTurnEnd({ store: this.#store, adapter: this.#model, turnId, stopReason })
      const stats = {
        elapsedMs: Date.now() - startedAt,
        promptTokens: this.#usage.prompt,
        completionTokens: this.#usage.completion,
        cacheHit: this.#usage.cacheHit,
        cacheMiss: this.#usage.cacheMiss,
      }
      emit({ type: 'turn_end', turnId, stopReason, steps, toolCalls, ...stats })
      return { turnId, steps, toolCalls, stopReason, records: written, ...stats }
    } finally {
      this.#branch = prevBranch
    }
  }

  /** 扫描账本：有 call 但无对应 ret 的，补一条 interrupted。 */
  resume() {
    return recoverOrphans(this.#store, { branch: this.#branch }).fixed
  }
}

export default Loop
