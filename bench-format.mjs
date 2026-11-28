// bench-format.mjs —— 上下文语言对照实验
//
// 同一份账本，三种渲染方式喂给模型，比较：token / 成功率 / 延迟
//   A  ELYS 原生（cls=call/1 ... end）
//   B  JSONL（每行一个对象）
//   C  自然语言（当前 recordToText 的投影）
//
// 判据确定性：答案里必须出现指定字符串。

import { OpenAICompatAdapter } from './adapter.mjs'

const adapter = new OpenAICompatAdapter()

/* ---------- 一份固定账本 ---------- */
const LEDGER = [
  { seq: 1, cls: 'msg', id: 't1', role: 'user' },
  { seq: 2, cls: 'note', in: 't1', role: 'user', val: '项目代号是 K7-TALOS，上线日期是 12 月 3 日，验收负责人是林工。' },
  { seq: 3, cls: 'call', id: 'c1', in: 't1', tool: 'net_probe', 'arg.url': 'https://api.deepseek.com/' },
  { seq: 4, cls: 'ret', of: 'c1', status: 'ok', val: '{"http":401,"reachable":true}' },
  { seq: 5, cls: 'call', id: 'c2', in: 't1', tool: 'curl', 'arg.url': 'https://earthquake.usgs.gov/feed' },
  { seq: 6, cls: 'ret', of: 'c2', status: 'err', val: 'timeout' },
  { seq: 7, cls: 'note', in: 't1', role: 'assistant', val: '模型端点可达但需要密钥；USGS 被墙。' },
]

/* ---------- 三种渲染 ---------- */

function renderElys(recs) {
  return recs.map((r) => {
    const { cls, seq, ...rest } = r
    const parts = Object.entries(rest).map(([k, v]) => {
      const t = typeof v === 'number' ? 'i' : 's'
      const s = String(v)
      return `${k}:${t}=${/[\s"=]/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s}`
    })
    return `${seq}  cls=${cls}/1 ${parts.join(' ')} end`
  }).join('\n')
}

function renderJsonl(recs) {
  return recs.map((r) => JSON.stringify({ cls: r.cls, seq: r.seq, ...r })).join('\n')
}

function renderProse(recs) {
  return recs.map((r) => {
    if (r.cls === 'note') return `${r.role === 'user' ? '用户' : '助手'}说：${r.val}`
    if (r.cls === 'call') {
      const args = Object.entries(r).filter(([k]) => k.startsWith('arg.'))
        .map(([k, v]) => `${k.slice(4)}=${v}`).join(' ')
      return `调用工具 ${r.tool}（${args}）`
    }
    if (r.cls === 'ret') return `工具返回（${r.status}）：${r.val}`
    if (r.cls === 'msg') return ''
    return ''
  }).filter(Boolean).join('\n')
}

const RENDERERS = {
  'ELYS 原生': renderElys,
  'JSONL': renderJsonl,
  '自然语言': renderProse,
}

/* ---------- 四个问题 ---------- */
const TASKS = [
  { id: 'q1', ask: '项目代号是什么？只回答代号。', expect: 'K7' },
  { id: 'q2', ask: '验收负责人是谁？只回答人名。', expect: '林' },
  { id: 'q3', ask: 'net_probe 返回的 http 状态码是多少？只回答数字。', expect: '401' },
  { id: 'q4', ask: '哪个工具调用产生了 401 这个结果？只回答工具名。', expect: 'net_probe' },
]

/* ---------- 跑 ---------- */

await adapter.complete({ messages: [{ role: 'user', content: '预热' }] }).catch(() => {})

console.log('=== 上下文语言对照（同一账本，3 种写法 × 4 个问题）===\n')

const summary = {}

for (const [name, render] of Object.entries(RENDERERS)) {
  const ctx = render(LEDGER)
  const stat = { ok: 0, total: 0, tokens: [], ms: [] }
  const rows = []

  for (const t of TASKS) {
    stat.total++
    try {
      const r = await adapter.complete({
        messages: [
          { role: 'system', content: '下面是一段运行记录：\n\n' + ctx },
          { role: 'user', content: t.ask },
        ],
      })
      const ok = (r.text || '').includes(t.expect)
      if (ok) stat.ok++
      stat.tokens.push(r.usage?.prompt_tokens ?? 0)
      stat.ms.push(r.latencyMs ?? 0)
      rows.push(`${t.id}:${ok ? '✅' : '❌'}「${(r.text || '').trim().slice(0, 24)}」`)
    } catch (e) {
      rows.push(`${t.id}:ERR(${e.message.slice(0, 30)})`)
    }
  }

  const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / (a.length || 1))
  summary[name] = { ok: stat.ok, total: stat.total, tok: avg(stat.tokens), ms: avg(stat.ms), ctxChars: ctx.length }
  console.log(`[${name}]  context ${ctx.length} 字符`)
  console.log('  ' + rows.join('  '))
  console.log('')
}

console.log('=== 汇总 ===')
console.log('  写法        成功率    平均prompt   平均延迟   字符数')
for (const [n, s] of Object.entries(summary)) {
  console.log(`  ${n.padEnd(10)}  ${String(s.ok + '/' + s.total).padStart(6)}  ${String(s.tok).padStart(10)}  ${String(s.ms).padStart(8)}ms  ${String(s.ctxChars).padStart(6)}`)
}

const best = Object.entries(summary).sort((a, b) => b[1].ok - a[1].ok || a[1].tok - b[1].tok)[0]
console.log(`\n  最优：${best[0]}（${best[1].ok}/${best[1].total}，${best[1].tok} tokens）`)
