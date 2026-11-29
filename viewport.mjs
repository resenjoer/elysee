// viewport.mjs —— 上下文投影：把账本投影成"喂给模型的那一段"
//
// 两种策略，用同一份账本，用来做对照实验：
//   cumulative  累积式（DSH/CC 的做法）：本回合全部记录都在
//   viewport    视窗式（我们的做法）：最近 N 条 + 常驻 pin
//
// 关键：投影只读账本，不持有状态。cursor 就是个整数。

const CH_PER_TOKEN_ASCII = 4
const CH_PER_TOKEN_CJK = 1.4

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
    case 'note': return `${r.role === 'user' ? '用户' : '助手'}: ${r.val}`
    case 'call': {
      const args = Object.keys(r).filter((k) => k.startsWith('arg.'))
        .map((k) => `${k.slice(4)}=${r[k]}`).join(' ')
      return `[调用 ${r.tool}${args ? ' ' + args : ''}]`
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
 */
export function projectViewport(records, {
  turnId, budgetTokens = 32000, window = 4000, pins = [], ensureTurn = true, blocks = [], tail = '',
}) {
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

export default { estimateTokens, recordToText, projectCumulative, projectViewport, closeCausality }
