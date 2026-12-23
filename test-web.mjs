// test-web.mjs —— P4：web 网关（所有新老路由 + SSE + abort + 管理接口）
// 全程本地：adapterFactory 注入假模型，不调真实 API。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { createServer, buildTurns } from './web.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-web-'))
const FILE = path.join(DIR, 'main.elys')
ElysStore.create(FILE).close()

const plain = () => ({ complete: async () => ({ text: '假回答', toolCalls: [], usage: {}, latencyMs: 1 }) })
let streamMode = 'fast'
const streaming = () => ({
  complete: async () => ({ text: '假回答', toolCalls: [], usage: {}, latencyMs: 1 }),
  completeStream: async ({ signal, onDelta }) => {
    if (streamMode === 'slow') {
      onDelta('第一段')
      await new Promise((_, rej) => {
        signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e) })
      })
    }
    onDelta('你'); onDelta('好')
    return { text: '你好', toolCalls: [], usage: {}, latencyMs: 1 }
  },
})

const { server, listen } = createServer({ file: FILE, port: 0, adapterFactory: streaming })
const port = await listen()
const base = `http://127.0.0.1:${port}`

const jget = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() } }
const jpost = async (p, data) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data || {}) })
  return { status: r.status, body: await r.json() }
}

console.log('\n[1] 只读路由\n')
{
  const s = await jget('/api/state')
  ok('/api/state 200', s.status === 200 && s.body.summary)
  ok('/api/turns 200', (await jget('/api/turns')).status === 200)
  ok('/api/records 200', (await jget('/api/records')).status === 200)
  ok('/api/recall 200', (await jget('/api/recall?q=x')).status === 200)
}

console.log('\n[2] /api/turn 与串答修复\n')
{
  const r1 = await jpost('/api/turn', { text: '第一问' })
  ok('回合成功', r1.status === 200 && r1.body.ok === true, JSON.stringify(r1.body).slice(0, 80))
  ok('answer 只含本回合', r1.body.answer === '你好', JSON.stringify(r1.body.answer))
  const r2 = await jpost('/api/turn', { text: '第二问' })
  ok('第二次 answer 也只含本回合', r2.body.answer === '你好', JSON.stringify(r2.body.answer))
  ok('turns 里有两轮', (await jget('/api/turns')).body.turns.length >= 2)
  ok('空 text 返回 400', (await jpost('/api/turn', { text: '' })).status === 400)
}

console.log('\n[3] SSE 流式\n')
{
  streamMode = 'fast'
  const r = await fetch(base + '/api/turn/stream', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '流式问' }) })
  const text = await r.text()
  ok('content-type 是 text/event-stream', (r.headers.get('content-type') || '').includes('text/event-stream'))
  ok('有 delta 事件', /event: delta/.test(text), text.slice(0, 120))
  ok('有 done 事件', /event: done/.test(text))
  ok('done 里有答案', /"answer":"你好"/.test(text))
}

console.log('\n[4] abort\n')
{
  ok('没在跑时 abort 返回 false', (await jpost('/api/turn/abort')).body.ok === false)

  streamMode = 'slow'
  const ctrl = new AbortController()
  const p = fetch(base + '/api/turn/stream', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '慢问' }), signal: ctrl.signal })
  await new Promise((r) => setTimeout(r, 300))
  const a = await jpost('/api/turn/abort')
  ok('跑着时 abort 返回 true', a.body.ok === true, JSON.stringify(a.body))
  try { await p } catch { /* 客户端已取消 */ }
  await new Promise((r) => setTimeout(r, 200))
  streamMode = 'fast'
}

console.log('\n[5] 管理接口\n')
{
  const l = await jget('/api/ledgers')
  ok('/api/ledgers 列出当前账本', l.body.ledgers.some((x) => x.name === 'main.elys'), JSON.stringify(l.body.ledgers))
  ok('新建账本', (await jpost('/api/ledgers', { name: 'second.elys' })).status === 200)
  ok('非法名字 400', (await jpost('/api/ledgers', { name: '../evil.elys' })).status === 400)

  const rule = await jpost('/api/rules', { val: '先给结论', priority: 9 })
  ok('加规则成功', rule.status === 200 && rule.body.seq > 0, JSON.stringify(rule.body))
  ok('规则出现在 state', (await jget('/api/state')).body.rules.some((x) => x.val === '先给结论'))

  const prof = await jpost('/api/profile', { val: '偏好中文', level: 2 })
  ok('加画像成功', prof.status === 200)
  ok('画像出现在 state', (await jget('/api/state')).body.profile.some((x) => x.val === '偏好中文'))

  const f = await jpost('/api/branches/fork', { name: 'exp1' })
  ok('开分支成功', f.status === 200 && f.body.name === 'exp1', JSON.stringify(f.body))
  ok('branches 能看到', (await jget('/api/branches')).body.branches.some((b) => b.name === 'exp1'))

  const c = await jpost('/api/consolidate', {})
  ok('consolidate 不崩（200 或 400）', c.status === 200 || c.status === 400, `${c.status} ${JSON.stringify(c.body).slice(0, 60)}`)
}

console.log('\n[6] 无凭据时 consolidate 返回 400 而不是崩\n')
{
  const { server: s2, listen: l2 } = createServer({ file: FILE, port: 0, adapterFactory: () => { throw new Error('no key') } })
  const p2 = await l2()
  const r = await fetch(`http://127.0.0.1:${p2}/api/consolidate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  ok('缺 key → 400 JSON', r.status === 400)
  const j = await r.json()
  ok('错误信息可读', /缺少/.test(j.error), JSON.stringify(j))
  s2.close()
}

console.log('\n[7] buildTurns 辅助\n')
{
  const recs = [
    { cls: 'msg', id: 't1', role: 'user', seq: 1 },
    { cls: 'note', in: 't1', role: 'user', val: '问', seq: 2 },
    { cls: 'note', in: 't1', role: 'assistant', val: '答', seq: 3 },
  ]
  const t = buildTurns(recs)
  ok('组装出 1 轮', t.length === 1 && t[0].assistant === '答')
}

server.close()
console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
