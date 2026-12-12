// consolidate-cheap.mjs —— B5：低成本巩固（默认 deepseek-flash，无网时规则降级）
//
// 为什么单独一个模块：loop.mjs 已 566 行，新能力一律外置（PRINCIPLES）。
//
// 两条路径：
//   · 廉价模型（默认 deepseek-flash，可用 ELYS_CONSOLIDATE_MODEL 覆盖）
//   · 规则降级（无 adapter / 调用失败 / 显式 offline）——确定性，不花钱，可单测
//
// 纪律：
//   · 默认关闭（loop 的 consolidateEvery=0），不增加每轮成本
//   · 巩固器永远不得写人写层（rules / prof）
//   · 失败不中断主循环

import { OpenAICompatAdapter } from './adapter.mjs'
import { consolidate, pendingRecords, CONSOLIDATOR_SRC } from './consolidate.mjs'

export const DEFAULT_CHEAP_MODEL = process.env.ELYS_CONSOLIDATE_MODEL || 'deepseek-flash'

const short = (s, n = 120) => String(s || '').replace(/\s+/g, ' ').slice(0, n)

/**
 * 造一个"够便宜"的巩固 adapter。
 * @param {{model?:string, offline?:boolean}} [o]
 */
export function makeCheapConsolidator({ model = DEFAULT_CHEAP_MODEL, offline = false } = {}) {
  if (offline) return { name: 'rules', model: 'rules', offline: true, complete: async () => ({ text: '' }) }
  const a = new OpenAICompatAdapter({ model })
  return { name: 'cheap', model, offline: false, complete: (args) => a.complete(args) }
}

/* ---------- 规则降级：确定性抽取 ---------- */

/**
 * 从事件里按规则抽结论（不调模型），输出与模型版同构。
 * @returns {{summary:string, conclusions:string[], entities:{name:string,type:string}[], relations:any[]}}
 */
export function summarizeWithRules(events) {
  const evs = events || []
  const calls = evs.filter((r) => r.cls === 'call')
  const rets = evs.filter((r) => r.cls === 'ret')
  const notes = evs.filter((r) => r.cls === 'note' && r.role === 'assistant')
  const errs = rets.filter((r) => r.status !== 'ok')

  const conclusions = []
  for (const r of errs.slice(-6)) {
    const call = calls.find((c) => c.id === r.of)
    conclusions.push(`${call?.tool || '工具'} 失败：${short(r.val, 80)}`)
  }
  for (const n of notes.slice(-4)) {
    const v = short(n.val, 160)
    if (v.length >= 12) conclusions.push(v)
  }

  const entities = []
  const push = (name, type) => {
    if (name && !entities.some((x) => x.name === name)) entities.push({ name, type })
  }
  for (const c of calls) {
    push(String(c.tool || ''), 'tool')
    const url = String(c['arg.url'] || '')
    if (url) { try { push(new URL(url).hostname, 'site') } catch { /* 非法 URL 忽略 */ } }
  }

  const summary = [
    `${evs.length} 条事件`,
    `${calls.length} 次工具调用`,
    errs.length ? `${errs.length} 次失败（${errs.slice(-3).map((r) => short(r.val, 24)).join('；')}）` : '全部成功',
    notes.length ? `${notes.length} 条助手结论` : '',
  ].filter(Boolean).join('，')

  return { summary, conclusions: conclusions.slice(0, 8), entities: entities.slice(0, 6), relations: [] }
}

/* ---------- 写回（只写语义层） ---------- */

function assertSemanticOnly(rec) {
  if (rec.cls === 'rule' || rec.cls === 'prof') throw new Error('巩固器不得写人写层: ' + rec.cls)
  return rec
}

/**
 * 用 summarizeWithRules 跑一次巩固（离线可测）。
 */
export function consolidateWithRules({ store }) {
  const t0 = Date.now()
  const pending = pendingRecords(store.readAll())
  if (!pending.length) return { ok: true, skipped: true, engine: 'rules', ms: Date.now() - t0 }

  const from = pending[0].seq
  const to = pending[pending.length - 1].seq
  const data = summarizeWithRules(pending)
  const written = []

  for (const e of data.entities.slice(0, 6)) {
    written.push(store.append(assertSemanticOnly({ cls: 'ent', id: `sx-${store.lastSeq + 1}`, kind: 'concept', name: short(e.name, 40) }), { validate: true }))
  }

  written.push(store.append(assertSemanticOnly({
    cls: 'note', id: `sem-${store.lastSeq + 1}`, role: 'assistant', 'from.1': from, val: short(data.summary, 400),
  }), { validate: true }))

  for (const c of data.conclusions.slice(0, 4)) {
    written.push(store.append(assertSemanticOnly({
      cls: 'note', id: `sem-${store.lastSeq + 1}`, role: 'assistant', 'from.1': from, val: short(c, 200),
    }), { validate: true }))
  }

  written.push(store.append(assertSemanticOnly({
    cls: 'ev', id: `ev-conso-${to}`, kind: 'limit', src: CONSOLIDATOR_SRC,
    detail: `engine=rules from=${from} to=${to} n=${pending.length}`,
  }), { validate: true }))

  return {
    ok: true, engine: 'rules', from, to, pending: pending.length,
    entities: data.entities.length, conclusions: data.conclusions.length,
    records: written.length, ms: Date.now() - t0,
  }
}

/* ---------- 统一入口 ---------- */

/**
 * 跑一次巩固：优先廉价模型，失败退规则；都失败也不抛（主循环不受影响）。
 * @param {object} o
 * @param {import('./store.mjs').ElysStore} o.store
 * @param {object} [o.consolidator] makeCheapConsolidator 的产物
 * @param {boolean} [o.offline]
 */
export async function consolidateCheap({ store, consolidator, offline = false, maxEvents = 60 } = {}) {
  const t0 = Date.now()
  const c = consolidator || (offline ? makeCheapConsolidator({ offline: true }) : makeCheapConsolidator())

  if (c.offline) return consolidateWithRules({ store })

  try {
    const r = await consolidate({ store, adapter: c, maxEvents })
    return { ...r, engine: 'cheap', model: c.model, ms: Date.now() - t0 }
  } catch (e) {
    const r = consolidateWithRules({ store })
    return { ...r, engine: 'rules-fallback', fallbackReason: short(e.message || e, 120) }
  }
}

export default { makeCheapConsolidator, summarizeWithRules, consolidateWithRules, consolidateCheap, DEFAULT_CHEAP_MODEL }
