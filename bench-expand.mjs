// bench-expand.mjs —— B1：检索扩展（同义改写查询）的基线与效果
//
// 方法：
//   1. 造 10 条语义节点，每条用"专有词"描述
//   2. 造 8 条查询，全部用"改写说法"（几乎不与节点共享 2 字以上片段）
//   3. 三种模式对比：
//        lexical   —— 现状（纯词面 + 实体 + 时间）
//        expanded  —— 查询扩展后多路召回，RRF 融合
//        （可选）oracle —— 直接拿目标节点当查询（上限参考）
//
// 判据：目标节点是否出现在返回的前 k 条里（k=3）

import { buildIndex, recall } from './recall.mjs'
import { ElysStore } from './store.mjs'
import { expandQuery, recallExpanded, rrf } from './expand.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elysee-expand-'))
const st = ElysStore.create(path.join(DIR, 'x.elys'))

/* ---------- 语料：10 条语义节点 ---------- */
const NODES = [
  ['n1', 'god-eye 服务监听 4173 端口，访问本地必须设 NO_PROXY', 'god-eye'],
  ['n2', 'USGS 地震数据源在当前网络下超时 28 秒', 'USGS'],
  ['n3', 'DeepSeek 接口返回 401，说明网络通但缺少 API key', 'DeepSeek'],
  ['n4', '账本只追加不修改，改结论要写新记录并指回旧的', '账本'],
  ['n5', '视窗按 token 预算裁剪，每轮成本恒定不随会话增长', '视窗'],
  ['n6', '巩固器每十轮把情景压成语义节点，空闲时也可手动跑', '巩固'],
  ['n7', '沙箱工作区模式禁止写工作区外的路径', '沙箱'],
  ['n8', '工件归档用 gzip 打包，先校验 sha256 再移除原件', '归档'],
  ['n9', '子代理有独立账本，深度上限一层，防递归', '子代理'],
  ['n10', '二进制镜像是文本体积的百分之七十四，带 CRC 校验', '二进制'],
]
for (const [id, text, name] of NODES) {
  st.append({ cls: 'ent', id: 'e' + id, kind: 'concept', name })
  st.append({ cls: 'note', id: 'sem-' + id, role: 'assistant', 'about.1': 'e' + id, 'from.1': 1, val: text })
}

/* ---------- 查询：全部是改写说法 ---------- */
const QUERIES = [
  ['q1', '那个看全球新闻的服务用哪个数字端口？', 'sem-n1'],
  ['q2', '美国地质调查局的数据拉不动，报什么错？', 'sem-n2'],
  ['q3', '大模型接口提示未授权是什么原因？', 'sem-n3'],
  ['q4', '为什么历史记录不能就地改，只能往后写？', 'sem-n4'],
  ['q5', '上下文怎么控制花费不随对话变长？', 'sem-n5'],
  ['q6', '记忆什么时候从流水账压成结论？', 'sem-n6'],
  ['q7', '怎么限制命令别乱写磁盘上的其它地方？', 'sem-n7'],
  ['q8', '打包压缩前怎么确认没弄坏原件？', 'sem-n8'],
]

const index = buildIndex(st.readAll(), { file: path.join(DIR, 'x.elys') })
const adapter = new OpenAICompatAdapter({ model: process.env.ELYS_MODEL || 'deepseek-flash' })

const K = 3

function hit(items, want) {
  return items.slice(0, K).some((x) => x.id === want)
}

console.log('=== 基线（词面匹配）===\n')
let baseHits = 0
for (const [id, q, want] of QUERIES) {
  const items = recall(q, { index, budgetTokens: 800 })
  const h = hit(items, want)
  if (h) baseHits++
  console.log(`  ${h ? '✅' : '❌'} ${id}  ${q}`)
  console.log(`       返回: ${items.slice(0, K).map((x) => x.id).join(', ') || '(空)'}   期望 ${want}`)
}
console.log(`\n基线命中：${baseHits}/${QUERIES.length}`)

console.log('\n=== 扩展后（联想词 + RRF）===\n')
let expHits = 0
for (const [id, q, want] of QUERIES) {
  const terms = await expandQuery(q, { adapter })
  const items = await recallExpanded(q, { index, adapter, terms, budgetTokens: 800 })
  const h = hit(items, want)
  if (h) expHits++
  console.log(`  ${h ? '✅' : '❌'} ${id}  ${q}`)
  console.log(`       联想: ${terms.join(' / ')}`)
  console.log(`       返回: ${items.slice(0, K).map((x) => x.id).join(', ') || '(空)'}   期望 ${want}`)
}
console.log(`\n扩展命中：${expHits}/${QUERIES.length}`)

console.log('\n=== 汇总 ===')
console.log(`  基线 ${baseHits}/${QUERIES.length}  →  扩展 ${expHits}/${QUERIES.length}`)
st.close()
fs.rmSync(DIR, { recursive: true, force: true })
