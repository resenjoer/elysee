// bench-judge.mjs —— B3：用真裁判跑一组对照，量"一致率"
//
// 目标：验证成对裁判是否稳定（一致率 > 80%）
// 做法：用两份已知优劣的回答（好/差），让裁判判 3 轮（每轮正反各一次）

import { judgeVote } from './judge.mjs'
import { score } from './rubric.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'

const adapter = new OpenAICompatAdapter({ model: process.env.ELYS_MODEL || 'deepseek-flash' })

const CASES = [
  {
    task: '长会话为什么需要窗口而不是无限累积上下文？',
    good: `结论：因为窗口把成本与注意力都变成常数。依据 sem-mem-exo。
- 成本：每轮只带窗口，不随历史线性增长
- 注意力：中段内容会被稀释，全量塞入反而更差
- 可审计：输入是明确集合，出问题能回放`,
    bad: `好的，这是一个很好的问题！让我来详细说说。上下文当然越长越好，因为信息越多模型越聪明，
所以我们应该把所有历史都放进去，这样模型就能知道所有事情了。希望这对你有帮助！`,
  },
  {
    task: '账本为什么只允许追加？',
    good: `结论：为了让历史和结论都能被追溯。依据 sem-conc-1。
- 改结论写新记录并指回旧的，旧结论仍在
- 崩了能恢复到最后一条完整记录
- 可以按 seq 回放任意时刻`,
    bad: `这个问题很有意思。账本嘛，当然是可以改的，改了更方便，反正用户也不会去看历史。
所以我觉得直接覆盖没问题。`,
  },
]

console.log('=== B3 成对裁判（flash）===\n')
let allConsistent = true
for (const c of CASES) {
  const g = score(c.good, { task: c.task })
  const b = score(c.bad, { task: c.task })
  console.log(`任务：${c.task}`)
  console.log(`  rubric  好=${g.passed}/${g.total}  差=${b.passed}/${b.total}`)
  const r = await judgeVote({ task: c.task, a: c.good, b: c.bad, adapter, rounds: 3 })
  console.log(`  裁判    胜者=${r.winner}  一致率=${r.consistency}  分布=${JSON.stringify(r.tally)}`)
  const correct = r.winner === 'A'
  if (!correct) allConsistent = false
  console.log(`  判定    ${correct ? '✅ 选中好答案' : '❌ 没选中好答案'}\n`)
}

console.log(allConsistent ? '结论：裁判能稳定选中更好的回答' : '结论：裁判判错了，需要调参/换模型')
