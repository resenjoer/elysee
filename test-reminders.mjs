// test-reminders.mjs —— 事件附言（CC 式：事件 → 四段式提示，紧跟结果）
import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { EVENTS, annotationFor, classifyResult } from './reminders.mjs'

const DIR = 'D:/ai content/ds/_out/elys-rem'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[1] 事件 → 附言（四段式）\n')
{
  const t = annotationFor(EVENTS.BLOCKED, { reason: 'destructive' })
  ok('被拦：说清没执行', /没有执行|没执行/.test(t), t.slice(0, 40))
  ok('被拦：禁止绕过', /不要绕过/.test(t))
  ok('被拦：给替代/兜底', /交回用户|等价做法/.test(t))

  const a = annotationFor(EVENTS.ARTIFACT, { ref: 'a27' })
  ok('工件：说明只有形状', /形状/.test(a), a.slice(0, 40))
  ok('工件：给指针用法', /read_artifact/.test(a))
  ok('工件：禁止误判截断', /不要.*截断|截断了/.test(a))

  const to = annotationFor(EVENTS.TIMEOUT, { tool: 'x', timeoutMs: 30000 })
  ok('超时：说清没结果', /没有拿到结果/.test(to))
  ok('超时：禁止原样重试', /不要原样重试/.test(to))
}

console.log('\n[2] 结果分类\n')
{
  ok('超时被识别', classifyResult({ status: 'err', error: '命令超时（30000ms）' })?.event === EVENTS.TIMEOUT)
  ok('未知工具被识别', classifyResult({ status: 'err', error: 'unknown tool: foo' })?.event === EVENTS.UNKNOWN_TOOL)
  ok('拦截被识别', classifyResult({ status: 'err', error: 'blocked: x is destructive' })?.event === EVENTS.BLOCKED)
  ok('不存在被识别', classifyResult({ status: 'err', error: 'ENOENT: no such file' })?.event === EVENTS.NOT_FOUND)
  ok('工件被识别', classifyResult({ status: 'ok', artifactRef: 'a1', result: 'list[3]' })?.event === EVENTS.ARTIFACT)
  ok('空结果被识别', classifyResult({ status: 'ok', result: '' })?.event === EVENTS.EMPTY)
  ok('正常结果不附言', classifyResult({ status: 'ok', result: 'ok' }) === null)
}

console.log('\n[3] 接进循环：附言紧跟结果、落进账本\n')
{
  const st = ElysStore.create(DIR + '/l.elys')
  let n = 0
  const model = { complete: async () => (n++ === 0
    ? { toolCalls: [{ id: 'c1', name: 'boom', arguments: {} }] }
    : { text: 'done' }) }
  const tools = { boom: { effects: 'readonly', run: () => { throw new Error('ENOENT: no such file') } } }
  const loop = new Loop({ store: st, model, tools, artifactDir: DIR + '/a' })
  await loop.runTurn('触发一个不存在')

  const recs = st.readAll()
  const retIdx = recs.findIndex((r) => r.cls === 'ret')
  const annIdx = recs.findIndex((r) => r.cls === 'note' && r.role === 'system')
  ok('写了 ret', retIdx >= 0)
  ok('写了系统附言', annIdx >= 0, JSON.stringify(recs.map((r) => r.cls)))
  ok('附言紧跟结果之后', annIdx === retIdx + 1, `ret@${retIdx} ann@${annIdx}`)
  ok('附言内容对得上事件', /不存在/.test(String(recs[annIdx].val)), String(recs[annIdx].val).slice(0, 50))
  st.close()
}

console.log('\n[4] 可关闭\n')
{
  const st = ElysStore.create(DIR + '/off.elys')
  let n = 0
  const model = { complete: async () => (n++ === 0 ? { toolCalls: [{ id: 'c1', name: 'boom', arguments: {} }] } : { text: 'done' }) }
  const tools = { boom: { effects: 'readonly', run: () => { throw new Error('ENOENT: x') } } }
  const loop = new Loop({ store: st, model, tools, artifactDir: DIR + '/b', budget: { reminders: false } })
  await loop.runTurn('x')
  ok('关闭后无系统附言', !st.readAll().some((r) => r.cls === 'note' && r.role === 'system'))
  st.close()
}

console.log('\n[5] 会话级事件（CC 的 session-reminder 那一类）\n')
{
  const { SESSION_EVENTS, sessionAnnotationFor } = await import('./reminders.mjs')
  const r = sessionAnnotationFor(SESSION_EVENTS.RESUMED, { orphans: 2 })
  ok('恢复：说明有中断', /中断/.test(r) && /2/.test(r), r.slice(0, 50))
  ok('恢复：禁止当成失败', /不要.*失败/.test(r))
  const w = sessionAnnotationFor(SESSION_EVENTS.WINDOW_TRUNCATED, { dropped: 40 })
  ok('窗口：说明看不全', /不在你.*视野/.test(w), w.slice(0, 40))
  ok('窗口：禁止断言没发生', /不要断言/.test(w))
  const b = sessionAnnotationFor(SESSION_EVENTS.BUDGET_EXHAUSTED, { reason: 'max_steps' })
  ok('预算：说明被截断', /截断/.test(b) && /不是任务做完/.test(b), b.slice(0, 50))
  ok('预算：禁止说已完成', /不要说"已完成"/.test(b))
  const l = sessionAnnotationFor(SESSION_EVENTS.LOOP_DETECTED, { tool: 'list' })
  ok('熔断：点名工具', /list/.test(l))
  const lw = sessionAnnotationFor(SESSION_EVENTS.LOOP_WARNING, { tools: ['write_file', 'exec'], cycleLen: 1, reason: '零进展周期 1 步重复' })
  ok('循环软提醒：点出工具序列与进展未变', /write_file/.test(lw) && /exec/.test(lw) && /几乎未变/.test(lw), lw)
  ok('循环软提醒：禁止原样重复或微调重跑', /禁止继续原样重复/.test(lw) && /微调/.test(lw))
  ok('循环软提醒：要求换路并提示下次熔断', /不同/.test(lw) && /自动熔断中止/.test(lw))
  const m = sessionAnnotationFor(SESSION_EVENTS.MODEL_ERROR, { error: 'network' })
  ok('模型错误：说明没走完', /没走完/.test(m))
  const a = sessionAnnotationFor(SESSION_EVENTS.ARTIFACT_MISSING, { ref: 'a9' })
  ok('工件丢失：给还原命令', /restore a9/.test(a), a.slice(0, 60))
}

console.log('\n[6] 会话级附言进账本（恢复检测）\n')
{
  const st2 = ElysStore.create(DIR + '/resume.elys')
  st2.append({ cls: 'msg', id: 't1', role: 'user' })
  st2.append({ cls: 'call', id: 'c9', in: 't1', tool: 'x' })   // 故意没有 ret
  st2.append({ cls: 'note', in: 't1', role: 'user', val: '旧的' })

  const loop2 = new Loop({ store: st2, model: { complete: async () => ({ text: 'ok' }) }, tools: {}, artifactDir: DIR + '/r' })
  await loop2.runTurn('新的一轮')
  const sys = st2.readAll().filter((r) => r.cls === 'note' && r.role === 'system')
  ok('写了恢复附言', sys.some((r) => /中断/.test(String(r.val))), JSON.stringify(sys.map((r) => String(r.val).slice(0, 30))))
  st2.close()
}

console.log('\n[7] 预算耗尽会留话\n')
{
  const st3 = ElysStore.create(DIR + '/budget.elys')
  let n = 0
  const model = { complete: async () => ({ toolCalls: [{ id: 'c' + (++n), name: 'echo', arguments: { msg: 'x' + n } }] }) }
  const tools = { echo: { effects: 'readonly', run: (a) => a } }
  const loop3 = new Loop({ store: st3, model, tools, artifactDir: DIR + '/c', budget: { maxSteps: 2, maxToolCalls: 2 } })
  await loop3.runTurn('跑不完')
  const sys = st3.readAll().filter((r) => r.cls === 'note' && r.role === 'system')
  ok('写了预算附言', sys.some((r) => /截断/.test(String(r.val))), JSON.stringify(sys.map((r) => String(r.val).slice(0, 30))))
  st3.close()
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
