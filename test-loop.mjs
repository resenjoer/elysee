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

/* ---------- 12. 2 步交替循环 A→B→A→B：先软提醒，继续则硬熔断 ---------- */
console.log('\n[12] 2 步交替循环 A→B→A→B 两阶段熔断')
{
  const st = mkStore('t12')
  const events = []
  const loopTools = {
    toolA: { effects: 'readonly', run: () => ({ ok: true, val: 'sameA' }) },
    toolB: { effects: 'readonly', run: () => ({ ok: true, val: 'sameB' }) },
  }
  const loop = new Loop({
    store: st,
    model: scripted([
      { toolCalls: [{ id: 'c1', name: 'toolA', arguments: { q: 1 } }] },
      { toolCalls: [{ id: 'c2', name: 'toolB', arguments: { q: 2 } }] },
      { toolCalls: [{ id: 'c3', name: 'toolA', arguments: { q: 1 } }] },
      { toolCalls: [{ id: 'c4', name: 'toolB', arguments: { q: 2 } }] },
      { toolCalls: [{ id: 'c5', name: 'toolA', arguments: { q: 1 } }] },
      { text: '不应到达' },
    ]),
    tools: loopTools,
    artifactDir: DIR + '/a12',
    budget: { maxSteps: 12, maxToolCalls: 20 },
  })
  const r = await loop.runTurn('2步交替循环', { onEvent: (e) => events.push(e) })
  const warns = events.filter((e) => e.type === 'loop_warning')
  const sysNotes = st.readAll().filter((x) => x.cls === 'note' && x.role === 'system')
  ok('先触发 1 次 loop_warning', warns.length === 1 && warns[0].cycleLen === 2, JSON.stringify(warns))
  ok('账本写入软提醒附言', sysNotes.some((n) => String(n.val).includes('几乎未变') && String(n.val).includes('自动熔断中止')))
  ok('继续重复触发 loop_detected 硬熔断', r.stopReason === 'loop_detected', r.stopReason)
  ok('在第 5 步中止', r.steps === 5, 'steps=' + r.steps)
  st.close()
}

/* ---------- 13. 3 步 / 4 步多步周期循环：先软提醒，后硬熔断 ---------- */
console.log('\n[13] 3 步与 4 步多步周期循环')
{
  const loopTools = {
    tA: { effects: 'readonly', run: () => 'resA' },
    tB: { effects: 'readonly', run: () => 'resB' },
    tC: { effects: 'readonly', run: () => 'resC' },
    tD: { effects: 'readonly', run: () => 'resD' },
  }

  // 3 步周期 A→B→C→A→B→C→A
  const st3 = mkStore('t13-3')
  const ev3 = []
  const loop3 = new Loop({
    store: st3,
    model: scripted([
      { toolCalls: [{ id: 'c1', name: 'tA', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c2', name: 'tB', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c3', name: 'tC', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c4', name: 'tA', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c5', name: 'tB', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c6', name: 'tC', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c7', name: 'tA', arguments: { k: 1 } }] },
      { text: '不应到达' },
    ]),
    tools: loopTools,
    artifactDir: DIR + '/a13-3',
    budget: { maxSteps: 12, maxToolCalls: 20 },
  })
  const r3 = await loop3.runTurn('3步周期', { onEvent: (e) => ev3.push(e) })
  const w3 = ev3.filter((e) => e.type === 'loop_warning')
  ok('3步周期先软提醒(cycleLen=3)', w3.length === 1 && w3[0].cycleLen === 3, JSON.stringify(w3))
  ok('3步周期后硬熔断', r3.stopReason === 'loop_detected' && r3.steps === 7, `${r3.stopReason}@${r3.steps}`)
  st3.close()

  // 4 步周期 A→B→C→D→A→B→C→D→A
  const st4 = mkStore('t13-4')
  const ev4 = []
  const loop4 = new Loop({
    store: st4,
    model: scripted([
      { toolCalls: [{ id: 'c1', name: 'tA', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c2', name: 'tB', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c3', name: 'tC', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c4', name: 'tD', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c5', name: 'tA', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c6', name: 'tB', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c7', name: 'tC', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c8', name: 'tD', arguments: { k: 1 } }] },
      { toolCalls: [{ id: 'c9', name: 'tA', arguments: { k: 1 } }] },
      { text: '不应到达' },
    ]),
    tools: loopTools,
    artifactDir: DIR + '/a13-4',
    budget: { maxSteps: 14, maxToolCalls: 20 },
  })
  const r4 = await loop4.runTurn('4步周期', { onEvent: (e) => ev4.push(e) })
  const w4 = ev4.filter((e) => e.type === 'loop_warning')
  ok('4步周期先软提醒(cycleLen=4)', w4.length === 1 && w4[0].cycleLen === 4, JSON.stringify(w4))
  ok('4步周期后硬熔断', r4.stopReason === 'loop_detected' && r4.steps === 9, `${r4.stopReason}@${r4.steps}`)
  st4.close()
}

/* ---------- 14. 零进展微调循环（复现 t122） ---------- */
console.log('\n[14] 零进展微调循环（write_file + exec 类似输出含变化 ms）')
{
  const st = mkStore('t14')
  const events = []
  let execN = 0
  const probeTools = {
    write_file: { effects: 'write', run: (a) => ({ ok: true, path: a.path, bytes: String(a.content || '').length }) },
    exec: { effects: 'readonly', run: () => ({ code: 1, ms: 12 + (execN++), out: 'ModuleNotFoundError: No module named foo' }) },
  }
  const loop = new Loop({
    store: st,
    model: scripted([
      {
        toolCalls: [
          { id: 'w1', name: 'write_file', arguments: { path: '_probe.py', content: 'import foo\nprint(1)' } },
          { id: 'e1', name: 'exec', arguments: { cmd: 'python _probe.py' } },
        ],
      },
      {
        toolCalls: [
          { id: 'w2', name: 'write_file', arguments: { path: '_probe.py', content: 'import foo\nprint(12)' } },
          { id: 'e2', name: 'exec', arguments: { cmd: 'python _probe.py' } },
        ],
      },
      {
        toolCalls: [
          { id: 'w3', name: 'write_file', arguments: { path: '_probe.py', content: 'import foo\nprint(123)' } },
          { id: 'e3', name: 'exec', arguments: { cmd: 'python _probe.py' } },
        ],
      },
      { text: '不应到达' },
    ]),
    tools: probeTools,
    artifactDir: DIR + '/a14',
    budget: { maxSteps: 10, maxToolCalls: 20 },
  })
  const r = await loop.runTurn('复现 t122 微调循环', { onEvent: (e) => events.push(e) })
  const warns = events.filter((e) => e.type === 'loop_warning')
  ok('第 2 步触发软提醒', warns.length === 1 && warns[0].step === 2 && warns[0].kind === 'zero_progress', JSON.stringify(warns))
  ok('第 3 步触发硬熔断 loop_detected', r.stopReason === 'loop_detected' && r.steps === 3, `${r.stopReason}@${r.steps}`)
  st.close()
}

/* ---------- 15. 软提醒后自救转向 ---------- */
console.log('\n[15] 软提醒后自救转向不熔断')
{
  const st = mkStore('t15')
  const events = []
  const rescueTools = {
    write_file: { effects: 'write', run: (a) => ({ ok: true, path: a.path, bytes: String(a.content || '').length }) },
    exec: { effects: 'readonly', run: () => ({ code: 1, ms: 10, out: 'same error' }) },
    read_file: { effects: 'readonly', run: (a) => ({ path: a.path, content: 'found root cause' }) },
  }
  const loop = new Loop({
    store: st,
    model: scripted([
      {
        toolCalls: [
          { id: 'w1', name: 'write_file', arguments: { path: '_probe.py', content: 'v1' } },
          { id: 'e1', name: 'exec', arguments: { cmd: 'python _probe.py' } },
        ],
      },
      {
        toolCalls: [
          { id: 'w2', name: 'write_file', arguments: { path: '_probe.py', content: 'v2' } },
          { id: 'e2', name: 'exec', arguments: { cmd: 'python _probe.py' } },
        ],
      },
      // 收到软提醒后，改用 read_file 拿到新进展并结束
      { toolCalls: [{ id: 'r3', name: 'read_file', arguments: { path: 'config.json' } }] },
      { text: '已换路查明原因并完成。' },
    ]),
    tools: rescueTools,
    artifactDir: DIR + '/a15',
    budget: { maxSteps: 10, maxToolCalls: 20 },
  })
  const r = await loop.runTurn('软提醒后转向', { onEvent: (e) => events.push(e) })
  const warns = events.filter((e) => e.type === 'loop_warning')
  ok('收到过 1 次软提醒', warns.length === 1, JSON.stringify(warns))
  ok('转向后正常 completed', r.stopReason === 'completed' && r.steps === 4, `${r.stopReason}@${r.steps}`)
  st.close()
}

/* ---------- 16. 合法多文件批处理不误杀 ---------- */
console.log('\n[16] 合法多文件批处理不误杀')
{
  const st = mkStore('t16')
  const events = []
  const batchTools = {
    read: { effects: 'readonly', run: (a) => ({ path: a.path, data: 'same-template' }) },
    edit: { effects: 'write', run: (a) => ({ ok: true, path: a.path }) },
  }
  const script = []
  for (let i = 1; i <= 6; i++) {
    script.push({
      toolCalls: [
        { id: `r${i}`, name: 'read', arguments: { path: `f${i}.txt` } },
        { id: `e${i}`, name: 'edit', arguments: { path: `f${i}.txt`, content: 'updated' } },
      ],
    })
  }
  script.push({ text: '全部 6 个文件处理完毕' })
  const loop = new Loop({
    store: st,
    model: scripted(script),
    tools: batchTools,
    artifactDir: DIR + '/a16',
    budget: { maxSteps: 12, maxToolCalls: 20 },
  })
  const r = await loop.runTurn('批处理 6 个文件', { onEvent: (e) => events.push(e) })
  const warns = events.filter((e) => e.type === 'loop_warning')
  ok('0 警告', warns.length === 0, JSON.stringify(warns))
  ok('0 熔断且正常 completed', r.stopReason === 'completed' && r.steps === 7, `${r.stopReason}@${r.steps}`)
  st.close()
}

/* ---------- 17. 单调用 dedupeLimit、文本复读与跨回合隔离 ---------- */
console.log('\n[17] 单调用 dedupeLimit、文本复读与跨回合隔离')
{
  // 同一步连续 4 次完全相同调用 → dedupeLimit=3 立即熔断
  const st1 = mkStore('t17-dup')
  const loop1 = new Loop({
    store: st1,
    model: scripted([{
      toolCalls: [
        { id: 'c1', name: 'echo', arguments: { msg: 'same' } },
        { id: 'c2', name: 'echo', arguments: { msg: 'same' } },
        { id: 'c3', name: 'echo', arguments: { msg: 'same' } },
        { id: 'c4', name: 'echo', arguments: { msg: 'same' } },
      ],
    }]),
    tools,
    artifactDir: DIR + '/a17-1',
  })
  const r1 = await loop1.runTurn('单步连续重复')
  ok('dedupeLimit=3 第4次立即熔断', r1.stopReason === 'loop_detected' && r1.toolCalls === 3, `${r1.stopReason} tools=${r1.toolCalls}`)
  st1.close()

  // 助手文本复读 + 同工具骨架（即使输出不同）→ 先软提醒、后硬熔断
  const st2 = mkStore('t17-txt')
  const ev2 = []
  let seqOut = 0
  const dynTools = {
    read: { effects: 'readonly', run: () => ({ val: 'diff-' + (++seqOut) }) },
  }
  const sameText = '我再来读取一次这个文件看看里面的配置情况到底有什么问题。'
  const loop2 = new Loop({
    store: st2,
    model: scripted([
      { text: sameText, toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'app.json', v: 1 } }] },
      { text: sameText, toolCalls: [{ id: 'c2', name: 'read', arguments: { path: 'app.json', v: 2 } }] },
      { text: sameText, toolCalls: [{ id: 'c3', name: 'read', arguments: { path: 'app.json', v: 3 } }] },
      { text: '不应到达' },
    ]),
    tools: dynTools,
    artifactDir: DIR + '/a17-2',
  })
  const r2 = await loop2.runTurn('文本复读检测', { onEvent: (e) => ev2.push(e) })
  const w2 = ev2.filter((e) => e.type === 'loop_warning')
  ok('文本复读第2步软提醒', w2.length === 1 && w2[0].kind === 'text_repeat', JSON.stringify(w2))
  ok('文本复读第3步硬熔断', r2.stopReason === 'loop_detected' && r2.steps === 3, `${r2.stopReason}@${r2.steps}`)
  st2.close()

  // 跨回合隔离：上一回合调用过 echo({msg:'hi'})，下一回合再调用不应残留计数
  const st3 = mkStore('t17-iso')
  const ev3 = []
  let stepCall = 0
  const loop3 = new Loop({
    store: st3,
    model: {
      complete: async () => {
        stepCall++
        if (stepCall === 1 || stepCall === 3) return { toolCalls: [{ id: 'c' + stepCall, name: 'echo', arguments: { msg: 'hi' } }] }
        return { text: 'ok' }
      },
    },
    tools,
    artifactDir: DIR + '/a17-3',
  })
  const ra = await loop3.runTurn('回合1', { onEvent: (e) => ev3.push(e) })
  const rb = await loop3.runTurn('回合2', { onEvent: (e) => ev3.push(e) })
  ok('跨回合状态不残留', ra.stopReason === 'completed' && rb.stopReason === 'completed' && ev3.filter((e) => e.type === 'loop_warning').length === 0)
  st3.close()
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
