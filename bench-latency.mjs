// bench-latency.mjs —— 实验 C：延迟随上下文规模的变化
// 目的：回答「视窗省下的 token，究竟省了多少时间」
// 方法：固定输出长度，只变输入长度，各测 2 次取均值。

import { OpenAICompatAdapter } from './adapter.mjs'

const adapter = new OpenAICompatAdapter()
const FILLER = '这是一段用于填充上下文的普通文本，内容无意义，只用来占 token。'

function makeContext(approxTokens) {
  // 中文约 1.4 字/token → 每段约 28 字 ≈ 20 token
  const per = 28
  const n = Math.ceil(approxTokens / (per / 1.4))
  return Array.from({ length: n }, (_, i) => `${i} ${FILLER}`).join('\n')
}

const SIZES = [1000, 5000, 20000, 50000]
const med = (a) => a.length % 2 ? a[(a.length - 1) / 2] : Math.round((a[a.length / 2 - 1] + a[a.length / 2]) / 2)
console.log('=== 实验 C：延迟 vs 上下文规模（每档 2 次取均值）===\n')
console.log('  目标规模     实际 prompt     首字延迟      总延迟')

await adapter.complete({ messages: [{ role: 'user', content: '预热' }] }).catch(() => {})
const rows = []
for (const size of SIZES) {
  const ctx = makeContext(size)
  let prompt = 0, ms = 0, n = 0
  const samples = []
  for (let i = 0; i < 3; i++) {
    try {
      const r = await adapter.complete({
        messages: [
          { role: 'system', content: ctx },
          { role: 'user', content: '只回复一个字：好（' + Math.random().toString(36).slice(2, 8) + '）' },
        ],
      })
      prompt += r.usage?.prompt_tokens ?? 0
      samples.push(r.latencyMs ?? 0)
      n++
    } catch (e) {
      console.log(`  ${size}: 失败 ${e.message.slice(0, 60)}`)
    }
  }
  if (!n) continue
  const avgP = Math.round(prompt / n), avgMs = med(samples.sort((a, b) => a - b))
  rows.push({ size, avgP, avgMs })
  console.log(`  ${String(size).padStart(8)}  ${String(avgP).padStart(12)}  ${'—'.padStart(10)}  ${String(avgMs).padStart(8)} ms`)
}

console.log('\n=== 换算 ===')
for (let i = 1; i < rows.length; i++) {
  const a = rows[i - 1], b = rows[i]
  const dTok = b.avgP - a.avgP
  const dMs = b.avgMs - a.avgMs
  if (dTok > 0) console.log(`  ${a.avgP}→${b.avgP} tokens（+${dTok}）：+${dMs}ms → 约 ${(dMs / (dTok / 1000)).toFixed(0)} ms / 1000 token`)
}

console.log('\n=== 结论 ===')
const min = rows[0], max = rows.at(-1)
console.log(`  ${min.avgP} tokens: ${min.avgMs}ms ／ ${max.avgP} tokens: ${max.avgMs}ms`)
console.log(`  放大 ${(max.avgP / min.avgP).toFixed(0)}× → 延迟放大 ${(max.avgMs / min.avgMs).toFixed(1)}×`)
