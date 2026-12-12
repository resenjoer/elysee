// test-budget.mjs —— B4：自适应预算
import { classifyTask, percentile, calibrate, recommend, samplesFromLedger, DEFAULT_TABLE, TIERS } from './budget.mjs'
import { ElysStore } from './store.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[1] 分档\n')
{
  ok('分别读三份 → multi_step', classifyTask('分别读取 a.txt、b.txt、c.txt') === 'multi_step')
  ok('统计汇总 → multi_step', classifyTask('统计当前目录下所有 txt 的行数') === 'multi_step')
  ok('读文件 → single_read', classifyTask('读 a.txt 的第一行') === 'single_read')
  ok('列出目录 → single_read', classifyTask('列出目录里的文件') === 'single_read')
  ok('纯问答 → qa', classifyTask('2 加 2 等于几？') === 'qa')
  ok('空任务 → qa', classifyTask('') === 'qa')
}

console.log('\n[2] 分位数\n')
{
  ok('空数组返回 0', percentile([], 0.75) === 0)
  ok('单元素', percentile([42], 0.75) === 42)
  ok('中位数', percentile([1, 2, 3, 4], 0.5) === 2.5, String(percentile([1, 2, 3, 4], 0.5)))
  ok('p75 插值', Math.abs(percentile([1, 2, 3, 4], 0.75) - 3.25) < 1e-9, String(percentile([1, 2, 3, 4], 0.75)))
  ok('乱序也正确', percentile([4, 1, 3, 2], 0.75) === 3.25)
}

console.log('\n[3] 标定：样本足 / 不足\n')
{
  const samples = [
    ...Array.from({ length: 4 }, () => ({ tier: 'qa', prompt: 1000, steps: 2 })),
    ...Array.from({ length: 4 }, () => ({ tier: 'single_read', prompt: 3000, steps: 3 })),
  ]
  const { table, coverage } = calibrate(samples, { minSamples: 3 })
  ok('qa 用样本标定', table.qa.source.startsWith('p75'), table.qa.source)
  ok('样本少时回退默认', table.multi_step.source === 'default', table.multi_step.source)
  ok('已标定档位留 20% 余量', table.qa.tokens >= 1200, String(table.qa.tokens))
  ok('覆盖率可查', coverage.multi_step === 0, JSON.stringify(coverage))
  ok('token 取整到千', table.qa.tokens % 1000 === 0, String(table.qa.tokens))
}

console.log('\n[4] 推荐与升档\n')
{
  const r = recommend('qa', DEFAULT_TABLE)
  ok('qa 用 qa 档', r.tier === 'qa' && !r.escalated)
  ok('有 token 与步数', r.tokens > 0 && r.maxSteps >= 2, JSON.stringify(r))

  const up = recommend('qa', DEFAULT_TABLE, { escalate: true })
  ok('升档一次', up.tier === 'single_read' && up.escalated === true, JSON.stringify(up))

  const top = recommend('multi_step', DEFAULT_TABLE, { escalate: true })
  ok('顶档不再升', top.tier === 'multi_step' && top.escalated === false, JSON.stringify(top))

  const weird = recommend('不存在', DEFAULT_TABLE)
  ok('未知档位不崩', typeof weird.tokens === 'number')
}

console.log('\n[5] 从账本取样本（复用 stats 口径）\n')
{
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-bud-'))
  const st = ElysStore.create(path.join(DIR, 'b.elys'))
  st.append({ cls: 'msg', id: 't1', role: 'user' })
  st.append({ cls: 'note', in: 't1', role: 'user', val: '分别读三个文件' })
  st.append({ cls: 'ev', id: 'turn-end-t1', kind: 'limit', src: 'loop', detail: 'stop=completed steps=3 tools=2 prompt=5000 completion=100 cacheHit=0 cacheMiss=0 modelMs=1' })
  const s = samplesFromLedger(st.readAll())
  ok('抽到 1 条样本', s.length === 1, JSON.stringify(s))
  ok('档位由任务文本推出', s[0].tier === 'multi_step', s[0].tier)
  ok('prompt 解析正确', s[0].prompt === 5000, String(s[0].prompt))
  ok('steps 解析正确', s[0].steps === 3, String(s[0].steps))
  st.close()
  fs.rmSync(DIR, { recursive: true, force: true })
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
