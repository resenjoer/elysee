// test-effects.mjs —— 效果闸门 + 人批（新契约 2026-11-21）
// readonly 放行 / write 留痕 / destructive 走审批（或完全权限跳过）
import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'

const DIR = 'D:/ai content/ds/_out/elys-d5'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

const mk = (name, { toolDef = {}, budget = {} } = {}) => {
  const st = ElysStore.create(`${DIR}/${name}.elys`)
  let i = 0
  const model = { complete: async () => (i++ === 0
    ? { toolCalls: [{ id: 'c1', name: 'target', arguments: {} }] }
    : { text: 'done' }) }
  const tools = { target: Object.assign({ run: () => ({ ok: true }) }, toolDef) }
  const loop = new Loop({ store: st, model, tools, artifactDir: DIR + '/' + name, budget })
  return { st, loop }
}

console.log('\n[效果闸门 + 审批]\n')

/* 1. readonly */
{
  const { st, loop } = mk('ro', { toolDef: { effects: 'readonly' } })
  await loop.runTurn('读')
  const ret = st.readAll().find((r) => r.cls === 'ret')
  ok('readonly 直接执行', ret.status === 'ok', ret.status)
  st.close()
}

/* 2. destructive：无审批回调 → 拦截 */
{
  const { st, loop } = mk('d1', { toolDef: { effects: 'destructive' } })
  await loop.runTurn('破坏')
  const ret = st.readAll().find((r) => r.cls === 'ret')
  ok('无审批时拦截', ret.status === 'err', ret.status)
  const ev = st.readAll().find((r) => r.cls === 'ev' && r.src === 'approval')
  ok('留下审批记录', !!ev && String(ev.detail).includes('denied'), JSON.stringify(ev))
  st.close()
}

/* 3. destructive：人批同意 → 执行 */
{
  let asked = null
  const { st, loop } = mk('d2', {
    toolDef: { effects: 'destructive' },
    budget: { approve: async (req) => { asked = req; return true } },
  })
  await loop.runTurn('破坏')
  const ret = st.readAll().find((r) => r.cls === 'ret')
  ok('批准后执行', ret.status === 'ok', ret.status)
  ok('审批请求带工具名', asked && asked.tool === 'target', JSON.stringify(asked))
  const ev = st.readAll().find((r) => r.cls === 'ev' && String(r.detail || '').includes('approved'))
  ok('记录已批准', !!ev, JSON.stringify(ev))
  st.close()
}

/* 4. destructive：人批拒绝 → 拦截 */
{
  const { st, loop } = mk('d3', {
    toolDef: { effects: 'destructive' },
    budget: { approve: async () => false },
  })
  await loop.runTurn('破坏')
  const ret = st.readAll().find((r) => r.cls === 'ret')
  ok('拒绝后拦截', ret.status === 'err', ret.status)
  st.close()
}

/* 5. 完全权限：不问直接执行 */
{
  let asked = false
  const { st, loop } = mk('d4', {
    toolDef: { effects: 'destructive' },
    budget: { fullAccess: true, approve: async () => { asked = true; return false } },
  })
  await loop.runTurn('破坏')
  const ret = st.readAll().find((r) => r.cls === 'ret')
  ok('完全权限直接执行', ret.status === 'ok', ret.status)
  ok('没有发起审批', asked === false)
  st.close()
}

/* 6. write 放行但留痕 */
{
  const { st, loop } = mk('w1', { toolDef: { effects: 'write' } })
  await loop.runTurn('写')
  const ret = st.readAll().find((r) => r.cls === 'ret')
  const ev = st.readAll().find((r) => r.cls === 'ev' && String(r.detail || '').includes('write-effect'))
  ok('write 执行成功', ret.status === 'ok', ret.status)
  ok('write 留痕', !!ev, JSON.stringify(ev))
  st.close()
}

/* 7. write 被禁 */
{
  const { st, loop } = mk('w2', { toolDef: { effects: 'write' }, budget: { policy: { allowWrite: false } } })
  await loop.runTurn('写')
  const ret = st.readAll().find((r) => r.cls === 'ret')
  ok('allowWrite=false 拦截', ret.status === 'err', ret.status)
  st.close()
}

/* 8. 未声明 effects → 视同 write */
{
  const { st, loop } = mk('u1', { toolDef: {}, budget: { policy: { allowWrite: false } } })
  await loop.runTurn('未声明')
  const ret = st.readAll().find((r) => r.cls === 'ret')
  ok('未声明按 write 处理', ret.status === 'err', ret.status)
  st.close()
}

/* 9. destructiveMode=allow 时不问 */
{
  const { st, loop } = mk('d5', { toolDef: { effects: 'destructive' }, budget: { destructive: 'allow' } })
  await loop.runTurn('破坏')
  const ret = st.readAll().find((r) => r.cls === 'ret')
  ok('mode=allow 直接执行', ret.status === 'ok', ret.status)
  st.close()
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
