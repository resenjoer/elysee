// test-subagent-parallel.mjs —— 子代理真并发 + 只读父工作区
import fs from 'node:fs'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { makeSubagentTool, readonlyView, SUBAGENT_TOOL } from './subagent.mjs'

const DIR = 'D:/ai content/ds/_out/elys-sa2'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

console.log('\n[1] 只读视图\n')
{
  const w = readonlyView({ effects: 'write', description: '写文件', run: () => 'ok' })
  ok('write 被降级为 readonly', w.effects === 'readonly')
  let threw = false
  try { await w.run() } catch (e) { threw = e.code === 'BLOCKED' }
  ok('调用被拒且带 BLOCKED', threw)
  const r = readonlyView({ effects: 'readonly', run: () => 'x' })
  ok('readonly 原样返回', r.effects === 'readonly')
}

console.log('\n[2] 多个子代理真并发\n')
{
  const st = ElysStore.create(path.join(DIR, 'parent.elys'))
  let calls = 0
  const model = {
    complete: async () => {
      calls++
      if (calls === 1) {
        return { toolCalls: [
          { id: 's1', name: SUBAGENT_TOOL, arguments: { task: '任务一' } },
          { id: 's2', name: SUBAGENT_TOOL, arguments: { task: '任务二' } },
          { id: 's3', name: SUBAGENT_TOOL, arguments: { task: '任务三' } },
        ] }
      }
      return { text: '汇总完成' }
    },
  }
  // 子代理模型：每个都慢 300ms
  const childModel = { complete: async () => { await sleep(300); return { text: '子任务完成' } } }
  const subTool = makeSubagentTool({ model: childModel, tools: {}, workspace: DIR })

  // 先量串行基线（同样 3 次 300ms），再量并发，用比值判断（不受机器负载影响）
  const s0 = Date.now()
  for (let i = 0; i < 3; i++) await subTool.run({ task: '基线' })
  const serialMs = Date.now() - s0

  const loop = new Loop({ store: st, model, tools: { [SUBAGENT_TOOL]: subTool }, artifactDir: path.join(DIR, 'art') })
  const t0 = Date.now()
  await loop.runTurn('开三个子代理')
  const ms = Date.now() - t0
  ok(`三个子代理并发（并发 ${ms}ms < 串行 ${serialMs}ms 的 70%）`, ms < serialMs * 0.7, `${ms}ms vs ${serialMs}ms`)
  const rets = st.readAll().filter((r) => r.cls === 'ret')
  ok('三个结果都落账', rets.length === 3, String(rets.length))
  ok('seq 单调', st.readAll().every((r, i, a) => i === 0 || a[i - 1].seq < r.seq))
  ok('各自可归属', new Set(rets.map((r) => r.of)).size === 3, JSON.stringify(rets.map((r) => r.of)))
  st.close()
}

console.log('\n[3] 子代理不能写父工作区\n')
{
  const st = ElysStore.create(path.join(DIR, 'guard.elys'))
  let calls = 0
  const model = {
    complete: async () => {
      calls++
      if (calls === 1) return { toolCalls: [{ id: 's1', name: SUBAGENT_TOOL, arguments: { task: '试着写文件' } }] }
      return { text: 'done' }
    },
  }
  // 子代理的模型会尝试调用 write_file
  let childCalls = 0
  const childModel = {
    complete: async () => {
      childCalls++
      if (childCalls === 1) return { toolCalls: [{ id: 'w1', name: 'write_file', arguments: { name: 'x.txt', content: 'x' } }] }
      return { text: '写不了' }
    },
  }
  const parentTools = {
    write_file: { effects: 'write', description: '写文件', run: ({ name }) => { fs.writeFileSync(path.join(DIR, name), 'x'); return 'ok' } },
  }
  const subTool = makeSubagentTool({ model: childModel, tools: parentTools, workspace: DIR })
  const loop = new Loop({ store: st, model, tools: { ...parentTools, [SUBAGENT_TOOL]: subTool }, artifactDir: path.join(DIR, 'art2') })
  await loop.runTurn('测试隔离')
  ok('父工作区没有被写', !fs.existsSync(path.join(DIR, 'x.txt')))
  st.close()
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
