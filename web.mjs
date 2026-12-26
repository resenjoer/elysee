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
import { execFile } from 'node:child_process'
import { ElysStore } from './store.mjs'
import { buildIndex, recall, expand } from './recall.mjs'
import { listRules, addRule } from './rules.mjs'
import { listProfile } from './profile.mjs'
import { toJsonl, toFinetune } from './export.mjs'
import { Loop } from './loop.mjs'
import { OpenAICompatAdapter, resolveKey } from './adapter.mjs'
import { makeShellTool } from './shell.mjs'
import * as sandbox from './sandbox.mjs'
import { fork, forkPointOf, visible, ownRecords } from './branch.mjs'
import { pendingRecords } from './consolidate.mjs'
import { createLifecycle } from './lifecycle.mjs'
import { resolveStored } from './paths.mjs'
import { validate } from './validate.mjs'

const { isInside, BACKENDS, probeSandbox, makeRunner } = sandbox

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_DIR = path.join(HERE, 'ui')

let APP_VERSION = '1.0.0'
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'))
  if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
    APP_VERSION = pkg.version.trim()
  }
} catch { /* fallback 1.0.0 */ }

const checkInside = (target, root) => (
  typeof sandbox.isInsideReal === 'function'
    ? sandbox.isInsideReal(target, root)
    : isInside(target, root)
)

const pathsEqual = (a, b) => {
  if (!a || !b) return false
  if (typeof sandbox.samePath === 'function') return sandbox.samePath(a, b)
  const norm = (p) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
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
      cur = {
        id: r.id,
        seq: r.seq,
        branch: r.br || 'main',
        lastSeq: r.seq,
        user: '',
        assistant: '',
        calls: [],
        stop: '',
        events: [],
      }
      turns.push(cur)
      continue
    }
    if (!cur) continue

    if (r.cls === 'note' && r.in === cur.id) {
      cur.lastSeq = Math.max(cur.lastSeq, r.seq)
      if (r.role === 'user') cur.user += (cur.user ? '\n' : '') + String(r.val || '')
      else cur.assistant += (cur.assistant ? '\n' : '') + String(r.val || '')
    } else if (r.cls === 'call' && r.in === cur.id) {
      cur.lastSeq = Math.max(cur.lastSeq, r.seq)
      const c = { id: r.id, tool: r.tool, args: r.args ?? {}, seq: r.seq, status: 'pending', result: '', ref: null, ms: null }
      cur.calls.push(c)
      calls.set(r.id, c)
    } else if (r.cls === 'ret') {
      const c = calls.get(r.of)
      if (c) {
        c.status = r.status
        c.result = String(r.val || '')
        c.ref = r.ref || null
        cur.lastSeq = Math.max(cur.lastSeq, r.seq)
      }
    } else if (r.cls === 'ev' && String(r.id || '').startsWith('turn-end-')) {
      cur.stop = String(r.detail || '')
      cur.lastSeq = Math.max(cur.lastSeq, r.seq)
    } else if (r.cls === 'ev' && cur) {
      cur.events.push({ kind: r.kind, src: r.src, detail: r.detail })
      if (r.src === 'loop' || r.src === 'model' || r.in === cur.id) {
        cur.lastSeq = Math.max(cur.lastSeq, r.seq)
      }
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
  return new Promise((resolve, reject) => {
    let settled = false
    let bytes = 0
    const chunks = []
    const fail = (msg, status) => {
      if (settled) return
      settled = true
      const err = new Error(msg)
      err.status = status
      reject(err)
    }
    req.on('data', (c) => {
      if (settled) return
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
      bytes += buf.length
      if (bytes > 2 * 1024 * 1024) {
        req.pause?.()
        fail('请求体超过 2MB 上限', 413)
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        const err = new Error('非法 JSON 请求体')
        err.status = 400
        reject(err)
      }
    })
    req.on('error', (err) => fail(err?.message || '请求读取失败', 400))
    req.on('close', () => {
      if (!settled && !req.complete) {
        fail('请求连接已提前关闭', 400)
      }
    })
  })
}

const APPROVAL_MODES = new Set(['ask_exec', 'ask_destructive', 'auto'])
const FS_SKIP = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'dist', '.next'])
const FS_MAX_ITEMS = 400
const FS_MAX_CHARS = 64000
const GIT_MAX_DIFF = 80000
const RAW_LEDGER_MAX_CHARS = 260000

/** 只读分页读取真实 .elys 账本原文（仅限当前 activeFile，不接受路径参数） */
function readRawLedgerPage(file, { limit = 250, startLine = null, tail = false, q = '', seq = null } = {}) {
  const name = path.basename(file || '') || 'ledger.elys'
  const query = String(q || '').trim()
  if (!file || !fs.existsSync(file)) {
    return {
      ok: true, name, bytes: 0, totalLines: 0, matchedLines: 0,
      startLine: 1, endLine: 0, limit, q: query,
      hasPrev: false, hasNext: false, truncated: false, lines: [],
    }
  }
  const buf = fs.readFileSync(file)
  const bytes = buf.length
  const rawLines = buf.toString('utf8').split(/\r?\n/)
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()
  const totalLines = rawLines.length

  const seqRe = seq ? new RegExp(`^\\s*${seq}(?:\\s|$)`) : null
  const qLower = query.toLowerCase()
  const matched = []
  for (let i = 0; i < rawLines.length; i++) {
    const text = rawLines[i]
    if (seqRe && !seqRe.test(text)) continue
    if (qLower && !text.toLowerCase().includes(qLower)) continue
    matched.push({ lineNo: i + 1, text })
  }
  const matchedLines = matched.length
  if (matchedLines === 0) {
    return {
      ok: true, name, bytes, totalLines, matchedLines: 0,
      startLine: 1, endLine: 0, limit, q: query,
      hasPrev: false, hasNext: false, truncated: false, lines: [],
    }
  }

  if (tail || startLine === null) {
    const endIdx = matchedLines
    const minStart = Math.max(0, endIdx - limit)
    let chars = 0
    let startIdx = endIdx
    let truncated = false
    for (let i = endIdx - 1; i >= minStart; i--) {
      const len = matched[i].text.length
      if (chars + len > RAW_LEDGER_MAX_CHARS) {
        if (startIdx === endIdx) startIdx = i
        truncated = true
        break
      }
      chars += len
      startIdx = i
    }
    const lines = matched.slice(startIdx, endIdx).map((item) => (
      truncated && startIdx === endIdx - 1 && item.text.length > RAW_LEDGER_MAX_CHARS
        ? { lineNo: item.lineNo, text: item.text.slice(0, RAW_LEDGER_MAX_CHARS) }
        : item
    ))
    return {
      ok: true, name, bytes, totalLines, matchedLines,
      startLine: startIdx + 1, endLine: endIdx, limit, q: query,
      hasPrev: startIdx > 0, hasNext: false, truncated, lines,
    }
  }

  const reqStart = Math.max(1, startLine)
  const startIdx = reqStart - 1
  if (startIdx >= matchedLines) {
    return {
      ok: true, name, bytes, totalLines, matchedLines,
      startLine: reqStart, endLine: reqStart - 1, limit, q: query,
      hasPrev: matchedLines > 0, hasNext: false, truncated: false, lines: [],
    }
  }

  const maxEndIdx = Math.min(matchedLines, startIdx + limit)
  const lines = []
  let chars = 0
  let truncated = false
  for (let i = startIdx; i < maxEndIdx; i++) {
    const item = matched[i]
    if (chars + item.text.length > RAW_LEDGER_MAX_CHARS) {
      if (lines.length === 0) {
        lines.push({ lineNo: item.lineNo, text: item.text.slice(0, RAW_LEDGER_MAX_CHARS) })
      }
      truncated = true
      break
    }
    chars += item.text.length
    lines.push(item)
  }
  return {
    ok: true, name, bytes, totalLines, matchedLines,
    startLine: startIdx + 1,
    endLine: startIdx + lines.length,
    limit, q: query,
    hasPrev: startIdx > 0,
    hasNext: (startIdx + lines.length) < matchedLines,
    truncated,
    lines,
  }
}

export function maskKey(k) {
  const s = String(k || '').trim()
  if (!s) return ''
  if (s.length <= 6) return '****'
  const prefix = s.startsWith('sk-') ? 'sk-' : ''
  return `${prefix}****${s.slice(-4)}`
}

function execFileAsync(bin, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout
        err.stderr = stderr
        return reject(err)
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

function makeTools(workspace, approvalMode = 'ask_exec', sandboxBackend = 'workspace', activeFile = null) {
  const unrestricted = sandboxBackend === 'none'
  const resolvedActive = activeFile ? path.resolve(activeFile) : null
  const ledgerDir = resolvedActive ? path.dirname(resolvedActive) : null
  const protectedFiles = resolvedActive ? [resolvedActive, resolvedActive + '.idx'] : []

  const isProtectedLedgerPath = (targetPath) => {
    if (!resolvedActive || !targetPath) return false
    const candidates = [path.resolve(targetPath)]
    try { candidates.push(fs.realpathSync(targetPath)) } catch { /* ignore nonexistent */ }
    const activeReal = (() => { try { return fs.realpathSync(resolvedActive) } catch { return resolvedActive } })()
    const idxReal = (() => { try { return fs.realpathSync(resolvedActive + '.idx') } catch { return resolvedActive + '.idx' } })()
    const dirReal = (() => { try { return fs.realpathSync(ledgerDir) } catch { return ledgerDir } })()

    for (const cand of candidates) {
      if (pathsEqual(cand, resolvedActive) || pathsEqual(cand, resolvedActive + '.idx')) return true
      if (pathsEqual(cand, activeReal) || pathsEqual(cand, idxReal)) return true
      const lower = cand.toLowerCase()
      if ((lower.endsWith('.elys') || lower.endsWith('.elys.idx')) && ledgerDir) {
        if (checkInside(cand, ledgerDir) || checkInside(cand, dirReal)) return true
      }
    }
    return false
  }

  let execTool
  if (sandboxBackend === 'none') {
    const shellTool = makeShellTool({ workspace, mode: 'full', protectedFiles })
    execTool = approvalMode === 'auto'
      ? { ...shellTool, effects: 'write' }
      : { ...shellTool, effects: 'destructive' }
  } else if (sandboxBackend === 'workspace') {
    const shellTool = makeShellTool({ workspace, mode: 'workspace', protectedFiles })
    execTool = approvalMode === 'ask_exec'
      ? { ...shellTool, effects: 'destructive' }
      : shellTool
  } else if (sandboxBackend === 'docker' || sandboxBackend === 'bwrap' || sandboxBackend === 'seatbelt') {
    const runSandboxed = makeRunner({ backend: sandboxBackend, workspace, protectedFiles })
    const maxOutput = 8000
    execTool = {
      effects: approvalMode === 'ask_exec' ? 'destructive' : 'write',
      description: `在 ${sandboxBackend} 沙箱内执行命令`,
      timeoutMs: 30000,
      parameters: {
        type: 'object',
        properties: {
          cmd: { type: 'string', description: '要执行的命令' },
          cwd: { type: 'string', description: '工作目录（相对工作区，默认工作区根）' },
        },
        required: ['cmd'],
      },
      run: async ({ cmd, cwd }, { signal } = {}) => {
        if (!cmd || typeof cmd !== 'string') throw new Error('缺少 cmd')
        if (cwd) {
          const workdir = path.resolve(workspace, cwd)
          if (!checkInside(workdir, workspace)) throw new Error('工作区限制：cwd 越界 ' + workdir)
        }
        if (protectedFiles.length && typeof sandbox.checkInWorkspace === 'function') {
          const guard = sandbox.checkInWorkspace(cmd, workspace, { protectedFiles })
          if (!guard.ok) {
            const err = new Error('工作区限制：' + guard.reason)
            err.code = 'BLOCKED'
            throw err
          }
        }
        const started = Date.now()
        const out = await runSandboxed(cmd, { cwd, signal, protectedFiles })
        const text = (out.stdout || '') + (out.stderr ? '\n[stderr]\n' + out.stderr : '')
        const truncated = text.length > maxOutput
        return {
          code: out.code,
          ms: Date.now() - started,
          truncated,
          output: truncated ? text.slice(0, maxOutput) : text,
          ...(truncated ? { note: `输出被截断：共 ${text.length} 字符，只返回前 ${maxOutput}` } : {}),
        }
      },
    }
  } else {
    throw new Error('未知沙箱后端：' + sandboxBackend)
  }

  return {
    list_files: {
      effects: 'readonly',
      description: '列出目录下的文件',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
      run: ({ dir }) => {
        const target = path.resolve(workspace, dir || '.')
        if (!unrestricted && !checkInside(target, workspace)) throw new Error('工作区限制：越界 ' + (dir || '.'))
        return fs.readdirSync(target).slice(0, 200)
      },
    },
    read_file: {
      effects: 'readonly',
      description: '读取工作区内的文本文件（定长窗口读取，默认最多 12000 字符；支持 offset / limit）',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '相对于工作区的文件路径' },
          offset: { type: 'number', description: '读取起始字节偏移，默认 0' },
          limit: { type: 'number', description: '最多返回字符数，默认 12000，上限 12000' },
        },
        required: ['name'],
      },
      run: ({ name, path: filePath, offset = 0, limit = 12000 }) => {
        const rel = name ?? filePath
        if (!rel || typeof rel !== 'string') throw new Error('缺少文件名 name')
        const f = path.resolve(workspace, rel)
        if (isProtectedLedgerPath(f)) {
          const err = new Error('禁止直接读取原始 .elys 账本文件以防转义膨胀，请改用 read_ledger 或 read_artifact 工具')
          err.code = 'BLOCKED'
          throw err
        }
        // 用路径关系与 realpath 判断，防工作区外越界与 symlink 逃逸
        if (!unrestricted && !checkInside(f, workspace)) {
          const err = new Error('工作区限制：越界 ' + rel)
          err.code = 'BLOCKED'
          throw err
        }
        if (!fs.existsSync(f)) {
          const err = new Error('ENOENT: 文件不存在 ' + rel)
          err.code = 'ENOENT'
          throw err
        }
        const st = fs.statSync(f)
        if (st.isDirectory()) {
          throw new Error('目标是目录，不能作为文件读取: ' + rel)
        }
        const totalBytes = st.size
        const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0))
        const safeLimit = Math.min(12000, Math.max(1, Math.trunc(Number(limit) || 12000)))
        const fd = fs.openSync(f, 'r')
        try {
          const probeLen = Math.min(4096, totalBytes)
          if (probeLen > 0) {
            const probeBuf = Buffer.alloc(probeLen)
            fs.readSync(fd, probeBuf, 0, probeLen, 0)
            if (probeBuf.includes(0)) {
              const err = new Error(`拒绝读取二进制文件: ${rel}（前 4KB 检测到 NUL 字节）`)
              err.code = 'BINARY_FILE'
              throw err
            }
          }
          if (safeOffset >= totalBytes) {
            return { path: rel, content: '', truncated: false, totalBytes }
          }
          const maxReadBytes = Math.min(totalBytes - safeOffset, safeLimit * 4)
          const buf = Buffer.alloc(maxReadBytes)
          const n = fs.readSync(fd, buf, 0, maxReadBytes, safeOffset)
          const decoded = buf.toString('utf8', 0, n)
          const content = decoded.length > safeLimit ? decoded.slice(0, safeLimit) : decoded
          const readBytes = Buffer.byteLength(content, 'utf8')
          const truncated = (safeOffset + readBytes) < totalBytes
          return { path: rel, content, truncated, totalBytes }
        } finally {
          fs.closeSync(fd)
        }
      },
    },
    write_file: {
      effects: approvalMode === 'auto' ? 'write' : 'destructive',
      description: unrestricted
        ? '写入或覆盖文本文件（自动创建父目录）'
        : '写入或覆盖工作区内的文本文件（自动创建父目录）',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '相对于工作区的文件路径' },
          content: { type: 'string', description: '要写入的 UTF-8 文本内容' },
        },
        required: ['name', 'content'],
      },
      run: ({ name, path: filePath, content }) => {
        const rel = name ?? filePath
        if (!rel || typeof rel !== 'string') throw new Error('缺少文件名 name')
        if (typeof content !== 'string') {
          const err = new Error('缺少有效的字符串参数 content（禁止隐式清空或写入空文件）')
          err.code = 'INVALID_ARGS'
          throw err
        }
        const f = path.resolve(workspace, rel)
        if (isProtectedLedgerPath(f)) {
          const err = new Error('禁止直接修改或覆盖原始 .elys 账本文件')
          err.code = 'BLOCKED'
          throw err
        }
        if (!unrestricted && !checkInside(f, workspace)) {
          const err = new Error('工作区限制：越界 ' + rel)
          err.code = 'BLOCKED'
          throw err
        }
        fs.mkdirSync(path.dirname(f), { recursive: true })
        fs.writeFileSync(f, content, 'utf8')
        return { ok: true, path: rel, bytes: Buffer.byteLength(content, 'utf8') }
      },
    },
    exec: execTool,
  }
}

/* ---------- turn 状态（每个 server 一份） ---------- */

function parseNonNegInt(raw) {
  const n = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN)
  return Number.isInteger(n) && n >= 0 ? n : null
}

function createTurnRunner({ getFile, getWorkspace, getApprovalMode, getSandboxBackend, getMaxSteps, getMaxToolCalls, getLifecycle, getAdapter, createApprove }) {
  let running = false
  let controller = null
  let currentToken = null
  return {
    get running() { return running },
    abort(expectedToken) {
      if (!running || !controller) return false
      if (expectedToken !== undefined && expectedToken !== currentToken) return false
      controller.abort()
      return true
    },
    async run(text, optsOrOnEvent) {
      if (running) { const e = new Error('上一轮还没跑完'); e.code = 'BUSY'; throw e }
      const opts = typeof optsOrOnEvent === 'function' ? { onEvent: optsOrOnEvent } : (optsOrOnEvent || {})
      const { onEvent, branch, token } = opts
      running = true
      controller = new AbortController()
      currentToken = token ?? Symbol('turn')
      const file = getFile()
      const workspace = getWorkspace()
      const approvalMode = getApprovalMode ? getApprovalMode() : 'ask_exec'
      const sandboxBackend = getSandboxBackend ? getSandboxBackend() : 'workspace'
      const maxSteps = getMaxSteps ? getMaxSteps() : 60
      const maxToolCalls = getMaxToolCalls ? getMaxToolCalls() : 240
      const st = ElysStore.open(file)
      const budget = { tokens: 64000, maxSteps, maxToolCalls, recall: true }
      if (typeof onEvent === 'function' && createApprove) {
        budget.approve = createApprove({ signal: controller.signal, onEvent })
      }
      const loop = new Loop({
        store: st, model: getAdapter(), tools: makeTools(workspace, approvalMode, sandboxBackend, file),
        artifactDir: path.join(path.dirname(file), 'artifacts'),
        budget,
        lifecycle: getLifecycle ? getLifecycle() : undefined,
      })
      try {
        const r = await loop.runTurn(text, { signal: controller.signal, onEvent, branch })
        return { r, st, loop }
      } catch (e) {
        try { st.close() } catch { /* ignore */ }
        throw e
      } finally {
        running = false
        controller = null
        currentToken = null
      }
    },
  }
}

/* ---------- 服务器 ---------- */

export function createServer({ file, port = 4317, workspace, configPath, adapterFactory } = {}) {
  const startedAt = Date.now()
  let activeFile = path.resolve(file)
  let activeBranch = 'main'
  const dir = path.dirname(activeFile)
  const resolvedConfigPath = configPath ? path.resolve(configPath) : null
  const hasCustomAdapter = typeof adapterFactory === 'function'

  const cfg = {
    baseUrl: '',
    model: '',
    apiKey: '',
    approvalMode: 'ask_exec',
    sandboxBackend: 'workspace',
    consolidateEvery: 0,
    maxSteps: 60,
    maxToolCalls: 240,
    workspace: '',
    recentWorkspaces: [],
  }

  if (resolvedConfigPath && fs.existsSync(resolvedConfigPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf8') || '{}')
      if (typeof saved.baseUrl === 'string') cfg.baseUrl = saved.baseUrl.trim().replace(/\/+$/, '')
      if (typeof saved.model === 'string') cfg.model = saved.model.trim()
      if (typeof saved.apiKey === 'string') cfg.apiKey = saved.apiKey.trim()
      if (APPROVAL_MODES.has(saved.approvalMode)) cfg.approvalMode = saved.approvalMode
      if (typeof saved.sandboxBackend === 'string' && BACKENDS.includes(saved.sandboxBackend) && saved.sandboxBackend !== 'win-acl') {
        const probe = probeSandbox()
        if (probe[saved.sandboxBackend]) cfg.sandboxBackend = saved.sandboxBackend
      }
      for (const k of ['consolidateEvery', 'maxSteps', 'maxToolCalls']) {
        if (saved[k] !== undefined) {
          const n = parseNonNegInt(saved[k])
          if (n !== null) cfg[k] = n
        }
      }
      if (typeof saved.workspace === 'string' && saved.workspace.trim()) cfg.workspace = saved.workspace.trim()
      if (Array.isArray(saved.recentWorkspaces)) {
        cfg.recentWorkspaces = saved.recentWorkspaces.filter((x) => typeof x === 'string' && x.trim()).slice(0, 8)
      }
    } catch { /* 忽略损坏配置文件，回退默认 */ }
  }

  let lifecycle = createLifecycle({
    consolidateEvery: Number(cfg.consolidateEvery || 0),
    autoRecover: true,
    runBackground: true,
  })

  const ensureLedgerRecovered = (targetFile, opts = {}) => {
    if (!targetFile || !fs.existsSync(targetFile)) return { fixed: 0, callIds: [] }
    const st = ElysStore.open(targetFile)
    try {
      return lifecycle.ensureRecovered(st, opts)
    } finally {
      st.close()
    }
  }
  ensureLedgerRecovered(activeFile)

  let activeWorkspace = dir
  if (workspace) {
    activeWorkspace = path.resolve(workspace)
  } else if (cfg.workspace) {
    const candidate = path.resolve(cfg.workspace)
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        activeWorkspace = candidate
      }
    } catch { /* 回退 dir */ }
  }
  cfg.workspace = activeWorkspace

  const saveConfig = () => {
    if (!resolvedConfigPath) return
    const parent = path.dirname(resolvedConfigPath)
    fs.mkdirSync(parent, { recursive: true })
    const tmp = `${resolvedConfigPath}.tmp.${process.pid}.${Date.now()}`
    const payload = JSON.stringify({
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      apiKey: cfg.apiKey,
      approvalMode: cfg.approvalMode,
      sandboxBackend: cfg.sandboxBackend,
      consolidateEvery: cfg.consolidateEvery,
      maxSteps: cfg.maxSteps,
      maxToolCalls: cfg.maxToolCalls,
      workspace: activeWorkspace,
      recentWorkspaces: cfg.recentWorkspaces,
    }, null, 2) + '\n'
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, resolvedConfigPath)
    try { fs.chmodSync(resolvedConfigPath, 0o600) } catch { /* 忽略不支持 chmod 的文件系统 */ }
  }

  const effectiveBaseUrl = () => cfg.baseUrl || (process.env.ELYS_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '')
  const effectiveModel = () => cfg.model || process.env.ELYS_MODEL || 'deepseek-chat'
  const effectiveKeyInfo = () => {
    if (cfg.apiKey) return { apiKey: cfg.apiKey, keySource: 'config' }
    if (process.env.DEEPSEEK_API_KEY) return { apiKey: process.env.DEEPSEEK_API_KEY, keySource: 'env' }
    const cred = resolveKey()
    if (cred) return { apiKey: cred, keySource: 'credentials' }
    return { apiKey: '', keySource: 'none' }
  }

  const getConfigView = () => {
    const k = effectiveKeyInfo()
    return {
      baseUrl: effectiveBaseUrl(),
      model: effectiveModel(),
      hasKey: Boolean(k.apiKey),
      keyMask: maskKey(k.apiKey),
      keySource: k.keySource,
      approvalMode: cfg.approvalMode,
      sandboxBackend: cfg.sandboxBackend,
      sandboxProbe: probeSandbox(),
      consolidateEvery: cfg.consolidateEvery,
      maxSteps: cfg.maxSteps,
      maxToolCalls: cfg.maxToolCalls,
      workspace: activeWorkspace,
      recentWorkspaces: [...cfg.recentWorkspaces],
      persisted: Boolean(resolvedConfigPath),
    }
  }

  const recordRecentWorkspace = (ws) => {
    cfg.recentWorkspaces = [ws, ...cfg.recentWorkspaces.filter((x) => x !== ws)].slice(0, 8)
  }

  const getAdapter = () => {
    if (hasCustomAdapter) return adapterFactory()
    const k = effectiveKeyInfo()
    return new OpenAICompatAdapter({
      apiKey: k.apiKey || undefined,
      baseUrl: effectiveBaseUrl(),
      model: effectiveModel(),
    })
  }

  const pendingApprovals = new Map()
  let apprSeq = 0
  const createApprove = ({ signal, onEvent }) => ({ tool, args, callId }) => {
    const id = 'appr-' + (++apprSeq)
    return new Promise((resolve) => {
      let settled = false
      const finish = (decision) => {
        if (settled) return
        settled = true
        pendingApprovals.delete(id)
        signal?.removeEventListener('abort', onAbort)
        resolve(Boolean(decision))
      }
      const onAbort = () => finish(false)
      if (signal?.aborted) {
        resolve(false)
        return
      }
      pendingApprovals.set(id, { id, callId, tool, args, resolve: finish })
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        onEvent({ type: 'approval_request', id, callId, tool, args })
      } catch { /* ignore */ }
    })
  }

  const runner = createTurnRunner({
    getFile: () => activeFile,
    getWorkspace: () => activeWorkspace,
    getApprovalMode: () => cfg.approvalMode,
    getSandboxBackend: () => cfg.sandboxBackend,
    getMaxSteps: () => cfg.maxSteps,
    getMaxToolCalls: () => cfg.maxToolCalls,
    getLifecycle: () => lifecycle,
    getAdapter,
    createApprove,
  })

  const readAllRecords = () => {
    if (!fs.existsSync(activeFile)) return []
    const st = ElysStore.open(activeFile)
    const recs = st.readAll()
    st.close()
    return recs
  }

  const resolveBranch = (recs, branchParam) => {
    if (branchParam !== undefined && branchParam !== null && branchParam !== '') {
      const br = String(branchParam)
      if (br !== 'main' && forkPointOf(recs, br) === null) {
        const e = new Error(`未知分支: ${br}`)
        e.status = 400
        throw e
      }
      return br
    }
    if (activeBranch !== 'main' && forkPointOf(recs, activeBranch) === null) {
      activeBranch = 'main'
    }
    return activeBranch
  }

  const readVisibleRecords = (branchParam) => {
    const all = readAllRecords()
    const br = resolveBranch(all, branchParam)
    return { branch: br, recs: visible(all, br), all }
  }

  const json = (res, data, code = 200) => {
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    if (code === 413) headers.connection = 'close'
    res.writeHead(code, headers)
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
        const branch = resolveBranch(readAllRecords(), body.branch)
        try {
          const { r, st, loop } = await runner.run(text, { branch })
          let recs
          try {
            recs = st.readAll()
          } finally {
            st.close()
          }
          const answer = recs
            .filter((x) => x.cls === 'note' && x.role === 'assistant' && x.in === r.turnId)
            .map((x) => String(x.val)).join('\n')
          const calls = recs.filter((x) => x.cls === 'call' && x.in === r.turnId).map((x) => x.tool)
          return json(res, {
            ok: true, turnId: r.turnId, steps: r.steps, stop: r.stopReason, answer, calls,
            tokens: loop.lastProjection?.tokens, branch,
            elapsedMs: r.elapsedMs, cacheHit: r.cacheHit, cacheMiss: r.cacheMiss,
            promptTokens: r.promptTokens, completionTokens: r.completionTokens,
          })
        } catch (e) {
          if (e.code === 'BUSY') return json(res, { error: String(e.message), code: 'BUSY' }, 409)
          return json(res, { ok: false, error: String(e.message || e) }, 500)
        }
      }

      if (p === '/api/turn/stream' && req.method === 'POST') {
        if (runner.running) {
          return json(res, { ok: false, error: '当前已有对话正在生成中，请等待完成或先点击停止', code: 'BUSY' }, 409)
        }
        const body = await readBody(req)
        const text = String(body.text || '').trim()
        if (!text) return json(res, { error: 'text 为空' }, 400)
        const branch = resolveBranch(readAllRecords(), body.branch)
        if (runner.running) {
          return json(res, { ok: false, error: '当前已有对话正在生成中，请等待完成或先点击停止', code: 'BUSY' }, 409)
        }
        const runToken = Symbol('stream-turn')
        const abortThisRun = () => { runner.abort(runToken) }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache', connection: 'keep-alive',
        })
        const send = (event, data) => {
          try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) } catch { /* 客户端已断 */ }
        }
        res.on('close', () => {
          if (!res.writableEnded) abortThisRun()
        })
        try {
          const { r, st, loop } = await runner.run(text, { branch, token: runToken, onEvent: (e) => send(e.type, e) })
          let recs
          try {
            recs = st.readAll()
          } finally {
            st.close()
          }
          const answer = recs.filter((x) => x.cls === 'note' && x.role === 'assistant' && x.in === r.turnId).map((x) => String(x.val)).join('\n')
          send('done', {
            ok: true, turnId: r.turnId, steps: r.steps, stop: r.stopReason, answer,
            tokens: loop.lastProjection?.tokens ?? null, branch,
            elapsedMs: r.elapsedMs, cacheHit: r.cacheHit, cacheMiss: r.cacheMiss,
            promptTokens: r.promptTokens, completionTokens: r.completionTokens,
          })
        } catch (e) {
          send('error', { ok: false, error: String(e.message || e), code: e.code })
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
          current: path.basename(activeFile),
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

      if (p === '/api/ledgers/switch' && req.method === 'POST') {
        if (runner.running) return json(res, { error: '回合运行中，禁止切换账本' }, 409)
        const body = await readBody(req)
        const name = String(body.name || '').trim()
        if (!/^[\w.-]+\.elys$/.test(name)) return json(res, { error: '非法账本名（需 *.elys，仅字母数字._-）' }, 400)
        const target = path.join(dir, name)
        if (!isInside(target, dir)) return json(res, { error: '越界' }, 400)
        if (!fs.existsSync(target)) return json(res, { error: '账本不存在: ' + name }, 404)
        activeFile = target
        activeBranch = 'main'
        ensureLedgerRecovered(activeFile)
        return json(res, { ok: true, current: name, file: activeFile, branch: 'main' })
      }

      if (p === '/api/rules' && req.method === 'POST') {
        const b = await readBody(req)
        const val = String(b.val || '').trim()
        if (!val) return json(res, { error: 'val 为空' }, 400)
        const scope = b.scope ? String(b.scope) : 'global'
        const priority = b.priority === undefined || b.priority === null || b.priority === '' ? 5 : Number(b.priority)
        if (!Number.isInteger(priority)) return json(res, { error: 'priority 必须为整数' }, 400)
        const st = ElysStore.open(activeFile)
        try {
          const id = String(b.id || '').trim() || `r-${st.lastSeq + 1}`
          const seq = addRule(st, { id, val, scope, priority })
          st.sync?.()
          const written = st.readAll().find((r) => r.seq === seq)
          return json(res, { ok: true, seq, id: written?.id || id })
        } catch (e) {
          return json(res, { error: String(e.message || e) }, 400)
        } finally {
          st.close()
        }
      }

      if (p === '/api/profile' && req.method === 'POST') {
        const b = await readBody(req)
        const val = String(b.val || '').trim()
        if (!val) return json(res, { error: 'val 为空' }, 400)
        const level = b.level === undefined || b.level === null || b.level === '' ? 1 : Number(b.level)
        if (![0, 1, 2].includes(level)) return json(res, { error: 'level 必须为 0、1 或 2' }, 400)
        const st = ElysStore.open(activeFile)
        try {
          const id = String(b.id || '').trim() || `p-${st.lastSeq + 1}`
          const existing = listProfile(st.readAll(), { minLevel: 0 }).find((r) => r.id === id)
          const finalId = existing ? `${id}-v${st.lastSeq + 1}` : id
          const rec = { cls: 'prof', id: finalId, val, level, topic: b.topic ? String(b.topic) : 'general' }
          if (existing) rec.supersedes = id
          const seq = st.append(rec, { validate: true })
          st.sync?.()
          return json(res, { ok: true, seq, id: finalId })
        } catch (e) {
          return json(res, { error: String(e.message || e) }, 400)
        } finally {
          st.close()
        }
      }

      if (p === '/api/profile/level' && req.method === 'POST') {
        const b = await readBody(req)
        const id = String(b.id || '').trim()
        const level = Number(b.level)
        if (!id || b.level === undefined || b.level === null || b.level === '' || ![0, 1, 2].includes(level)) {
          return json(res, { error: '需要有效 id 与 level (0|1|2)' }, 400)
        }
        const st = ElysStore.open(activeFile)
        try {
          const cur = listProfile(st.readAll(), { minLevel: 0 }).find((r) => r.id === id)
          if (!cur) return json(res, { error: '画像不存在: ' + id }, 404)
          const newId = `${id}-v${st.lastSeq + 1}`
          const rec = { cls: 'prof', id: newId, val: cur.val, level, supersedes: id }
          if (cur.topic) rec.topic = cur.topic
          const seq = st.append(rec, { validate: true })
          st.sync?.()
          return json(res, { ok: true, seq, id: newId, level })
        } catch (e) {
          return json(res, { error: String(e.message || e) }, 400)
        } finally {
          st.close()
        }
      }

      if (p === '/api/branches' && req.method === 'GET') {
        const recs = readAllRecords()
        if (activeBranch !== 'main' && forkPointOf(recs, activeBranch) === null) activeBranch = 'main'
        const isBiz = (r) => r.src !== 'branch'
        const mainCount = ownRecords(recs, 'main').filter(isBiz).length
        const seen = new Set()
        const branches = []
        for (const r of recs) {
          if (r.cls === 'ev' && r.src === 'branch' && String(r.id || '').startsWith('fork-')) {
            const name = String(r.id).replace(/^fork-/, '')
            if (seen.has(name)) continue
            seen.add(name)
            branches.push({
              name,
              fromSeq: forkPointOf(recs, name),
              ownCount: ownRecords(recs, name).filter(isBiz).length,
            })
          }
        }
        return json(res, { current: activeBranch, mainCount, branches })
      }

      if (p === '/api/branches/switch' && req.method === 'POST') {
        if (runner.running) return json(res, { error: '回合运行中，禁止切换分支' }, 409)
        const b = await readBody(req)
        const name = String(b.name || '').trim()
        const all = readAllRecords()
        if (name !== 'main' && (!name || forkPointOf(all, name) === null)) {
          return json(res, { error: '未知分支: ' + name }, 404)
        }
        activeBranch = name
        return json(res, { ok: true, current: activeBranch })
      }

      if (p === '/api/branches/fork' && req.method === 'POST') {
        const b = await readBody(req)
        const name = String(b.name || '').trim()
        if (!name) return json(res, { error: 'name 为空' }, 400)
        const st = ElysStore.open(activeFile)
        try {
          const r = fork(st, { name, fromSeq: b.fromSeq })
          st.sync?.(); st.close()
          if (b.switchTo === true) activeBranch = r.name
          return json(res, { ok: true, name: r.name, fromSeq: r.fromSeq, current: activeBranch })
        } catch (e) {
          st.close()
          return json(res, { error: String(e.message || e) }, 400)
        }
      }

      if (p === '/api/approval' && req.method === 'POST') {
        const b = await readBody(req)
        const id = String(b.id || '').trim()
        const entry = id ? pendingApprovals.get(id) : null
        if (!entry) return json(res, { ok: false, error: '审批请求不存在或已处理: ' + id }, 404)
        const approved = Boolean(b.approved)
        entry.resolve(approved)
        return json(res, { ok: true, id, approved })
      }

      if (p === '/api/config' && req.method === 'GET') {
        return json(res, getConfigView())
      }

      if (p === '/api/config' && req.method === 'POST') {
        const b = await readBody(req)
        if (b.approvalMode !== undefined && !APPROVAL_MODES.has(b.approvalMode)) {
          return json(res, { ok: false, error: '非法 approvalMode: ' + String(b.approvalMode) }, 400)
        }
        let nextSandboxBackend
        if (b.sandboxBackend !== undefined) {
          const val = String(b.sandboxBackend)
          if (!BACKENDS.includes(val)) {
            return json(res, { ok: false, error: '非法 sandboxBackend: ' + val }, 400)
          }
          if (val === 'win-acl') {
            return json(res, { ok: false, error: '沙箱后端 win-acl 未实现，请用 workspace / none / docker' }, 400)
          }
          const probe = probeSandbox()
          if (!probe[val]) {
            return json(res, { ok: false, error: `沙箱后端 ${val} 当前不可用` }, 400)
          }
          nextSandboxBackend = val
        }
        let nextConsolidateEvery
        if (b.consolidateEvery !== undefined) {
          const n = parseNonNegInt(b.consolidateEvery)
          if (n === null) {
            return json(res, { ok: false, error: 'consolidateEvery 必须为非负整数' }, 400)
          }
          nextConsolidateEvery = n
        }
        let nextMaxSteps
        if (b.maxSteps !== undefined) {
          const n = parseNonNegInt(b.maxSteps)
          if (n === null) {
            return json(res, { ok: false, error: 'maxSteps 必须为非负整数' }, 400)
          }
          nextMaxSteps = n
        }
        let nextMaxToolCalls
        if (b.maxToolCalls !== undefined) {
          const n = parseNonNegInt(b.maxToolCalls)
          if (n === null) {
            return json(res, { ok: false, error: 'maxToolCalls 必须为非负整数' }, 400)
          }
          nextMaxToolCalls = n
        }
        let resolvedWs
        if (b.workspace !== undefined) {
          const rawWs = typeof b.workspace === 'string' ? b.workspace.trim() : ''
          if (!rawWs) return json(res, { ok: false, error: 'workspace 不能为空' }, 400)
          resolvedWs = path.resolve(rawWs)
          if (!fs.existsSync(resolvedWs) || !fs.statSync(resolvedWs).isDirectory()) {
            return json(res, { ok: false, error: '工作区不存在或不是目录: ' + rawWs }, 400)
          }
        }

        if (b.approvalMode !== undefined) cfg.approvalMode = b.approvalMode
        if (nextSandboxBackend !== undefined) cfg.sandboxBackend = nextSandboxBackend
        if (nextConsolidateEvery !== undefined && nextConsolidateEvery !== cfg.consolidateEvery) {
          cfg.consolidateEvery = nextConsolidateEvery
          lifecycle = createLifecycle({
            consolidateEvery: cfg.consolidateEvery,
            autoRecover: true,
            runBackground: true,
          })
        }
        if (nextMaxSteps !== undefined) cfg.maxSteps = nextMaxSteps
        if (nextMaxToolCalls !== undefined) cfg.maxToolCalls = nextMaxToolCalls
        if (resolvedWs !== undefined) {
          activeWorkspace = resolvedWs
          cfg.workspace = resolvedWs
          recordRecentWorkspace(resolvedWs)
        }
        if (typeof b.baseUrl === 'string') {
          cfg.baseUrl = b.baseUrl.trim().replace(/\/+$/, '')
        }
        if (typeof b.model === 'string') {
          cfg.model = b.model.trim()
        }
        if (b.clearApiKey === true) {
          cfg.apiKey = ''
        } else if (typeof b.apiKey === 'string' && b.apiKey.trim() !== '') {
          cfg.apiKey = b.apiKey.trim()
        }
        saveConfig()
        return json(res, { ok: true, ...getConfigView() })
      }

      if (p === '/api/config/test' && req.method === 'POST') {
        const b = await readBody(req)
        const testBaseUrl = (typeof b.baseUrl === 'string' && b.baseUrl.trim())
          ? b.baseUrl.trim().replace(/\/+$/, '')
          : effectiveBaseUrl()
        const testModel = (typeof b.model === 'string' && b.model.trim())
          ? b.model.trim()
          : effectiveModel()
        const hasExplicitKey = Object.prototype.hasOwnProperty.call(b, 'apiKey')
        const testKey = hasExplicitKey
          ? (typeof b.apiKey === 'string' ? b.apiKey.trim() : '')
          : effectiveKeyInfo().apiKey
        const started = Date.now()
        if (!testKey) {
          return json(res, { ok: false, ms: Date.now() - started, error: '未配置 API Key，请先填写或保存 apiKey 后再测试' }, 400)
        }
        try {
          const adapter = new OpenAICompatAdapter({
            apiKey: testKey,
            baseUrl: testBaseUrl,
            model: testModel,
            timeoutMs: 15000,
          })
          const models = await adapter.listModels()
          return json(res, { ok: true, ms: Date.now() - started, models })
        } catch (e) {
          const detail = e?.cause?.message ? `${e.message} (${e.cause.message})` : String(e?.message || e)
          return json(res, { ok: false, ms: Date.now() - started, error: detail }, 400)
        }
      }

      if (p === '/api/workspace' && req.method === 'GET') {
        return json(res, { workspace: activeWorkspace, ledgerDir: dir, recentWorkspaces: [...cfg.recentWorkspaces] })
      }

      if (p === '/api/workspace' && req.method === 'POST') {
        const b = await readBody(req)
        const raw = typeof b.path === 'string' ? b.path.trim() : ''
        if (!raw) return json(res, { ok: false, error: 'path 不能为空' }, 400)
        const resolved = path.resolve(raw)
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          return json(res, { ok: false, error: '工作区不存在或不是目录: ' + raw }, 400)
        }
        activeWorkspace = resolved
        cfg.workspace = resolved
        recordRecentWorkspace(resolved)
        saveConfig()
        return json(res, { ok: true, workspace: activeWorkspace, recentWorkspaces: [...cfg.recentWorkspaces] })
      }

      if (p === '/api/fs/tree' && req.method === 'GET') {
        const relDir = url.searchParams.get('dir') || ''
        const depthRaw = url.searchParams.get('depth')
        const maxDepth = depthRaw === null || depthRaw === '' ? 2 : Math.max(1, Math.min(10, Number(depthRaw) || 2))
        const targetDir = path.resolve(activeWorkspace, relDir || '.')
        if (!isInside(targetDir, activeWorkspace)) {
          return json(res, { ok: false, error: '路径越界' }, 403)
        }
        if (!fs.existsSync(targetDir)) {
          return json(res, { ok: false, error: '目录不存在' }, 404)
        }
        if (!fs.statSync(targetDir).isDirectory()) {
          return json(res, { ok: false, error: '路径不是目录' }, 400)
        }
        const counter = { count: 0, truncated: false }
        const walk = (absDir, curDepth) => {
          let names
          try { names = fs.readdirSync(absDir) } catch { return [] }
          const dirs = []
          const files = []
          for (const name of names) {
            if (FS_SKIP.has(name)) continue
            const full = path.join(absDir, name)
            let st
            try { st = fs.lstatSync(full) } catch { continue }
            if (st.isSymbolicLink()) {
              try { st = fs.statSync(full) } catch { continue }
            }
            const rel = path.relative(activeWorkspace, full).split(path.sep).join('/')
            if (st.isDirectory()) {
              dirs.push({ name, rel, full })
            } else if (st.isFile()) {
              files.push({ name, rel, bytes: st.size })
            }
          }
          dirs.sort((a, b) => a.name.localeCompare(b.name))
          files.sort((a, b) => a.name.localeCompare(b.name))
          const out = []
          for (const d of dirs) {
            if (counter.count >= FS_MAX_ITEMS) { counter.truncated = true; break }
            counter.count++
            const item = { name: d.name, rel: d.rel, type: 'dir' }
            if (curDepth < maxDepth && !counter.truncated) {
              item.children = walk(d.full, curDepth + 1)
            }
            out.push(item)
          }
          for (const f of files) {
            if (counter.count >= FS_MAX_ITEMS) { counter.truncated = true; break }
            counter.count++
            out.push({ name: f.name, rel: f.rel, type: 'file', bytes: f.bytes })
          }
          return out
        }
        const items = walk(targetDir, 1)
        const dirRel = path.relative(activeWorkspace, targetDir).split(path.sep).join('/')
        return json(res, { ok: true, dir: dirRel, items, total: counter.count, truncated: counter.truncated })
      }

      if (p === '/api/fs/file' && req.method === 'GET') {
        const relRaw = url.searchParams.get('path') || ''
        if (!relRaw) return json(res, { ok: false, error: '缺少 path 参数' }, 400)
        const target = path.resolve(activeWorkspace, relRaw)
        if (!isInside(target, activeWorkspace)) {
          return json(res, { ok: false, error: '路径越界' }, 403)
        }
        if (!fs.existsSync(target)) {
          return json(res, { ok: false, error: '文件不存在' }, 404)
        }
        const st = fs.statSync(target)
        if (st.isDirectory()) {
          return json(res, { ok: false, error: '目标是目录，不能作为文件读取' }, 400)
        }
        const bytes = st.size
        const probeLen = Math.min(4096, bytes)
        const probeBuf = Buffer.alloc(probeLen)
        if (probeLen > 0) {
          const fd = fs.openSync(target, 'r')
          try { fs.readSync(fd, probeBuf, 0, probeLen, 0) } finally { fs.closeSync(fd) }
        }
        const rel = path.relative(activeWorkspace, target).split(path.sep).join('/')
        if (probeBuf.includes(0)) {
          return json(res, { ok: true, rel, binary: true, bytes })
        }
        const rawText = fs.readFileSync(target, 'utf8')
        const truncated = rawText.length > FS_MAX_CHARS
        const content = truncated ? rawText.slice(0, FS_MAX_CHARS) : rawText
        return json(res, { ok: true, rel, binary: false, bytes, truncated, content })
      }

      if (p === '/api/git/status' && req.method === 'GET') {
        const gitOpts = { cwd: activeWorkspace, windowsHide: true, timeout: 5000 }
        let statusOut
        try {
          statusOut = await execFileAsync('git', ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-b'], gitOpts)
        } catch {
          return json(res, { isGit: false, files: [] })
        }
        const statsMap = new Map()
        const collectNumstat = async (args) => {
          try {
            const r = await execFileAsync('git', args, gitOpts)
            for (const line of r.stdout.split(/\r?\n/)) {
              if (!line.trim()) continue
              const parts = line.split('\t')
              if (parts.length < 3) continue
              const added = parts[0] === '-' ? 0 : (Number(parts[0]) || 0)
              const removed = parts[1] === '-' ? 0 : (Number(parts[1]) || 0)
              const fp = parts.slice(2).join('\t').split(' -> ').at(-1)
              const prev = statsMap.get(fp) || { added: 0, removed: 0 }
              statsMap.set(fp, { added: prev.added + added, removed: prev.removed + removed })
            }
          } catch { /* 忽略无 HEAD 或空 diff */ }
        }
        await collectNumstat(['-c', 'core.quotePath=false', 'diff', '--numstat'])
        await collectNumstat(['-c', 'core.quotePath=false', 'diff', '--cached', '--numstat'])

        let branch = ''
        const files = []
        for (const line of statusOut.stdout.split(/\r?\n/)) {
          if (!line) continue
          if (line.startsWith('## ')) {
            const head = line.slice(3).trim()
            if (head.startsWith('No commits yet on ')) {
              branch = head.slice('No commits yet on '.length).trim()
            } else {
              branch = head.split('...')[0].split(' ')[0].trim()
            }
            continue
          }
          if (line.length < 4) continue
          const status = line.slice(0, 2)
          const rawPath = line.slice(3)
          const fp = rawPath.includes(' -> ') ? rawPath.split(' -> ').at(-1) : rawPath
          const ns = statsMap.get(fp) || { added: 0, removed: 0 }
          files.push({
            status,
            path: fp,
            added: ns.added,
            removed: ns.removed,
            staged: status[0] !== ' ' && status[0] !== '?',
            untracked: status === '??',
          })
        }
        return json(res, { isGit: true, branch, files })
      }

      if (p === '/api/git/diff' && req.method === 'GET') {
        const fileParam = url.searchParams.get('file') || ''
        if (fileParam) {
          const target = path.resolve(activeWorkspace, fileParam)
          if (!isInside(target, activeWorkspace)) {
            return json(res, { ok: false, error: '路径越界' }, 403)
          }
        }
        const gitOpts = { cwd: activeWorkspace, windowsHide: true, timeout: 5000 }
        try {
          await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], gitOpts)
        } catch {
          return json(res, { isGit: false, file: fileParam, diff: '', truncated: false })
        }
        let diff = ''
        if (fileParam) {
          const relTarget = path.relative(activeWorkspace, path.resolve(activeWorkspace, fileParam)).split(path.sep).join('/')
          let isUntracked = false
          try {
            const ls = await execFileAsync('git', ['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '--', relTarget], gitOpts)
            isUntracked = Boolean(ls.stdout.trim())
          } catch { /* ignore */ }
          if (isUntracked) {
            const abs = path.resolve(activeWorkspace, relTarget)
            if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
              const probeLen = Math.min(4096, fs.statSync(abs).size)
              const probeBuf = Buffer.alloc(probeLen)
              if (probeLen > 0) {
                const fd = fs.openSync(abs, 'r')
                try { fs.readSync(fd, probeBuf, 0, probeLen, 0) } finally { fs.closeSync(fd) }
              }
              if (probeBuf.includes(0)) {
                diff = `Binary file ${relTarget}`
              } else {
                const raw = fs.readFileSync(abs, 'utf8')
                const lines = raw.split('\n')
                diff = `--- /dev/null\n+++ b/${relTarget}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => '+' + l).join('\n')}`
              }
            }
          } else {
            try {
              const r = await execFileAsync('git', ['diff', 'HEAD', '--', relTarget], gitOpts)
              diff = r.stdout
            } catch {
              const r1 = await execFileAsync('git', ['diff', '--', relTarget], gitOpts).catch(() => ({ stdout: '' }))
              const r2 = await execFileAsync('git', ['diff', '--cached', '--', relTarget], gitOpts).catch(() => ({ stdout: '' }))
              diff = [r1.stdout, r2.stdout].filter(Boolean).join('\n')
            }
          }
        } else {
          try {
            const r = await execFileAsync('git', ['diff', 'HEAD'], gitOpts)
            diff = r.stdout
          } catch {
            const r1 = await execFileAsync('git', ['diff'], gitOpts).catch(() => ({ stdout: '' }))
            const r2 = await execFileAsync('git', ['diff', '--cached'], gitOpts).catch(() => ({ stdout: '' }))
            diff = [r1.stdout, r2.stdout].filter(Boolean).join('\n')
          }
        }
        const truncated = diff.length > GIT_MAX_DIFF
        return json(res, {
          isGit: true,
          file: fileParam,
          diff: truncated ? diff.slice(0, GIT_MAX_DIFF) : diff,
          truncated,
        })
      }

      if (p === '/api/consolidate' && req.method === 'POST') {
        let model
        try { model = getAdapter() } catch (e) {
          return json(res, { ok: false, error: '缺少模型凭据：' + String(e.message || e) }, 400)
        }
        const st = ElysStore.open(activeFile)
        try {
          const r = await lifecycle.runConsolidationNow({ store: st, adapter: model })
          if (r.busy) {
            return json(res, { ok: false, busy: true, error: r.error }, 409)
          }
          st.sync?.()
          if (r.skipped) {
            return json(res, { ok: true, skipped: true, reason: r.reason, pending: r.pending })
          }
          if (r.ok === false) {
            return json(res, { ok: false, error: r.error }, 400)
          }
          return json(res, { ok: true, from: r.from, to: r.to, entities: r.entities, relations: r.relations })
        } catch (e) {
          return json(res, { ok: false, error: String(e.message || e) }, 400)
        } finally {
          st.close()
        }
      }

      if (p === '/api/lifecycle/recover' && req.method === 'POST') {
        if (runner.running) return json(res, { ok: false, error: '回合运行中，禁止恢复账本' }, 409)
        if (!fs.existsSync(activeFile)) {
          return json(res, { ok: false, error: '账本不存在' }, 404)
        }
        const r = ensureLedgerRecovered(activeFile, { force: true })
        return json(res, { ok: true, fixed: r.fixed, callIds: r.callIds })
      }

      /* ---- 运维健康与账本校验/备份 ---- */
      if (p === '/api/health' && req.method === 'GET') {
        return json(res, {
          ok: true,
          version: APP_VERSION,
          uptimeMs: Date.now() - startedAt,
          running: runner.running,
          ledger: path.basename(activeFile),
          workspace: activeWorkspace,
        })
      }

      if (p === '/api/diagnostics' && req.method === 'GET') {
        const exists = fs.existsSync(activeFile)
        const bytes = exists ? fs.statSync(activeFile).size : 0
        const recs = exists ? readAllRecords() : []
        const validation = exists
          ? validate(fs.readFileSync(activeFile, 'utf8'))
          : { ok: true, count: 0, errors: [], warnings: ['账本文件尚未创建'] }
        const baseUrl = effectiveBaseUrl()
        const provider = hasCustomAdapter ? 'custom' : (baseUrl.includes('deepseek') ? 'deepseek' : 'openai-compat')
        return json(res, {
          ok: true,
          version: APP_VERSION,
          node: process.version,
          uptimeMs: Date.now() - startedAt,
          ledger: {
            name: path.basename(activeFile),
            file: activeFile,
            bytes,
            records: recs.length,
          },
          validation,
          sandbox: {
            mode: cfg.sandboxBackend,
            supported: probeSandbox(),
          },
          model: {
            provider,
            baseUrl,
            model: effectiveModel(),
            hasKey: Boolean(effectiveKeyInfo().apiKey),
          },
          memory: {
            rules: listRules(recs).length,
            profile: listProfile(recs, { minLevel: 0 }).length,
            pending: pendingRecords(recs).length,
          },
        })
      }

      if (p === '/api/ledger/validate' && req.method === 'GET') {
        if (!fs.existsSync(activeFile)) {
          return json(res, {
            ok: false,
            file: activeFile,
            errors: ['账本文件不存在'],
            warnings: [],
            stats: { count: 0, bytes: 0, lines: 0 },
          })
        }
        const rawText = fs.readFileSync(activeFile, 'utf8')
        const st = fs.statSync(activeFile)
        const v = validate(rawText)
        const recs = readAllRecords()
        const lines = rawText.split(/\r?\n/).filter(Boolean).length
        return json(res, {
          ok: v.ok,
          file: activeFile,
          errors: v.errors,
          warnings: v.warnings,
          stats: {
            count: v.count,
            bytes: st.size,
            lines,
            ...summarize(recs),
          },
        })
      }

      if (p === '/api/ledger/backup' && req.method === 'POST') {
        if (!fs.existsSync(activeFile)) {
          return json(res, { ok: false, error: '当前账本不存在，无法备份' }, 404)
        }
        const ledgerDir = path.dirname(activeFile)
        const backupDir = path.join(ledgerDir, 'backups')
        fs.mkdirSync(backupDir, { recursive: true })
        const now = new Date()
        const pad2 = (n) => String(n).padStart(2, '0')
        const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
        const stem = path.basename(activeFile, '.elys')
        let backupName = `${stem}-${stamp}.elys`
        let backupFile = path.join(backupDir, backupName)
        if (fs.existsSync(backupFile)) {
          backupName = `${stem}-${stamp}-${String(now.getMilliseconds()).padStart(3, '0')}.elys`
          backupFile = path.join(backupDir, backupName)
        }
        fs.copyFileSync(activeFile, backupFile)
        const idxSrc = activeFile + '.idx'
        if (fs.existsSync(idxSrc)) {
          fs.copyFileSync(idxSrc, backupFile + '.idx')
        }
        const bytes = fs.statSync(backupFile).size
        return json(res, { ok: true, name: backupName, backupFile, bytes })
      }

      /* ---- 只读 ---- */
      if (p === '/api/state') {
        const { branch, recs } = readVisibleRecords(url.searchParams.get('branch'))
        return json(res, {
          meta: { version: APP_VERSION },
          file: activeFile,
          exists: fs.existsSync(activeFile),
          currentLedger: path.basename(activeFile),
          currentBranch: branch,
          pendingConsolidation: pendingRecords(recs).length,
          running: runner.running,
          workspace: activeWorkspace,
          approvalMode: cfg.approvalMode,
          sandboxBackend: cfg.sandboxBackend,
          sandboxProbe: probeSandbox(),
          consolidateEvery: cfg.consolidateEvery,
          maxSteps: cfg.maxSteps,
          maxToolCalls: cfg.maxToolCalls,
          config: getConfigView(),
          lifecycle: lifecycle.status(),
          pendingApprovals: pendingApprovals.size,
          model: effectiveModel(),
          baseUrl: effectiveBaseUrl(),
          hasKey: Boolean(effectiveKeyInfo().apiKey),
          summary: summarize(recs),
          rules: listRules(recs).map((r) => ({ id: r.id, val: r.val, scope: r.scope, priority: r.priority })),
          profile: listProfile(recs, { minLevel: 0 }).map((r) => ({ id: r.id, val: r.val, level: r.level, topic: r.topic })),
        })
      }

      if (p === '/api/turns') {
        const { branch, recs } = readVisibleRecords(url.searchParams.get('branch'))
        const limit = Number(url.searchParams.get('limit') || 50)
        const all = buildTurns(recs)
        return json(res, { branch, turns: all.slice(-limit).reverse() })
      }

      if (p === '/api/records') {
        const { branch, recs } = readVisibleRecords(url.searchParams.get('branch'))
        const since = Number(url.searchParams.get('since') || 0)
        const limit = Number(url.searchParams.get('limit') || 200)
        const cls = url.searchParams.get('cls') || ''
        let filtered = recs.filter((r) => r.seq >= since)
        if (cls) filtered = filtered.filter((r) => r.cls === cls)
        return json(res, { branch, total: filtered.length, records: filtered.slice(0, limit) })
      }

      if (p === '/api/recall') {
        const q = url.searchParams.get('q') || ''
        const { branch, recs } = readVisibleRecords(url.searchParams.get('branch'))
        const index = buildIndex(recs, { file: activeFile })
        const budget = Number(url.searchParams.get('budget') || 400)
        return json(res, { q, branch, items: recall(q, { index, budgetTokens: budget }) })
      }

      if (p === '/api/expand') {
        const seqRaw = url.searchParams.get('seq')
        const seq = Number(seqRaw)
        if (!seqRaw || !Number.isInteger(seq) || seq <= 0) {
          return json(res, { ok: false, error: 'seq 必须为正整数' }, 400)
        }
        const { recs } = readVisibleRecords(url.searchParams.get('branch'))
        const r = expand({ seq }, { records: recs, file: activeFile })
        if (!r.ok) return json(res, { ok: false, error: r.error }, 404)
        const record = recs.find((x) => x.seq === seq)
        const fromSeqs = Object.keys(record).filter((k) => k.startsWith('from.')).map((k) => Number(record[k]))
        const sources = fromSeqs
          .map((s) => recs.find((x) => x.seq === s))
          .filter(Boolean)
          .map((x) => ({
            seq: x.seq,
            cls: x.cls,
            id: x.id ?? null,
            role: x.role ?? null,
            val: x.val ?? null,
            tool: x.tool ?? null,
          }))
        return json(res, { ok: true, path: r.path, text: r.text, record, sources })
      }

      if (p === '/api/artifact') {
        const id = String(url.searchParams.get('id') || '').trim()
        const all = readAllRecords()
        const rec = id ? all.find((r) => r.cls === 'art' && r.id === id) : null
        if (!rec) return json(res, { ok: false, error: 'artifact not found: ' + id }, 404)
        const baseDir = path.dirname(activeFile)
        const artPath = resolveStored(baseDir, rec.path || '')
        if (!rec.path || !isInside(artPath, baseDir)) {
          return json(res, { ok: false, error: 'artifact 路径越界' }, 403)
        }
        if (!fs.existsSync(artPath)) {
          return json(res, { ok: false, error: 'artifact 文件不存在' }, 404)
        }
        const offsetRaw = url.searchParams.get('offset')
        const limitRaw = url.searchParams.get('limit')
        const offset = Math.max(0, offsetRaw === null || offsetRaw === '' ? 0 : Number(offsetRaw) || 0)
        const limit = Math.max(0, limitRaw === null || limitRaw === '' ? 16000 : Number(limitRaw))
        const text = fs.readFileSync(artPath, 'utf8')
        const slice = text.slice(offset, offset + (Number.isFinite(limit) ? limit : 16000))
        return json(res, {
          ok: true,
          id: rec.id,
          mime: rec.mime || 'text/plain',
          bytes: rec.bytes ?? null,
          total: text.length,
          offset,
          returned: slice.length,
          content: slice,
          path: rec.path,
        })
      }

      if (p === '/api/semantic') {
        const { branch, recs } = readVisibleRecords(url.searchParams.get('branch'))
        const semantics = recs
          .filter((r) => r.cls === 'note' && String(r.id || '').startsWith('sem-'))
          .map((r) => ({
            id: r.id,
            seq: r.seq,
            val: r.val,
            from: Object.keys(r).filter((k) => k.startsWith('from.')).map((k) => r[k]),
            about: Object.keys(r).filter((k) => k.startsWith('about.')).map((k) => r[k]),
          }))
          .reverse()
        const entities = recs
          .filter((r) => r.cls === 'ent')
          .map((r) => ({ id: r.id, seq: r.seq, kind: r.kind, name: r.name }))
        const relations = recs
          .filter((r) => r.cls === 'rel')
          .map((r) => ({ id: r.id, seq: r.seq, from: r.from, to: r.to, kind: r.kind, weight: r.weight }))
        return json(res, { branch, pending: pendingRecords(recs).length, semantics, entities, relations })
      }

      if (p === '/api/ledger/raw') {
        const limitRaw = url.searchParams.get('limit')
        const limitNum = limitRaw === null || limitRaw === '' ? 250 : Number(limitRaw)
        const limit = Number.isFinite(limitNum) ? Math.min(1000, Math.max(1, Math.trunc(limitNum))) : 250
        const startRaw = url.searchParams.get('startLine')
        const tail = url.searchParams.get('tail') === '1' || startRaw === null || startRaw === ''
        let startLine = null
        if (!tail && startRaw !== null && startRaw !== '') {
          const parsed = Number(startRaw)
          startLine = Number.isFinite(parsed) ? Math.max(1, Math.trunc(parsed)) : 1
        }
        const q = url.searchParams.get('q') || ''
        const seqRaw = url.searchParams.get('seq')
        let seq = null
        if (seqRaw !== null && seqRaw !== '') {
          const parsedSeq = Number(seqRaw)
          if (!Number.isInteger(parsedSeq) || parsedSeq <= 0) {
            return json(res, { ok: false, error: 'seq 必须为正整数' }, 400)
          }
          seq = parsedSeq
        }
        return json(res, readRawLedgerPage(activeFile, { limit, startLine, tail, q, seq }))
      }

      if (p === '/api/export') {
        const fmt = url.searchParams.get('format') || 'jsonl'
        if (fmt === 'elys') {
          const fileName = (path.basename(activeFile) || 'ledger.elys').replace(/"/g, '')
          res.writeHead(200, {
            'content-type': 'text/plain; charset=utf-8',
            'content-disposition': `attachment; filename="${fileName}"`,
            'cache-control': 'no-store',
          })
          if (!fs.existsSync(activeFile)) return res.end('elys/1\n')
          const stream = fs.createReadStream(activeFile)
          stream.on('error', () => {
            if (!res.writableEnded) res.destroy()
          })
          res.on('close', () => { stream.destroy() })
          return stream.pipe(res)
        }
        const { recs } = readVisibleRecords(url.searchParams.get('branch'))
        const body = fmt === 'ft' ? toJsonl(toFinetune(recs)) : toJsonl(recs)
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'content-disposition': `attachment; filename="elys-export-${fmt}.jsonl"`,
        })
        return res.end(body)
      }

      // 静态文件
      let rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '')
      try { rel = decodeURIComponent(rel) } catch { res.writeHead(400); return res.end('bad request') }
      const target = path.resolve(UI_DIR, rel)
      if (!isInside(target, UI_DIR)) { res.writeHead(403); return res.end('forbidden') }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        return res.end('not found: ' + rel)
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(target)] || 'application/octet-stream',
        'cache-control': 'no-cache',
      })
      return res.end(fs.readFileSync(target))
    } catch (e) {
      return json(res, { error: String(e.message || e) }, e.status || 500)
    }
  })

  const listen = () => new Promise((resolve, reject) => {
    const onErr = (err) => reject(err)
    server.once('error', onErr)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onErr)
      resolve(server.address().port)
    })
  })

  const close = async () => {
    runner.abort()
    for (const item of [...pendingApprovals.values()]) {
      item.resolve(false)
    }
    pendingApprovals.clear()
    await lifecycle.flush().catch(() => {})
    return new Promise((resolve) => {
      if (!server.listening) return resolve()
      server.closeIdleConnections?.()
      server.close(() => resolve())
    })
  }

  return { server, listen, close }
}

/* ---------- CLI ---------- */

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2)
  const file = args.find((a) => a.endsWith('.elys')) || process.env.ELYS_FILE || 'main.elys'
  const port = Number(args.find((a) => /^\d+$/.test(a)) || process.env.PORT || 4317)
  const autoCreate = args.includes('--auto-create') || process.env.ELYS_AUTO_CREATE === '1'
  if (!fs.existsSync(file)) {
    if (autoCreate) {
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true })
      ElysStore.create(file).close()
    } else {
      console.error(`账本不存在：${path.resolve(file)}`)
      console.error('提示：先跑一次循环，或用 node elys.mjs new <file> 建一个')
      process.exit(1)
    }
  }
  const workspace = process.env.ELYS_WORKSPACE || undefined
  const configPath = process.env.ELYS_CONFIG || undefined
  const { listen } = createServer({ file, port, workspace, configPath })
  const p = await listen()
  console.log(`Elysee UI  →  http://127.0.0.1:${p}/`)
  console.log(`账本     →  ${path.resolve(file)}`)
}
