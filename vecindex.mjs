// vecindex.mjs —— 向量索引（B2）
//
// 索引是**派生数据**：可从账本重建，不构成第二真源。
// 存储：<ledger>.vec.json（含 model / dim / items）
//
// 只索引"语义节点"（sem-*）——它们是巩固产物，本来就是压缩过的结论。

import fs from 'node:fs'
import path from 'node:path'
import { cosine } from './embed.mjs'

/**
 * @param {object[]} records 账本记录
 * @param {object} o
 * @param {{embed:Function, model:string}} o.embedder
 * @param {string} [o.file] 索引文件路径（默认账本同目录 .vec.json）
 * @param {string} [o.ledgerFile] 账本路径（用于命名）
 * @param {boolean} [o.reuse] 已有索引且 model 一致则复用
 */
export async function buildVecIndex(records, { embedder, file, ledgerFile, reuse = true } = {}) {
  const filePath = file || (ledgerFile ? ledgerFile.replace(/\.elys$/, '') + '.vec.json' : null)

  const sems = records.filter((r) => r.cls === 'note' && String(r.id || '').startsWith('sem-'))
  const ids = sems.map((r) => r.id)
  const texts = sems.map((r) => String(r.val || ''))

  if (reuse && filePath && fs.existsSync(filePath)) {
    try {
      const old = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      if (old.model === embedder.model && old.items.length === ids.length &&
          old.items.every((it, i) => it.id === ids[i])) {
        return { items: old.items, dim: old.dim, model: old.model, file: filePath, reused: true }
      }
    } catch { /* 索引坏了就重建 */ }
  }

  const vecs = texts.length ? await embedder.embed(texts) : []
  const items = ids.map((id, i) => ({ id, seq: sems[i].seq, vec: vecs[i] }))

  const out = { model: embedder.model, dim: items[0]?.vec?.length || 0, items }
  if (filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(out))
  }
  return { ...out, file: filePath, reused: false }
}

/**
 * 向量检索：返回 [{id, seq, score}]
 */
export function searchVec(vecIndex, queryVec, { k = 5 } = {}) {
  const scored = vecIndex.items.map((it) => ({ id: it.id, seq: it.seq, score: cosine(queryVec, it.vec) }))
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, k)
}

export default { buildVecIndex, searchVec }
