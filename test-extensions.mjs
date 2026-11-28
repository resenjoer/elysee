// test-extensions.mjs —— 可关闭的扩展/端口契约
import { createPort, emptyPort, SURFACES } from './port.mjs'
import { loadExtensions, disabledPort } from './extensions.mjs'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import fs from 'node:fs'

const DIR = 'D:/ai content/ds/_out/elys-ext'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[1] 端口：能力自述\n')
{
  const empty = emptyPort()
  ok('空端口没有能力', empty.capabilities().length === 0, JSON.stringify(empty.capabilities()))
  ok('空端口 can([])=true', empty.can([]).ok === true)
  ok('空端口缺 approval', empty.can(['approval']).ok === false)

  const full = createPort({
    tools: { a: {} },
    approval: async () => true,
    sandbox: () => () => {},
    projection: () => {},
    events: () => {},
  })
  ok('完整端口满能力', full.can(SURFACES).ok === true, JSON.stringify(full.capabilities()))
  ok('端口被冻结', Object.isFrozen(full))
}

console.log('\n[2] 总开关：关掉就什么都不加载\n')
{
  let called = false
  const r = await loadExtensions({
    port: emptyPort(),
    enabled: false,
    extensions: [{ name: 'dsh', requires: [], setup: () => { called = true } }],
  })
  ok('没有执行 setup', called === false)
  ok('loaded 为空', r.loaded.length === 0)
  ok('报告被跳过', String(r.skipped).includes('disabled'), JSON.stringify(r))
}

console.log('\n[3] 能力协商：供不上就拒绝，不半残运行\n')
{
  const port = createPort({ tools: {} })   // 只有 tools
  const r = await loadExtensions({
    port,
    extensions: [
      { name: 'need-approval', requires: ['approval'], setup: () => 'x' },
      { name: 'need-tools', requires: ['tools'], setup: () => 'ok' },
    ],
  })
  ok('缺能力被拒', r.failed.some((f) => f.name === 'need-approval'), JSON.stringify(r.failed))
  ok('拒绝原因写清缺什么', String(r.failed[0].reason).includes('approval'), r.failed[0].reason)
  ok('满足的照常加载', r.loaded.includes('need-tools'), JSON.stringify(r.loaded))
}

console.log('\n[4] optional 扩展：缺能力静默跳过\n')
{
  const r = await loadExtensions({
    port: createPort({}),
    extensions: [{ name: 'soft', requires: ['sandbox'], optional: true, setup: () => 'x' }],
  })
  ok('不报失败', r.failed.length === 0, JSON.stringify(r.failed))
  ok('也不加载', r.loaded.length === 0)
}

console.log('\n[5] setup 抛错：算失败，不吞掉\n')
{
  const r = await loadExtensions({
    port: createPort({}),
    extensions: [{ name: 'boom', setup: () => { throw new Error('炸了') } }],
  })
  ok('记录失败', r.failed.some((f) => f.name === 'boom' && f.reason.includes('炸了')), JSON.stringify(r.failed))
}

console.log('\n[6] 关闭状态下：内核行为完全不变\n')
{
  const st = ElysStore.create(DIR + '/off.elys')
  const loop = new Loop({ store: st, model: { complete: async () => ({ text: 'ok' }) }, tools: {}, artifactDir: DIR + '/a' })
  await loop.runTurn('关掉扩展后照常工作')
  const recs = st.readAll()
  ok('账本照常写入', recs.length >= 3, String(recs.length))
  const kinds = new Set(recs.map((r) => r.cls))
  ok('没有引入新记录类型', [...kinds].every((k) => ['msg', 'note', 'ev'].includes(k)), JSON.stringify([...kinds]))
  st.close()
}

console.log('\n[7] disabledPort = 完全空\n')
{
  ok('disabledPort 无能力', disabledPort().capabilities().length === 0)
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
