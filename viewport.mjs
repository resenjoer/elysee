// viewport.mjs —— 上下文投影：把账本投影成"喂给模型的那一段"
//
// 两种策略，用同一份账本，用来做对照实验：
//   cumulative  累积式（DSH/CC 的做法）：本回合全部记录都在
//   viewport    视窗式（我们的做法）：最近 N 条 + 常驻 pin
//
// 关键：投影只读账本，不持有状态。cursor 就是个整数。

const CH_PER_TOKEN_ASCII = 4
const CH_PER_TOKEN_CJK = 1.4

const DEFAULT_INLINE_MAX = 160
const DEFAULT_FIELD_MAX = 120
const DEFAULT_HEAD_CHARS = 48

/** 提取 call 记录的参数对象：优先取 rec.args，兼容旧版 arg.* 扁平字段 */
function extractCallArgs(rec) {
  if (!rec || typeof rec !== 'object') return {}
  if (rec.args !== null && typeof rec.args === 'object') return rec.args
  const out = {}
  for (const k of Object.keys(rec)) {
    if (k.startsWith('arg.')) out[k.slice(4)] = rec[k]
  }
  return out
}

function escapeJsonPtrSeg(seg) {
  return String(seg).replace(/~/g, '~0').replace(/\//g, '~1')
}

function foldLongValue(rawStr, seq, key, headChars) {
  const len = rawStr.length
  const head = rawStr.replace(/\s+/g, ' ').trim().slice(0, headChars)
  if (seq !== undefined && seq !== null && seq !== '') {
    return `<${len} chars; ptr: ${seq}#args/${escapeJsonPtrSeg(key)}; head: ${head}>`
  }
  return `<${len} chars; head: ${head}>`
}

/**
 * 静态分级 r.args 指针摘要（纯函数、仅依赖单条 rec 自身，保护前缀 KV 缓存）。
 *
 * @param {object} rec
 * @param {{inlineMax?:number, fieldMax?:number, headChars?:number}} [opts]
 * @returns {{summary:object|any[], args:object|any[], json:string, empty:boolean}}
 */
export function summarizeCallArgs(rec, opts = {}) {
  const inlineMax = opts.inlineMax ?? DEFAULT_INLINE_MAX
  const fieldMax = opts.fieldMax ?? DEFAULT_FIELD_MAX
  const headChars = opts.headChars ?? DEFAULT_HEAD_CHARS

  const raw = extractCallArgs(rec)
  if (Array.isArray(raw)) {
    if (raw.length === 0) return { summary: [], args: [], json: '[]', empty: true }
    const full = JSON.stringify(raw)
    if (full.length <= inlineMax) {
      const copy = [...raw]
      return { summary: copy, args: copy, json: full, empty: false }
    }
    const out = raw.map((v, i) => {
      if (typeof v === 'string') {
        return v.length <= fieldMax ? v : foldLongValue(v, rec?.seq, i, headChars)
      }
      if (v !== null && typeof v === 'object') {
        const ser = JSON.stringify(v)
        return ser.length <= fieldMax ? v : foldLongValue(ser, rec?.seq, i, headChars)
      }
      return v
    })
    return { summary: out, args: out, json: JSON.stringify(out), empty: false }
  }

  const keys = Object.keys(raw).filter((k) => raw[k] !== undefined)
  if (keys.length === 0) return { summary: {}, args: {}, json: '{}', empty: true }

  const full = JSON.stringify(raw)
  if (full.length <= inlineMax) {
    const copy = {}
    for (const k of keys) copy[k] = raw[k]
    return { summary: copy, args: copy, json: full, empty: false }
  }

  const out = {}
  for (const k of keys) {
    const v = raw[k]
    if (typeof v === 'string') {
      out[k] = v.length <= fieldMax ? v : foldLongValue(v, rec?.seq, k, headChars)
    } else if (v !== null && typeof v === 'object') {
      const ser = JSON.stringify(v)
      out[k] = ser.length <= fieldMax ? v : foldLongValue(ser, rec?.seq, k, headChars)
    } else {
      out[k] = v
    }
  }
  return { summary: out, args: out, json: JSON.stringify(out), empty: false }
}

/** 粗略 token 估计（不引入分词器；ASCII 约 4 字符/token，CJK 约 1.4 字符/token） */
export function estimateTokens(s) {
  const t = String(s ?? '')
  let ascii = 0, cjk = 0
  for (const ch of t) {
    const c = ch.codePointAt(0)
    if (c > 0x2e80) cjk++
    else ascii++
  }
  return Math.ceil(ascii / CH_PER_TOKEN_ASCII + cjk / CH_PER_TOKEN_CJK)
}

/** 一条记录 → 喂给模型的一行文本 */
export function recordToText(r) {
  switch (r.cls) {
    case 'note': {
      const who = r.role === 'user' ? '用户' : r.role === 'system' ? '系统' : '助手'
      return `${who}: ${r.val}`
    }
    case 'call': {
      const { json, empty } = summarizeCallArgs(r)
      return `[调用 ${r.tool}${empty ? '' : ' ' + json}]`
    }
    case 'ret': return `[结果 ${r.status}${r.ref ? ' 见工件 ' + r.ref : ''}] ${r.val}`
    case 'ent': {
      const a = Object.keys(r).filter((k) => k.startsWith('alias.')).map((k) => r[k])
      return `[实体 ${r.name || r.id}${a.length ? ' 别名 ' + a.join('/') : ''}]`
    }
    case 'rel': return `[关系 ${r.from} -${r.kind}-> ${r.to}]`
    case 'ev': return `[证据 ${r.kind}] ${r.detail || r.src || ''}`
    default: return `[${r.cls}]`
  }
}

/**
 * 累积式投影：本回合所有记录（=现有 harness 的消息数组）
 * @returns {{messages:object[], tokens:number, windowSize:number}}
 */
export function projectCumulative(records, { turnId } = {}) {
  // 累积式 = 截至当前的全部记录（这才是 messages 数组 harness 的真实行为）
  const all = records
  const lines = all.map(recordToText)
  const messages = [{ role: 'system', content: lines.join('\n') }]
  const tokens = lines.reduce((n, l) => n + estimateTokens(l) + 1, 0)
  return { messages, tokens, windowSize: all.length }
}

function formatRetContent(ret) {
  const val = String(ret?.val ?? '')
  const status = ret?.status || 'ok'
  const hasMeta = status !== 'ok' || Boolean(ret?.ref) || Boolean(ret?.code)
  if (!hasMeta) return val
  const meta = [
    status,
    ret?.code ? String(ret.code) : '',
    ret?.ref ? `见工件 ${ret.ref}` : '',
  ].filter(Boolean).join(' ')
  return val ? `[结果 ${meta}] ${val}` : `[结果 ${meta}]`
}

function estimateMessagesTokens(messages) {
  let total = 0
  for (const m of messages) {
    if (m.content) total += estimateTokens(m.content)
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        total += estimateTokens(tc.function?.name || '') + estimateTokens(tc.function?.arguments || '') + 8
      }
    }
    total += 4
  }
  return total
}

function projectStructured(chosen, { head, tail, turnId }) {
  const messages = []
  if (head) messages.push({ role: 'system', content: head })

  const retByCallId = new Map()
  for (const r of chosen) {
    if (r.cls === 'ret' && r.of !== undefined && r.of !== null) {
      retByCallId.set(String(r.of), r)
    }
  }

  const consumedRets = new Set()
  const toolMsgByRetSeq = new Map()
  let lastConsumedRetSeq = null
  let lastAssistantIn = null
  let turnUserMsg = null

  for (let i = 0; i < chosen.length; i++) {
    const r = chosen[i]
    switch (r.cls) {
      case 'msg':
      case 'ev':
      case 'art':
        break

      case 'note': {
        if (r.role === 'user') {
          const msg = { role: 'user', content: String(r.val ?? '') }
          messages.push(msg)
          if (!turnUserMsg && turnId && r.in === turnId) turnUserMsg = msg
          lastAssistantIn = null
          lastConsumedRetSeq = null
        } else if (r.role === 'system') {
          const reminder = `<system-reminder>\n${String(r.val ?? '')}\n</system-reminder>`
          const targetTool = lastConsumedRetSeq !== null && toolMsgByRetSeq.has(lastConsumedRetSeq)
            ? toolMsgByRetSeq.get(lastConsumedRetSeq)
            : (messages.length > 0 && messages[messages.length - 1].role === 'tool'
                ? messages[messages.length - 1]
                : null)
          if (targetTool) {
            targetTool.content = targetTool.content ? `${targetTool.content}\n${reminder}` : reminder
          } else {
            messages.push({ role: 'user', content: reminder })
            lastAssistantIn = null
            lastConsumedRetSeq = null
          }
        } else {
          messages.push({ role: 'assistant', content: String(r.val ?? '') })
          lastAssistantIn = r.in ?? null
          lastConsumedRetSeq = null
        }
        break
      }

      case 'call': {
        const batch = []
        let lastCallIdx = i
        for (let j = i; j < chosen.length; j++) {
          const cand = chosen[j]
          if (cand.cls === 'call') {
            batch.push(cand)
            lastCallIdx = j
          } else if (cand.cls === 'ev') {
            continue
          } else {
            break
          }
        }
        i = lastCallIdx

        const paired = []
        const orphans = []
        for (const c of batch) {
          const key = c.id !== undefined && c.id !== null ? String(c.id) : ''
          if (key && retByCallId.has(key)) paired.push(c)
          else orphans.push(c)
        }

        if (paired.length > 0) {
          const toolCalls = paired.map((c) => ({
            id: String(c.id),
            type: 'function',
            function: {
              name: c.tool,
              arguments: summarizeCallArgs(c).json,
            },
          }))
          const prev = messages[messages.length - 1]
          const batchIn = paired[0].in ?? null
          if (prev && prev.role === 'assistant' && !prev.tool_calls && lastAssistantIn === batchIn) {
            prev.tool_calls = toolCalls
          } else {
            messages.push({ role: 'assistant', content: null, tool_calls: toolCalls })
          }
          lastAssistantIn = null
          lastConsumedRetSeq = null
          for (const c of paired) {
            const ret = retByCallId.get(String(c.id))
            consumedRets.add(ret.seq)
            const toolMsg = {
              role: 'tool',
              tool_call_id: String(c.id),
              content: formatRetContent(ret),
            }
            messages.push(toolMsg)
            toolMsgByRetSeq.set(ret.seq, toolMsg)
            lastConsumedRetSeq = ret.seq
          }
        }

        if (orphans.length > 0) {
          const lines = orphans.map((c) => {
            const { json, empty } = summarizeCallArgs(c)
            return `[孤立调用(无结果) ${c.tool}${empty ? '' : ' ' + json}]`
          })
          messages.push({ role: 'user', content: `<system-reminder>\n${lines.join('\n')}\n</system-reminder>` })
          lastAssistantIn = null
          lastConsumedRetSeq = null
        }
        break
      }

      case 'ret': {
        if (consumedRets.has(r.seq)) {
          lastConsumedRetSeq = r.seq
          break
        }
        messages.push({ role: 'user', content: `<system-reminder>\n${recordToText(r)}\n</system-reminder>` })
        lastAssistantIn = null
        lastConsumedRetSeq = null
        break
      }

      case 'ent':
      case 'rel': {
        messages.push({ role: 'user', content: `<system-reminder>\n${recordToText(r)}\n</system-reminder>` })
        lastAssistantIn = null
        lastConsumedRetSeq = null
        break
      }

      default:
        break
    }
  }

  if (tail) {
    const block = `<system-reminder>\n${tail}\n</system-reminder>`
    if (turnUserMsg) {
      turnUserMsg.content = `${turnUserMsg.content}\n\n${block}`
    } else {
      messages.push({ role: 'user', content: block })
    }
  }

  return messages
}

/**
 * 视窗式投影：token 预算内尽量多给最近记录 + pin
 *
 * 2026-11-21 改：从"按条数"改为"按 token 预算"。
 *   条数是演示用的坏参数——128 tokens 的窗口会让精度崩掉。
 *   预算制下默认给 32000 tokens（DeepSeek 64k 上下文的一半），
 *   既保持有界（O(1) 成本），又不牺牲精度。
 *
 * @param {object} o
 * @param {object[]} o.records 全部记录
 * @param {string} o.turnId 当前回合
 * @param {number} [o.budgetTokens] token 预算（默认 32000；0/Infinity = 不设限）
 * @param {number} [o.window] 条数硬上限（防小记录刷屏，默认 4000）
 * @param {number[]} [o.pins] 被钉住的 seq（书架）
 * @param {'prose'|'structured'} [o.format] 输出格式（默认 'prose'）
 */
export function projectViewport(records, {
  turnId, budgetTokens = 32000, window = 4000, pins = [], ensureTurn = true, blocks = [], tail = '', format = 'prose',
} = {}) {
  // 本轮记录必须完整可见（否则模型看不到自己刚说的话和工具结果）
  const inTurn = ensureTurn && turnId
    ? records.filter((r) => r.in === turnId || (r.cls === 'msg' && r.id === turnId))
    : []
  const inTurnSet = new Set(inTurn.map((r) => r.seq))

  const rest = records.filter((r) => !inTurnSet.has(r.seq))
  const pinned = rest.filter((r) => pins.includes(r.seq))
  const pinnedSet = new Set(pinned.map((r) => r.seq))
  const pool = rest.filter((r) => !pinnedSet.has(r.seq))

  // 固定开销：块（规则/召回）+ pin + 本回合
  const head = blocks.filter(Boolean).join('\n\n')
  let used = estimateTokens(head) + 8
  for (const r of pinned) used += estimateTokens(recordToText(r)) + 1
  for (const r of inTurn) used += estimateTokens(recordToText(r)) + 1

  // 从新到旧，装到预算为止
  const recent = []
  for (let i = pool.length - 1; i >= 0 && recent.length < window; i--) {
    const cost = estimateTokens(recordToText(pool[i])) + 1
    if (used + cost > budgetTokens && recent.length > 0) break
    recent.push(pool[i])
    used += cost
  }
  recent.reverse()

  // 因果闭包：call 与 ret 不被切开
  const closed = closeCausality(records, [...pinned, ...recent, ...inTurn])
  const chosen = closed.sort((a, b) => a.seq - b.seq)

  if (format === 'structured') {
    const messages = projectStructured(chosen, { head, tail, turnId })
    const tokens = estimateMessagesTokens(messages)
    return {
      messages,
      tokens,
      windowSize: chosen.length,
      pinnedCount: pinned.length,
      recallTokens: head ? estimateTokens(head) : 0,
      truncated: recent.length < pool.length,
      format: 'structured',
    }
  }

  const lines = chosen.map(recordToText)
  const body = head ? head + '\n\n【近期上下文】\n' + lines.join('\n') : lines.join('\n')
  const content = tail ? body + '\n\n' + tail : body
  const messages = [{ role: 'system', content }]
  const tokens = estimateTokens(content)
  return {
    messages, tokens, windowSize: chosen.length, pinnedCount: pinned.length,
    recallTokens: head ? estimateTokens(head) : 0,
    truncated: recent.length < pool.length,   // 有历史被挤出窗口
  }
}

/**
 * 因果闭包修正：保证 call 和它的 ret 不被切开
 */
export function closeCausality(records, chosen) {
  const ids = new Set(chosen.map((r) => r.seq))
  const calls = new Set(chosen.filter((r) => r.cls === 'call').map((r) => r.id))
  const out = [...chosen]
  for (const r of records) {
    if (r.cls === 'ret' && calls.has(r.of) && !ids.has(r.seq)) { out.push(r); ids.add(r.seq) }
    if (r.cls === 'call' && chosen.some((c) => c.cls === 'ret' && c.of === r.id) && !ids.has(r.seq)) {
      out.push(r); ids.add(r.seq)
    }
  }
  return out.sort((a, b) => a.seq - b.seq)
}

export default { estimateTokens, summarizeCallArgs, recordToText, projectCumulative, projectViewport, closeCausality }
