// test-loop.mjs —— 主循环测试（带假模型，不联网）
import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'

const DIR = 'D:/ai content/ds/_out/elys-loop'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

const mkStore = (name) => ElysStore.create(`${DIR}/${name}.elys`)

/** 假模型：按脚本依次返回 */
const scripted = (script) => {
  let i = 0
  return { complete: async () => script[i++] ?? { text: '(end)' } }
}

const tools = {
  echo: { effects: 'readonly', run: (a) => ({ echoed: a.msg }) },
  big: { effects: 'readonly', run: () => 'x'.repeat(20000) },   // 超过内联上限（~12000 字符）
  boom: { effects: 'readonly', run: () => { throw new Error('tool exploded') } },
  slow: { effects: 'readonly', timeoutMs: 50, run: () => new Promise((r) => setTimeout(() => r('late'), 500)) },
}

/* ---------- 1. 纯文本回合 ---------- */
console.log('\n[1] 纯文本回合')
{
  const st = mkStore('t1')
  const loop = new Loop({ store: st, model: scripted([{ text: '你好' }]), tools, artifactDir: DIR + '/a1' })
  const r = await loop.runTurn('打个招呼')
  ok('stopReason=completed', r.stopReason === 'completed', r.stopReason)
  ok('steps=1', r.steps === 1, 'steps=' + r.steps)
  const recs = st.readAll()
  ok('记录: msg + note + note + ev', recs.length === 4, 'len=' + recs.length)
  ok('assistant 文本落盘', recs.some((x) => x.cls === 'note' && x.val === '你好'))
  st.close()
}

/* ---------- 2. 一次工具调用 ---------- */
console.log('\n[2] 一次工具调用')
{
  const st = mkStore('t2')
  const loop = new Loop({
    store: st,
    model: scripted([
      { toolCalls: [{ id: 'c1', name: 'echo', arguments: { msg: 'hi' } }] },
      { text: '完成' },
    ]),
    tools, artifactDir: DIR + '/a2',
  })
  const r = await loop.runTurn('调用一次')
  ok('steps=2', r.steps === 2, 'steps=' + r.steps)
  ok('toolCalls=1', r.toolCalls === 1)
  const recs = st.readAll()
  const call = recs.find((x) => x.cls === 'call')
  const ret = recs.find((x) => x.cls === 'ret')
  ok('call 落在账本', !!call && call.tool === 'echo')
  ok('call 带 in=turnId', call.in === r.turnId, `${call.in} vs ${r.turnId}`)
  ok('ret.of 指回 call', ret.of === 'c1', ret.of)
  ok('ret 内容正确', String(ret.val).includes('hi'), String(ret.val))
  ok('seq 单调', recs.every((x, i) => i === 0 || x.seq > recs[i - 1].seq))
  st.close()
}

/* ---------- 3. 工具抛错 ---------- */
console.log('\n[3] 工具抛错')
{
  const st = mkStore('t3')
  const loop = new Loop({
    store: st,
    model: scripted([
      { toolCalls: [{ id: 'c1', name: 'boom', arguments: {} }] },
      { text: '失败但继续' },
    ]),
    tools, artifactDir: DIR + '/a3',
  })
  await loop.runTurn('试错')
  const ret = st.readAll().find((x) => x.cls === 'ret')
  ok('ret.status=err', ret.status === 'err', ret.status)
  ok('错误信息落盘', String(ret.val).includes('exploded'), String(ret.val))
  ok('带 ev 证据', !!ret.ev, String(ret.ev))
  st.close()
}

/* ---------- 4. 大结果落工件 ---------- */
console.log('\n[4] 大结果落工件')
{
  const st = mkStore('t4')
  const loop = new Loop({
    store: st,
    model: scripted([
      { toolCalls: [{ id: 'c1', name: 'big', arguments: {} }] },
      { text: 'ok' },
    ]),
    tools, artifactDir: DIR + '/a4',
  })
  await loop.runTurn('大结果')
  const recs = st.readAll()
  const art = recs.find((x) => x.cls === 'art')
  const ret = recs.find((x) => x.cls === 'ret')
  ok('生成 art 记录', !!art, JSON.stringify(art))
  ok('art.bytes=20000', art && art.bytes === 20000, String(art && art.bytes))
  ok('ret 带 ref', ret.ref === art.id, `${ret.ref} vs ${art.id}`)
  ok('ret.val 被截断', String(ret.val).length <= 200, 'len=' + String(ret.val).length)
  ok('工件文件存在', fs.existsSync(DIR + '/a4/' + art.id + '.json'))
  st.close()
}

/* ---------- 5. 步数预算 ---------- */
console.log('\n[5] 步数预算')
{
  const st = mkStore('t5')
  const always = { complete: async () => ({ toolCalls: [{ id: 'c' + Date.now(), name: 'echo', arguments: { msg: 'x' } }] }) }
  const loop = new Loop({ store: st, model: always, tools, artifactDir: DIR + '/a5', budget: { maxSteps: 3, maxToolCalls: 99 } })
  const r = await loop.runTurn('无限循环')
  ok('stopReason=max_steps', r.stopReason === 'max_steps', r.stopReason)
  ok('steps=3', r.steps === 3, 'steps=' + r.steps)
  st.close()
}

/* ---------- 6. 工具次数预算 ---------- */
console.log('\n[6] 工具次数预算')
{
  const st = mkStore('t6')
  const many = { complete: async () => ({ toolCalls: [{ id: 'c' + Math.random(), name: 'echo', arguments: { msg: 'y' } }] }) }
  const loop = new Loop({ store: st, model: many, tools, artifactDir: DIR + '/a6', budget: { maxSteps: 99, maxToolCalls: 2 } })
  const r = await loop.runTurn('刷工具')
  ok('stopReason=max_tool_calls', r.stopReason === 'max_tool_calls', r.stopReason)
  ok('toolCalls=2', r.toolCalls === 2, 'tools=' + r.toolCalls)
  st.close()
}

/* ---------- 7. 超时 ---------- */
console.log('\n[7] 工具超时')
{
  const st = mkStore('t7')
  const loop = new Loop({
    store: st,
    model: scripted([
      { toolCalls: [{ id: 'c1', name: 'slow', arguments: {} }] },
      { text: 'done' },
    ]),
    tools, artifactDir: DIR + '/a7',
  })
  await loop.runTurn('慢工具')
  const ret = st.readAll().find((x) => x.cls === 'ret')
  ok('超时记为 err', ret.status === 'err', ret.status)
  ok('信息含 timeout', String(ret.val).includes('timeout'), String(ret.val))
  st.close()
}

/* ---------- 8. 崩溃恢复：call 无 ret ---------- */
console.log('\n[8] 崩溃恢复')
{
  const st = mkStore('t8')
  st.append({ cls: 'msg', id: 't9', role: 'user' }, { validate: true })
  st.append({ cls: 'call', id: 'cX', in: 't9', tool: 'echo' }, { validate: true }) // 没有 ret
  st.close()

  const st2 = ElysStore.open(`${DIR}/t8.elys`)
  const loop = new Loop({ store: st2, model: scripted([{ text: 'ok' }]), tools, artifactDir: DIR + '/a8' })
  const fixed = loop.resume()
  ok('补了 1 条', fixed === 1, 'fixed=' + fixed)
  const ret = st2.readAll().find((x) => x.cls === 'ret')
  ok('补的是 interrupted', ret.status === 'interrupted', ret.status)
  ok('指回原 call', ret.of === 'cX', ret.of)
  st2.close()
}

/* ---------- 9. 中断信号 ---------- */
console.log('\n[9] 中断信号')
{
  const st = mkStore('t9')
  const ac = new AbortController()
  const loop = new Loop({ store: st, model: scripted([{ text: 'x' }]), tools, artifactDir: DIR + '/a9' })
  ac.abort()
  const r = await loop.runTurn('立刻中断', { signal: ac.signal })
  ok('stopReason=aborted', r.stopReason === 'aborted', r.stopReason)
  ok('不产生 assistant note', !st.readAll().some((x) => x.cls === 'note' && x.role === 'assistant'))
  st.close()
}

/* ---------- 10. 全回合校验 ---------- */
console.log('\n[10] 回合产物通过校验器')
{
  const { validate } = await import('./validate.mjs')
  const text = fs.readFileSync(`${DIR}/t2.elys`, 'utf8')
  const v = validate(text)
  ok('t2 校验通过', v.ok, v.errors.join('; '))
  ok('记录数 > 0', v.count > 0, 'count=' + v.count)
  ok('无警告', v.warnings.length === 0, v.warnings.join('; '))
}

console.log('\n[11] 工具参数 schema 必须透传给模型')
{
  const st = mkStore('t11')
  let seen = null
  const spy = { complete: async (req) => { seen = req; return { text: 'ok' } } }
  const loop = new Loop({
    store: st,
    model: spy,
    tools: {
      echo: {
        effects: 'readonly', description: '回显',
        parameters: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
        run: (a) => a,
      },
    },
    artifactDir: DIR + '/a11',
  })
  await loop.runTurn('测参数透传')
  const t = seen && seen.tools && seen.tools[0]
  ok('model 收到 tools', !!t, JSON.stringify(seen && seen.tools))
  ok('parameters 透传', t && t.parameters && t.parameters.required && t.parameters.required[0] === 'msg', JSON.stringify(t && t.parameters))
  st.close()
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
