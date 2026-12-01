// bench-memory.mjs —— 用真实导入的记忆库验证两件事
//   A. 近重复检测（向量最实际的用途）
//   B. 改写查询：词法 vs 混合
import fs from 'node:fs'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { buildIndex, recall } from './recall.mjs'
import { makeEmbedder, cosine } from './embed.mjs'
import { buildVecIndex } from './vecindex.mjs'
import { recallHybrid } from './hybrid.mjs'

const file = process.argv[2] || 'D:/ai content/ds/_out/memory-ledger/memory.elys'
const st = ElysStore.open(file)
const recs = st.readAll()
const sems = recs.filter((r) => r.cls === 'note' && String(r.id || '').startsWith('sem-'))

const embedder = makeEmbedder({ cacheFile: path.join(path.dirname(file), 'embed-cache.json') })
const vi = await buildVecIndex(recs, { embedder, ledgerFile: file })
console.log(`语义节点 ${sems.length} 条，向量 ${vi.dim} 维\n`)

/* A. 近重复 */
console.log('=== A. 最近的节点对（>0.85 视为可疑重复）===')
const pairs = []
for (let i = 0; i < vi.items.length; i++) {
  for (let j = i + 1; j < vi.items.length; j++) {
    pairs.push({ a: vi.items[i].id, b: vi.items[j].id, s: cosine(vi.items[i].vec, vi.items[j].vec) })
  }
}
pairs.sort((x, y) => y.s - x.s)
for (const p of pairs.slice(0, 5)) console.log(`  ${p.s.toFixed(3)}  ${p.a}  ↔  ${p.b}`)
const suspicious = pairs.filter((p) => p.s > 0.85).length
console.log(`  可疑重复对：${suspicious}`)

/* B. 改写查询 */
const index = buildIndex(recs, { file })
const QS = [
  ['exo 那个窗口现在做到哪一步了？', 'sem-mem-exo'],
  ['聊天窗口上次说眼睛的事有结果了吗？', 'sem-mem-chat'],
  ['工程那边还在忙什么？', 'sem-mem-eng'],
  ['家政这边有什么没做完的？', 'sem-mem-hyg'],
]
console.log('\n=== B. 改写查询（前 3 命中即算对）===')
let lex = 0, hyb = 0
for (const [q, want] of QS) {
  const a = recall(q, { index, budgetTokens: 800 })
  const b = await recallHybrid(q, { index, vecIndex: vi, embedder, k: 5, maxItems: 8 })
  const la = a.slice(0, 3).some((x) => x.id === want)
  const hb = b.slice(0, 3).some((x) => x.id === want)
  if (la) lex++
  if (hb) hyb++
  console.log(`  ${la ? '✅' : '❌'} 词法 ${a.slice(0, 3).map((x) => x.id).join(',')}`)
  console.log(`  ${hb ? '✅' : '❌'} 混合 ${b.slice(0, 3).map((x) => x.id).join(',')}   期望 ${want}`)
}
console.log(`\n  词法 ${lex}/${QS.length}   混合 ${hyb}/${QS.length}`)
st.close()
