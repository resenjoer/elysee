// sandbox.mjs —— 沙箱接缝（可插拔后端）
//
// 用户指导（2026-11-21）：沙箱做成可开关式；后期要能迁到 Linux。
//
// 设计照 DSH 的 dsh-sandbox / dsh-sandbox-local：
//   · 只定义一个接缝：run(cmd, opts) → {code, stdout, stderr}
//   · 多个后端，各自"能力探测"，探测不到就报错（fail-closed，绝不静默降级）
//
// 后端一览：
//   none      —— 本机直接执行（无墙）
//   workspace —— 本机执行 + 路径/命令策略检查（纯 JS，跨平台）
//   docker    —— 容器内执行（需要 docker）
//   bwrap     —— Linux bubblewrap（需要 bwrap）
//   seatbelt  —— macOS sandbox-exec（需要 sandbox-exec）
//   win-acl   —— Windows 限制令牌 + ACL（需 Win32 FFI，未实现 → 明确报错）
//
// 跨系统关键：解释器由 defaultShell() 决定，不写死 PowerShell。

import { spawn } from 'node:child_process'
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { defaultShell } from './paths.mjs'

export const BACKENDS = ['none', 'workspace', 'docker', 'bwrap', 'seatbelt', 'win-acl']

const SENSITIVE_ENV_RE = /(?:^API_KEY$|_API_KEY$|^DEEPSEEK_API_KEY$|^OPENAI_API_KEY$|^ANTHROPIC_API_KEY$|^GEMINI_API_KEY$|^ELYSEE_API_KEY$|^DASHSCOPE_API_KEY$)/i
const LEDGER_PROTECT_REASON = '禁止通过 shell 直接读写原始 .elys 账本文件，请改用 read_ledger / read_artifact 工具'

export function cleanChildEnv(env = process.env) {
  const out = {}
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined || SENSITIVE_ENV_RE.test(k)) continue
    out[k] = v
  }
  return out
}

export function samePath(a, b) {
  if (a == null || b == null) return false
  const na = path.normalize(path.resolve(String(a)))
  const nb = path.normalize(path.resolve(String(b)))
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

export function which(bin) {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : ['']
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, bin + ext)
      if (existsSync(p)) return p
    }
  }
  return null
}

/** 探测本机可用后端 */
export function probeSandbox() {
  return {
    platform: process.platform,
    none: true,
    workspace: true,
    docker: !!which('docker'),
    bwrap: !!which('bwrap'),
    seatbelt: !!which('sandbox-exec'),
    'win-acl': false,   // 需要 Win32 FFI（CreateRestrictedToken 等），未实现
    shell: defaultShell().bin,
  }
}

/**
 * 创建执行器。
 * @param {object} o
 * @param {'none'|'workspace'|'docker'|'bwrap'|'seatbelt'|'win-acl'} [o.backend]
 * @param {string} o.workspace
 * @param {string} [o.image] docker 镜像
 * @param {string[]} [o.protectedFiles] 受保护账本文件路径
 */
export function makeRunner({ backend = 'none', workspace, image = 'debian:stable-slim', protectedFiles } = {}) {
  const root = path.resolve(workspace)
  const probe = probeSandbox()

  if (!BACKENDS.includes(backend)) throw new Error('未知沙箱后端：' + backend)
  if (backend === 'win-acl') {
    throw new Error('沙箱后端 win-acl 未实现（需 Win32 FFI，参考 DSH 的 koffi 方案）；请用 workspace 或 none')
  }
  if (backend === 'docker' && !probe.docker) throw new Error('沙箱后端 docker 不可用：未安装 docker')
  if (backend === 'bwrap' && !probe.bwrap) throw new Error('沙箱后端 bwrap 不可用')
  if (backend === 'seatbelt' && !probe.seatbelt) throw new Error('沙箱后端 seatbelt 不可用')

  return async function run(cmd, { cwd, timeoutMs = 30000, signal, protectedFiles: pf, maxOutput } = {}) {
    const workdir = cwd ? path.resolve(root, cwd) : root
    const allProtected = pf ?? protectedFiles
    if (backend === 'workspace') {
      const guard = checkInWorkspace(cmd, root, { protectedFiles: allProtected })
      if (!guard.ok) throw new Error('工作区限制：' + guard.reason)
      if (!isInsideReal(workdir, root)) throw new Error('工作区限制：cwd 越界 ' + workdir)
    }

    if (backend === 'docker') {
      return exec(probe.docker || 'docker', [
        'run', '--rm', '-i',
        '-v', `${root}:/work`, '-w', '/work',
        '--network', 'none',
        image, 'bash', '-lc', cmd,
      ], { timeoutMs, signal, maxOutput })
    }

    if (backend === 'bwrap') {
      return exec('bwrap', [
        '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
        '--dev', '/dev', '--proc', '/proc',
        '--bind', root, '/work', '--chdir', '/work',
        '--unshare-net',
        'bash', '-lc', cmd,
      ], { timeoutMs, signal, maxOutput })
    }

    if (backend === 'seatbelt') {
      const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath "${root}"))`
      return exec('sandbox-exec', ['-p', profile, 'bash', '-lc', cmd], { timeoutMs, cwd: workdir, signal, maxOutput })
    }

    // none / workspace：本机执行，解释器按平台选
    const sh = defaultShell()
    const fullCmd = withUtf8Shell(sh.bin, cmd)
    return exec(sh.bin, sh.args(fullCmd), { timeoutMs, cwd: workdir, signal, protectedFiles: allProtected, maxOutput })
  }
}

export function withUtf8Shell(bin, cmd) {
  if (process.platform === 'win32' && /powershell/i.test(bin)) {
    return `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8\n${cmd}`
  }
  return cmd
}

export function exec(binOrCmd, argsOrOpts = [], maybeOpts = {}) {
  let bin = binOrCmd
  let args = argsOrOpts
  let opts = maybeOpts
  if (!Array.isArray(argsOrOpts)) {
    opts = argsOrOpts || {}
    const pf = opts.protectedFiles
    if (pf?.length && referencesProtected(binOrCmd, pf)) {
      return Promise.reject(new Error('工作区限制：' + LEDGER_PROTECT_REASON))
    }
    const sh = defaultShell()
    bin = sh.bin
    args = sh.args(withUtf8Shell(sh.bin, binOrCmd))
  }
  const { timeoutMs = 30000, cwd, signal, maxOutput, maxBuffer = 8 * 1024 * 1024, env } = opts || {}
  if (signal?.aborted) {
    return Promise.reject(new DOMException('命令已取消', 'AbortError'))
  }

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: cleanChildEnv(env || process.env),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const hardCap = maxOutput > 0 ? Math.max(maxOutput * 4, maxBuffer) : maxBuffer
    let stdout = ''
    let stderr = ''
    let truncated = false
    let timedOut = false
    let aborted = false
    let settled = false

    const appendCap = (cur, chunk) => {
      const s = chunk.toString('utf8')
      if (stdout.length + stderr.length >= hardCap) {
        truncated = true
        return cur
      }
      const room = hardCap - (stdout.length + stderr.length)
      if (s.length > room) {
        truncated = true
        return cur + s.slice(0, room)
      }
      return cur + s
    }

    child.stdout?.on('data', (d) => {
      stdout = appendCap(stdout, d)
      if (truncated && !child.killed) {
        try { child.kill() } catch {}
      }
    })
    child.stderr?.on('data', (d) => {
      stderr = appendCap(stderr, d)
      if (truncated && !child.killed) {
        try { child.kill() } catch {}
      }
    })

    let timer = null
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        try { child.kill() } catch {}
      }, timeoutMs)
    }

    const onAbort = () => {
      aborted = true
      try { child.kill() } catch {}
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }

    child.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      if (aborted) return reject(new DOMException('命令已取消', 'AbortError'))
      if (timedOut) return reject(new Error('命令超时（' + timeoutMs + 'ms）'))
      if (maxOutput > 0 && stdout.length > maxOutput) {
        truncated = true
        stdout = stdout.slice(0, maxOutput)
      }
      resolve({ code: code ?? 0, stdout, stderr, truncated })
    })
  })
}

/** WSL 路径转换（迁移辅助） */
export function toWslPath(win) {
  const m = String(win).match(/^([A-Za-z]):[\\/](.*)$/)
  if (!m) return win
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function referencesProtected(cmd, protectedFiles = []) {
  if (!protectedFiles?.length) return false
  const lower = String(cmd).toLowerCase()
  for (const pf of protectedFiles) {
    if (!pf) continue
    const abs = path.resolve(String(pf))
    const absPosix = abs.replace(/\\/g, '/').toLowerCase()
    const absNative = abs.toLowerCase()
    if (lower.includes(absNative) || lower.includes(absPosix)) return true
    const base = path.basename(abs)
    if (base) {
      const re = new RegExp(`(?:^|[\\s"'=:\\\\/])${escapeRegExp(base)}(?=$|[\\s"'|;&>])`, 'i')
      if (re.test(cmd)) return true
    }
  }
  return false
}

/**
 * 工作区模式静态检查：写操作不得指向工作区外；禁止直接读写受保护 .elys 账本。纯 JS，跨平台。
 */
export function checkInWorkspace(cmd, root, { isWin = process.platform === 'win32', protectedFiles } = {}) {
  if (referencesProtected(cmd, protectedFiles)) {
    return { ok: false, reason: LEDGER_PROTECT_REASON }
  }
  const hasLedgerExt = /(?:^|[\s"'`=:\\/])[^\s"'`|;&>]+\.elys(?:\.idx)?(?=$|[\s"'`|;&>])/i.test(cmd)
  const isLedgerRw = /\b(Get-Content|gc|type|cat|head|tail|less|more|sed|awk|grep|rg|Select-String|Set-Content|Out-File|Add-Content|New-Item|Remove-Item|Copy-Item|Move-Item|Rename-Item|rm|mv|cp|tee|touch|node|python|python3)\b|[<>]{1,2}\s*\S/i.test(cmd)
  if (hasLedgerExt && isLedgerRw) {
    return { ok: false, reason: LEDGER_PROTECT_REASON }
  }

  // 切换目录先查（这不是"写操作"，但同样会越界）
  if (isWin && /\bcd\s+[A-Za-z]:|Set-Location\s+[A-Za-z]:/i.test(cmd)) {
    return { ok: false, reason: '不允许切换出工作区' }
  }
  if (!isWin && /\bcd\s+\/(?!mnt|[a-z]+\/\.\.)/i.test(cmd)) {
    return { ok: false, reason: '不允许切换出工作区' }
  }

  const writing = /\b(Set-Content|Out-File|New-Item|Remove-Item|Copy-Item|Move-Item|Add-Content|Rename-Item|rm|mv|cp|tee|mkdir|touch)\b|>>?\s*\S/i.test(cmd)
  if (!writing) return { ok: true }

  const toks = tokens(cmd)
  const isPathStart = (t) => /^[A-Za-z]:[\\/]/.test(t) || (!isWin && /^\//.test(t)) || /^\.\.?[\\/]/.test(t)

  for (let i = 0; i < toks.length; i++) {
    if (!isPathStart(toks[i])) continue
    // 相对路径按工作区解析（不是按进程 cwd）
    const isAbs = /^[A-Za-z]:[\\/]/.test(toks[i]) || /^\//.test(toks[i])
    let joined = isAbs ? toks[i] : path.resolve(root, toks[i])
    let inside = false
    for (let k = 0; k < 4; k++) {
      if (isInsideReal(joined, root)) { inside = true; break }
      const next = toks[i + k + 1]
      if (next === undefined || /^-/.test(next)) break
      joined += ' ' + next
    }
    if (!inside) return { ok: false, reason: `写操作指向工作区外：${joined}` }
  }

  return { ok: true }
}

/** 分词：保留引号内的空格 */
function tokens(cmd) {
  const out = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(cmd))) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

export function isInside(p, root) {
  const r = path.resolve(root)
  const t = path.resolve(r, p)
  const rel = path.relative(r, t)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

function resolveReal(target, depth = 0) {
  if (depth > 16) return path.resolve(target)
  let cur = path.resolve(target)
  const tail = []
  while (true) {
    try {
      const real = realpathSync(cur)
      return tail.length ? path.join(real, ...tail.reverse()) : real
    } catch {
      try {
        if (lstatSync(cur).isSymbolicLink()) {
          const dest = path.resolve(path.dirname(cur), readlinkSync(cur))
          const realDest = resolveReal(dest, depth + 1)
          return tail.length ? path.join(realDest, ...tail.reverse()) : realDest
        }
      } catch {}
      const parent = path.dirname(cur)
      if (parent === cur) return path.resolve(target)
      tail.push(path.basename(cur))
      cur = parent
    }
  }
}

export function isInsideReal(p, root) {
  const absRoot = path.resolve(root)
  const realRoot = resolveReal(absRoot)
  const realTarget = resolveReal(path.resolve(absRoot, p))
  return isInside(realTarget, realRoot)
}

export default {
  BACKENDS, probeSandbox, makeRunner, checkInWorkspace,
  isInside, isInsideReal, samePath, cleanChildEnv, exec, toWslPath, which,
}
