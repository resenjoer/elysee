// web.mjs —— 前端服务器（零依赖）
//
// 用户指导（2026-11-24）：一起开发前端；明天要看到界面。
//
// 形态：单页 + 原生 JS + Node 内置 http/fs。没有构建步骤、没有 npm 包。
// 分层：
//   /api/*     数据接口（读账本，纯函数变形）
//   /          静态页面（ui/ 目录）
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
      if (c) { c.status = r.status; c.result = String(r.val || ''); c.ref = r.ref || null; c.seq = c.seq }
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


/** 跑一轮：模型 + 三个基础工具（读写文件、列目录、执行命令） */
function makeTurnHandler({ absFile, workspace, getRunning, setRunning }) {
  return async function handleTurn(req, res) {
    if (getRunning()) {
      res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' })
      return res.end(JSON.stringify({ error: '上一轮还没跑完' }))
    }
    let body = ''
    for await (const chunk of req) body += chunk
    let text = ''
    try { text = String(JSON.parse(body || '{}').text || '').trim() } catch { /* ignore */ }
    if (!text) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
      return res.end(JSON.stringify({ error: 'text 为空' }))
    }

    setRunning(true)
    const st = ElysStore.open(absFile)
    const tools = {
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

    const loop = new Loop({
      store: st, model: new OpenAICompatAdapter(), tools,
      artifactDir: path.join(path.dirname(absFile), 'artifacts'),
      budget: { tokens: 32000, maxSteps: 8, maxToolCalls: 12, recall: true },
    })

    try {
      const r = await loop.runTurn(text)
      const recs = st.readAll().slice(-40)
      const answer = recs.filter((x) => x.cls === 'note' && x.role === 'assistant').map((x) => String(x.val)).join('\n')
      const calls = recs.filter((x) => x.cls === 'call').map((x) => x.tool)
      st.close()
      setRunning(false)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      return res.end(JSON.stringify({ ok: true, turnId: r.turnId, steps: r.steps, stop: r.stopReason, answer, calls, tokens: loop.lastProjection?.tokens }))
    } catch (e) {
      st.close()
      setRunning(false)
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      return res.end(JSON.stringify({ ok: false, error: String(e.message || e) }))
    }
  }
}
/* ---------- 服务器 ---------- */

export function createServer({ file, port = 4317 }) {
  const absFile = path.resolve(file)
  const workspace = path.dirname(absFile)
  let running = false
  const handleTurn = makeTurnHandler({
    absFile, workspace,
    getRunning: () => running,
    setRunning: (v) => { running = v },
  })

  const readRecords = () => {
    if (!fs.existsSync(absFile)) return []
    const st = ElysStore.open(absFile)
    const recs = st.readAll()
    st.close()
    return recs
  }

  const json = (res, data, code = 200) => {
    const body = JSON.stringify(data)
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const p = url.pathname

    try {
      if (p === '/api/turn' && req.method === 'POST') {
        return handleTurn(req, res)
      }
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

  return { server, listen: () => new Promise((r) => server.listen(port, '127.0.0.1', () => r(port))) }
}

/* ---------- CLI ---------- */

if (process.argv[1] && process.argv[1].endsWith('web.mjs')) {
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
