// test-parallel.mjs —— 并行工具调用
import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'

const DIR = 'D:/ai content/ds/_out/elys-par'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

console.log('\n[并行调用]\n')

/* 1. 三个只读调用并发：总耗时 ≈ 单个 */
{
  const st = ElysStore.create(DIR + '/ro.elys')
  let calls = 0
  const model = {
    complete: async () => {
      calls++
      if (calls === 1) {
        return { toolCalls: ['a', 'b', 'c'].map((n, i) => ({ id: 'c' + i, name: 'slow_read', arguments: { tag: n } })) }
      }
      return { text: 'done' }
    },
  }
  const tools = { slow_read: { effects: 'readonly', run: async ({ tag }) => { await sleep(300); return tag } } }
  const loop = new Loop({ store: st, model, tools, artifactDir: DIR + '/a' })
  const t0 = Date.now()
  await loop.runTurn('三个并发')
  const ms = Date.now() - t0
  ok('三个只读并发（<700ms，串行需 900ms+）', ms < 700, ms + 'ms')
  const rets = st.readAll().filter((r) => r.cls === 'ret')
  ok('三个结果都落账', rets.length === 3, String(rets.length))
  ok('seq 单调', st.readAll().every((r, i, a) => i === 0 || a[i - 1].seq < r.seq))
  ok('结果按 of 可归属（顺序不再保证）', rets.every((r) => ['a','b','c'].includes(String(r.val))), rets.map((r) => r.val).join(','))
  st.close()
}

/* 2. 含写操作则串行 */
{
  const st = ElysStore.create(DIR + '/rw.elys')
  let calls = 0
  const model = {
    complete: async () => {
      calls++
      if (calls === 1) {
        return { toolCalls: [{ id: 'w1', name: 'slow_write', arguments: { tag: 'w1' } }, { id: 'w2', name: 'slow_write', arguments: { tag: 'w2' } }] }
      }
      return { text: 'done' }
    },
  }
  const tools = { slow_write: { effects: 'write', run: async ({ tag }) => { await sleep(250); return tag } } }
  const loop = new Loop({ store: st, model, tools, artifactDir: DIR + '/b' })
  const t0 = Date.now()
  await loop.runTurn('两个写操作')
  const ms = Date.now() - t0
  ok('写操作串行（≥450ms）', ms >= 450, ms + 'ms')
  st.close()
}

/* 3. 并发中有一个失败，不影响其他 */
{
  const st = ElysStore.create(DIR + '/mix.elys')
  let calls = 0
  const model = {
    complete: async () => {
      calls++
      if (calls === 1) {
        return { toolCalls: [
          { id: 'c0', name: 'ok_tool', arguments: {} },
          { id: 'c1', name: 'bad_tool', arguments: {} },
          { id: 'c2', name: 'ok_tool', arguments: {} },
        ] }
      }
      return { text: 'done' }
    },
  }
  const tools = {
    ok_tool: { effects: 'readonly', run: () => 'fine' },
    bad_tool: { effects: 'readonly', run: () => { const e = new Error('ENOENT: x'); e.code = 'ENOENT'; throw e } },
  }
  const loop = new Loop({ store: st, model, tools, artifactDir: DIR + '/c' })
  await loop.runTurn('一好一坏一好')
  const rets = st.readAll().filter((r) => r.cls === 'ret')
  ok('三个结果都写', rets.length === 3, String(rets.length))
  const bad = rets.find((r) => r.of === 'c1')
  ok('坏的那条是 err', bad?.status === 'err', String(bad?.status))
  ok('失败带 code', bad?.code === 'ENOENT', String(bad?.code))
  ok('失败有附言', st.readAll().some((r) => r.cls === 'note' && r.role === 'system'))
  st.close()
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
