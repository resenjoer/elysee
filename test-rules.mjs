// test-rules.mjs —— 两层架构：人写层可调用、巩固不可触碰、API 可写
import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { listRules, addRule, getRule, renderRulesBlock, assertNotHumanLayer } from './rules.mjs'
import { consolidate } from './consolidate.mjs'

const DIR = 'D:/ai content/ds/_out/elys-rules'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[1] 人写层：写入与读取\n')
const st = ElysStore.create(DIR + '/r.elys')
{
  addRule(st, { id: 'no-proxy-local', val: '访问本地服务必须设 NO_PROXY', scope: 'global' })
  addRule(st, { id: 'answer-first', val: '先给结论，再给理由', scope: 'global', priority: 5 })
  const rules = listRules(st.readAll())
  ok('两条规则都在', rules.length === 2, String(rules.length))
  ok('按 priority 排序', rules[0].id === 'answer-first', rules.map((r) => r.id).join(','))
  ok('可按 id 取', getRule(st.readAll(), 'no-proxy-local')?.val.includes('NO_PROXY'))
}

console.log('\n[2] 改规则 = 追加 + supersedes（历史不改写）\n')
{
  const before = st.readAll().length
  addRule(st, { id: 'no-proxy-local', val: '访问本地服务必须设 NO_PROXY 且仅用在 4173 端口', scope: 'global' })
  const all = st.readAll()
  ok('追加了新记录', all.length === before + 1)
  ok('旧记录仍在账本', all.filter((r) => r.cls === 'rule').length === 3)
  const active = listRules(all)
  ok('生效的是新版', active.find((r) => r.supersedes === 'no-proxy-local')?.val.includes('4173'))
  ok('旧版不再生效', !active.some((r) => r.id === 'no-proxy-local'))
}

console.log('\n[3] 渲染注入块\n')
{
  const block = renderRulesBlock(listRules(st.readAll()))
  ok('含标题', block.includes('【规则】'), block.slice(0, 40))
  ok('含内容', block.includes('4173'), block.slice(0, 80))
  ok('无规则时为空串', renderRulesBlock([]) === '')
}

console.log('\n[4] 巩固器不可触碰人写层\n')
{
  const ruleCountBefore = st.readAll().filter((r) => r.cls === 'rule').length
  // 造点事件让它有事可做
  st.append({ cls: 'msg', id: 't1', role: 'user' })
  st.append({ cls: 'note', in: 't1', role: 'user', val: '测试巩固' })
  st.append({ cls: 'ret', of: 'c1', status: 'ok', val: 'ok' })
  const fakeAdapter = {
    complete: async () => ({ text: JSON.stringify({ summary: '巩固摘要', entities: ['测试实体'], conclusions: ['结论一条'], relations: [] }), usage: {}, latencyMs: 1 }),
  }
  await consolidate({ store: st, adapter: fakeAdapter })
  const after = st.readAll()
  ok('规则条数未变', after.filter((r) => r.cls === 'rule').length === ruleCountBefore,
    `${ruleCountBefore} → ${after.filter((r) => r.cls === 'rule').length}`)
  ok('巩固写了语义节点', after.some((r) => String(r.id).startsWith('sem-')))
  // 守门员直接测
  let threw = false
  try { assertNotHumanLayer({ cls: 'rule', id: 'x', val: 'y' }, 'consolidator') } catch { threw = true }
  ok('守门员拒绝写 rule', threw)
  let okRead = true
  try { assertNotHumanLayer({ cls: 'note', val: 'x' }) } catch { okRead = false }
  ok('守门员放行普通记录', okRead)
}

console.log('\n[5] API 可写：直接追加规则\n')
{
  // 模拟"API 调用"走同一入口
  const seq = addRule(st, { id: 'api-rule', val: '由 API 写入的规则', scope: 'project' })
  ok('API 写入成功', typeof seq === 'number' && seq > 0, String(seq))
  ok('立即可读', !!getRule(st.readAll(), 'api-rule'))
}

console.log('\n[6] 注入顺序：规则在最前\n')
{
  const st2 = ElysStore.create(DIR + '/l.elys')
  addRule(st2, { id: 'r1', val: '必须在回答前先确认时间', scope: 'global' })
  st2.append({ cls: 'note', id: 'sem-2', role: 'assistant', val: '语义节点：某结论', 'from.1': 1 })
  st2.append({ cls: 'msg', id: 't3', role: 'user' })
  st2.append({ cls: 'note', in: 't3', role: 'user', val: '当前用户提问' })
  const loop = new Loop({ store: st2, model: { complete: async () => ({ text: 'ok' }) }, tools: {}, artifactDir: DIR + '/a' })
  const msgs = loop.buildMessages('t3', '随便问')
  const sysContent = msgs[0].content
  const allText = msgs.map((m) => m.content || '').join('\n')
  const iRule = allText.indexOf('【规则】')
  const iRecall = allText.indexOf('【已知结论】')
  const iUser = allText.indexOf('当前用户提问')
  ok('规则在 system 且在用户消息之前', msgs[0].role === 'system' && sysContent.includes('【规则】') && iRule >= 0 && iRule < iUser, `rule@${iRule} user@${iUser}`)
  ok('召回在规则之后', iRecall === -1 || iRule < iRecall, `rule@${iRule} recall@${iRecall}`)

  const loopProse = new Loop({ store: st2, model: { complete: async () => ({ text: 'ok' }) }, tools: {}, artifactDir: DIR + '/a', budget: { projectionFormat: 'prose' } })
  const proseMsgs = loopProse.buildMessages('t3', '随便问')
  const pContent = proseMsgs[0].content
  ok('prose 模式规则在近期上下文之前', proseMsgs.length === 1 && pContent.indexOf('【近期上下文】') > pContent.indexOf('【规则】'))
  st2.close()
}

st.close()
console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
