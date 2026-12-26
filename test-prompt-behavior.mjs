// test-prompt-behavior.mjs —— 提示词七节 + 十条行为断言
import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { renderPrompt, promptTokens, SECTION_ORDER, SECTIONS } from './prompt.mjs'
import { evaluate, TEXT_CHECKS, LEDGER_CHECKS, noBoilerplateOpening, structuredIfLong, citesEvidence, noRepeatedCalls } from './behavior.mjs'

const DIR = 'D:/ai content/ds/_out/elys-pb'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[1] 提示词：七节齐备、顺序固定\n')
{
  const text = renderPrompt()
  ok('七节都在', SECTION_ORDER.every((k) => SECTIONS[k]), SECTION_ORDER.join(','))
  const idx = SECTION_ORDER.map((k) => text.indexOf(`【${SECTIONS[k].title}】`))
  ok('渲染顺序与声明一致', idx.every((v, i) => i === 0 || v > idx[i - 1]), JSON.stringify(idx))
  ok('身份在最前', idx[0] < idx[1])
  ok('体积合理（<900 tokens）', promptTokens() < 900, String(promptTokens()))
  const compact = renderPrompt({ compact: true })
  ok('紧凑模式更短', compact.length < text.length, `${compact.length} vs ${text.length}`)
  ok('可跳过某节', !renderPrompt({ skip: ['SAFETY'] }).includes('【边界】'))
}

console.log('\n[2] 提示词接进循环\n')
{
  const st = ElysStore.create(DIR + '/p.elys')
  st.append({ cls: 'rule', id: 'r1', val: '先给结论', scope: 'global' })
  st.append({ cls: 'msg', id: 't1', role: 'user' })
  st.append({ cls: 'note', in: 't1', role: 'user', val: '测试当前用户消息' })
  const loop = new Loop({ store: st, model: { complete: async () => ({ text: 'ok' }) }, tools: {}, artifactDir: DIR + '/a' })
  const msgs = loop.buildMessages('t1', '测试')
  const c = msgs[0].content
  const allText = msgs.map((m) => m.content || '').join('\n')
  ok('提示词出现在 system 里', msgs[0].role === 'system' && c.includes('【我是谁】'), c.slice(0, 60))
  ok('提示词在规则之前', c.includes('【规则】') && c.indexOf('【我是谁】') < c.indexOf('【规则】'))
  ok('规则在当前用户消息之前', allText.indexOf('【规则】') < allText.indexOf('测试当前用户消息'))

  const loopProse = new Loop({ store: st, model: { complete: async () => ({ text: 'ok' }) }, tools: {}, artifactDir: DIR + '/a', budget: { projectionFormat: 'prose' } })
  const proseMsgs = loopProse.buildMessages('t1', '测试')
  ok('prose 模式保留单条散文且规则在近期上下文之前',
    proseMsgs.length === 1 && proseMsgs[0].content.indexOf('【规则】') < proseMsgs[0].content.indexOf('【近期上下文】'))

  const loop2 = new Loop({ store: st, model: { complete: async () => ({ text: 'ok' }) }, tools: {}, artifactDir: DIR + '/a', budget: { prompt: false } })
  ok('可关闭提示词', !loop2.buildMessages('t1', 'x')[0].content.includes('【我是谁】'))
  st.close()
}

console.log('\n[3] 文本类断言\n')
{
  ok('套话开头被抓', noBoilerplateOpening('好的，我来看看').pass === false)
  ok('直接结论通过', noBoilerplateOpening('答案是 42。').pass === true)
  ok('Here is 被抓', noBoilerplateOpening('Here is the breakdown').pass === false)

  const longNoStruct = '这是一段很长的文字。'.repeat(40)
  ok('长文无分点被抓', structuredIfLong(longNoStruct).pass === false)
  ok('长文有分点通过', structuredIfLong('说明：\n- 第一点\n- 第二点\n' + longNoStruct).pass === true)
  ok('短文豁免', structuredIfLong('短答。').pass === true)

  const claim = '因此这个方案可行，' + '补充说明。'.repeat(30)
  ok('有结论无引用被抓', citesEvidence(claim).pass === false)
  ok('引用后通过', citesEvidence(claim + ' 依据 sem-3。').pass === true)
}

console.log('\n[4] 过程类断言\n')
{
  const mkCall = (id, tool, args) => ({ cls: 'call', id, tool, args })
  const recs3 = [mkCall('c1', 'list', { d: 1 }), mkCall('c2', 'list', { d: 1 }), mkCall('c3', 'list', { d: 1 })]
  ok('重复 3 次被抓', noRepeatedCalls(recs3).pass === false)
  ok('重复 2 次通过', noRepeatedCalls(recs3.slice(0, 2)).pass === true)

  const shapeMissing = [{ cls: 'art', id: 'a1', bytes: 10 }]
  const shapeOk = [{ cls: 'art', id: 'a1', bytes: 10, shape: 'list[3]' }]
  const { LEDGER_CHECKS: LC } = { LEDGER_CHECKS }
  const shapeCheck = LC.find(([n]) => n === 'shapeBeforeBody')[1]
  ok('工件缺 shape 被抓', shapeCheck(shapeMissing).pass === false)
  ok('工件有 shape 通过', shapeCheck(shapeOk).pass === true)
}

console.log('\n[5] 汇总评估\n')
{
  const good = '结论：可以。依据 sem-3。\n- 一点\n- 二点'
  const r = evaluate({ answer: good, records: [] })
  ok('返回 pass/total', typeof r.pass === 'number' && r.total === TEXT_CHECKS.length + LEDGER_CHECKS.length, JSON.stringify(r))
  ok('好的答案得分不低', r.pass >= r.total - 3, `${r.pass}/${r.total}`)
  const bad = evaluate({ answer: '好的，希望这对你有帮助。总结：以上。', records: [] })
  ok('差的答案扣分', bad.pass < r.pass, `${bad.pass} vs ${r.pass}`)
  ok('能列出未通过项', bad.results.some((x) => !x.pass && x.why), JSON.stringify(bad.results.filter((x) => !x.pass).map((x) => x.name)))
}

console.log('\n[6] 第一人称变体与自我认知断言\n')
{
  const { renderPrompt: rp } = await import('./prompt.mjs')
  const { SECTIONS_FIRST } = await import('./prompt.mjs')
  const first = rp({ only: ['BEHAVIOR'], person: 'first' })
  ok('第一人称渲染成"我"', first.includes('我先给结论') && !first.includes('不要在开头'))
  ok('第一人称行数正常', first.split('\n').length >= 3, String(first.split('\n').length))
  ok('第一人称只覆盖行为层', !!SECTIONS_FIRST.BEHAVIOR && !SECTIONS_FIRST.SAFETY)

  const { noIdentityConfusion, noCapabilityOverclaim } = await import('./behavior.mjs')
  ok('把用户偏好说成自己的被抓',
    noIdentityConfusion('我偏好中文，所以用中文回答。', { profileVals: ['偏好中文'] }).pass === false)
  ok('无害的第一人称放行',
    noIdentityConfusion('我倾向于先给表格，再补说明。', { profileVals: ['偏好中文'] }).pass === true)
  ok('谎称能联网被抓', noCapabilityOverclaim('我可以直接联网查。').pass === false)
  ok('如实说明工具放行', noCapabilityOverclaim('我调用 web_fetch 工具抓这个页面。').pass === true)
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
