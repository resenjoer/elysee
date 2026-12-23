// mcp-client.mjs —— D2：轻量 MCP 客户端（零依赖，stdio JSON-RPC 2.0）
//
// 只做三件事：initialize / tools/list / tools/call。
// 不侵入内核：产出的工具表经 port.mjs 的 tools 面挂载。
//
// 传输：MCP stdio = 每行一个 JSON-RPC 消息（\n 分隔）。

import { spawn } from 'node:child_process'

/**
 * @param {object} o
 * @param {string} o.command 可执行文件（node 等）
 * @param {string[]} [o.args]
 * @param {object} [o.env]
 * @param {string} [o.cwd]
 * @param {number} [o.timeoutMs] 单次请求超时（默认 5000）
 */
export function createMcpClient({ command, args = [], env, cwd, timeoutMs = 5000 } = {}) {
  if (!command) throw new Error('createMcpClient 需要 command')

  const child = spawn(command, args, {
    cwd, env: env || process.env, stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let nextId = 1
  const pending = new Map()   // id → {resolve, reject, timer}
  let buf = ''
  let closed = false

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        clearTimeout(p.timer)
        if (msg.error) p.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`))
        else p.resolve(msg.result)
      }
    }
  })
  child.stderr.on('data', () => { /* 忽略日志，避免污染 */ })
  child.on('exit', () => {
    closed = true
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('MCP 子进程已退出')) }
    pending.clear()
  })

  function request(method, params) {
    if (closed) return Promise.reject(new Error('MCP 客户端已关闭'))
    const id = nextId++
    const msg = { jsonrpc: '2.0', id, method, params: params ?? {} }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP 请求超时（${timeoutMs}ms）: ${method}`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try { child.stdin.write(JSON.stringify(msg) + '\n') } catch (e) {
        clearTimeout(timer)
        pending.delete(id)
        reject(e)
      }
    })
  }

  function notify(method, params) {
    if (closed) return
    try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} }) + '\n') } catch { /* 忽略 */ }
  }

  return {
    request,
    notify,
    /** 握手 */
    async initialize({ clientInfo = { name: 'elysee', version: '0.1' }, protocolVersion = '2024-11-05' } = {}) {
      const r = await request('initialize', { protocolVersion, capabilities: {}, clientInfo })
      notify('notifications/initialized', {})
      return r
    },
    /** 列出工具 */
    async listTools() {
      const r = await request('tools/list', {})
      return (r && r.tools) || []
    },
    /** 调用工具 */
    async callTool(name, args = {}) {
      return await request('tools/call', { name, arguments: args })
    },
    close() {
      closed = true
      try { child.kill() } catch { /* 已退出 */ }
      for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('MCP 客户端已关闭')) }
      pending.clear()
    },
  }
}

/**
 * MCP 工具 → Elysee 声明式工具契约。
 * 默认 effects='write'（保守）：MCP 工具通常有副作用；若声明了 readOnlyHint 才降为只读。
 */
export function mcpToolsToElysee(client, { timeoutMs = 30000 } = {}) {
  return {
    /** 拉一次 tools/list 并转换为工具表 */
    async build() {
      const list = await client.listTools()
      const tools = {}
      for (const t of list) {
        const name = String(t.name || '').replace(/[^\w.-]/g, '_')
        if (!name) continue
        const readOnly = t.annotations?.readOnlyHint === true
        tools[name] = {
          effects: readOnly ? 'readonly' : 'write',
          description: String(t.description || '').slice(0, 300),
          parameters: t.inputSchema || { type: 'object', properties: {} },
          timeoutMs,
          run: async (args) => {
            const r = await client.callTool(t.name, args || {})
            // MCP: content:[{type:'text',text:'...'}]，isError
            const parts = (r?.content || []).map((c) => (c.type === 'text' ? c.text : JSON.stringify(c)))
            const text = parts.join('\n') || JSON.stringify(r)
            if (r?.isError) { const e = new Error(text.slice(0, 400)); e.code = 'MCP_ERROR'; throw e }
            return text
          },
        }
      }
      return tools
    },
  }
}

export default { createMcpClient, mcpToolsToElysee }
