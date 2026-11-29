// loop.mjs —— ELYS 最小主循环
//
// 一个回合 = turn；一次模型调用 + 其触发的工具执行 = step。
// 所有状态都落进 ELYS 账本，内存里只留"当前 step 的临时量"。
//
// 设计要点（对齐规范 §3 / §7）：
//   · 先写 call，再执行；执行完写 ret —— 崩溃后能知道"哪次调用没有结果"
//   · 大结果不内联：写 art 工件，ret 只带 ref
//   · 每个 step 都有预算上限（步数 / 工具次数），超限即停并记录原因
//   · 中断不丢数据：未完成的调用补 ret(status=interrupted)

import fs from 'node:fs'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { toolCallToRecord } from './adapt.mjs'
import { stableStringify } from './adapt.mjs'
import { projectViewport, recordToText, estimateTokens } from './viewport.mjs'
import { maybeConsolidate } from './consolidate.mjs'
import { buildIndex, recall, renderRecallBlock } from './recall.mjs'
import { listRules, renderRulesBlock } from './rules.mjs'
import { renderPrompt } from './prompt.mjs'
import { annotationFor, classifyResult, SESSION_EVENTS, sessionAnnotationFor } from './reminders.mjs'
import { renderProfileBlock } from './profile.mjs'
import { resolvePtr, parsePtr, shapeOf, sampleOf } from './pointer.mjs'
import { relativize, resolveStored } from './paths.mjs'

const DEFAULT_BUDGET = { maxSteps: 8, maxToolCalls: 16 }
const ARTIFACT_INLINE_LIMIT = 2000 // 字符；超过则落工件

/** 对象 → 摘要：数组给数量+首尾，对象给扁平键值（超长截断） */
function summarize(o, limit = 300) {
  if (o === null || typeof o !== 'object') return String(o)
  // 数组：数量和首尾比罗列元素有用得多（罗列时模型只会看到前 3 个，以为被截断）
  if (Array.isArray(o)) {
    const first = o.length ? short(o[0]) : ''
    const last = o.length > 1 ? short(o.at(-1)) : ''
    return `list[${o.length}] ${first}${last ? ' … ' + last : ''}`.slice(0, limit)
  }
  const parts = []
  for (const [k, v] of Object.entries(o)) {
    const s = v !== null && typeof v === 'object'
      ? (Array.isArray(v) ? `list[${v.length}]` : short(v))
      : String(v)
    parts.push(`${k}=${s}`)
  }
  const out = parts.join(' ')
  return out.length > limit ? out.slice(0, limit) + '…' : out
}

function short(v) {
  if (v === null || typeof v !== 'object') return String(v)
  const s = JSON.stringify(v)
  return s.length > 60 ? s.slice(0, 57) + '…' : s
}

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
  #consolidateEvery = 0
  #turnCount = 0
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
  #approve = null
  #fullAccess = false
  #destructiveMode = 'ask'
  #lastSig = ''
  #sameSigCount = 0

  /**
   * @param {object} o
   * @param {ElysStore} o.store
   * @param {{complete:Function}} o.model
   * @param {Record<string,{effects?:string, timeoutMs?:number, run:(a:any,ctx:any)=>any}>} o.tools
   * @param {object} [o.budget]
   * @param {string} [o.artifactDir]
   */
  constructor({ store, model, tools, budget, artifactDir }) {
    this.#store = store
    this.#model = model
    this.#tools = tools || {}
    this.#budget = { ...DEFAULT_BUDGET, ...(budget || {}) }
    this.#artifactDir = artifactDir || path.join(path.dirname(store.file), 'artifacts')
    this.#window = this.#budget.window ?? 4000
    this.#budgetTokens = this.#budget.tokens ?? 32000
    // D5：默认 fail-closed —— 写操作放行但记证据，破坏性操作默认拦截
    this.#policy = { allowWrite: true, allowDestructive: false, allowUndeclared: false, ...(budget?.policy || {}) }
    // 巩固：非空闲期每 N 轮一次；0 = 关闭。空闲期由外部直接调 consolidate()
    this.#consolidateEvery = budget?.consolidateEvery ?? 0
    this.#recallOn = budget?.recall !== false      // 默认开
    this.#recallBudget = budget?.recallBudget ?? 800
    this.#promptOn = budget?.prompt !== false
    this.#promptOpt = budget?.prompt && typeof budget.prompt === 'object' ? budget.prompt : null
    this.#promptCompact = budget?.promptCompact === true
    this.#remindersOn = budget?.reminders !== false
    this.#pinsInPrefix = budget?.pinsInPrefix !== false
    fs.mkdirSync(this.#artifactDir, { recursive: true })
    this.#installArtifactReader()
    this.#dedupeLimit = budget?.dedupeLimit ?? 3   // 同一调用重复 N 次即熔断
    // 审批（用户指导）：只有破坏性命令需要人批；完全权限不问
    this.#approve = budget?.approve || null
    this.#fullAccess = budget?.fullAccess === true
    this.#destructiveMode = budget?.destructive || 'ask'   // ask | allow | block
  }

  /** 大结果外置后，模型必须有手段把正文读回来（否则只能反复重试） */
  #installArtifactReader() {
    if (this.#tools.read_artifact) return
    this.#tools.read_artifact = {
      effects: 'readonly',
      description: '按指针精确读取。ptr 形式：a27#/0/name（工件内）、27#args/url（记录字段内）、a27（整份）',
      parameters: {
        type: 'object',
        properties: {
          ptr: { type: 'string', description: '指针，例如 a27#/23/name 或 27#args/url' },
          offset: { type: 'number', description: '非 JSON 工件时的字符偏移' },
          limit: { type: 'number', description: '非 JSON 工件时的读取长度，默认 4000' },
        },
        required: ['ptr'],
      },
      run: ({ ptr, offset = 0, limit = 4000 }) => {
        const records = this.#store.readAll()
        const artifact = (id) => {
          const rec = records.find((r) => r.cls === 'art' && r.id === id)
          if (!rec) return null
          return { path: resolveStored(path.dirname(this.#store.file), rec.path), mime: rec.mime }
        }
        // 先试结构化指针
        try {
          const r = resolvePtr({
            records, ptr,
            artifact,
            readFile: (f) => fs.readFileSync(f, 'utf8'),
          })
          if (r.ok) {
            const v = r.value
            if (typeof v === 'string' && v.length > limit) {
              return { ptr, type: 'string', total: v.length, content: v.slice(0, limit) }
            }
            return { ptr, type: typeof v, content: v }
          }
          // 结构化失败 → 退回字符偏移（纯文本工件）
          const p = parsePtr(ptr)
          const info = artifact(String(p.id))
          if (!info) throw new Error(r.error || 'not found')
          const text = fs.readFileSync(info.path, 'utf8')
          const slice = text.slice(offset, offset + limit)
          return { ptr, total: text.length, offset, returned: slice.length, content: slice }
        } catch (e) {
          throw new Error(`read_artifact failed for ${ptr}: ${e.message}`)
        }
      },
    }
  }

  get store() { return this.#store }

  /* ---------- 读取历史 → 模型消息 ---------- */

  /** 钉住一条记录，让它常驻上下文（书架） */
  pin(seq) { if (!this.#pins.includes(seq)) this.#pins.push(seq); return this.#pins }

  /** 最近一次投影的统计（供观测/实验用） */
  get lastProjection() { return this.#lastProjection }

  /**
   * 上下文投影：账本 → 视窗 → 散文
   * 这是 D4 的核心改动：原来是"只取本回合"，现在是"最近 N 条 + pin + 本回合"
   */
  buildMessages(turnId, query = '') {
    const recs = this.#store.readAll()
    // 顺序：人写层（规则）→ 自动语义层（召回）→ pin → 近期窗口
    let recallTail = ''
    const rules = listRules(recs)
    // 前缀稳定性优先：稳定的放前面，易变的放后面
    // prompt → rules → profile → pin → recall → recent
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
      // 索引按 version 缓存（version = 末尾 seq）
      const ver = recs.length ? recs.at(-1).seq : 0
      if (!this.#recallIndex || this.#recallIndex.version !== ver) {
        this.#recallIndex = buildIndex(recs, { file: this.#store.file })
      }
      const items = recall(query, { index: this.#recallIndex, budgetTokens: this.#recallBudget })
      recallTail = renderRecallBlock(items)
      this.#lastRecall = items
    }
    const proj = projectViewport(recs, { turnId, window: this.#window, budgetTokens: this.#budgetTokens, pins: this.#pinsInPrefix ? [] : this.#pins, blocks, tail: recallTail })
    this.#lastProjection = {
      records: proj.windowSize,
      pinned: proj.pinnedCount ?? this.#pins.length,
      tokens: proj.tokens,
      total: recs.length,
    }
    return proj.messages
  }

  /* ---------- 一个回合 ---------- */

  /**
   * @param {string} userText
   * @param {{signal?:AbortSignal}} [opts]
   * @returns {Promise<{turnId:string, steps:number, toolCalls:number, stopReason:string, records:number[]}>}
   */
  async runTurn(userText, { signal } = {}) {
    const turnId = 't' + (this.#store.lastSeq + 1)
    const written = []

    // 1) 用户消息
    written.push(this.#store.append({ cls: 'msg', id: turnId, role: 'user' }, { validate: true }))
    written.push(this.#store.append({ cls: 'note', in: turnId, role: 'user', val: userText }, { validate: true }))
    this.#turnSeq = written[0]

    // 会话级检查（放在第一步之前，让模型一开始就知道处境）
    {
      const all = this.#store.readAll()
      const retIds = new Set(all.filter((r) => r.cls === 'ret').map((r) => r.of))
      const orphans = all.filter((r) => r.cls === 'call' && !retIds.has(r.id)).length
      if (orphans > 0) {
        const ann = this.#annotateSession(turnId, SESSION_EVENTS.RESUMED, { orphans })
        if (ann) written.push(ann)
      }
      const pre = projectViewport(all, {
        turnId, window: this.#window, budgetTokens: this.#budgetTokens, pins: this.#pins, blocks: [],
      })
      if (pre.truncated) {
        const dropped = all.length - pre.windowSize
        const ann = this.#annotateSession(turnId, SESSION_EVENTS.WINDOW_TRUNCATED, { dropped })
        if (ann) written.push(ann)
      }
    }

    this.#usage = { prompt: 0, completion: 0, cacheHit: 0, cacheMiss: 0 }
    this.#modelMs = 0

    let steps = 0
    let toolCalls = 0
    let stopReason = 'completed'

    while (true) {
      if (signal?.aborted) { stopReason = 'aborted'; break }
      if (steps >= this.#budget.maxSteps) { stopReason = 'max_steps'; break }
      if (toolCalls >= this.#budget.maxToolCalls) { stopReason = 'max_tool_calls'; break }
      // 预算将尽：在最后一次模型调用之前提醒（而不是等循环退出后才写）
      if (steps === this.#budget.maxSteps - 1 && !this.#warnedBudget) {
        this.#warnedBudget = true
        const ann = this.#annotateSession(turnId, SESSION_EVENTS.BUDGET_EXHAUSTED, { reason: 'approaching max_steps' })
        if (ann) written.push(ann)
      }
      steps++
      this.#currentStep = steps

      const messages = this.buildMessages(turnId, userText)
      let out
      try {
        out = await this.#model.complete({
          messages,
          tools: Object.entries(this.#tools).map(([name, t]) => ({
            name,
            effects: t.effects || 'readonly',
            description: t.description || '',
            // 参数 schema 必须透传，否则模型不知道工具要什么参数（曾缺失）
            parameters: t.parameters || { type: 'object', properties: {} },
          })),
          signal,
        })
      } catch (e) {
        written.push(this.#store.append({
          cls: 'ev', id: 'model-err-' + steps, kind: 'limit', src: 'model', detail: String(e.message || e),
        }, { validate: true }))
        stopReason = 'model_error'
        break
      }

      // 用量累加（含提示词缓存命中，用于看 KV cache 效果）
      if (out?.usage) {
        const u = out.usage
        this.#usage.prompt += Number(u.prompt_tokens || 0)
        this.#usage.completion += Number(u.completion_tokens || 0)
        this.#usage.cacheHit += Number(u.prompt_cache_hit_tokens || 0)
        this.#usage.cacheMiss += Number(u.prompt_cache_miss_tokens || 0)
      }
      this.#modelMs += Number(out?.latencyMs || 0)

      if (out?.text) {
        written.push(this.#store.append({
          cls: 'note', in: turnId, role: 'assistant', val: String(out.text),
        }, { validate: true }))
      }

      const calls = out?.toolCalls || []
      if (!calls.length) break

      // 先把调用写成 call 记录（保持模型给出的顺序），再整批执行
      // readonly 可并发；含 write/destructive 退回串行
      const batch = []
      for (const c of calls) {
        if (signal?.aborted) { stopReason = 'aborted'; break }
        // 熔断：同一个"工具+参数"重复调用，说明模型陷进死循环（实测发生过 7 次重试）
        const sig = c.name + '|' + stableStringify(c.arguments || {})
        if (sig === this.#lastSig) {
          this.#sameSigCount++
          if (this.#sameSigCount >= this.#dedupeLimit) {
            written.push(this.#store.append({
              cls: 'ev', id: 'ev-loop-' + (this.#store.lastSeq + 1), kind: 'limit', src: 'loop',
              detail: `repeat detected: ${c.name} ×${this.#sameSigCount + 1}`,
            }, { validate: true }))
            stopReason = 'loop_detected'
            break
          }
        } else {
          this.#lastSig = sig
          this.#sameSigCount = 0
        }
        const callId = c.id || `c${this.#store.lastSeq + 1}`
        const rec = toolCallToRecord({ name: c.name, arguments: c.arguments || {} }, { id: callId, in: turnId })
        written.push(this.#store.append(rec, { validate: true }))
        toolCalls++
        batch.push({ id: callId, name: c.name, arguments: c.arguments || {} })
        if (toolCalls >= this.#budget.maxToolCalls) break
      }

      if (batch.length) {
        const segStart = this.#store.lastSeq + 1
        const outcomes = await this._runBatch(batch, signal)
        for (const o of outcomes) written.push(o)
        // 事件附言：为这一批里的每个结果补一条（紧跟其后）
        const fresh = this.#store.readAll().filter((r) => r.seq >= segStart && r.cls === 'ret')
        for (const ret of fresh) {
          const callName = batch.find((b) => b.id === ret.of)?.name
          const info = classifyResult({
            tool: callName, status: ret.status, error: ret.val, code: ret.code,
            result: ret.val, artifactRef: ret.ref,
          })
          const ann = this.#annotateEvent(turnId, info)
          if (ann) written.push(ann)
        }
      }
      if (stopReason !== 'completed') break
    }

    // 收尾：先写会话级附言（告诉模型这轮为什么停），再记结束原因
    if (stopReason === 'max_steps' || stopReason === 'max_tool_calls') {
      const ann = this.#annotateSession(turnId, SESSION_EVENTS.BUDGET_EXHAUSTED, { reason: stopReason })
      if (ann) written.push(ann)
    } else if (stopReason === 'loop_detected') {
      const ann = this.#annotateSession(turnId, SESSION_EVENTS.LOOP_DETECTED, { tool: this.#lastSig?.split('|')[0] })
      if (ann) written.push(ann)
    } else if (stopReason === 'model_error') {
      const ann = this.#annotateSession(turnId, SESSION_EVENTS.MODEL_ERROR, { error: 'model_error' })
      if (ann) written.push(ann)
    }

    written.push(this.#store.append({
      cls: 'ev', id: 'turn-end-' + turnId, kind: 'limit', src: 'loop',
      detail: `stop=${stopReason} steps=${steps} tools=${toolCalls}` +
        ` prompt=${this.#usage.prompt} completion=${this.#usage.completion}` +
        ` cacheHit=${this.#usage.cacheHit} cacheMiss=${this.#usage.cacheMiss}` +
        ` modelMs=${this.#modelMs}`,
    }, { validate: true }))

    this.#store.sync()  // 回合结束落盘（崩溃只可能丢当前回合的尾部）
    this.#turnCount++
    if (this.#consolidateEvery > 0 && this.#turnCount % this.#consolidateEvery === 0) {
      // 巩固失败不打断回合（结果已写进账本）
      await maybeConsolidate({ store: this.#store, adapter: this.#model, every: this.#consolidateEvery }).catch(() => null)
    }
    return { turnId, steps, toolCalls, stopReason, records: written }
  }

  /* ---------- 事件附言（CC 式） ---------- */

  /**
   * 工具执行后紧跟着写一条 note(role=system)，把"发生了什么、别做什么、怎么改"说清楚。
   * 与事件相邻（注意力最高），并且落进账本（可统计哪类事件最常发生）。
   */
  #annotateEvent(turnId, info) {
    if (!this.#remindersOn || !info) return null
    const text = annotationFor(info.event, info.data)
    if (!text) return null
    return this.#store.append({
      cls: 'note', in: turnId, role: 'system', val: text,
    }, { validate: true })
  }


  /** 会话级附言（CC 的 session-reminder 那一类） */
  #annotateSession(turnId, event, data) {
    if (!this.#remindersOn || !event) return null
    const text = sessionAnnotationFor(event, data)
    if (!text) return null
    return this.#store.append({
      cls: 'note', in: turnId, role: 'system', val: text,
    }, { validate: true })
  }
  /* ---------- 执行一次工具 ---------- */


  /**
   * 跑一批工具调用：
   *   全 readonly → 并发执行，按原顺序落账
   *   含 write/destructive → 串行（写操作可能互相依赖）
   */
  async _runBatch(callList, signal) {
    const tool = (c) => this.#tools[c.name]
    // 可并发：只读，或工具显式声明 concurrencySafe（如子代理）
    const canParallel = (c) => {
      const t = tool(c)
      if (!t) return false
      return (t.effects || (this.#policy.allowUndeclared ? 'readonly' : 'write')) === 'readonly' || t.concurrencySafe === true
    }

    if (callList.length > 1 && callList.every(canParallel)) {
      // 完成即提交：谁先跑完谁先落账，不互相等待（放弃"按调用顺序"换不阻塞）
      const out = []
      await Promise.all(callList.map(async (c) => {
        const r = await this._execTool(c.id, c.name, c.arguments || {}, signal)
        out.push(this._recordTool(r))
      }))
      return out
    }

    const out = []
    for (const c of callList) out.push(this._recordTool(await this._execTool(c.id, c.name, c.arguments || {}, signal)))
    return out
  }

  /**
   * 执行一次工具，返回结构化结果（**不写账本**）。
   * 写账由 _recordTool 负责——这样并发执行后仍能按顺序落盘。
   */
  async _execTool(callId, name, args, signal) {
    const tool = this.#tools[name]
    if (!tool) return { callId, name, kind: 'ret', status: 'err', val: `unknown tool: ${name}`, code: 'UNKNOWN_TOOL', evKind: 'schema' }

    const effects = tool.effects || (this.#policy.allowUndeclared ? 'readonly' : 'write')
    let approvedByHuman = false

    if (effects === 'destructive' && !this.#fullAccess && this.#destructiveMode !== 'allow') {
      let approved = false
      if (this.#destructiveMode === 'ask' && this.#approve) {
        approved = await this.#approve({ tool: name, args, callId })
      }
      if (!approved) {
        return {
          callId, name, kind: 'ret', status: 'err', code: 'BLOCKED',
          val: `blocked: ${name} is destructive (needs approval; destructiveMode=${this.#destructiveMode})`,
          preEvents: [{
            cls: 'ev', id: 'ev-approval-' + callId, kind: 'human', src: 'approval',
            detail: `destructive denied: ${name}`,
          }],
        }
      }
      // 批准了：留痕
      approvedByHuman = true
    }

    if (effects === 'write' && !this.#policy.allowWrite) {
      return { callId, name, kind: 'ret', status: 'err', code: 'BLOCKED', val: `blocked: ${name} is a write operation (policy.allowWrite=false)` }
    }

    const preEvents = []
    if (approvedByHuman) {
      preEvents.push({ cls: 'ev', id: 'ev-approved-' + callId, kind: 'human', src: 'approval', detail: `destructive approved: ${name}` })
    }
    if (effects === 'destructive' && (this.#fullAccess || this.#destructiveMode === 'allow')) {
      preEvents.push({ cls: 'ev', id: 'ev-approved-' + callId, kind: 'human', src: 'approval', detail: `destructive allowed by policy: ${name}` })
    }
    if (effects === 'write') {
      preEvents.push({ cls: 'ev', id: 'ev-write-' + callId, kind: 'human', src: 'policy', detail: `write-effect allowed: ${name}` })
    }

    const timeoutMs = tool.timeoutMs ?? 30000
    let timer
    try {
      const result = await Promise.race([
        Promise.resolve(tool.run(args, { signal })),
        new Promise((_, rej) => {
          timer = setTimeout(() => { const e = new Error('timeout ' + timeoutMs + 'ms'); e.code = 'TIMEOUT'; rej(e) }, timeoutMs)
        }),
      ])
      clearTimeout(timer)
      return { callId, name, kind: 'ret', status: 'ok', result, preEvents }
    } catch (e) {
      clearTimeout(timer)
      const aborted = signal?.aborted || e.message === 'aborted'
      return {
        callId, name, kind: 'ret',
        status: aborted ? 'interrupted' : 'err',
        val: aborted ? 'aborted' : String(e.message || e),
        code: aborted ? 'ABORTED' : (e.code || 'ERROR'),
        evKind: aborted ? 'limit' : 'schema',
        preEvents,
      }
    }
  }

  /** 把执行结果写进账本（串行调用，保证 seq 单调） */
  _recordTool(r) {
    for (const ev of r.preEvents || []) this.#store.append(ev, { validate: true })

    if (r.status !== 'ok') {
      return this.#store.append({
        cls: 'ret', of: r.callId, status: r.status, val: r.val, code: r.code,
        ev: r.evKind ? this.#evId(r.evKind) : undefined,
      }, { validate: true })
    }

    const result = r.result
    const isObj = result !== null && typeof result === 'object'
    const text = typeof result === 'string' ? result : stableStringify(result)
    const inlineLimit = Math.min(this.#budgetTokens * 0.25 * 3, 12000)

    if (text.length > inlineLimit) {
      const artId = 'a' + (this.#store.lastSeq + 1)
      const file = path.join(this.#artifactDir, artId + '.json')
      fs.writeFileSync(file, text, 'utf8')
      this.#store.append({
        cls: 'art', id: artId, mime: 'application/json',
        bytes: Buffer.byteLength(text, 'utf8'), path: relativize(path.dirname(this.#store.file), file),
        shape: isObj ? shapeOf(result) : 'text',
      }, { validate: true })
      const summary = isObj
        ? `${shapeOf(result)}  ${sampleOf(result)}  取值: read_artifact ${artId}#/…`
        : text.slice(0, 200)
      return this.#store.append({ cls: 'ret', of: r.callId, status: 'ok', val: summary, ref: artId }, { validate: true })
    }

    return this.#store.append({ cls: 'ret', of: r.callId, status: 'ok', val: text }, { validate: true })
  }

  #evId(kind) {
    const id = `ev-${kind}-${this.#store.lastSeq + 1}`
    this.#store.append({ cls: 'ev', id, kind, src: 'loop' }, { validate: true })
    return id
  }

  /* ---------- 恢复：补未完成的调用 ---------- */

  /**
   * 扫描账本：有 call 但无对应 ret 的，补一条 interrupted。
   * @returns {number} 补了几条
   */
  resume() {
    const recs = this.#store.readAll()
    const calls = recs.filter((r) => r.cls === 'call')
    const rets = new Set(recs.filter((r) => r.cls === 'ret').map((r) => r.of))
    let fixed = 0
    for (const c of calls) {
      if (rets.has(c.id)) continue
      this.#store.append({
        cls: 'ret', of: c.id, status: 'interrupted', val: 'resumed: no result recorded',
      }, { validate: true })
      fixed++
    }
    return fixed
  }
}

export default Loop
