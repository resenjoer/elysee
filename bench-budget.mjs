// bench-budget.mjs —— B4：固定预算 vs 自适应预算（A/B）
//
// 步骤：
//   1. 用固定预算跑一遍 → 收集每题的 prompt/steps 作为标定样本
//   2. 标定 p75 表
//   3. 用自适应预算再跑一遍
//   4. 比较：通过率、实付 token（prompt 总和）、步数

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { calibrate, classifyTask, recommend } from './budget.mjs'

const MODEL = process.env.ELYS_MODEL || 'deepseek-v4-pro'
const CASES = Number(process.argv[2] || 8)
const env = { ...process.env, ELYS_MODEL: MODEL }

function runEval(extra) {
  const out = execFileSync(process.execPath, ['eval.mjs', '--json', '--limit', String(CASES), ...extra],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env })
  return JSON.parse(out.slice(out.indexOf('{')))
}

const sum = (arr, k) => arr.reduce((n, x) => n + (x[k] || 0), 0)

console.log(`模型 ${MODEL}，用例 ${CASES}\n`)

console.log('① 固定预算（32000 / 8 步）…')
const fixed = runEval(['--budget', 'fixed'])

// 标定
const samples = fixed.results.map((r) => ({ tier: r.tier || classifyTask(''), prompt: r.prompt, steps: r.steps }))
const { table, coverage } = calibrate(samples)
fs.writeFileSync('budget-table.json', JSON.stringify(table, null, 2))
console.log('   标定表：', JSON.stringify(table))
console.log('   样本覆盖：', JSON.stringify(coverage), '\n')

console.log('② 自适应预算…')
const adaptive = runEval(['--budget', 'adaptive', '--table', 'budget-table.json'])

const cmp = (label, a, b) => {
  const d = b - a
  const pct = a ? ((d / a) * 100).toFixed(1) : '—'
  console.log(`  ${label.padEnd(14)} 固定 ${String(a).padStart(7)}   自适应 ${String(b).padStart(7)}   变化 ${d >= 0 ? '+' : ''}${d} (${pct}%)`)
}

console.log('\n=== 结果 ===')
cmp('通过数', fixed.pass, adaptive.pass)
cmp('实付 prompt', sum(fixed.results, 'prompt'), sum(adaptive.results, 'prompt'))
cmp('步数', sum(fixed.results, 'steps'), sum(adaptive.results, 'steps'))

const dropped = fixed.results.filter((r, i) => r.pass && !adaptive.results[i]?.pass).map((r) => r.id)
const gained = adaptive.results.filter((r, i) => r.pass && !fixed.results[i]?.pass).map((r) => r.id)
console.log(`\n  掉分：${dropped.join(', ') || '无'}`)
console.log(`  得分：${gained.join(', ') || '无'}`)

const okGain = sum(adaptive.results, 'prompt') < sum(fixed.results, 'prompt')
const okPass = adaptive.pass >= fixed.pass
console.log(`\n  判据（实付下降 且 通过率不降）：${okGain && okPass ? '✅ 达成' : '❌ 未达成'}`)
