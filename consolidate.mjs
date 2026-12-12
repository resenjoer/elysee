// consolidate.mjs —— 巩固器（把情景记忆压成语义记忆）
//
// 触发：非空闲期每 10 轮跑一次；空闲期手动/定时跑（传 force）
// 做法：取未巩固的事件段 → 用 API 归纳 → 写回「语义节点 + 关联边 + 标记」
//
// 关键：语义节点必须回指来源（from.*），否则归纳无据可查。

import { projectViewport, recordToText } from './viewport.mjs'
import { assertNotHumanLayer } from './rules.mjs'

export const CONSOLIDATOR_SRC = 'consolidator'

/* ---------- 找出未巩固的段 ---------- */

/**
 * 扫描账本，返回尚未巩固的记录（按 seq 升序）
 * 巩固过的范围由 ev(src=consolidator) 的 detail 记录："from=12 to=38"
 */
export function pendingRecords(records) {
  const done = []
  for (const r of records) {
    if (r.cls === 'ev' && r.src === CONSOLIDATOR_SRC) {
      const m = String(r.detail || '').match(/from=(\d+)\s+to=(\d+)/)
      if (m) done.push([Number(m[1]), Number(m[2])])
    }
  }
  const consolidated = (seq) => done.some(([a, b]) => seq >= a && seq <= b)
  // 只巩固"事件类"，不巩固巩固产物本身
  const EVENT_CLS = new Set(['msg', 'note', 'call', 'ret', 'ev'])
  // 语义节点（sem-*）是巩固产物，即使 cls=note 也不能再被当作待巩固事件
  const isSemantic = (r) => String(r.id || '').startsWith('sem-')
  return records.filter((r) =>
    EVENT_CLS.has(r.cls) && !consolidated(r.seq) && r.src !== CONSOLIDATOR_SRC && !isSemantic(r),
  )
}

/* ---------- 调用模型归纳 ---------- */

const PROMPT = `你是记忆巩固器。读下面一段运行记录，输出严格的 JSON（不要 markdown 代码块，不要解释）：

{
  "summary": "一到两句中文总结，写结论不写过程",
  "entities": ["涉及的实体名，最多 4 个"],
  "conclusions": ["可以复用的结论，每条一句，最多 3 条"],
  "relations": [{"from":"实体A","kind":"uses|owns|partof|sameas","to":"实体B"}]
}

要求：
- summary 是"发生了什么、结论是什么"，不要罗列步骤
- conclusions 必须能脱离上下文复用
- 没把握就少写，不要编造
- relations 只在记录里明确看出关系时才写`

export async function summarizeWithAdapter(adapter, events, { maxEvents = 60 } = {}) {
  const text = events.slice(-maxEvents).map(recordToText).join('\n')
  const r = await adapter.complete({
    messages: [
      { role: 'system', content: PROMPT },
      { role: 'user', content: text },
    ],
  })
  const raw = (r.text || '').trim().replace(/^```json\s*/i, '').replace(/```$/, '')
  let j
  try { j = JSON.parse(raw) } catch { return { ok: false, error: 'bad json: ' + raw.slice(0, 120) } }
  return { ok: true, data: j, usage: r.usage, latencyMs: r.latencyMs }
}

/* ---------- 写回账本 ---------- */

/**
 * @param {object} o
 * @param {import('./store.mjs').ElysStore} o.store
 * @param {{complete:Function}} o.adapter
 * @param {string} [o.entityPrefix] 实体 id 前缀
 */
export async function consolidate({ store, adapter, entityPrefix = 'sx', maxEvents = 60 }) {
  // 守门员：巩固器永远不得写人写层（规则只由人/API 写）
  const write = (rec, opt) => store.append(assertNotHumanLayer(rec, 'consolidator'), opt)

  const all = store.readAll()
  const pending = pendingRecords(all)
  if (pending.length < 3) return { skipped: true, reason: 'too few pending records', pending: pending.length }

  const from = pending[0].seq
  const to = pending[pending.length - 1].seq

  const res = await summarizeWithAdapter(adapter, pending, { maxEvents })
  if (!res.ok) {
    write({ cls: 'ev', id: `ev-conso-fail-${to}`, kind: 'schema', src: CONSOLIDATOR_SRC, detail: res.error.slice(0, 120) }, { validate: true })
    return { ok: false, error: res.error }
  }

  const { summary, entities = [], conclusions = [], relations = [] } = res.data
  const written = []

  // 1) 实体落成 ent 记录（按名字找已有的，没有就建）
  const entId = new Map()
  for (const name of entities) {
    const exist = all.find((r) => r.cls === 'ent' && (r.name === name || Object.keys(r).some((k) => k.startsWith('alias.') && r[k] === name)))
    if (exist) { entId.set(name, exist.id); continue }
    const id = `${entityPrefix}${store.lastSeq + 1}`
    written.push(write({ cls: 'ent', id, kind: 'concept', name }, { validate: true }))
    entId.set(name, id)
  }

  // 2) 语义节点：结论合成一条 note，带 about（指向实体）与 from（回指来源）
  // 摘要 + 结论分行，读起来清楚；结论可单独复用
  const text = [summary, ...conclusions.map((c) => '· ' + c)].filter(Boolean).join('\n')
  const rec = {
    cls: 'note',
    id: `sem-${to}`,
    role: 'assistant',
    val: text.slice(0, 800),
  }
  // 回指来源：抽样最多 6 条，去重（v1 曾把首条重复计入）
  const seen = new Set()
  const picks = pending.filter((_, i) => i % Math.max(1, Math.floor(pending.length / 6)) === 0).slice(0, 6)
  let k = 1
  for (const s of [from, ...picks.map((p) => p.seq)]) {
    if (seen.has(s) || k > 6) continue
    seen.add(s); rec[`from.${k}`] = s; k++
  }
  Array.from(entId.entries()).slice(0, 4).forEach(([, id], i) => { rec[`about.${i + 1}`] = id })
  written.push(write(rec, { validate: true }))

  // 3) 关系边
  for (const rel of relations.slice(0, 6)) {
    const f = entId.get(rel.from), t = entId.get(rel.to)
    if (!f || !t) continue
    written.push(write({
      cls: 'rel', id: `rel-${store.lastSeq + 1}`, from: f, to: t,
      kind: ['uses', 'owns', 'partof', 'sameas'].includes(rel.kind) ? rel.kind : 'uses',
      weight: 0.6,
    }, { validate: true }))
  }

  // 4) 标记已巩固区间
  written.push(write({
    cls: 'ev', id: `ev-conso-${to}`, kind: 'limit', src: CONSOLIDATOR_SRC,
    detail: `from=${from} to=${to} n=${pending.length}`,
  }, { validate: true }))

  return {
    ok: true, from, to, pending: pending.length,
    entities: entId.size, relations: Math.min(relations.length, 6),
    usage: res.usage, latencyMs: res.latencyMs, records: written,
  }
}

/* ---------- 轮次触发 ---------- */

/**
 * 每 N 轮触发一次（由 loop 调用）
 * @returns {Promise<object|null>} 未触发时返回 null
 */
export async function maybeConsolidate({ store, adapter, every = 10 }) {
  // 守门员：巩固器永远不得写人写层（规则只由人/API 写）
  const write = (rec, opt) => store.append(assertNotHumanLayer(rec, 'consolidator'), opt)

  const all = store.readAll()
  const turns = all.filter((r) => r.cls === 'msg').length
  if (turns === 0 || turns % every !== 0) return null
  return consolidate({ store, adapter })
}
