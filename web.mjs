// web.mjs —— 前端服务器（零依赖）
//
// 分层：
//   /api/*     数据接口（读账本，纯函数变形）
//   /api/turn/stream  SSE 流式回合
//   /          静态页面（ui/ 目录）—— 本文件不碰 ui/ 内容
//
// 只读优先：先能看清楚发生了什么，再谈写入。

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ElysStore } from './store.mjs'
import { buildIndex, recall } from './recall.mjs'
import { listRules } from './rules.mjs'
import { listProfile } from './profile.mjs'
import { toJsonl, toFinetune } from './export.mjs'
import { Loop } from './loop.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'
import { makeShellTool } from './shell.mjs'
import { isInside } from './sandbox.mjs'
import { fork, forkPointOf } from './branch.mjs'
import { consolidate } from './consolidate.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_DIR = path.join(HERE, 'ui')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
}

/* ---------- 账本 → 视图 ---------- */

/** 把记录按回合组装（供 UI 用） */
export function buildTurns(records) {
  const turns = []
  let cur = null
  const calls = new Map()

  for (const r of records) {
    if (r.cls === 'msg' && r.role === 'user') {
      cur = { id: r.id, seq: r.seq, user: '', assistant: '', calls: [], stop: '', events: [] }
      turns.push(cur)
      continue
    }
    if (!cur) continue

    if (r.cls === 'note' && r.in === cur.id) {
      if (r.role === 'user') cur.user += (cur.user ? '\n' : '') + String(r.val || '')
      else cur.assistant += (cur.assistant ? '\n' : '') + String(r.val || '')
    } else if (r.cls === 'call' && r.in === cur.id) {
      const c = { id: r.id, tool: r.tool, args: r.args ?? {}, seq: r.seq, status: 'pending', result: '', ref: null, ms: null }
      cur.calls.push(c)
      calls.set(r.id, c)
    } else if (r.cls === 'ret') {
      const c = calls.get(r.of)
      if (c) { c.status = r.status; c.result = String(r.val || ''); c.ref = r.ref || null }
    } else if (r.cls === 'ev' && String(r.id || '').startsWith('turn-end-')) {
      cur.stop = String(r.detail || '')
    } else if (r.cls === 'ev' && cur) {
      cur.events.push({ kind: r.kind, src: r.src, detail: r.detail })
    }
  }
  return turns
}

/** 概览统计 */
export function summarize(records) {
  const by = (c) => records.filter((r) => r.cls === c).length
  return {
    lastSeq: records.length ? records.at(-1).seq : 0,
    records: records.length,
    turns: records.filter((r) => r.cls === 'msg' && r.role === 'user').length,
    calls: by('call'),
    rets: by('ret'),
    artifacts: by('art'),
    rules: by('rule'),
    profile: by('prof'),
    semantic: records.filter((r) => r.cls === 'note' && String(r.id || '').startsWith('sem-')).length,
    entities: by('ent'),
    rels: by('rel'),
  }
}

/* ---------- 工具 ---------- */

function readBody(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy() })
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')) } catch { resolve({}) }
    })
  })
}

function makeTools(workspace) {
  return {
    list_files: {
      effects: 'readonly',
      description: '列出目录下的文件',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
      run: ({ dir }) => fs.readdirSync(path.resolve(workspace, dir || '.')).slice(0, 200),
    },
    read_file: {
      effects: 'readonly',
      description: '读取文本文件（最多 8000 字符）',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      run: ({ name }) => {
        const f = path.resolve(workspace, name)
        // 用路径关系判断，不用字符串前缀（/work-evil 会被 /work 误判为内部）
        if (!isInside(f, workspace)) throw new Error('工作区限制：越界 ' + name)
        return fs.readFileSync(f, 'utf8').slice(0, 8000)
      },
    },
    exec: makeShellTool({ workspace, mode: 'workspace' }),
  }
}

/* ---------- turn 状态（每个 server 一份） ---------- */

function createTurnRunner({ absFile, workspace, adapterFactory }) {
  let running = false
  let controller = null
  return {
    get running() { return running },
    abort() {
      if (!running || !controller) return false
      controller.abort()
      return true
    },
    async run(text, onEvent) {
      if (running) { const e = new Error('上一轮还没跑完'); e.code = 'BUSY'; throw e }
      running = true
      controller = new AbortController()
      const st = ElysStore.open(absFile)
      const loop = new Loop({
        store: st, model: adapterFactory(), tools: makeTools(workspace),
        artifactDir: path.join(path.dirname(absFile), 'artifacts'),
        budget: { tokens: 32000, maxSteps: 8, maxToolCalls: 12, recall: true },
      })
      try {
        const r = await loop.runTurn(text, { signal: controller.signal, onEvent })
        return { r, st, loop }
      } finally {
        running = false
        controller = null
      }
    },
  }
}

/* ---------- 服务器 ---------- */

export function createServer({ file, port = 4317, adapterFactory = () => new OpenAICompatAdapter() } = {}) {
  const absFile = path.resolve(file)
  const workspace = path.dirname(absFile)
  const dir = path.dirname(absFile)
  const runner = createTurnRunner({ absFile, workspace, adapterFactory })

  const readRecords = () => {
    if (!fs.existsSync(absFile)) return []
    const st = ElysStore.open(absFile)
    const recs = st.readAll()
    st.close()
    return recs
  }

  const json = (res, data, code = 200) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(data))
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const p = url.pathname

    try {
      /* ---- 回合 ---- */
      if (p === '/api/turn' && req.method === 'POST') {
        const body = await readBody(req)
        const text = String(body.text || '').trim()
        if (!text) return json(res, { error: 'text 为空' }, 400)
        try {
          const { r, st, loop } = await runner.run(text)
          const recs = st.readAll()
          const answer = recs
            .filter((x) => x.cls === 'note' && x.role === 'assistant' && x.in === r.turnId)
            .map((x) => String(x.val)).join('\n')
          const calls = recs.filter((x) => x.cls === 'call' && x.in === r.turnId).map((x) => x.tool)
          st.close()
          return json(res, { ok: true, turnId: r.turnId, steps: r.steps, stop: r.stopReason, answer, calls, tokens: loop.lastProjection?.tokens })
        } catch (e) {
          if (e.code === 'BUSY') return json(res, { error: String(e.message) }, 409)
          return json(res, { ok: false, error: String(e.message || e) }, 500)
        }
      }

      if (p === '/api/turn/stream' && req.method === 'POST') {
        const body = await readBody(req)
        const text = String(body.text || '').trim()
        if (!text) return json(res, { error: 'text 为空' }, 400)
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache', connection: 'keep-alive',
        })
        const send = (event, data) => {
          try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) } catch { /* 客户端已断 */ }
        }
        req.on('close', () => { runner.abort() })
        try {
          const { r, st } = await runner.run(text, (e) => send(e.type, e))
          const recs = st.readAll()
          const answer = recs.filter((x) => x.cls === 'note' && x.role === 'assistant' && x.in === r.turnId).map((x) => String(x.val)).join('\n')
          st.close()
          send('done', { ok: true, turnId: r.turnId, steps: r.steps, stop: r.stopReason, answer })
        } catch (e) {
          send('error', { ok: false, error: String(e.message || e) })
        }
        return res.end()
      }

      if (p === '/api/turn/abort' && req.method === 'POST') {
        return json(res, { ok: runner.abort() })
      }

      /* ---- 管理接口 ---- */
      if (p === '/api/ledgers' && req.method === 'GET') {
        const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.elys')) : []
        return json(res, {
          current: path.basename(absFile),
          ledgers: names.map((n) => {
            const st = fs.statSync(path.join(dir, n))
            return { name: n, bytes: st.size, mtime: st.mtimeMs }
          }),
        })
      }

      if (p === '/api/ledgers' && req.method === 'POST') {
        const body = await readBody(req)
        const name = String(body.name || '').trim()
        if (!/^[\w.-]+\.elys$/.test(name)) return json(res, { error: '非法账本名（需 *.elys，仅字母数字._-）' }, 400)
        const target = path.join(dir, name)
        if (!isInside(target, dir)) return json(res, { error: '越界' }, 400)
        if (!fs.existsSync(target)) { const s = ElysStore.create(target); s.close() }
        return json(res, { ok: true, name, path: target })
      }

      if (p === '/api/rules' && req.method === 'POST') {
        const b = await readBody(req)
        const val = String(b.val || '').trim()
        if (!val) return json(res, { error: 'val 为空' }, 400)
        const st = ElysStore.open(absFile)
        const seq = st.append({ cls: 'rule', id: b.id || `r-${st.lastSeq + 1}`, val, scope: b.scope || 'global', priority: Number(b.priority ?? 5) }, { validate: true })
        st.sync?.(); st.close()
        return json(res, { ok: true, seq })
      }

      if (p === '/api/profile' && req.method === 'POST') {
        const b = await readBody(req)
        const val = String(b.val || '').trim()
        if (!val) return json(res, { error: 'val 为空' }, 400)
        const st = ElysStore.open(absFile)
        const seq = st.append({ cls: 'prof', id: b.id || `p-${st.lastSeq + 1}`, val, level: Number(b.level ?? 1), topic: b.topic || 'general' }, { validate: true })
        st.sync?.(); st.close()
        return json(res, { ok: true, seq })
      }

      if (p === '/api/branches' && req.method === 'GET') {
        const recs = readRecords()
        const forks = recs.filter((r) => r.cls === 'ev' && r.src === 'branch' && String(r.id || '').startsWith('fork-'))
          .map((r) => ({ name: String(r.id).replace(/^fork-/, ''), fromSeq: forkPointOf(recs, String(r.id).replace(/^fork-/, '')) }))
        return json(res, { branches: forks, current: 'main' })
      }

      if (p === '/api/branches/fork' && req.method === 'POST') {
        const b = await readBody(req)
        const name = String(b.name || '').trim()
        if (!name) return json(res, { error: 'name 为空' }, 400)
        const st = ElysStore.open(absFile)
        try {
          const r = fork(st, { name, fromSeq: b.fromSeq })
          st.sync?.(); st.close()
          return json(res, { ok: true, name: r.name, fromSeq: r.fromSeq })
        } catch (e) {
          st.close()
          return json(res, { error: String(e.message || e) }, 400)
        }
      }

      if (p === '/api/consolidate' && req.method === 'POST') {
        let model
        try { model = adapterFactory() } catch (e) {
          return json(res, { ok: false, error: '缺少模型凭据：' + String(e.message || e) }, 400)
        }
        const st = ElysStore.open(absFile)
        try {
          const r = await consolidate({ store: st, adapter: model })
          st.sync?.(); st.close()
          return json(res, { ok: true, from: r.from, to: r.to, entities: r.entities, relations: r.relations })
        } catch (e) {
          st.close()
          return json(res, { ok: false, error: String(e.message || e) }, 400)
        }
      }

      /* ---- 只读 ---- */
      if (p === '/api/state') {
        const recs = readRecords()
        return json(res, {
          file: absFile,
          exists: fs.existsSync(absFile),
          summary: summarize(recs),
          rules: listRules(recs).map((r) => ({ id: r.id, val: r.val, scope: r.scope, priority: r.priority })),
          profile: listProfile(recs, { minLevel: 0 }).map((r) => ({ id: r.id, val: r.val, level: r.level, topic: r.topic })),
        })
      }

      if (p === '/api/turns') {
        const recs = readRecords()
        const limit = Number(url.searchParams.get('limit') || 50)
        const all = buildTurns(recs)
        return json(res, { turns: all.slice(-limit).reverse() })
      }

      if (p === '/api/records') {
        const recs = readRecords()
        const since = Number(url.searchParams.get('since') || 0)
        const limit = Number(url.searchParams.get('limit') || 200)
        return json(res, { records: recs.filter((r) => r.seq >= since).slice(0, limit) })
      }

      if (p === '/api/recall') {
        const q = url.searchParams.get('q') || ''
        const recs = readRecords()
        const index = buildIndex(recs, { file: absFile })
        const budget = Number(url.searchParams.get('budget') || 400)
        return json(res, { q, items: recall(q, { index, budgetTokens: budget }) })
      }

      if (p === '/api/export') {
        const fmt = url.searchParams.get('format') || 'jsonl'
        const recs = readRecords()
        const body = fmt === 'ft' ? toJsonl(toFinetune(recs)) : toJsonl(recs)
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'content-disposition': `attachment; filename="elys-export-${fmt}.jsonl"`,
        })
        return res.end(body)
      }

      // 静态文件
      const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '')
      const target = path.join(UI_DIR, rel)
      if (!target.startsWith(UI_DIR)) { res.writeHead(403); return res.end('forbidden') }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        return res.end('not found: ' + rel)
      }
      res.writeHead(200, { 'content-type': MIME[path.extname(target)] || 'application/octet-stream' })
      return res.end(fs.readFileSync(target))
    } catch (e) {
      return json(res, { error: String(e.message || e) }, 500)
    }
  })

  return { server, listen: () => new Promise((r) => server.listen(port, '127.0.0.1', () => r(server.address().port))) }
}

/* ---------- CLI ---------- */

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2)
  const file = args.find((a) => a.endsWith('.elys')) || process.env.ELYS_FILE || 'main.elys'
  const port = Number(args.find((a) => /^\d+$/.test(a)) || process.env.PORT || 4317)
  if (!fs.existsSync(file)) {
    console.error(`账本不存在：${path.resolve(file)}`)
    console.error('提示：先跑一次循环，或用 node elys.mjs new <file> 建一个')
    process.exit(1)
  }
  const { listen } = createServer({ file, port })
  const p = await listen()
  console.log(`ELYS UI  →  http://127.0.0.1:${p}/`)
  console.log(`账本     →  ${path.resolve(file)}`)
}
