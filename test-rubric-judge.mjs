// test-rubric-judge.mjs —— B3：rubric 与成对裁判（离线，用假裁判）
import { score, RUBRIC } from './rubric.mjs'
import { judgeOnce, judgePair, judgeVote } from './judge.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[1] rubric：好答案 vs 差答案\n')
{
  const good = '结论：视窗按预算裁剪，成本恒定。依据 sem-3。\n- 第一点说明\n- 第二点说明'
  const bad = '好的，这是一个很好的问题！希望这对你有帮助。总结：以上。'
  const a = score(good, { task: '视窗怎么控制成本' })
  const b = score(bad, { task: '视窗怎么控制成本' })
  ok('好答案得分更高', a.passed > b.passed, `${a.passed} vs ${b.passed}`)
  ok('好答案能列出未通过项', Array.isArray(a.failing))
  ok('差答案命中套话/客套', b.failing.some((x) => x.includes('套话') || x.includes('客套')), JSON.stringify(b.failing))
  ok('总条数固定（7 条，C3 已移出）', a.total === 7, String(a.total))
}

console.log('\n[2] rubric：各维度独立可判\n')
{
  const noCite = '因此这个方案可行，' + '补充说明。'.repeat(30)
  ok('有结论无引用 → C2 挂', score(noCite).failing.some((x) => x.startsWith('C2')), JSON.stringify(score(noCite).failing))

  const longPlain = '这是一段很长的文字。'.repeat(40)
  ok('长文无结构 → F1 挂', score(longPlain).failing.some((x) => x.startsWith('F1')))

  const strong = '这一定是正确做法，毫无疑问。' + '细节。'.repeat(20)
  ok('强断言无不确定 → C4 挂', score(strong).failing.some((x) => x.startsWith('C4')))

  const redundant = '这是一句会重复出现的话。'.repeat(10)
  ok('大量重复 → F3 挂', score(redundant).failing.some((x) => x.startsWith('F3')), JSON.stringify(score(redundant).failing))

  ok('短答多项豁免', score('42。', { task: '几加几' }).passed >= 6, JSON.stringify(score('42。').failing))
}

console.log('\n[3] 裁判：单次 / 交换位置\n')
{
  // 假裁判：永远判更长的赢（模拟"冗长偏好"）
  const longBiased = {
    complete: async ({ messages }) => {
      const t = messages[1].content
      const a = (t.split('=== 回答 A ===')[1] || '').split('=== 回答 B ===')[0].trim()
      const b = (t.split('=== 回答 B ===')[1] || '').trim()
      const w = (a || '').length >= (b || '').length ? 'A' : 'B'
      return { text: JSON.stringify({ winner: w, reason: 'longer' }) }
    },
  }
  const once = await judgeOnce({ task: 't', a: '短', b: '长一点的内容', adapter: longBiased })
  ok('单次能返回胜者', ['A', 'B'].includes(once.winner), JSON.stringify(once))

  const pair = await judgePair({ task: 't', a: '短', b: '长一点的内容', adapter: longBiased })
  ok('交换位置后一致（判定稳定）', pair.consistent === true, JSON.stringify(pair.votes))
  ok('胜者是更长的那边', pair.winner === 'B', String(pair.winner))

  // 位置偏好裁判：永远选第一个
  const positionBiased = {
    complete: async () => ({ text: JSON.stringify({ winner: 'A', reason: 'first' }) }),
  }
  const p2 = await judgePair({ task: 't', a: 'X', b: 'Y', adapter: positionBiased })
  ok('位置偏好会被识别为不一致', p2.consistent === false && p2.winner === 'inconsistent', JSON.stringify(p2.votes))
}

console.log('\n[4] 投票：一致率\n')
{
  // 稳定 = 内容感知（更长的赢），交换位置也不变
  const stable = {
    complete: async ({ messages }) => {
      const t = messages[1].content
      const a = (t.split('=== 回答 A ===')[1] || '').split('=== 回答 B ===')[0].trim()
      const b = (t.split('=== 回答 B ===')[1] || '').trim()
      return { text: JSON.stringify({ winner: (a || '').length >= (b || '').length ? 'A' : 'B', reason: 'x' }) }
    },
  }
  const r = await judgeVote({ task: 't', a: 'AAAA', b: 'BB', adapter: stable, rounds: 3 })
  ok('稳定裁判一致率 1.0', r.consistency === 1, String(r.consistency))
  ok('胜者为 A', r.winner === 'A', String(r.winner))

  const unstable = {
    complete: async () => ({ text: JSON.stringify({ winner: Math.random() > 0.5 ? 'A' : 'B', reason: 'r' }) }),
  }
  const r2 = await judgeVote({ task: 't', a: 'A', b: 'B', adapter: unstable, rounds: 4 })
  ok('随机裁判一致率 < 1', r2.consistency < 1, String(r2.consistency))
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
