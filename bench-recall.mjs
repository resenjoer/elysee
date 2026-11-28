// bench-recall.mjs —— 有召回 vs 无召回（真 API）
//
// 设计：账本里只有"语义节点"含答案，近期窗口里没有。
//   - 无召回：模型看不到答案 → 只能猜
//   - 有召回：语义块注入 → 应当答对
// 判据确定性。

import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'

const DIR = 'D:/ai content/ds/_out/elys-recall-bench'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

const FACTS = [
  ['x1', 'god-eye', 'god-eye 走本地 4173 端口，必须设 NO_PROXY，否则代理会截走 localhost'],
  ['x2', 'net_probe', '401 表示网络可达但缺少 API key'],
  ['x3', 'USGS', 'USGS 地震数据源在当前网络下超时（exit 28）'],
  ['x4', 'K7', '项目代号 K7-TALOS，上线日期 12 月 3 日，验收负责人林工'],
]

const TASKS = [
  { q: 'god-eye 为什么访问不了？简短说。', expect: 'NO_PROXY' },
  { q: '401 是什么意思？', expect: 'key' },
  { q: 'USGS 那边怎么了？', expect: '超时' },
  { q: '项目代号是什么？', expect: 'K7' },
]

function makeLedger(name) {
  const st = ElysStore.create(`${DIR}/${name}.elys`)
  for (const [id, nm, text] of FACTS) st.append({ cls: 'ent', id, kind: 'concept', name: nm })
  for (let i = 0; i < FACTS.length; i++) {
    const [id, , text] = FACTS[i]
    st.append({ cls: 'note', id: `sem-${i + 1}`, role: 'assistant', 'about.1': id, 'from.1': 1, val: text })
  }
  // 关键：把语义节点挤出近期窗口（多加 30 条无关记录），
  // 否则 baseline 也能看到答案，对照就无效（上一版就栽在这）
  st.append({ cls: 'msg', id: 't0', role: 'system' })
  for (let i = 0; i < 30; i++) {
    st.append({ cls: 'note', in: 't0', role: i % 2 ? 'assistant' : 'user', val: '闲聊第' + i + '句：今天没什么特别的，记一笔。' })
  }
  return st
}

const adapter = new OpenAICompatAdapter()
console.log('=== 召回对照（真 API）===\n')

const result = {}
for (const mode of ['off', 'on']) {
  const st = makeLedger('r-' + mode)
  let turn = 0
  const model = {
    complete: async ({ messages, tools }) => {
      const r = await adapter.complete({ messages, tools })
      return r
    },
  }
  const loop = new Loop({ store: st, model, tools: {}, artifactDir: DIR + '/art-' + mode, budget: { recall: mode === 'on', recallBudget: 400 } })
  let ok = 0
  const rows = []
  for (const t of TASKS) {
    turn++
    const before = st.readAll().length
    const r = await loop.runTurn(t.q)
    const recs = st.readAll().slice(before)
    const ans = recs.filter((x) => x.cls === 'note' && x.role === 'assistant').map((x) => String(x.val)).join(' ')
    const hit = ans.includes(t.expect)
    if (hit) ok++
    const proj = loop.lastProjection
    rows.push(`${t.q.slice(0, 10)}… ${hit ? '✅' : '❌'} tokens=${proj ? proj.tokens : '?'}${loop.lastRecall ? ` recall=${loop.lastRecall.length}` : ''}`)
  }
  result[mode] = { ok, rows, total: TASKS.length }
  st.close()
  console.log(`[recall=${mode}]`)
  rows.forEach((r) => console.log('  ' + r))
  console.log('')
}

console.log('=== 汇总 ===')
for (const [m, r] of Object.entries(result)) console.log(`  recall=${m.padEnd(3)} 成功率 ${r.ok}/${r.total}`)
