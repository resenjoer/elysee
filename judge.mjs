// judge.mjs —— B3：成对裁判（pairwise + 交换位置）
//
// 为什么不用"打 1-10 分"：
//   绝对打分不可复现，且模型有冗长偏好/位置偏好。
//   成对比较只回答"A 和 B 哪个更好"，一致率高得多。
//
// 为什么要交换位置：
//   模型偏爱"第一个"或"第二个"。同一个对比跑两次（A,B）和（B,A），
//   只有两次都选出同一个胜者才计数——这叫"一致的一票"。

const PROMPT = `你是严格的评审。比较两个回答哪个更好，只输出 JSON：
{"winner":"A"|"B"|"tie","reason":"一句话"}

评判标准（按优先级）：
1. 是否直接回答了问题
2. 是否有依据、不编造
3. 结构是否清晰（长答要有分点/小标题）
4. 是否啰嗦、有无套话

不要因为"更长"就给高分。`

/**
 * @param {object} o
 * @param {string} o.task 原问题
 * @param {string} o.a 回答 A
 * @param {string} o.b 回答 B
 * @param {{complete:Function}} o.adapter
 * @returns {Promise<{winner:'A'|'B'|'tie', reason:string, raw:object}>}
 */
export async function judgeOnce({ task, a, b, adapter }) {
  const r = await adapter.complete({
    messages: [
      { role: 'system', content: PROMPT },
      { role: 'user', content: `问题：${task}\n\n=== 回答 A ===\n${a}\n\n=== 回答 B ===\n${b}` },
    ],
    maxTokens: 600,
  })
  const raw = String(r.text || '')
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return { winner: 'tie', reason: '裁判输出无法解析', raw: { text: raw } }
  try {
    const j = JSON.parse(m[0])
    const w = String(j.winner || '').toUpperCase()
    return { winner: w === 'A' ? 'A' : w === 'B' ? 'B' : 'tie', reason: String(j.reason || ''), raw: j }
  } catch {
    return { winner: 'tie', reason: '裁判输出不是 JSON', raw: { text: raw } }
  }
}

/**
 * 交换位置的双向比较。
 * @returns {{winner:'A'|'B'|'tie'|'inconsistent', consistent:boolean, votes:object}}
 */
export async function judgePair({ task, a, b, adapter }) {
  const forward = await judgeOnce({ task, a, b, adapter })            // A vs B
  const backward = await judgeOnce({ task, a: b, b: a, adapter })     // B vs A（换个位置）

  // 把"反向"的结论翻回 A/B 视角
  const flipped = backward.winner === 'A' ? 'B' : backward.winner === 'B' ? 'A' : 'tie'

  const votes = { forward: forward.winner, backward: flipped }
  if (forward.winner === flipped && forward.winner !== 'tie') {
    return { winner: forward.winner, consistent: true, votes, reasons: [forward.reason, backward.reason] }
  }
  if (forward.winner === 'tie' && flipped === 'tie') {
    return { winner: 'tie', consistent: true, votes, reasons: [forward.reason, backward.reason] }
  }
  return { winner: 'inconsistent', consistent: false, votes, reasons: [forward.reason, backward.reason] }
}

/**
 * 多次裁判取多数，返回一致率。
 * @param {object} o
 * @param {number} [o.rounds] 轮数（每轮含正反两次）
 */
export async function judgeVote({ task, a, b, adapter, rounds = 3 }) {
  const results = []
  for (let i = 0; i < rounds; i++) results.push(await judgePair({ task, a, b, adapter }))
  const tally = { A: 0, B: 0, tie: 0, inconsistent: 0 }
  for (const r of results) tally[r.winner] = (tally[r.winner] || 0) + 1
  const consistent = results.filter((r) => r.consistent).length
  const winner = Object.entries(tally).filter(([k]) => k !== 'inconsistent').sort((x, y) => y[1] - x[1])[0]?.[0] || 'tie'
  return {
    winner,
    consistency: Number((consistent / results.length).toFixed(2)),
    tally,
    results,
  }
}

export default { judgeOnce, judgePair, judgeVote }
