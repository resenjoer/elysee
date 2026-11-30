// expand.mjs —— 查询扩展 + RRF 融合（B1）
//
// 问题：词法召回漏"同义改写"（"全球新闻" vs "god-eye"）。
// 做法：让模型把查询改写成 3–5 个检索词，多路召回，按名次融合。
//
// 为什么用 RRF 而不是分数加权：
//   不同路的分数不可比（实体线是 3，文本线是 1），**名次可比**。
//   score(d) = Σ_i 1 / (k + rank_i(d))，k=10 适合小列表。
//
// 成本控制：扩展词由**便宜模型**生成（默认 flash），一次查询一次调用；
//          没有 adapter 时退化为"只用原查询"，不报错。

import { recall } from './recall.mjs'

const MAX_TERMS = 5
const MAX_TERM_LEN = 16

const PROMPT = `把下面的检索查询改写成 4 个不同的检索词，用于在记忆库里找同一件事。
要求：
- 中文，每个不超过 12 个字
- 用同义词、别称、上位词或关键实体名，不要重复原句
- 每行一个，不要编号，不要解释
- 只输出词，不要句子

查询：`

/**
 * @param {string} query
 * @param {object} o
 * @param {{complete:Function}} [o.adapter] 不给则返回空数组（退化为原查询）
 * @returns {Promise<string[]>}
 */
export async function expandQuery(query, { adapter } = {}) {
  if (!adapter) return []
  try {
    const r = await adapter.complete({
      messages: [
        { role: 'system', content: '你是检索词扩展器，只输出词，不输出解释。' },
        { role: 'user', content: PROMPT + query },
      ],
      maxTokens: 400,   // 推理模型会先花 reasoning tokens，给小了正文就是空
    })
    const raw = String(r.text || '').split('\n')
    const terms = []
    for (let line of raw) {
      line = line.replace(/^[\s\-*\d.、)]+/, '').trim()
      if (!line) continue
      if (line.length > MAX_TERM_LEN) line = line.slice(0, MAX_TERM_LEN)
      if (line === query) continue
      if (!terms.includes(line)) terms.push(line)
      if (terms.length >= MAX_TERMS) break
    }
    return terms
  } catch {
    return []
  }
}

/** 兜底：从查询里切 2–4 字关键词（模型没给扩展词时用） */
export function fallbackTerms(query) {
  const STOP = ['什么', '怎么', '为什么', '哪个', '哪些', '这个', '那个', '是不是', '不是', '可以', '需要', '现在', '还是', '多少', '时候', '地方', '如何', '哪里']
  let s = String(query)
  for (const w of STOP) s = s.split(w).join('|')
  const seg = s.replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, '|').split('|')
    .map((x) => (x.length > 8 ? x.slice(0, 8) : x))
    .filter((x) => x.length >= 2)
  const out = []
  for (const t of seg) if (!out.includes(t)) out.push(t)
  return out.slice(0, MAX_TERMS)
}

/**
 * 倒数排名融合。
 * @param {Array<Array<object>>} lists 每路的结果（已按相关度排序）
 * @param {object} [o]
 * @param {number} [o.k] 平滑常数（默认 10）
 * @param {number} [o.maxItems]
 * @returns {object[]} 融合后的条目（带 rrf 分数与命中路数）
 */
export function rrf(lists, { k = 10, maxItems = 10, weights = [] } = {}) {
  const acc = new Map()
  lists.forEach((list, li) => {
    list.forEach((item, rank) => {
      const key = item.id || item.seq
      if (key === undefined) return
      const cur = acc.get(key) || { item, score: 0, paths: 0, nonT: 0, why: new Set() }
      cur.score += (weights[li] ?? 1) / (k + rank + 1)
      cur.paths += 1
      if (item.why && item.why !== 'T') cur.nonT += 1
      if (item.why) cur.why.add(item.why)
      acc.set(key, cur)
    })
  })
  return [...acc.values()]
    .sort((a, b) => b.score - a.score || b.nonT - a.nonT || b.paths - a.paths)
    .slice(0, maxItems)
    .map((x) => ({ ...x.item, rrf: Number(x.score.toFixed(4)), paths: x.paths, why: [...x.why].join('+') || x.item.why }))
}

/**
 * 多路召回：原查询 + 每个联想词各跑一遍，RRF 融合。
 * @param {string} query
 * @param {object} o
 * @param {object} o.index buildIndex 的结果
 * @param {{complete:Function}} [o.adapter]
 * @param {string[]} [o.terms] 已有联想词（不传则现算）
 * @param {number} [o.budgetTokens]
 * @param {number} [o.maxItems]
 */
export async function recallExpanded(query, { index, adapter, terms, budgetTokens = 800, maxItems = 10 } = {}) {
  let used = Array.isArray(terms) && terms.length ? terms : await expandQuery(query, { adapter })
  if (!used.length) used = fallbackTerms(query)

  /** 只有时间线命中的清单没有信息量（纯"最近记忆"），不参与融合 */
  const informative = (list) => list.some((x) => x.why !== 'T')

  const lists = [recall(query, { index, budgetTokens, maxItems })].filter(informative)
  for (const t of used) {
    const r = recall(t, { index, budgetTokens, maxItems })
    if (r.length && informative(r)) lists.push(r)
  }

  if (lists.length === 0) return recall(query, { index, budgetTokens, maxItems })   // 全无命中 → 退回时间线
  if (lists.length === 1) return lists[0].slice(0, maxItems)
  // 原查询最可信（1.0），联想词降权（0.5），防止噪声稀释
  const weights = lists.map((_, i) => (i === 0 ? 1 : 0.5))
  return rrf(lists, { maxItems, weights })
}

export default { expandQuery, rrf, recallExpanded }
