// stats.mjs —— 可观测性：从账本算出每轮/累计指标（A4）
//
// 用法：
//   node stats.mjs <账本.elys>            # 汇总 + 最近 10 轮
//   node stats.mjs <账本.elys> --json     # 机器可读
//
// 数据来源全部在账本里（turn-end ev 带用量），不依赖外部日志。

import fs from 'node:fs'
import { ElysStore } from './store.mjs'

const file = process.argv[2]
const asJson = process.argv.includes('--json')
if (!file || !fs.existsSync(file)) {
  console.error('用法: node stats.mjs <账本.elys> [--json]')
  process.exit(1)
}

const st = ElysStore.open(file)
const recs = st.readAll()
st.close()

/** 解析 turn-end ev 的 detail */
function parseTurnEnd(r) {
  const d = String(r.detail || '')
  const g = (k) => {
    const m = d.match(new RegExp(k + '=(\\S+)'))
    return m ? m[1] : null
  }
  return {
    turnId: String(r.id || '').replace('turn-end-', ''),
    stop: g('stop'),
    steps: Number(g('steps') || 0),
    tools: Number(g('tools') || 0),
    prompt: Number(g('prompt') || 0),
    completion: Number(g('completion') || 0),
    cacheHit: Number(g('cacheHit') || 0),
    cacheMiss: Number(g('cacheMiss') || 0),
    modelMs: Number(g('modelMs') || 0),
  }
}

const turns = recs.filter((r) => r.cls === 'ev' && String(r.id || '').startsWith('turn-end-')).map(parseTurnEnd)
const calls = recs.filter((r) => r.cls === 'call')
const rets = recs.filter((r) => r.cls === 'ret')
const okRets = rets.filter((r) => r.status === 'ok').length

const sum = (arr, k) => arr.reduce((n, x) => n + (x[k] || 0), 0)
const pct = (a, b) => (b ? (a / b) * 100 : 0)
const p = (n) => Math.round(n)

const totals = {
  turns: turns.length,
  steps: sum(turns, 'steps'),
  toolCalls: calls.length,
  toolSuccess: okRets,
  toolSuccessRate: Number(pct(okRets, rets.length).toFixed(1)),
  promptTokens: sum(turns, 'prompt'),
  completionTokens: sum(turns, 'completion'),
  cacheHit: sum(turns, 'cacheHit'),
  cacheMiss: sum(turns, 'cacheMiss'),
  cacheHitRate: Number(pct(sum(turns, 'cacheHit'), sum(turns, 'cacheHit') + sum(turns, 'cacheMiss')).toFixed(1)),
  modelMs: sum(turns, 'modelMs'),
  avgStepsPerTurn: turns.length ? Number((sum(turns, 'steps') / turns.length).toFixed(2)) : 0,
  avgPromptPerTurn: turns.length ? p(sum(turns, 'prompt') / turns.length) : 0,
  avgMsPerTurn: turns.length ? p(sum(turns, 'modelMs') / turns.length) : 0,
  stopReasons: turns.reduce((m, t) => { m[t.stop] = (m[t.stop] || 0) + 1; return m }, {}),
}

if (asJson) {
  console.log(JSON.stringify({ file, totals, turns }, null, 2))
  process.exit(0)
}

console.log(`账本：${file}`)
console.log(`记录 ${recs.length} 条 · 回合 ${totals.turns} 轮\n`)

console.log('累计')
console.log(`  步数/轮        ${totals.avgStepsPerTurn}`)
console.log(`  工具调用       ${totals.toolCalls} 次，成功率 ${totals.toolSuccessRate}%`)
console.log(`  prompt tokens  ${totals.promptTokens}（每轮均值 ${totals.avgPromptPerTurn}）`)
console.log(`  completion     ${totals.completionTokens}`)
console.log(`  缓存命中       ${totals.cacheHitRate}%（hit ${totals.cacheHit} / miss ${totals.cacheMiss}）`)
console.log(`  模型耗时       ${(totals.modelMs / 1000).toFixed(1)}s（每轮 ${totals.avgMsPerTurn}ms）`)
console.log(`  停止原因       ${Object.entries(totals.stopReasons).map(([k, v]) => k + '×' + v).join('  ') || '—'}`)

if (turns.length) {
  console.log('\n最近 10 轮')
  console.log('  回合            停止         步  工具  prompt  cache  耗时')
  for (const t of turns.slice(-10)) {
    console.log(`  ${String(t.turnId).padEnd(14)}  ${String(t.stop).padEnd(12)} ${String(t.steps).padStart(2)}  ${String(t.tools).padStart(4)}  ${String(t.prompt).padStart(6)}  ${String(t.cacheHit).padStart(5)}  ${String(t.modelMs).padStart(5)}ms`)
  }
}
