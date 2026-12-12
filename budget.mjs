// budget.mjs —— B4：自适应预算（p75 标定表）
//
// 问题：所有任务都用同一套预算（32000 tokens / 8 步）。
//       简单问答用不上，复杂任务又可能不够。
//
// 做法：
//   1. 按任务文本分档（qa / single_read / multi_step）
//   2. 用历史 turn-end ev 标定每档的 p75（token 与步数）
//   3. 给出推荐预算；样本不足或超预算时**安全升档一次**（防截断掉分）
//
// 全部是纯函数，不碰 loop.mjs。

/** 档位从紧到松 */
export const TIERS = ['qa', 'single_read', 'multi_step']

/** 默认表（没有标定数据时用） */
export const DEFAULT_TABLE = {
  qa:          { tokens: 8000,  steps: 3 },
  single_read: { tokens: 16000, steps: 5 },
  multi_step:  { tokens: 32000, steps: 8 },
}

const MULTI_HINTS = /(分别|逐个|每个|三个|多个|比较|对比|统计|汇总|全部|所有|先.{0,6}再)/
const READ_HINTS = /(读|打开|查看|列出|文件|目录|cat|grep|检查|看看)/
const QA_HINTS = /^(什么是|为什么|多少|几[+加减乘除]|等于|解释|说说)/

/**
 * 按任务文本判档。
 * @param {string} task
 * @returns {'qa'|'single_read'|'multi_step'}
 */
export function classifyTask(task) {
  const s = String(task || '')
  if (MULTI_HINTS.test(s)) return 'multi_step'
  if (READ_HINTS.test(s)) return 'single_read'
  if (QA_HINTS.test(s)) return 'qa'
  // 默认按"简单问答"起步，不够再升档
  return 'qa'
}

/**
 * 计算分位数（线性插值，0<=p<=1）。
 * @param {number[]} values
 * @param {number} p
 */
export function percentile(values, p) {
  const a = (values || []).filter((x) => Number.isFinite(x)).sort((x, y) => x - y)
  if (!a.length) return 0
  if (a.length === 1) return a[0]
  const idx = (a.length - 1) * Math.min(Math.max(p, 0), 1)
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  return lo === hi ? a[lo] : a[lo] + (a[hi] - a[lo]) * (idx - lo)
}

/**
 * 从样本标定 p75 表。
 * @param {{tier:string, prompt:number, steps:number}[]} samples
 * @param {{p?:number, minSamples?:number, floor?:object}} [o]
 * @returns {{table:object, coverage:object}}
 */
export function calibrate(samples, { p = 0.75, minSamples = 3, floor = DEFAULT_TABLE } = {}) {
  const table = {}
  const coverage = {}
  for (const tier of TIERS) {
    const rows = (samples || []).filter((s) => s.tier === tier)
    coverage[tier] = rows.length
    if (rows.length < minSamples) {
      table[tier] = { ...(floor[tier] || DEFAULT_TABLE[tier]), source: 'default' }
      continue
    }
    table[tier] = {
      // p75 上取整到 1000，并留 20% 余量，避免"刚好卡在线上"
      tokens: Math.ceil((percentile(rows.map((r) => r.prompt), p) * 1.2) / 1000) * 1000,
      steps: Math.max(2, Math.ceil(percentile(rows.map((r) => r.steps), p))),
      source: `p${Math.round(p * 100)}/n=${rows.length}`,
    }
  }
  return { table, coverage }
}

/**
 * 推荐预算；`escalate` 时升一档（只升一次，防无限膨胀）。
 * @param {string} tier
 * @param {object} table
 * @param {{escalate?:boolean}} [o]
 */
export function recommend(tier, table = DEFAULT_TABLE, { escalate = false } = {}) {
  const i = Math.max(0, TIERS.indexOf(tier))
  const idx = escalate ? Math.min(TIERS.length - 1, i + 1) : i
  const t = TIERS[idx]
  const row = table[t] || DEFAULT_TABLE[t]
  return {
    tier: t,
    escalated: idx !== i,
    tokens: Math.max(4000, Math.round(row.tokens || DEFAULT_TABLE[t].tokens)),
    maxSteps: Math.max(2, Math.round(row.steps || DEFAULT_TABLE[t].steps)),
  }
}

/**
 * 解析账本里的 turn-end ev（与 stats.mjs 同口径），产出标定样本。
 * @param {object[]} records
 * @param {(rec:object)=>string} [tierOf] 如何判定某轮的档位（默认看首个用户 note）
 */
export function samplesFromLedger(records, tierOf) {
  const out = []
  const byTurn = new Map()
  for (const r of records) {
    if (r.cls === 'note' && r.role === 'user' && r.in) byTurn.set(String(r.in), String(r.val || ''))
  }
  for (const r of records) {
    if (!(r.cls === 'ev' && String(r.id || '').startsWith('turn-end-'))) continue
    const d = String(r.detail || '')
    const g = (k) => Number((d.match(new RegExp(k + '=(\\d+)')) || [])[1] || 0)
    const turnId = String(r.id).replace('turn-end-', '')
    const task = byTurn.get(turnId) || ''
    out.push({
      tier: tierOf ? tierOf(r, task) : classifyTask(task),
      prompt: g('prompt'),
      steps: g('steps'),
      completion: g('completion'),
    })
  }
  return out
}

export default { TIERS, DEFAULT_TABLE, classifyTask, percentile, calibrate, recommend, samplesFromLedger }
