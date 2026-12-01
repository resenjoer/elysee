// hybrid.mjs —— 词法 + 向量混合召回（B2）
//
// 用 RRF 融合两路：词法（精确、可解释）+ 向量（能认出"换个说法"）。
// 权重：词法 1.0，向量 0.8（向量能带来新召回，但也更容易泛化过头）

import { recall } from './recall.mjs'
import { searchVec } from './vecindex.mjs'
import { rrf } from './expand.mjs'

/**
 * @param {string} query
 * @param {object} o
 * @param {object} o.index buildIndex 的产物
 * @param {object} o.vecIndex buildVecIndex 的产物
 * @param {{embed:Function}} o.embedder
 * @param {number} [o.k] 向量取前 k
 * @param {number} [o.maxItems]
 */
export async function recallHybrid(query, { index, vecIndex, embedder, k = 5, maxItems = 8, budgetTokens = 800 } = {}) {
  const lexical = recall(query, { index, budgetTokens, maxItems })

  let vecHits = []
  if (vecIndex?.items?.length && embedder) {
    try {
      const [qv] = await embedder.embed([query])
      vecHits = searchVec(vecIndex, qv, { k }).map((x) => ({
        id: x.id, seq: x.seq, why: 'V', score: x.score,
        preview: (index?.sems?.find((s) => s.id === x.id)?.text || '').split('\n')[0].slice(0, 80),
      }))
    } catch { vecHits = [] }
  }

  const lists = [lexical, vecHits].filter((l) => l && l.length)
  if (!lists.length) return []
  if (lists.length === 1) return lists[0].slice(0, maxItems)
  return rrf(lists, { maxItems, weights: [1, 0.8] })
}

export default { recallHybrid }
