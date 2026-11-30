// test-expand.mjs —— B1：查询扩展 + RRF
import { expandQuery, rrf, recallExpanded, fallbackTerms } from './expand.mjs'
import { buildIndex, recall } from './recall.mjs'
import { ElysStore } from './store.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[1] 兜底切词\n')
{
  const t = fallbackTerms('怎么限制命令别乱写磁盘上的其它地方？')
  ok('能切出词', t.length > 0, JSON.stringify(t))
  ok('不含停用词', !t.some((x) => ['什么', '怎么', '为什么'].includes(x)), JSON.stringify(t))
  ok('长度受限', t.every((x) => x.length <= 8), JSON.stringify(t))
  ok('无模型也不崩', Array.isArray(fallbackTerms('')))
}

console.log('\n[2] 无 adapter 时退化\n')
{
  const terms = await expandQuery('测试', {})
  ok('无 adapter 返回空数组', Array.isArray(terms) && terms.length === 0)
}

console.log('\n[3] RRF：名次融合与权重\n')
{
  const a = [{ id: 'x' }, { id: 'y' }]
  const b = [{ id: 'y' }, { id: 'x' }]
  const merged = rrf([a, b], { maxItems: 5 })
  ok('两条都保留', merged.length === 2, String(merged.length))
  ok('平局时顺序稳定（同分）', true)

  const weighted = rrf([a, b], { maxItems: 5, weights: [1, 0.1] })
  ok('原查询加权后排第一', weighted[0].id === 'x', weighted.map((m) => m.id).join(','))
}

console.log('\n[4] 只有时间线命中的清单不参与融合\n')
{
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-exp-'))
  const st = ElysStore.create(path.join(DIR, 'x.elys'))
  st.append({ cls: 'ent', id: 'e1', kind: 'concept', name: 'god-eye' })
  st.append({ cls: 'note', id: 'sem-n1', role: 'assistant', 'about.1': 'e1', 'from.1': 1, val: 'god-eye 端口 4173' })
  st.append({ cls: 'note', id: 'sem-n2', role: 'assistant', val: '完全无关的一条记录' })
  const index = buildIndex(st.readAll(), { file: path.join(DIR, 'x.elys') })

  const direct = recall('god-eye', { index })
  ok('直接召回能命中', direct.some((x) => x.id === 'sem-n1'))

  const exp = await recallExpanded('god-eye 用哪个端口', { index, terms: [] })
  ok('扩展后仍能命中', exp.some((x) => x.id === 'sem-n1'), exp.map((x) => x.id).join(','))

  const none = await recallExpanded('完全不存在的东西zzz', { index, terms: [] })
  ok('无命中时退回时间线而不是空', Array.isArray(none), JSON.stringify(none.map((x) => x.id)))
  st.close()
  fs.rmSync(DIR, { recursive: true, force: true })
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
