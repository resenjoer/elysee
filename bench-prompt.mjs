// bench-prompt.mjs —— B0：提示词逐节消融
//
// 做法：七节全开作基准，然后每次去掉一节，跑同一批用例，
//       比较 eval 通过数 + 12 条行为断言通过数。
//
// 用法：node bench-prompt.mjs [--cases 6] [--model deepseek-v4-pro]

const SECTIONS = ['IDENTITY', 'BEHAVIOR', 'TOOLS', 'EVIDENCE', 'FORMAT', 'SAFETY']

const argv = process.argv.slice(2)
const arg = (k, d) => {
  const i = argv.indexOf(k)
  return i >= 0 ? argv[i + 1] : d
}

import { execFileSync } from 'node:child_process'

const model = arg('--model', 'deepseek-v4-pro')
const cases = Number(arg('--cases', '12'))
const set = arg('--set', 'core')
process.env.ELYS_MODEL = model

/** 跑一次 eval，返回解析后的 JSON */
function runEval(extra = []) {
  const out = execFileSync(process.execPath, ['eval.mjs', '--json', '--set', set, ...extra],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, ELYS_MODEL: model } })
  const start = out.indexOf('{')
  return JSON.parse(out.slice(start))
}

const rows = []

console.log(`模型：${model}　用例数：${cases}\n`)
console.log('跑基准（七节全开）…')
const base = runEval(['--limit', String(cases)])
rows.push({ label: 'R 全开', pass: base.pass, beh: sumBeh(base), failed: collectFailed(base) })

for (const s of SECTIONS) {
  console.log(`跑 去掉 ${s} …`)
  const r = runEval(['--limit', String(cases), '--skip-section', s])
  rows.push({ label: `−${s}`, pass: r.pass, beh: sumBeh(r), failed: collectFailed(r) })
}

function sumBeh(j) {
  return j.results.reduce((n, x) => n + (x.behPass || 0), 0)
}
function collectFailed(j) {
  const m = {}
  for (const x of j.results) for (const f of x.behFailed || []) m[f] = (m[f] || 0) + 1
  return m
}

const baseRow = rows[0]
console.log('\n=== 结果 ===')
console.log('配置        eval   行为断言   掉分的断言')
for (const r of rows) {
  const behDelta = r.beh - baseRow.beh
  const evalDelta = r.pass - baseRow.pass
  const d = (n) => (n > 0 ? '+' + n : String(n))
  const changed = Object.entries(r.failed)
    .filter(([k, v]) => v > (baseRow.failed[k] || 0))
    .map(([k]) => k)
  console.log(`${r.label.padEnd(10)} ${String(r.pass).padStart(2)}/${cases}${d(evalDelta).padStart(4)}   ${String(r.beh).padStart(3)}${d(behDelta).padStart(4)}      ${changed.join(', ') || '—'}`)
}

console.log('\n读法：')
console.log('  eval 掉分 或 断言掉分 → 该节有效')
console.log('  完全不变 → 该节无效（考虑删/重写）')
console.log('  反而变好 → 该节有害（必须改）')
