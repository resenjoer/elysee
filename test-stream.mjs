// test-stream.mjs —— P2：流式（SSE）适配 + loop 接线 + 中断
//
// 全部本地 mock：http 服务监听端口 0，严禁真实 API。
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

/** 起一个 mock SSE 服务；scenario 决定返回什么 */
function startMock(scenario) {
  let hits = 0
  const server = http.createServer((req, res) => {
    if (req.url.includes('/models')) { res.end(JSON.stringify({ data: [] })); return }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n')
    const done = () => { res.write('data: [DONE]\n\n'); res.end() }

    if (scenario === 'text') {
      send({ choices: [{ delta: { content: '你' } }] })
      send({ choices: [{ delta: { content: '好' } }] })
      send({ choices: [{ delta: { content: '！' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })
      done()
    } else if (scenario === 'tools') {
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc1', function: { name: 'echo', arguments: '{"msg"' } }] } }] })
      send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"hi"}' } }] } }] })
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
      done()
    } else if (scenario === 'slow') {
      send({ choices: [{ delta: { content: '第一段' } }] })
      const timer = setTimeout(() => { try { send({ choices: [{ delta: { content: '第二段' }, finish_reason: 'stop' }] }); done() } catch {} }, 3000)
      req.on('close', () => clearTimeout(timer))
    } else if (scenario === 'mixed') {
      hits++
      if (hits === 1) {
        // 第一次：文本 + 工具调用
        send({ choices: [{ delta: { content: '先查一下' } }] })
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc2', function: { name: 'echo', arguments: '{"msg":"x"}' } }] }, finish_reason: 'tool_calls' }] })
      } else {
        send({ choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }] })
      }
      done()
    }
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })))
}

const mkAdapter = (port) => new OpenAICompatAdapter({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'test-key' })

function mkStore() {
  const D = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-stream-'))
  return { st: ElysStore.create(path.join(D, 's.elys')), D }
}

console.log('\n[1] completeStream：文本增量 + usage\n')
{
  const { server, port } = await startMock('text')
  const a = mkAdapter(port)
  const deltas = []
  const r = await a.completeStream({ messages: [{ role: 'user', content: 'hi' }], onDelta: (d) => deltas.push(d) })
  ok('增量回调 3 次', deltas.length === 3, JSON.stringify(deltas))
  ok('拼出完整文本', r.text === '你好！', JSON.stringify(r.text))
  ok('拿到 usage', r.usage?.total_tokens === 13, JSON.stringify(r.usage))
  ok('finishReason=stop', r.finishReason === 'stop', String(r.finishReason))
  server.close()
}

console.log('\n[2] completeStream：tool_calls 按 index 拼接\n')
{
  const { server, port } = await startMock('tools')
  const a = mkAdapter(port)
  const r = await a.completeStream({ messages: [{ role: 'user', content: 'hi' }] })
  ok('一个工具调用', r.toolCalls.length === 1, JSON.stringify(r.toolCalls))
  ok('name 完整', r.toolCalls[0].name === 'echo', String(r.toolCalls[0].name))
  ok('arguments 拼接后是合法 JSON', r.toolCalls[0].arguments?.msg === 'hi', JSON.stringify(r.toolCalls[0].arguments))
  server.close()
}

console.log('\n[3] loop 接线：onEvent 收到 delta，文本落账\n')
{
  const { server, port } = await startMock('text')
  const { st, D } = mkStore()
  const loop = new Loop({ store: st, model: mkAdapter(port), tools: {}, artifactDir: path.join(D, 'a') })
  const events = []
  const r = await loop.runTurn('说句话', { onEvent: (e) => events.push(e) })
  const types = events.map((e) => e.type)
  ok('收到 delta 事件', types.includes('delta'), JSON.stringify([...new Set(types)]))
  ok('delta 拼起来是完整文本', events.filter((e) => e.type === 'delta').map((e) => e.text).join('') === '你好！')
  ok('收到 turn_end', types.includes('turn_end'))
  ok('回合正常结束', r.stopReason === 'completed', r.stopReason)
  ok('助手文本已落账', st.readAll().some((x) => x.cls === 'note' && x.role === 'assistant' && x.val === '你好！'))
  st.close()
  server.close()
}

console.log('\n[4] loop 接线：工具调用也走流式\n')
{
  const { server, port } = await startMock('mixed')
  const { st, D } = mkStore()
  let called = 0
  const silent = { complete: async () => ({ text: '静默完成', toolCalls: [] }) }  // 只用于回合 2（无流式方法 → 走 complete）
  const streamer = mkAdapter(port)
  const hybrid = { complete: silent.complete, completeStream: (args) => streamer.completeStream(args) }
  const loop = new Loop({
    store: st, model: hybrid,
    tools: { echo: { effects: 'readonly', run: (a) => { called++; return a } } },
    artifactDir: path.join(D, 'a'),
  })
  const events = []
  const r = await loop.runTurn('调用工具', { onEvent: (e) => events.push(e) })
  ok('触发了一次工具', called === 1, String(called))
  ok('有 tool_call 事件', events.some((e) => e.type === 'tool_call' && e.name === 'echo'))
  ok('有 tool_ret 事件', events.some((e) => e.type === 'tool_ret'))
  ok('回合结束', r.stopReason === 'completed', r.stopReason)
  st.close()
  server.close()
}

console.log('\n[5] 中断：abort 后优雅收口\n')
{
  const { server, port } = await startMock('slow')
  const { st, D } = mkStore()
  const ac = new AbortController()
  const loop = new Loop({ store: st, model: mkAdapter(port), tools: {}, artifactDir: path.join(D, 'a') })
  const events = []
  setTimeout(() => ac.abort(), 400)
  const r = await loop.runTurn('慢', { onEvent: (e) => events.push(e), signal: ac.signal })
  ok('stopReason=aborted', r.stopReason === 'aborted', r.stopReason)
  ok('收到过 delta', events.some((e) => e.type === 'delta'))
  ok('账本有 model-err 记录（留痕）', st.readAll().some((x) => x.cls === 'ev' && String(x.id).startsWith('model-err-')))
  ok('仍有 turn-end 记录', st.readAll().some((x) => String(x.id || '').startsWith('turn-end-')))
  st.close()
  server.close()
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
