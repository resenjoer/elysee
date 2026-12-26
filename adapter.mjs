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
  #chunkTimeoutMs
  #maxTokens
  #retries
  #fetch

  constructor(opts = {}) {
    this.#key = opts.apiKey || resolveKey()
    if (!this.#key) throw new Error('no API key (env DEEPSEEK_API_KEY 或 ~/.dsh/.credentials.yaml)')
    this.#baseUrl = (opts.baseUrl || DEFAULTS.baseUrl).replace(/\/$/, '')
    this.#model = opts.model || DEFAULTS.model
    this.#timeoutMs = opts.timeoutMs || DEFAULTS.timeoutMs
    this.#chunkTimeoutMs = opts.chunkTimeoutMs || this.#timeoutMs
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
  async listModels({ signal } = {}) {
    let res
    try {
      res = await this.#fetch(`${this.#baseUrl}/models`, {
        headers: { authorization: `Bearer ${this.#key}` },
        signal: combineSignals(signal, this.#timeoutMs),
      })
    } catch (e) {
      throw wrapError(e, signal)
    }
    const raw = await res.text()
    if (!res.ok) throw httpError(res.status, raw)
    let j
    try { j = JSON.parse(raw) } catch {
      throw new Error(`模型列表响应不是合法 JSON：${raw.slice(0, 120)}`)
    }
    if (!j || !Array.isArray(j.data)) {
      throw new Error('模型列表响应结构异常：缺少 data 数组')
    }
    return j.data.map((x) => x?.id).filter(Boolean)
  }

  async complete({ messages, tools = [], signal, maxTokens, retries } = {}) {
    const body = buildBody(this.#model, messages, tools, maxTokens ?? this.#maxTokens, false)
    const attempts = Number(retries ?? this.#retries ?? 2)
    let lastErr = null
    for (let i = 0; i <= attempts; i++) {
      if (signal?.aborted) throw toAbortError(signal.reason)
      try {
        return await this.#once(body, signal)
      } catch (e) {
        const err = wrapError(e, signal)
        lastErr = err
        if (!isRetryable(err, signal) || i === attempts) break
        await sleep(400 * Math.pow(2, i) + Math.floor(Math.random() * 200), signal)
      }
    }
    throw lastErr
  }

  /**
   * 流式补全（OpenAI 兼容 SSE）。
   * 增量文本通过 onDelta(text) 回调，思维链通过 onReasoning(text) 回调；tool_calls 按 index 拼接后一次返回。
   */
  async completeStream({ messages, tools = [], signal, maxTokens, retries, chunkTimeoutMs, onDelta, onReasoning } = {}) {
    const body = buildBody(this.#model, messages, tools, maxTokens ?? this.#maxTokens, true)
    const attempts = Number(retries ?? this.#retries ?? 2)
    const idleMs = Number(chunkTimeoutMs ?? this.#chunkTimeoutMs ?? this.#timeoutMs)
    let lastErr = null
    for (let i = 0; i <= attempts; i++) {
      if (signal?.aborted) throw toAbortError(signal.reason)
      let emitted = false
      try {
        return await this.#streamOnce(body, {
          signal, idleMs, onDelta, onReasoning, onEmit: () => { emitted = true },
        })
      } catch (e) {
        const err = wrapError(e, signal)
        lastErr = err
        if (emitted || !isRetryable(err, signal) || i === attempts) break
        await sleep(400 * Math.pow(2, i) + Math.floor(Math.random() * 200), signal)
      }
    }
    throw lastErr
  }

  async #streamOnce(body, { signal, idleMs, onDelta, onReasoning, onEmit }) {
    const t0 = Date.now()
    const attemptAc = new AbortController()
    const reqSignal = combineSignals(signal, this.#timeoutMs, attemptAc.signal)
    const res = await this.#fetch(`${this.#baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.#key}`, accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: reqSignal,
    })
    if (!res.ok) throw httpError(res.status, await res.text())
    if (!res.body) throw new Error('流式响应体为空')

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
        onEmit()
        reasoning += rc
        if (onReasoning) { try { onReasoning(rc) } catch { /* 回调异常不影响流 */ } }
      }
      if (typeof d.content === 'string' && d.content) {
        onEmit()
        text += d.content
        if (onDelta) { try { onDelta(d.content) } catch { /* 回调异常不影响流 */ } }
      }
      for (const tc of d.tool_calls || []) {
        onEmit()
        const i = tc.index ?? 0
        const cur = calls.get(i) || { id: '', name: '', arguments: '' }
        if (tc.id) cur.id = tc.id
        if (tc.function?.name) cur.name += tc.function.name
        if (tc.function?.arguments) cur.arguments += tc.function.arguments
        calls.set(i, cur)
      }
    }

    const iter = res.body[Symbol.asyncIterator]()
    try {
      while (true) {
        const step = await nextChunkWithIdle(iter, idleMs, reqSignal, attemptAc)
        if (step.done) break
        buf += decoder.decode(step.value, { stream: true })
        let idx
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (!line.startsWith('data:')) continue
          handle(line.slice(5).trim())
        }
      }
    } finally {
      if (attemptAc.signal.aborted) { try { await iter.return?.() } catch {} }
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
      signal: combineSignals(signal, this.#timeoutMs),
    })
    const latencyMs = Date.now() - t0
    const text = await res.text()
    if (!res.ok) throw httpError(res.status, text)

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

function buildBody(model, messages, tools, maxTokens, stream) {
  const limit = Number(maxTokens ?? 4096)
  const body = {
    model,
    messages: formatApiMessages(messages),
    temperature: 0,
    max_tokens: limit,
  }
  if (stream) {
    body.stream = true
    body.stream_options = { include_usage: true }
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
  return body
}

function combineSignals(signal, timeoutMs, extraSignal) {
  const list = []
  if (signal) list.push(signal)
  if (extraSignal) list.push(extraSignal)
  if (timeoutMs > 0) list.push(AbortSignal.timeout(timeoutMs))
  if (list.length === 0) return undefined
  return list.length === 1 ? list[0] : AbortSignal.any(list)
}

function toAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  return new DOMException(typeof reason === 'string' ? reason : '请求已取消', 'AbortError')
}

async function nextChunkWithIdle(iter, idleMs, reqSignal, attemptAc) {
  if (reqSignal?.aborted) throw reqSignal.reason || toAbortError()
  let timer = null
  let onAbort = null
  try {
    return await Promise.race([
      iter.next(),
      new Promise((_, reject) => {
        if (idleMs > 0) {
          timer = setTimeout(() => {
            const err = new Error(`流式读取空闲超时（超过 ${idleMs}ms 未收到数据块）`)
            err.name = 'TimeoutError'
            err.code = 'ETIMEDOUT'
            attemptAc.abort(err)
            reject(err)
          }, idleMs)
        }
        if (reqSignal) {
          onAbort = () => reject(reqSignal.reason || toAbortError())
          reqSignal.addEventListener('abort', onAbort, { once: true })
        }
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort && reqSignal) reqSignal.removeEventListener('abort', onAbort)
  }
}

function httpError(status, rawBody) {
  let detail = ''
  try {
    const j = JSON.parse(rawBody)
    detail = j?.error?.message || j?.message || ''
  } catch {}
  if (!detail && rawBody) detail = String(rawBody).trim().slice(0, 200)
  const LABELS = {
    401: 'API Key 无效或已过期',
    402: '账户余额不足',
    403: '权限不足',
    404: '接口地址或模型不存在',
    429: '请求频率超限',
  }
  const label = LABELS[status] || (status >= 500 ? '上游服务暂不可用' : '请求失败')
  const err = new Error(`HTTP ${status}：${label}${detail ? '（' + detail + '）' : ''}`)
  err.status = status
  return err
}

function wrapError(e, signal) {
  if (signal?.aborted) return toAbortError(signal.reason)
  if (e?.name === 'AbortError') return e
  if (e?.status || /空闲超时/.test(e?.message || '')) return e
  const code = e?.cause?.code || e?.code
  let msg = ''
  if (code === 'ENOTFOUND') msg = `网络错误 (${code})：域名解析失败，请检查 Base URL 或网络连接`
  else if (code === 'ECONNREFUSED') msg = `网络错误 (${code})：连接被拒绝，请确认服务已启动且端口正确`
  else if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || e?.name === 'TimeoutError') {
    msg = `网络错误 (${code || 'ETIMEDOUT'})：请求超时，请检查网络或适当增大 timeoutMs`
  } else if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') {
    msg = `网络错误 (${code})：连接被对端重置`
  } else if (code && (/^CERT_/i.test(code) || /SELF_SIGNED|VERIFY_LEAF/i.test(code))) {
    msg = `网络错误 (${code})：TLS/SSL 证书校验失败`
  }
  if (!msg) return e
  const err = new Error(msg, { cause: e })
  if (code) err.code = code
  if (e?.status) err.status = e.status
  if (e?.name === 'TimeoutError') err.name = 'TimeoutError'
  return err
}

/** 可重试：网络瞬断、超时、429、5xx；用户取消与配置/证书/DNS 错误不重试 */
function isRetryable(e, signal) {
  if (signal?.aborted || e?.name === 'AbortError') return false
  if (e?.status) return e.status === 429 || e.status >= 500
  const code = String(e?.cause?.code || e?.code || '')
  if (/^(ENOTFOUND|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/i.test(code)) {
    return false
  }
  if (e?.name === 'TimeoutError' || /^(ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_)/i.test(code)) {
    return true
  }
  const m = String(e?.message || '')
  return /fetch failed|ECONNRESET|ETIMEDOUT|timeout|network/i.test(m)
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(toAbortError(signal.reason))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t)
      reject(toAbortError(signal.reason))
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function safeJson(s) {
  if (!s) return {}
  try { return JSON.parse(s) } catch { return { __raw: String(s) } }
}

export default OpenAICompatAdapter
