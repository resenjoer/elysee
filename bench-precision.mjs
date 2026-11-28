// bench-precision.mjs —— 精度基准：大结果 + 精确取值
//
// 三个模式对比：
//   summary  —— 只给摘要（旧设计：模型看不到内容）
//   offset   —— 字符偏移读取（半盲取）
//   pointer  —— seq#字段/路径 精确取（新设计）
//
// 每个任务都需要"从大结果里取一个具体值"，判分看是否精确命中。

import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'
import { makeShellTool } from './shell.mjs'

const DIR = 'D:/ai content/ds/_out/elys-precision'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

/* 造一个大结果：120 条记录，问其中特定的几条 */
const N = 400   // 足够大，一定会外置（>12000 字符）
const ROWS = Array.from({ length: N }, (_, i) => ({
  id: i,
  name: `node-${String(i).padStart(3, '0')}`,
  region: ['cn-sh', 'us-w', 'eu-c'][i % 3],
  latency_ms: 100 + ((i * 37) % 900),
  healthy: i % 7 !== 0,
  note: 'padding-'.repeat(3) + i,
}))

const SHELL_DIR = 'D:/ai content/ds/_out/elys-precision/ws'
const tools = (mode) => ({
  ...(mode === 'shell' ? { exec: makeShellTool({ workspace: SHELL_DIR, mode: 'workspace' }) } : {}),
  // summary 模式模拟旧设计：没有读工件工具
  list_nodes: {
    effects: 'readonly',
    description: '列出全部节点（结果很大）',
    parameters: { type: 'object', properties: {} },
    run: () => { fs.mkdirSync(SHELL_DIR, { recursive: true }); fs.writeFileSync(SHELL_DIR + '/nodes.json', JSON.stringify(ROWS)); return ROWS },
  },
  ...(mode === 'summary' ? { read_artifact: { effects: 'readonly', description: 'unavailable', parameters: { type: 'object', properties: {} }, run: () => { throw new Error('not available in this mode') } } } : {}),
})

const TASKS = [
  { q: 'node-073 的延迟是多少毫秒？只回答数字。', expect: String(ROWS[73].latency_ms) },
  { q: 'node-119 在哪个区域？只回答区域代号。', expect: ROWS[119].region },
  { q: '有多少个节点 region 是 eu-c？只回答数字。', expect: String(ROWS.filter((r) => r.region === 'eu-c').length) },
]

const adapter = new OpenAICompatAdapter()

async function runMode(mode) {
  const st = ElysStore.create(`${DIR}/${mode}.elys`)
  const loop = new Loop({
    store: st, model: adapter, tools: tools(mode),
    artifactDir: `${DIR}/art-${mode}`,
    budget: { tokens: 32000, recall: false, maxSteps: 8, maxToolCalls: 12 },
  })
  let ok = 0
  const rows = []
  for (const t of TASKS) {
    const before = st.readAll().length
    await loop.runTurn(t.q)
    const ans = st.readAll().slice(before)
      .filter((x) => x.cls === 'note' && x.role === 'assistant').map((x) => String(x.val)).join(' ')
    const hit = ans.replace(/[,，\s]/g, '').includes(t.expect)
    if (hit) ok++
    rows.push(`${hit ? '✅' : '❌'} ${t.q.slice(0, 18)} → 期望 ${t.expect}`)
  }
  const proj = loop.lastProjection
  st.close()
  return { ok, total: TASKS.length, rows, tokens: proj?.tokens }
}

console.log('=== 精度基准（真 API）===\n')
const results = {}
for (const mode of ['shell']) {
  results[mode] = await runMode(mode)
  console.log(`[${mode}]  ${results[mode].ok}/${results[mode].total}  末轮 tokens=${results[mode].tokens}`)
  results[mode].rows.forEach((r) => console.log('  ' + r))
  console.log('')
}

console.log('=== 汇总 ===')
for (const [m, r] of Object.entries(results)) console.log(`  ${m.padEnd(8)} ${r.ok}/${r.total}`)
