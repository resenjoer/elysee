// test-subagent.mjs —— 子代理：隔离、可追溯、有界
import fs from 'node:fs'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { runSubagent, makeSubagentTool, SUBAGENT_TOOL } from './subagent.mjs'

const DIR = 'D:/ai content/ds/_out/elys-sub'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

/** 假模型：按脚本回答 */
const scripted = (answers) => {
  let i = 0
  return { complete: async () => ({ text: answers[i++] ?? 'done' }) }
}

const tools = {
  echo: { effects: 'readonly', run: (a) => ({ echoed: a.msg }) },
}

console.log('\n[1] 子代理：独立账本\n')
{
  const r = await runSubagent({
    task: '帮我数一下 1+1',
    model: scripted(['子代理的答案：2']),
    tools,
    dir: path.join(DIR, 'sub1'),
  })
  ok('执行成功', r.ok === true, JSON.stringify({ ok: r.ok, stop: r.stopReason }))
  ok('有独立账本文件', !!r.file && fs.existsSync(r.file), r.file)
  ok('账本里有子代理的回答', r.answer.includes('2'), r.answer)
  const recs = ElysStore.open(r.file).readAll()
  ok('子账本是完整 ELYS', recs.some((x) => x.cls === 'msg') && recs.some((x) => x.cls === 'ev'))
}

console.log('\n[2] 父账本可追溯\n')
{
  const parent = ElysStore.create(path.join(DIR, 'parent.elys'))
  const subTool = makeSubagentTool({
    model: scripted(['子任务完成：结果 X']),
    tools,
    workspace: DIR,
    budget: { maxSteps: 3 },
  })
  const loop = new Loop({
    store: parent,
    model: scripted(['我把任务交给子代理', '']),
    tools: { ...tools, [SUBAGENT_TOOL]: subTool },
    artifactDir: path.join(DIR, 'art'),
  })
  // 手动模拟一次工具调用（不依赖真模型）
  const callId = 'c1'
  parent.append({ cls: 'call', id: callId, in: 't1', tool: SUBAGENT_TOOL, args: { task: '数 1+1' } })
  const out = await subTool.run({ task: '数 1+1' })
  parent.append({ cls: 'ret', of: callId, status: 'ok', val: `subagent ${out.subagent}: ${String(out.answer).slice(0, 80)}` })

  const recs = parent.readAll()
  const ret = recs.find((x) => x.cls === 'ret')
  ok('父账本有 ret', !!ret, JSON.stringify(ret))
  ok('ret 里带子账本路径', String(ret.val).includes('sub'), String(ret.val))
  ok('子账本路径是 POSIX', !String(out.ledger).includes('\\'), out.ledger)
  parent.close()
}

console.log('\n[3] 深度限制：子代理不能再开子代理\n')
{
  const r = await runSubagent({
    task: '再开一个',
    model: scripted(['x']),
    tools,
    dir: path.join(DIR, 'sub2'),
    depth: 2, maxDepth: 1,   // 第二层子代理被拒
  })
  ok('拒绝启动', r.ok === false && r.stopReason === 'depth_limit', JSON.stringify({ ok: r.ok, stop: r.stopReason }))
  ok('给出原因', String(r.error).includes('上限'), r.error)
}

console.log('\n[4] 工具表里剔除自身（防递归）\n')
{
  const seen = []
  const spyModel = { complete: async (req) => { seen.push((req.tools || []).map((t) => t.name)); return { text: 'ok' } } }
  const subTool = makeSubagentTool({ model: spyModel, tools: { ...tools, [SUBAGENT_TOOL]: {} }, workspace: DIR })
  await subTool.run({ task: '看看工具表' })
  const names = seen[0] || []
  ok('子代理看不到 spawn_subagent', !names.includes(SUBAGENT_TOOL), JSON.stringify(names))
  ok('子代理能看普通工具', names.includes('echo'), JSON.stringify(names))
}

console.log('\n[5] 预算与超时\n')
{
  let n = 0
  const looping = { complete: async () => ({ toolCalls: [{ id: 'c' + (++n), name: 'echo', arguments: { msg: 'x' } }] }) }
  const r = await runSubagent({
    task: '无限循环',
    model: looping,
    tools,
    dir: path.join(DIR, 'sub3'),
    budget: { maxSteps: 2, maxToolCalls: 2 },
  })
  ok('步数受限', r.steps <= 2, String(r.steps))
  ok('停止原因是预算', ['max_steps', 'max_tool_calls'].includes(r.stopReason), r.stopReason)
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
