// bench-vector.mjs —— B2：向量召回 vs 词法
//
// 用"零共享词"的查询（目标节点里的字一个都不出现在查询里）来测语义能力。
// 这类查询词法必挂，向量才有机会。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { buildIndex, recall } from './recall.mjs'
import { makeEmbedder } from './embed.mjs'
import { buildVecIndex } from './vecindex.mjs'
import { recallHybrid } from './hybrid.mjs'

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elysee-vec-'))
const st = ElysStore.create(path.join(DIR, 'v.elys'))

/* 10 条语义节点（用词刻意与查询不重叠） */
const NODES = [
  ['n1', 'god-eye 服务监听 4173 端口，访问本地必须设 NO_PROXY'],
  ['n2', 'USGS 地震数据源在当前网络下超时 28 秒'],
  ['n3', 'DeepSeek 接口返回 401，说明网络通但缺少密钥'],
  ['n4', '账本只追加不修改，改结论要写新记录并指回旧的'],
  ['n5', '视窗按预算裁剪，每轮开销恒定不随会话增长'],
  ['n6', '巩固器周期性把流水账压成语义节点'],
  ['n7', '沙箱工作区模式禁止写工作区外的路径'],
  ['n8', '工件归档用压缩打包，先校验摘要再移除原件'],
  ['n9', '子代理有独立账本，深度上限一层，防递归'],
  ['n10', '二进制镜像是文本体积的七成四，带校验码'],
]
for (const [id, text] of NODES) {
  st.append({ cls: 'note', id: 'sem-' + id, role: 'assistant', 'from.1': 1, val: text })
}

/* 零共享词查询：换概念、不换意思 */
const QUERIES = [
  ['v1', '那个看全世界新闻的工具开的哪个门牌号？', 'sem-n1'],
  ['v2', '美国那边测地动的那套东西拉不动，卡多久？', 'sem-n2'],
  ['v3', '大模型厂家的接口说没授权，啥毛病？', 'sem-n3'],
  ['v4', '为啥历史不许就地改写，只能往后添？', 'sem-n4'],
  ['v5', '聊天越久花的钱怎么不跟着涨？', 'sem-n5'],
  ['v6', '什么时候把零碎过程归纳成一句结论？', 'sem-n6'],
  ['v7', '怎么防止命令乱动别的磁盘位置？', 'sem-n7'],
  ['v8', '打包前怎么确认原始文件没坏？', 'sem-n8'],
]

const file = path.join(DIR, 'v.elys')
const index = buildIndex(st.readAll(), { file })
const embedder = makeEmbedder({ cacheFile: path.join(DIR, 'cache.json') })
const vecIndex = await buildVecIndex(st.readAll(), { embedder, ledgerFile: file })

const K = 3
const hit = (items, want) => items.slice(0, K).some((x) => x.id === want)

let lexHits = 0, vecHits = 0
console.log('=== 词法 vs 向量（零共享词查询）===\n')
for (const [id, q, want] of QUERIES) {
  const lex = recall(q, { index, budgetTokens: 800 })
  const hyb = await recallHybrid(q, { index, vecIndex, embedder, k: 5, maxItems: 8 })
  const l = hit(lex, want), h = hit(hyb, want)
  if (l) lexHits++
  if (h) vecHits++
  console.log(`  ${id}  ${q}`)
  console.log(`      期望 ${want}   词法 ${l ? '✅' : '❌'} ${lex.slice(0, K).map((x) => x.id).join(',')}   混合 ${h ? '✅' : '❌'} ${hyb.slice(0, K).map((x) => x.id).join(',')}`)
}

console.log(`\n=== 汇总 ===`)
console.log(`  词法 ${lexHits}/${QUERIES.length}   混合 ${vecHits}/${QUERIES.length}`)
console.log(`  索引文件: ${vecIndex.file}  (${vecIndex.items.length} 条, ${vecIndex.dim} 维)`)
st.close()
