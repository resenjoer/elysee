// verify-d4.mjs —— 验证 loop 真的吃上了视窗
// 不调 API：用假模型跑 30 轮，看 lastProjection 的 token 是否恒定
import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'

const DIR = 'D:/ai content/ds/_out/elys-d4'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })
const st = ElysStore.create(DIR + '/d4.elys')

// 假模型：固定回一句，不花 token
const model = { complete: async () => ({ text: '收到。' }) }
const tools = { echo: { run: (a) => a } }

const loop = new Loop({ store: st, model, tools, artifactDir: DIR + '/art', budget: { window: 10 } })

// 第 5 轮钉一条目标
let pinned = null
const rows = []
for (let i = 1; i <= 30; i++) {
  await loop.runTurn(`第 ${i} 轮：随便说点什么，用来把账本撑长。`)
  if (i === 5) {
    const seq = st.append({ cls: 'note', role: 'assistant', val: '【目标】把接入流程跑通' })
    pinned = loop.pin(seq)
  }
  const p = loop.lastProjection
  rows.push({ turn: i, records: p.records, tokens: p.tokens, total: p.total, pinned: p.pinned })
}

console.log('=== D4 验证：loop 每轮实际投影 ===\n')
console.log('  轮次   视野条数   投影tokens   账本总条数')
for (const r of rows.filter((x) => [1, 5, 10, 15, 20, 25, 30].includes(x.turn))) {
  console.log(`  ${String(r.turn).padStart(4)}   ${String(r.records).padStart(8)}   ${String(r.tokens).padStart(10)}   ${String(r.total).padStart(10)}`)
}

const first = rows[0], last = rows.at(-1)
console.log(`\n  第 1 轮：${first.tokens} tokens（账本 ${first.total} 条）`)
console.log(`  第 30 轮：${last.tokens} tokens（账本 ${last.total} 条）`)
console.log(`  账本增长 ${last.total} / ${first.total} = ${(last.total / first.total).toFixed(1)}×，投影只 ${(last.tokens / first.tokens).toFixed(1)}×`)

const flat = rows.slice(10).every((r) => Math.abs(r.tokens - last.tokens) <= 5)
console.log(`\n  后 20 轮 token 是否恒定（±5）：${flat ? '✅ 是' : '❌ 否'}`)
console.log(`  pin 是否生效：${rows.at(-1).pinned > 0 ? '✅ 有 ' + rows.at(-1).pinned + ' 条常驻' : '❌ 无'}`)

// 抽查最后一轮的上下文内容，确认 pin 在内
const msgs = loop.buildMessages('t30')
const ctx = msgs[0].content
console.log(`\n  最后一轮上下文含 pin：${ctx.includes('把接入流程跑通') ? '✅ 是' : '❌ 否'}`)
console.log(`  上下文前 3 行：`)
ctx.split('\n').slice(0, 3).forEach((l) => console.log('    ' + l.slice(0, 60)))

st.close()
