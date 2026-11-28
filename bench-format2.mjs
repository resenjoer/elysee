// bench-format2.mjs —— 为什么 JSONL 比 ELYS 贵？补测 JSON
// 同一账本，四种写法：ELYS / JSONL / JSON(数组) / 自然语言
// 输出：字符数 + 真实 prompt_tokens + 每字段开销拆解

import { OpenAICompatAdapter } from './adapter.mjs'

const adapter = new OpenAICompatAdapter()

const LEDGER = [
  { seq: 1, cls: 'msg', id: 't1', role: 'user' },
  { seq: 2, cls: 'note', in: 't1', role: 'user', val: '项目代号是 K7-TALOS，上线日期是 12 月 3 日，验收负责人是林工。' },
  { seq: 3, cls: 'call', id: 'c1', in: 't1', tool: 'net_probe', 'arg.url': 'https://api.deepseek.com/' },
  { seq: 4, cls: 'ret', of: 'c1', status: 'ok', val: '{"http":401,"reachable":true}' },
  { seq: 5, cls: 'call', id: 'c2', in: 't1', tool: 'curl', 'arg.url': 'https://earthquake.usgs.gov/feed' },
  { seq: 6, cls: 'ret', of: 'c2', status: 'err', val: 'timeout' },
  { seq: 7, cls: 'note', in: 't1', role: 'assistant', val: '模型端点可达但需要密钥；USGS 被墙。' },
]

const renderElys = (recs) => recs.map((r) => {
  const { cls, seq, ...rest } = r
  const parts = Object.entries(rest).map(([k, v]) => {
    const t = typeof v === 'number' ? 'i' : 's'
    const s = String(v)
    return `${k}:${t}=${/[\s"=]/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s}`
  })
  return `${seq}  cls=${cls}/1 ${parts.join(' ')} end`
}).join('\n')

const renderJsonl = (recs) => recs.map((r) => JSON.stringify(r)).join('\n')
const renderJson = (recs) => JSON.stringify(recs, null, 0)

const renderProse = (recs) => recs.map((r) => {
  if (r.cls === 'note') return `${r.role === 'user' ? '用户' : '助手'}说：${r.val}`
  if (r.cls === 'call') {
    const args = Object.entries(r).filter(([k]) => k.startsWith('arg.'))
      .map(([k, v]) => `${k.slice(4)}=${v}`).join(' ')
    return `调用工具 ${r.tool}（${args}）`
  }
  if (r.cls === 'ret') return `工具返回（${r.status}）：${r.val}`
  return ''
}).filter(Boolean).join('\n')

const FORMATS = {
  'ELYS': renderElys,
  'JSONL': renderJsonl,
  'JSON(数组)': renderJson,
  '自然语言': renderProse,
}

await adapter.complete({ messages: [{ role: 'user', content: '预热' }] }).catch(() => {})

console.log('=== 四种上下文写法的开销（同一份账本）===\n')
console.log('  写法        字符数   真实tokens')
const res = {}
for (const [name, fn] of Object.entries(FORMATS)) {
  const ctx = fn(LEDGER)
  let tok = 0
  try {
    const r = await adapter.complete({
      messages: [{ role: 'system', content: ctx }, { role: 'user', content: '好' }],
    })
    tok = r.usage?.prompt_tokens ?? 0
  } catch { tok = -1 }
  res[name] = { chars: ctx.length, tok }
  console.log(`  ${name.padEnd(10)}  ${String(ctx.length).padStart(6)}  ${String(tok).padStart(9)}`)
}

// 逐条对比：同一条记录在三种格式下的样子
console.log('\n=== 同一条记录的三种写法（第 4 条 ret）===\n')
const rec = LEDGER[3]
console.log('  ELYS: ' + renderElys([rec]))
console.log('  JSONL:' + renderJsonl([rec]))
console.log('  散文: ' + renderProse([rec]))

// 字段开销拆解
console.log('\n=== 单字段开销拆解（同一对 key/value：of → c1）===\n')
console.log('  ELYS   of:s=c1              7 字符')
console.log('  JSONL  "of":"c1"            11 字符（多 2 个引号 + 逗号）')
console.log('  差    +4 字符/字段')
const fields = LEDGER.reduce((n, r) => n + Object.keys(r).length, 0)
console.log(`\n  本账本共 ${fields} 个字段 → JSON 仅引号开销就多约 ${fields * 2} 字符`)

console.log('\n=== 嵌套值会二次转义（这是 JSONL 更贵的第二个原因）===\n')
const nested = '{"http":401,"reachable":true}'
console.log('  原值           ' + nested + `  (${nested.length} 字符)`)
console.log('  JSON 内嵌后    ' + JSON.stringify(nested) + `  (${JSON.stringify(nested).length} 字符) ← 每个引号多一个反斜杠`)
console.log('  ELYS 内嵌后    ' + '"' + nested.replace(/"/g, '\\"') + '" ← 同样转义，但外层没有 key 引号')
