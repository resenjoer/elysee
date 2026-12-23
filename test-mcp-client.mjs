// test-mcp-client.mjs —— P3：MCP 客户端（本地 mock 子进程，绝不连真实服务）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMcpClient, mcpToolsToElysee } from './mcp-client.mjs'
import { createPort } from './port.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-mcp-'))
const mockPath = path.join(DIR, 'mock-mcp.mjs')

fs.writeFileSync(mockPath, `
process.stdin.setEncoding('utf8')
let buf = ''
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
process.stdin.on('data', (c) => {
  buf += c
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
    if (!line) continue
    let m; try { m = JSON.parse(line) } catch { continue }
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock' } } })
    else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [
      { name: 'echo', description: '回显', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } }, annotations: { readOnlyHint: true } },
      { name: 'boom', description: '会报错', inputSchema: { type: 'object', properties: {} } },
    ] } })
    else if (m.method === 'tools/call') {
      if (m.params.name === 'echo') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'echo:' + (m.params.arguments?.msg || '') }] } })
      else if (m.params.name === 'boom') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '炸了' }], isError: true } })
      else if (m.params.name === 'hang') { /* 故意不回 → 触发超时 */ }
      else send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no such tool' } })
    }
    else if (m.method === 'notifications/initialized') { /* no reply */ }
  }
})
`)

console.log('\n[1] initialize + tools/list\n')
{
  const c = createMcpClient({ command: process.execPath, args: [mockPath], timeoutMs: 3000 })
  const init = await c.initialize()
  ok('握手成功', !!init?.serverInfo?.name, JSON.stringify(init))
  const list = await c.listTools()
  ok('列出 2 个工具', list.length === 2, String(list.length))
  ok('名字正确', list.map((t) => t.name).join(',') === 'echo,boom')

  console.log('\n[2] tools/call 与错误\n')
  const r = await c.callTool('echo', { msg: 'hi' })
  ok('调用返回文本', r.content[0].text === 'echo:hi', JSON.stringify(r))
  const bad = await c.callTool('boom', {})
  ok('isError 能传回', bad.isError === true)

  console.log('\n[3] 超时兜底\n')
  let timedOut = false
  const t0 = Date.now()
  try { await c.callTool('hang', {}) } catch (e) { timedOut = /超时/.test(e.message) }
  ok('挂在方法会超时', timedOut, `${Date.now() - t0}ms`)
  ok('超时不超过 4s', Date.now() - t0 < 4000, `${Date.now() - t0}ms`)

  console.log('\n[4] 转成 Elysee 工具契约\n')
  const bridge = mcpToolsToElysee(c)
  const tools = await bridge.build()
  ok('转换 2 个工具', Object.keys(tools).length === 2, JSON.stringify(Object.keys(tools)))
  ok('readOnlyHint → readonly', tools.echo.effects === 'readonly', tools.echo.effects)
  ok('无 hint → write', tools.boom.effects === 'write', tools.boom.effects)
  ok('参数 schema 透传', tools.echo.parameters?.properties?.msg?.type === 'string')
  const out = await tools.echo.run({ msg: 'yo' })
  ok('run 返回文本', out === 'echo:yo', String(out))
  let threw = false
  try { await tools.boom.run({}) } catch (e) { threw = e.code === 'MCP_ERROR' }
  ok('isError → 抛错带 MCP_ERROR', threw)

  console.log('\n[5] 经 port 的 tools 面挂载\n')
  const port = createPort({ tools })
  ok('port 报告有 tools 面', port.capabilities().includes('tools'), JSON.stringify(port.capabilities()))
  ok('port.can 通过', port.can(['tools']).ok === true)
  ok('空端口不可用', createPort({}).can(['tools']).ok === false)

  c.close()
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
