// test-profile-export.mjs —— 用户画像三级权重 + 轨迹导出
import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { addProfile, setProfileLevel, listProfile, renderProfileBlock } from './profile.mjs'
import { toJsonl, toJson, toFinetune, toFinetuneJsonl, finetuneStats } from './export.mjs'

const DIR = 'D:/ai content/ds/_out/elys-prof'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[1] 画像：三级权重\n')
const st = ElysStore.create(DIR + '/p.elys')
{
  addProfile(st, { id: 'lang', val: '用户偏好中文作答', level: 2, topic: '语言' })
  addProfile(st, { id: 'style', val: '偏好先给结论', level: 1, topic: '风格' })
  addProfile(st, { id: 'secret', val: '某件私事', level: 0, topic: '其他' })

  const all = listProfile(st.readAll(), { minLevel: 0 })
  ok('三条都在（含 level 0）', all.length === 3, String(all.length))
  ok('level 0 不进上下文', listProfile(st.readAll(), { minLevel: 1 }).length === 2)
  const block = renderProfileBlock(st.readAll())
  ok('level2 标"必须"', block.includes('(必须/语言)'), block.slice(0, 80))
  ok('level1 标"参考"', block.includes('(参考/风格)'), block.slice(0, 80))
  ok('level0 不出现', !block.includes('某件私事'))
}

console.log('\n[2] 改权重 = 追加 + supersedes\n')
{
  setProfileLevel(st, 'secret', 2)
  const active = listProfile(st.readAll(), { minLevel: 0 })
  ok('新记录生效', active.find((r) => r.val === '某件私事')?.level === 2)
  ok('历史保留', st.readAll().filter((r) => r.cls === 'prof').length === 4)
  ok('渲染反映新权重', renderProfileBlock(st.readAll()).includes('某件私事'))
}

console.log('\n[3] 导出：jsonl / json\n')
{
  const recs = st.readAll()
  const jsonl = toJsonl(recs)
  ok('jsonl 行数正确', jsonl.trim().split('\n').length === recs.length)
  const j = JSON.parse(toJson(recs))
  ok('json 带格式头', j.format === 'elys-export/1')
  ok('json 条数一致', j.count === recs.length)
}

console.log('\n[4] 微调样本：按回合切\n')
{
  const st2 = ElysStore.create(DIR + '/ft.elys')
  st2.append({ cls: 'msg', id: 't1', role: 'user' })
  st2.append({ cls: 'note', in: 't1', role: 'user', val: '查一下目录' })
  st2.append({ cls: 'note', in: 't1', role: 'assistant', val: '好的' })
  st2.append({ cls: 'call', id: 'c1', in: 't1', tool: 'list_mjs', args: { dir: 'x' } })
  st2.append({ cls: 'ret', of: 'c1', status: 'ok', val: 'list[45] …' })
  st2.append({ cls: 'ev', id: 'turn-end-t1', kind: 'limit', src: 'loop', detail: 'stop=completed steps=2 tools=1' })

  st2.append({ cls: 'msg', id: 't2', role: 'user' })
  st2.append({ cls: 'note', in: 't2', role: 'user', val: '再查一次' })
  st2.append({ cls: 'note', in: 't2', role: 'assistant', val: '好' })

  const samples = toFinetune(st2.readAll(), { tools: [{ name: 'list_mjs' }] })
  ok('切出两个回合', samples.length === 2, String(samples.length))
  ok('首回合含工具调用', samples[0].tool_calls?.length === 1, JSON.stringify(samples[0].tool_calls))
  ok('工具结果被带上', String(JSON.stringify(samples[0])).includes('list[45]'))
  ok('带 stop 信息', String(samples[0].meta.stop).includes('completed'))
  ok('带 tools 定义', samples[0].tools?.length === 1)
  const st2Stats = finetuneStats(samples)
  ok('统计样例数', st2Stats.samples === 2, JSON.stringify(st2Stats))
  ok('把统计用起来', st2Stats.toolCalls === 1, JSON.stringify(st2Stats))
  const jsonl = toFinetuneJsonl(st2.readAll())
  ok('ft jsonl 可解析', jsonl.trim().split('\n').every((l) => !!JSON.parse(l)))
  st2.close()
}

st.close()
console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
