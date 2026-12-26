// loop-tools.mjs —— 工具执行层（从 loop.mjs 拆出，P1.1）
//
// 职责：工具分发、只读并行 / 写串行、effects 闸门、大结果落 art、read_artifact。
// 不持有回合状态：所有依赖通过 ctx 传入，便于单测与复用。

import fs from 'node:fs'
import path from 'node:path'
import { stableStringify } from './adapt.mjs'
import { resolvePtr, parsePtr, shapeOf, sampleOf } from './pointer.mjs'
import { relativize, resolveStored } from './paths.mjs'

/**
 * 给工具表装上内置的 read_artifact（大结果外置后必须能把正文读回来）。
 * @param {{store:object, tools:object}} o
 */
export function installArtifactReader({ store, tools }) {
  if (tools.read_artifact) return tools
  tools.read_artifact = {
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
      const records = store.readAll()
      const artifact = (id) => {
        const rec = records.find((r) => r.cls === 'art' && r.id === id)
        if (!rec) return null
        return { path: resolveStored(path.dirname(store.file), rec.path), mime: rec.mime }
      }
      try {
        const r = resolvePtr({ records, ptr, artifact, readFile: (f) => fs.readFileSync(f, 'utf8') })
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
  return tools
}

/**
 * 造一组工具执行函数。
 * @param {object} ctx
 * @param {object} ctx.store
 * @param {Record<string,object>} ctx.tools
 * @param {object} ctx.policy         {allowWrite, allowUndeclared}
 * @param {boolean} ctx.fullAccess
 * @param {string} ctx.destructiveMode  ask|allow|block
 * @param {Function|null} ctx.approve
 * @param {() => number} ctx.getBudgetTokens
 * @param {() => string} ctx.getArtifactDir
 * @param {(rec:object, opt?:object) => object} ctx.append
 */
export function createTooling(ctx) {
  const { store, tools, policy, fullAccess, destructiveMode, approve, getBudgetTokens, getArtifactDir, append } = ctx

  function evId(kind) {
    const id = `ev-${kind}-${store.lastSeq + 1}`
    append({ cls: 'ev', id, kind, src: 'loop' }, { validate: true })
    return id
  }

  async function execTool(callId, name, args, signal) {
    const tool = tools[name]
    if (!tool) return { callId, name, kind: 'ret', status: 'err', val: `unknown tool: ${name}`, code: 'UNKNOWN_TOOL', evKind: 'schema' }

    const effects = tool.effects || (policy.allowUndeclared ? 'readonly' : 'write')
    let approvedByHuman = false

    if (effects === 'destructive' && !fullAccess && destructiveMode !== 'allow') {
      let approved = false
      if (destructiveMode === 'ask' && approve) {
        approved = await approve({ tool: name, args, callId })
      }
      if (!approved) {
        return {
          callId, name, kind: 'ret', status: 'err', code: 'BLOCKED',
          val: `blocked: ${name} is destructive (needs approval; destructiveMode=${destructiveMode})`,
          preEvents: [{
            cls: 'ev', id: 'ev-approval-' + callId, kind: 'human', src: 'approval',
            detail: `destructive denied: ${name}`,
          }],
        }
      }
      approvedByHuman = true
    }

    if (effects === 'write' && !policy.allowWrite) {
      return { callId, name, kind: 'ret', status: 'err', code: 'BLOCKED', val: `blocked: ${name} is a write operation (policy.allowWrite=false)` }
    }

    const preEvents = []
    if (approvedByHuman) {
      preEvents.push({ cls: 'ev', id: 'ev-approved-' + callId, kind: 'human', src: 'approval', detail: `destructive approved: ${name}` })
    }
    if (effects === 'destructive' && (fullAccess || destructiveMode === 'allow')) {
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
  function recordTool(r) {
    for (const ev of r.preEvents || []) append(ev, { validate: true })

    if (r.status !== 'ok') {
      return append({
        cls: 'ret', of: r.callId, status: r.status, val: r.val, code: r.code,
        ev: r.evKind ? evId(r.evKind) : undefined,
      }, { validate: true })
    }

    const result = r.result
    const isObj = result !== null && typeof result === 'object'
    const text = typeof result === 'string' ? result : stableStringify(result)
    const inlineLimit = Math.min(getBudgetTokens() * 0.25 * 3, 12000)

    if (text.length > inlineLimit) {
      const artId = 'a' + (store.lastSeq + 1)
      const file = path.join(getArtifactDir(), artId + '.json')
      fs.writeFileSync(file, text, 'utf8')
      append({
        cls: 'art', id: artId, mime: 'application/json',
        bytes: Buffer.byteLength(text, 'utf8'), path: relativize(path.dirname(store.file), file),
        shape: isObj ? shapeOf(result) : 'text',
      }, { validate: true })
      const summary = isObj
        ? `${shapeOf(result)}  ${sampleOf(result)}  取值: read_artifact ${artId}#/…`
        : text.slice(0, 200)
      return append({ cls: 'ret', of: r.callId, status: 'ok', val: summary, ref: artId }, { validate: true })
    }

    return append({ cls: 'ret', of: r.callId, status: 'ok', val: text }, { validate: true })
  }

  /**
   * 跑一批工具调用：
   *   全 readonly（或 concurrencySafe）→ 并发执行，完成即提交
   *   含 write/destructive → 串行
   */
  async function runBatch(callList, signal) {
    const tool = (c) => tools[c.name]
    const canParallel = (c) => {
      const t = tool(c)
      if (!t) return false
      return (t.effects || (policy.allowUndeclared ? 'readonly' : 'write')) === 'readonly' || t.concurrencySafe === true
    }

    if (callList.length > 1 && callList.every(canParallel)) {
      const out = []
      await Promise.all(callList.map(async (c) => {
        const r = await execTool(c.id, c.name, c.arguments || {}, signal)
        out.push(recordTool(r))
      }))
      return out
    }

    const out = []
    for (const c of callList) out.push(recordTool(await execTool(c.id, c.name, c.arguments || {}, signal)))
    return out
  }

  return { execTool, recordTool, runBatch }
}

/**
 * 调一次模型：有 onEvent 且 adapter 支持流式则走 completeStream（透传增量）。
 * tools 参数 schema 必须透传（曾缺失）。
 */
export async function callModel({ model, messages, tools, signal, onEvent }) {
  const defs = Object.entries(tools).map(([name, t]) => ({
    name, effects: t.effects || 'readonly', description: t.description || '',
    parameters: t.parameters || { type: 'object', properties: {} },
  }))
  if (onEvent && typeof model.completeStream === 'function') {
    return await model.completeStream({
      messages, tools: defs, signal,
      onDelta: (text) => onEvent({ type: 'delta', text }),
      onReasoning: (text) => onEvent({ type: 'reasoning', text }),
    })
  }
  return await model.complete({ messages, tools: defs, signal })
}

export default { installArtifactReader, createTooling, callModel }
