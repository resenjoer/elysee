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

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { defaultShell } from './paths.mjs'

export const BACKENDS = ['none', 'workspace', 'docker', 'bwrap', 'seatbelt', 'win-acl']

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
 */
export function makeRunner({ backend = 'none', workspace, image = 'debian:stable-slim' } = {}) {
  const root = path.resolve(workspace)
  const probe = probeSandbox()

  if (!BACKENDS.includes(backend)) throw new Error('未知沙箱后端：' + backend)
  if (backend === 'win-acl') {
    throw new Error('沙箱后端 win-acl 未实现（需 Win32 FFI，参考 DSH 的 koffi 方案）；请用 workspace 或 none')
  }
  if (backend === 'docker' && !probe.docker) throw new Error('沙箱后端 docker 不可用：未安装 docker')
  if (backend === 'bwrap' && !probe.bwrap) throw new Error('沙箱后端 bwrap 不可用')
  if (backend === 'seatbelt' && !probe.seatbelt) throw new Error('沙箱后端 seatbelt 不可用')

  return async function run(cmd, { cwd, timeoutMs = 30000 } = {}) {
    const workdir = cwd ? path.resolve(root, cwd) : root

    if (backend === 'docker') {
      return exec(probe.docker || 'docker', [
        'run', '--rm', '-i',
        '-v', `${root}:/work`, '-w', '/work',
        '--network', 'none',
        image, 'bash', '-lc', cmd,
      ], { timeoutMs })
    }

    if (backend === 'bwrap') {
      return exec('bwrap', [
        '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
        '--dev', '/dev', '--proc', '/proc',
        '--bind', root, '/work', '--chdir', '/work',
        '--unshare-net',
        'bash', '-lc', cmd,
      ], { timeoutMs })
    }

    if (backend === 'seatbelt') {
      const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath "${root}"))`
      return exec('sandbox-exec', ['-p', profile, 'bash', '-lc', cmd], { timeoutMs, cwd: workdir })
    }

    // none / workspace：本机执行，解释器按平台选
    const sh = defaultShell()
    return exec(sh.bin, sh.args(cmd), { timeoutMs, cwd: workdir })
  }
}

function exec(bin, args, { timeoutMs, cwd }) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true, cwd },
      (err, stdout, stderr) => {
        if (err && err.killed) return reject(new Error('命令超时（' + timeoutMs + 'ms）'))
        resolve({ code: err?.code ?? 0, stdout, stderr })
      })
  })
}

/** WSL 路径转换（迁移辅助） */
export function toWslPath(win) {
  const m = String(win).match(/^([A-Za-z]):[\\/](.*)$/)
  if (!m) return win
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`
}

/**
 * 工作区模式静态检查：写操作不得指向工作区外。纯 JS，跨平台。
 *
 * 注意：路径里可能有空格（本机就是 "D:\ai content"），所以不能简单用正则截断，
 * 必须分词后"逐段拼接"再判断——只要有一种拼法落在工作区内就放行。
 */
export function checkInWorkspace(cmd, root, { isWin = process.platform === 'win32' } = {}) {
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
      if (isInside(joined, root)) { inside = true; break }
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
  const rel = path.relative(root, path.resolve(p))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export default { BACKENDS, probeSandbox, makeRunner, checkInWorkspace, isInside, toWslPath, which }
