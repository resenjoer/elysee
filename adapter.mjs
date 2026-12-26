// adapter.mjs —— 模型适配器（OpenAI 兼容）
//
// 极薄：messages + tools → HTTP → { text | toolCalls, usage }
// 不重写传输层（流式/重试/多模态交给上游），只做最小可用。
//
// 密钥来源优先级：环境变量 DEEPSEEK_API_KEY → ~/.dsh/.credentials.yaml 的 refs。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULTS = {
  baseUrl: process.env.ELYS_BASE_URL || 'https://api.deepseek.com',
  model: process.env.ELYS_MODEL || 'deepseek-chat',
  timeoutMs: 120000,
}

/** 从 DSH 凭据文件解析 refs.DEEPSEEK_API_KEY（不打印值） */
function keyFromCredentials() {
  try {
    const f = path.join(os.homedir(), '.dsh', '.credentials.yaml')
    if (!fs.existsSync(f)) return null
    const txt = fs.readFileSync(f, 'utf8')
    const m = txt.match(/refs:\s*\{[^}]*DEEPSEEK_API_KEY:\s*([^,}\s]+)/)
    if (!m) return null
    let v = m[1].replace(/^['"]|['"]$/g, '')
    if (v.startsWith('env:')) return process.env[v.slice(4)] || null
    if (v.startsWith('file:')) {
      const p = v.slice(5)
      return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : null
    }
    return v
  } catch { return null }
}

export function resolveKey() {
  return process.env.DEEPSEEK_API_KEY || keyFromCredentials() || null
}

function formatApiMessages(messages = []) {
  return messages.map((m) => {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      return {
        role: 'assistant',
        content: m.content ?? null,
        tool_calls: m.tool_calls,
      }
    }
    if (m.role === 'tool') {
      const content = String(m.content ?? m.text ?? '')
      if (m.tool_call_id) {
        return { role: 'tool', tool_call_id: String(m.tool_call_id), content }
      }
      return { role: 'user', content }
    }
    return {
      role: m.role,
      content: String(m.content ?? m.text ?? ''),
    }
  })
}

export class OpenAICompatAdapter {
  #key
  #baseUrl
  #model
  #timeoutMs
  #maxTokens
  #retries
  #fetch

  constructor(opts = {}) {
    this.#key = opts.apiKey || resolveKey()
    if (!this.#key) throw new Error('no API key (env DEEPSEEK_API_KEY 或 ~/.dsh/.credentials.yaml)')
    this.#baseUrl = (opts.baseUrl || DEFAULTS.baseUrl).replace(/\/$/, '')
    this.#model = opts.model || DEFAULTS.model
    this.#timeoutMs = opts.timeoutMs || DEFAULTS.timeoutMs
    // 回答上限可配（旧值写死 512，长任务会被截断）
    this.#maxTokens = Number(opts.maxTokens || process.env.ELYS_MAX_TOKENS || 4096)
    this.#retries = Number(opts.retries ?? process.env.ELYS_RETRIES ?? 2)
    this.#fetch = opts.fetch || globalThis.fetch
  }

  get model() { return this.#model }

  /**
   * @param {{messages:object[], tools?:object[], signal?:AbortSignal}} req
   * @returns {Promise<{text:string|null, toolCalls:object[], usage:object, latencyMs:number, raw:object}>}
   */

  /** 列出账号可用的模型（/models） */
  async listModels() {
    const res = await this.#fetch(`${this.#baseUrl}/models`, {
      headers: { authorization: `Bearer ${this.#key}` },
      signal: AbortSignal.timeout(this.#timeoutMs),
    })
    const j = JSON.parse(await res.text())
    return (j.data || []).map((x) => x.id)
  }
  async complete({ messages, tools = [], signal, maxTokens, retries } = {}) {
    const limit = Number(maxTokens ?? this.#maxTokens ?? 4096)
    const body = {
      model: this.#model,
      messages: formatApiMessages(messages),
      temperature: 0,
      max_tokens: limit,
    }
    if (tools.length) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description || '',
          parameters: t.parameters || { type: 'object', properties: {} },
        },
      }))
      body.tool_choice = 'auto'
    }

    const attempts = Number(retries ?? this.#retries ?? 2)
    let lastErr = null
    for (let i = 0; i <= attempts; i++) {
      try {
        return await this.#once(body, signal)
      } catch (e) {
        lastErr = e
        if (!isRetryable(e) || i === attempts) break
        await sleep(400 * Math.pow(2, i) + Math.floor(Math.random() * 200))
      }
    }
    throw lastErr
  }

  /**
   * 流式补全（OpenAI 兼容 SSE）。
   * 增量文本通过 onDelta(text) 回调，思维链通过 onReasoning(text) 回调；tool_calls 按 index 拼接后一次返回。
   * 原 complete() 完全不变。
   */
  async completeStream({ messages, tools = [], signal, maxTokens, onDelta, onReasoning } = {}) {
    const limit = Number(maxTokens ?? this.#maxTokens ?? 4096)
    const body = {
      model: this.#model,
      messages: formatApiMessages(messages),
      temperature: 0,
      max_tokens: limit,
      stream: true,
      stream_options: { include_usage: true },
    }
    if (tools.length) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } },
      }))
      body.tool_choice = 'auto'
    }

    const t0 = Date.now()
    const res = await this.#fetch(`${this.#baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.#key}`, accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: signal || AbortSignal.timeout(this.#timeoutMs),
    })
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
      err.status = res.status
      throw err
    }

    const decoder = new TextDecoder()
    let buf = ''
    let text = ''
    let reasoning = ''
    const calls = new Map()          // index → {id, name, arguments}
    let usage = {}
    let finishReason = null

    const handle = (data) => {
      if (data === '[DONE]') return
      let j
      try { j = JSON.parse(data) } catch { return }
      if (j.usage) usage = j.usage
      const ch = j.choices?.[0]
      if (!ch) return
      if (ch.finish_reason) finishReason = ch.finish_reason
      const d = ch.delta || {}
      const rc = typeof d.reasoning_content === 'string' && d.reasoning_content
        ? d.reasoning_content
        : (typeof d.reasoning === 'string' && d.reasoning ? d.reasoning : '')
      if (rc) {
        reasoning += rc
        if (onReasoning) { try { onReasoning(rc) } catch { /* 回调异常不影响流 */ } }
      }
      if (typeof d.content === 'string' && d.content) {
        text += d.content
        if (onDelta) { try { onDelta(d.content) } catch { /* 回调异常不影响流 */ } }
      }
      for (const tc of d.tool_calls || []) {
        const i = tc.index ?? 0
        const cur = calls.get(i) || { id: '', name: '', arguments: '' }
        if (tc.id) cur.id = tc.id
        if (tc.function?.name) cur.name += tc.function.name
        if (tc.function?.arguments) cur.arguments += tc.function.arguments
        calls.set(i, cur)
      }
    }

    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line.startsWith('data:')) continue
        handle(line.slice(5).trim())
      }
    }
    if (buf.trim().startsWith('data:')) handle(buf.trim().slice(5).trim())

    const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => ({
      id: c.id || undefined, name: c.name, arguments: safeJson(c.arguments || '{}'),
    }))
    return { text: text || null, reasoning: reasoning || null, toolCalls, usage, latencyMs: Date.now() - t0, finishReason }
  }

  async #once(body, signal) {
    const t0 = Date.now()
    const res = await this.#fetch(`${this.#baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.#key}`,
      },
      body: JSON.stringify(body),
      signal: signal || AbortSignal.timeout(this.#timeoutMs),
    })
    const latencyMs = Date.now() - t0
    const text = await res.text()
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
      err.status = res.status
      throw err
    }

    const j = JSON.parse(text)
    const msg = j.choices?.[0]?.message || {}
    const toolCalls = (msg.tool_calls || []).map((c) => ({
      id: c.id,
      name: c.function?.name,
      arguments: safeJson(c.function?.arguments),
    }))

    return {
      text: msg.content ?? null,
      reasoning: msg.reasoning_content ?? msg.reasoning ?? null,
      toolCalls,
      usage: j.usage || {},
      latencyMs,
      finishReason: j.choices?.[0]?.finish_reason,
      raw: j,
    }
  }
}

/** 可重试：网络错误、超时、429、5xx */
function isRetryable(e) {
  if (e?.status) return e.status === 429 || e.status >= 500
  const m = String(e?.message || '')
  return /fetch failed|ECONNRESET|ETIMEDOUT|timeout|aborted|network/i.test(m)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function safeJson(s) {
  if (!s) return {}
  try { return JSON.parse(s) } catch { return { __raw: String(s) } }
}

export default OpenAICompatAdapter
