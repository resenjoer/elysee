// bench.mjs —— 三个指标的实测（v2，修正投影语义）
//
// 实验 A：50 轮会话，比较「全历史」vs「视窗」的上下文 token 增长
// 实验 B：真实 API，先灌 40 轮无关历史，再跑 8 个任务；两种策略信息量相同，只差历史长度
//
// 修正点（v1 的错误）：
//   v1 的 cumulative 只取「当前回合」记录 → 恒定 107 tokens，根本没累积，对比无效。
//   v2 的 cumulative = 截至当前的全部记录（这才是 messages 数组 harness 的真实行为）。

import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { projectCumulative, projectViewport } from './viewport.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'

const DIR = 'D:/ai content/ds/_out/elys-bench'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

const FILLER = '这是一段无关的对话内容，用来把历史撑起来，模拟真实长会话的体量。'

function seedHistory(st, turns, perTurn = 4) {
  for (let t = 1; t <= turns; t++) {
    const id = 'h' + t
    st.append({ cls: 'msg', id, role: 'user' })
    for (let i = 0; i < perTurn; i++) {
      st.append({ cls: 'note', in: id, role: i % 2 ? 'assistant' : 'user', val: `${t}-${i} ${FILLER}` })
    }
  }
}

/* ================= 实验 A ================= */

function experimentA({ turns = 50, perTurn = 4, window = 12 } = {}) {
  const st = ElysStore.create(`${DIR}/a.elys`)
  const rows = []
  let pins = []
  for (let t = 1; t <= turns; t++) {
    const id = 't' + t
    st.append({ cls: 'msg', id, role: 'user' })
    for (let i = 0; i < perTurn; i++) {
      st.append({ cls: 'note', in: id, role: i % 2 ? 'assistant' : 'user', val: `${t}-${i} ${FILLER}` })
    }
    if (t === 5) pins = [st.append({ cls: 'note', in: id, role: 'assistant', val: '【目标】把接入流程跑通' })]
    const recs = st.readAll()
    rows.push({
      turn: t,
      cum: projectCumulative(recs, { turnId: id }).tokens,
      vp: projectViewport(recs, { turnId: id, window, pins }).tokens,
    })
  }
  st.close()
  return rows
}

/* ================= 实验 B ================= */

const TOOLS = {
  echo: {
    description: '回显一段文本',
    parameters: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
    run: (a) => ({ echoed: a.msg }),
  },
}

const FACTS = [
  '项目代号是 K7-TALOS。',
  '上线日期是 12 月 3 日。',
  '验收负责人是林工。',
]

const MEMORY_BLOCK = `【已知事实】\n${FACTS.join('\n')}`

const TASKS = [
  { id: 'f1', ask: '项目代号是什么？只回答代号。', expect: 'K7' },
  { id: 'f2', ask: '上线日期是哪天？只回答日期。', expect: '12' },
  { id: 'f3', ask: '验收负责人是谁？只回答人名。', expect: '林' },
  { id: 'f4', ask: '用 echo 工具回显 "hi"，然后一句话汇报。', expectTool: 'echo' },
  { id: 'f5', ask: '项目代号和上线日期，简短说。', expect: 'K7' },
  { id: 'f6', ask: '验收负责人叫什么？', expect: '林' },
  { id: 'f7', ask: '把项目代号原样再说一遍。', expect: 'K7' },
  { id: 'f8', ask: '再用 echo 回显 "ok"，然后汇报。', expectTool: 'echo' },
]

async function experimentB({ strategy, adapter, historyTurns = 40 }) {
  const st = ElysStore.create(`${DIR}/b-${strategy}.elys`)
  seedHistory(st, historyTurns)

  const results = []
  let turnNo = 0
  for (const task of TASKS) {
    turnNo++
    const turnId = 'q' + turnNo
    st.append({ cls: 'msg', id: turnId, role: 'user' })
    st.append({ cls: 'note', in: turnId, role: 'user', val: task.ask })

    const recs = st.readAll()
    const proj = strategy === 'cumulative'
      ? projectCumulative(recs, { turnId })
      : projectViewport(recs, { turnId, window: 12, pins: [] })

    // 两种策略都拿到同样的记忆（召回结果），差异只在历史长度
    // 合并成单条 system（双 system 会让模型困惑，v1 实验里 f7 因此失败）
    const messages = [
      { role: 'system', content: MEMORY_BLOCK + '\n\n【近期上下文】\n' + proj.messages[0].content },
      ...proj.messages.slice(1),
    ]

    let out
    try {
      out = await adapter.complete({
        messages,
        tools: Object.entries(TOOLS).map(([name, t]) => ({ name, ...t })),
      })
    } catch (e) {
      results.push({ id: task.id, ok: false, err: e.message, tokens: 0, ms: 0 })
      continue
    }

    let toolOk = false
    for (const c of out.toolCalls) {
      const t = TOOLS[c.name]
      if (!t) continue
      const r = t.run(c.arguments || {})
      st.append({ cls: 'call', id: c.id || `c${turnNo}`, in: turnId, tool: c.name, 'arg.msg': c.arguments?.msg ?? '' })
      st.append({ cls: 'ret', of: c.id || `c${turnNo}`, status: 'ok', val: JSON.stringify(r) })
      toolOk = true
    }
    if (out.text) st.append({ cls: 'note', in: turnId, role: 'assistant', val: out.text })

    results.push({
      id: task.id,
      ok: task.expectTool ? toolOk : (out.text || '').includes(task.expect),
      tokens: out.usage?.prompt_tokens ?? 0,
      ms: out.latencyMs ?? 0,
      est: proj.tokens,
    })
  }
  st.close()
  return results
}

/* ================= 输出 ================= */

const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0)

console.log('=== 实验 A：上下文 token 随轮次增长（估算，无需模型）===\n')
const A = experimentA({ turns: 50, perTurn: 4, window: 12 })
console.log('  轮次    全历史    视窗式    视窗/全历史')
for (const r of A.filter((x) => [1, 5, 10, 20, 30, 40, 50].includes(x.turn))) {
  console.log(`  ${String(r.turn).padStart(4)}  ${String(r.cum).padStart(7)}  ${String(r.vp).padStart(7)}  ${String(pct(r.vp, r.cum)).padStart(10)}%`)
}
const last = A.at(-1)
console.log(`\n  第 50 轮：全历史 ${last.cum} vs 视窗 ${last.vp} → 视窗只用 ${pct(last.vp, last.cum)}%`)
console.log(`  增长倍数：全历史 ${(last.cum / A[0].cum).toFixed(0)}× ／ 视窗 ${(last.vp / A[0].vp).toFixed(1)}×`)

const adapter = new OpenAICompatAdapter()
console.log(`\n=== 实验 B：真实 API（${adapter.model}），前置 40 轮历史 + 8 个任务 ===\n`)

const summary = {}
for (const strategy of ['cumulative', 'viewport']) {
  const rs = await experimentB({ strategy, adapter })
  const done = rs.filter((r) => !r.err)
  const ok = done.filter((r) => r.ok).length
  const avgTok = Math.round(done.reduce((n, r) => n + r.tokens, 0) / (done.length || 1))
  const avgMs = Math.round(done.reduce((n, r) => n + r.ms, 0) / (done.length || 1))
  summary[strategy] = { ok, total: done.length, avgTok, avgMs }
  console.log(`  [${strategy}]`)
  console.log(`    成功率      ${ok}/${done.length} (${pct(ok, done.length)}%)`)
  console.log(`    平均 prompt ${avgTok} tokens（首 ${done[0]?.tokens} → 末 ${done.at(-1)?.tokens}）`)
  console.log(`    平均延迟    ${avgMs} ms`)
  const fails = rs.filter((r) => !r.ok)
  if (fails.length) console.log(`    失败：${fails.map((f) => f.id + (f.err ? ':' + f.err.slice(0, 24) : '')).join(', ')}`)
  console.log('')
}

const c = summary.cumulative, v = summary.viewport
console.log('=== 结论 ===')
console.log(`  token：累积 ${c.avgTok} → 视窗 ${v.avgTok}（${pct(v.avgTok, c.avgTok)}%）`)
console.log(`  延迟：${c.avgMs}ms → ${v.avgMs}ms`)
console.log(`  成功率：${pct(c.ok, c.total)}% → ${pct(v.ok, v.total)}%`)
