// test-recall.mjs —— 语义召回：四条线、防环、预算、路径
import { ElysStore } from './store.mjs'
import { buildIndex, recall, renderRecallBlock, expand, sourceTierWeight } from './recall.mjs'

import fs from 'node:fs'
const DIR = 'D:/ai content/ds/_out/elys-recall'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

/* ---------- 造账本 ---------- */
const st = ElysStore.create(DIR + '/r.elys')
st.append({ cls: 'msg', id: 't1', role: 'user' })
st.append({ cls: 'ent', id: 'x1', kind: 'tool', name: 'god-eye', 'alias.1': '全球新闻' })
st.append({ cls: 'ent', id: 'x2', kind: 'tool', name: 'net_probe' })
st.append({ cls: 'ent', id: 'x3', kind: 'concept', name: 'NO_PROXY' })
st.append({ cls: 'ent', id: 'x4', kind: 'concept', name: 'USGS' })
// 语义节点
st.append({ cls: 'note', id: 'sem-5', role: 'assistant', 'about.1': 'x1', 'about.2': 'x3', 'from.1': 1,
  val: 'god-eye 走本地 4173，必须设 NO_PROXY，否则代理截走 localhost' })
st.append({ cls: 'note', id: 'sem-6', role: 'assistant', 'about.1': 'x2', 'from.1': 1,
  val: '401 表示网络可达但缺少 API key' })
st.append({ cls: 'note', id: 'sem-7', role: 'assistant', 'about.1': 'x4', 'from.1': 1,
  val: 'USGS 地震数据源当前网络下超时 28' })
// 关系：god-eye -uses-> net_probe，net_probe -uses-> USGS（形成链）
st.append({ cls: 'rel', id: 'r1', from: 'x1', to: 'x2', kind: 'uses', weight: 0.8 })
st.append({ cls: 'rel', id: 'r2', from: 'x2', to: 'x4', kind: 'uses', weight: 0.5 })
// 成环：x4 -sameas-> x1
st.append({ cls: 'rel', id: 'r3', from: 'x4', to: 'x1', kind: 'sameas', weight: 0.3 })
const records = st.readAll()
const FILE = DIR + '/r.elys'
const index = buildIndex(records, { file: FILE })

console.log('\n[1] 实体线（E）：查询里出现别名\n')
{
  const r = recall('god-eye 那边网络出口怎么样', { index })
  ok('命中 sem-5', r.some((x) => x.id === 'sem-5'), JSON.stringify(r.map((x) => x.id)))
  ok('来源标记为 E', r.find((x) => x.id === 'sem-5').why === 'E')
  ok('别名也能命中', recall('全球新闻 能用吗', { index }).some((x) => x.id === 'sem-5'))
}

console.log('\n[2] 关系线（R）：一跳扩展\n')
{
  // 查询只提 god-eye，但 net_probe / USGS 通过 rel 连过去
  const r = recall('god-eye 怎么样', { index, maxItems: 10 })
  const ids = r.map((x) => x.id)
  ok('经关系捞到 net_probe 的结论', ids.includes('sem-6'), JSON.stringify(ids))
  ok('关系来源标记 R', r.find((x) => x.id === 'sem-6')?.why === 'R')
}

console.log('\n[3] 时间线（T）与文本线（X）\n')
{
  const r = recall('随便聊聊', { index })   // 无实体命中
  ok('无实体时给近期语义节点', r.length > 0 && r.every((x) => x.why === 'T' || x.why === 'X'), JSON.stringify(r.map((x) => [x.id, x.why])))
  const r2 = recall('超时怎么办', { index })
  ok('文本线命中 USGS 那条', r2.some((x) => x.id === 'sem-7'), JSON.stringify(r2.map((x) => [x.id, x.why])))
}

console.log('\n[4] 防环：关系图成环不死循环\n')
{
  // x1→x2→x4→x1 是环；BFS 必须终止且不重复
  const t0 = Date.now()
  const r = recall('god-eye', { index, maxItems: 20 })
  const ms = Date.now() - t0
  const seqs = r.map((x) => x.id)
  ok('未死循环', ms < 500, ms + 'ms')
  ok('无重复 id', new Set(seqs).size === seqs.length, JSON.stringify(seqs))
}

console.log('\n[5] 路径写进摘要\n')
{
  const r = recall('god-eye', { index })
  const item = r[0]
  ok('指针带 path', typeof item.path === 'string' && item.path.includes('r.elys#'), item.path)
  const block = renderRecallBlock(r)
  ok('渲染块含路径', block.includes('r.elys#'), block.slice(0, 120))
  ok('渲染块含 id', block.includes('sem-'))
}

console.log('\n[6] 预算裁剪\n')
{
  const small = recall('god-eye', { index, budgetTokens: 30, maxItems: 10 })
  const large = recall('god-eye', { index, budgetTokens: 800, maxItems: 10 })
  ok('小预算条数更少', small.length <= large.length, `${small.length} vs ${large.length}`)
  ok('小预算至少给 1 条', small.length >= 1, String(small.length))
}

console.log('\n[7] 无命中\n')
{
  const r = recall('完全不相干的词xyzzy', { index })
  const block = renderRecallBlock(r)
  ok('渲染出"无相关记忆"', block.includes('无相关记忆') || r.every((x) => x.why !== 'E'), block.slice(0, 60))
}

console.log('\n[8] 第二段展开（不递归）\n')
{
  const r = recall('god-eye', { index })
  const ex = expand(r[0], { records, file: FILE })
  ok('展开成功', ex.ok === true, JSON.stringify(ex).slice(0, 80))
  ok('含依据', String(ex.text).includes('依据'), String(ex.text).slice(0, 80))
  ok('展开带路径', String(ex.path).includes('#'), ex.path)
}

console.log('\n[9] 排序：E 优先于 X\n')
{
  const r = recall('god-eye 超时', { index, maxItems: 10 })
  const firstE = r.findIndex((x) => x.why === 'E')
  const firstX = r.findIndex((x) => x.why === 'X')
  ok('E 排在 X 前', firstE === -1 || firstX === -1 || firstE < firstX, JSON.stringify(r.map((x) => [x.id, x.why, x.score])))
}

console.log('\n[10] 用户句/AI句分层与权重：用户提问碎片 > 手写摘要 > AI 巩固 > DSH 机械概览\n')
{
  ok('分层权重顺序正确',
    sourceTierWeight('sem-u1', 'user') > sourceTierWeight('sem-dsh-abc-t1', 'user') &&
    sourceTierWeight('sem-dsh-abc-t1', 'user') > sourceTierWeight('sem-mem-w', 'assistant') &&
    sourceTierWeight('sem-mem-w', 'assistant') > sourceTierWeight('sem-99', 'assistant') &&
    sourceTierWeight('sem-99', 'assistant') > sourceTierWeight('sem-dsh-abc', 'assistant'))

  const st2 = ElysStore.create(DIR + '/tier.elys')
  st2.append({ cls: 'msg', id: 't1', role: 'user' })
  // 故意把原始提问碎片放最早（seq 最低），手写摘要放最晚（seq 最高），验证权重确实胜过单纯 recency
  st2.append({ cls: 'note', id: 'sem-dsh-abc-t1', role: 'user', 'from.1': 1, val: '记忆权重分层原始提问碎片' })
  st2.append({ cls: 'note', id: 'sem-dsh-abc', role: 'assistant', 'from.1': 1, val: '记忆权重分层会话摘要' })
  st2.append({ cls: 'note', id: 'sem-99', role: 'assistant', 'from.1': 1, val: '记忆权重分层巩固结论' })
  st2.append({ cls: 'note', id: 'sem-mem-w', role: 'assistant', 'from.1': 1, val: '记忆权重分层设计要点总结' })
  const idx2 = buildIndex(st2.readAll(), { file: DIR + '/tier.elys' })
  const allHits = recall('记忆权重分层', { index: idx2, maxItems: 10 })
  const ranked = allHits.map((x) => x.id)
  const expected = ['sem-dsh-abc-t1', 'sem-mem-w', 'sem-99', 'sem-dsh-abc']
  ok('原始提问碎片排在手写摘要前面', JSON.stringify(ranked) === JSON.stringify(expected), JSON.stringify(ranked))

  const userOnly = recall('记忆权重分层', { index: idx2, maxItems: 10, layer: 'user' })
  const aiOnly = recall('记忆权重分层', { index: idx2, maxItems: 10, layer: 'ai' })
  ok('layer=user 只返回用户句', userOnly.length === 1 && userOnly[0].id === 'sem-dsh-abc-t1', JSON.stringify(userOnly.map((x) => x.id)))
  ok('layer=ai 只返回 AI 句', aiOnly.length === 3 && aiOnly.every((x) => x.layer === 'ai'), JSON.stringify(aiOnly.map((x) => x.id)))

  const rendered = renderRecallBlock(allHits)
  ok('渲染块包含用户原话与 AI 摘要/结论双分层', rendered.includes('【用户原话】') && rendered.includes('【AI 摘要/结论】'), rendered)
  st2.close()
}

console.log('\n[11] 中文滑窗去重叠、虚词过滤与 IDF 区分度\n')
{
  const st3 = ElysStore.create(DIR + '/overlap.elys')
  st3.append({ cls: 'msg', id: 't1', role: 'user' })
  // 旧记录多词命中 vs 新记录单次命中，检验去重叠 + IDF 胜过单纯 recency
  st3.append({ cls: 'note', id: 'sem-u-old', role: 'user', 'from.1': 1, val: '建立ppt处理的流水线，放在文本文件夹里' })
  st3.append({ cls: 'note', id: 'sem-u-new', role: 'user', 'from.1': 1, val: '查找密教信使的文件夹' })
  st3.append({ cls: 'note', id: 'sem-u-today', role: 'user', 'from.1': 1, val: '今天测试通过' })
  st3.append({ cls: 'note', id: 'sem-u-prob-a', role: 'user', 'from.1': 1, val: '寻找办法解决落地难的问题' })
  st3.append({ cls: 'note', id: 'sem-u-prob-b', role: 'user', 'from.1': 1, val: '不是预置的问题' })
  const idx3 = buildIndex(st3.readAll(), { file: DIR + '/overlap.elys' })

  const r1 = recall('PPT流水线 文本文件夹', { index: idx3, maxItems: 10 })
  const oldHit = r1.find((x) => x.id === 'sem-u-old')
  const newHit = r1.find((x) => x.id === 'sem-u-new')
  ok('多关键词旧记录显著高于仅撞单文件夹的新记录', Boolean(oldHit && newHit) && oldHit.score > newHit.score, JSON.stringify(r1.map((x) => [x.id, x.score, x.why])))

  const r2 = recall('今天晚饭吃啥好呢xyz', { index: idx3, maxItems: 10 })
  const todayX = r2.find((x) => x.id === 'sem-u-today' && x.why === 'X')
  ok('高频虚词「今天」不触发文本命中', !todayX, JSON.stringify(r2.map((x) => [x.id, x.why])))

  const r3 = recall('怎么解决落地难的问题', { index: idx3, maxItems: 10 })
  const probA = r3.find((x) => x.id === 'sem-u-prob-a')
  const probBX = r3.find((x) => x.id === 'sem-u-prob-b' && x.why === 'X')
  ok('落地难主记录排第一且助词粘连记录不触发 X 命中', r3[0]?.id === 'sem-u-prob-a' && !probBX && Boolean(probA), JSON.stringify(r3.map((x) => [x.id, x.score, x.why])))
  st3.close()
}

st.close()
console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
