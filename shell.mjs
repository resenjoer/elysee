// shell.mjs —— 受控 shell 工具（两级权限）
//
// 分级（用户 2026-11-21）：
//   workspace —— 只能在工作区内活动：cwd 固定、拒绝指向工作区外的绝对路径
//   full      —— 完全权限（仍受 loop 的 effects 闸门约束）
//
// 设计参考 HarnessRouter / DSH：原生 shell，但按会话隔离工作区。
//
// 输出一律截断（默认 8000 字符），并显式告知被截断——否则模型会误判"这就是全部"。

import { checkInWorkspace, isInsideReal, exec, withUtf8Shell } from './sandbox.mjs'
import { defaultShell } from './paths.mjs'
import path from 'node:path'
import fs from 'node:fs'

const DANGEROUS = [
  /format\s+[a-z]:/i,
  /Remove-Item\s+.*-Recurse\s+.*[A-Za-z]:[\\/]?\s*$/i,
  /reg\s+delete/i,
  /shutdown|Restart-Computer|Stop-Computer/i,
  /rd\s+\/s\s+\/q\s+[a-z]:\\?\s*$/i,
]

/**
 * @param {object} o
 * @param {string} o.workspace 工作区根目录（绝对路径）
 * @param {'workspace'|'full'} [o.mode]
 * @param {number} [o.timeoutMs]
 * @param {number} [o.maxOutput]
 * @param {string[]} [o.protectedFiles]
 * @returns {object} 可直接注册进 loop 的工具
 */
export function makeShellTool({ workspace, mode = 'workspace', timeoutMs = 30000, maxOutput = 8000, protectedFiles = [] } = {}) {
  const root = path.resolve(workspace)
  if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true })

  return {
    effects: mode === 'full' ? 'destructive' : 'write',
    description: mode === 'full'
      ? '在完全权限下执行 PowerShell 命令'
      : `在工作区 ${root} 内执行 PowerShell 命令（不能访问工作区外）`,
    timeoutMs,
    parameters: {
      type: 'object',
      properties: {
        cmd: { type: 'string', description: 'PowerShell 命令' },
        cwd: { type: 'string', description: '工作目录（相对工作区，默认工作区根）' },
      },
      required: ['cmd'],
    },
    run: async ({ cmd, cwd, signal: argSignal, protectedFiles: argProtected } = {}, ctx = {}) => {
      const signal = ctx?.signal || argSignal
      const pf = argProtected || ctx?.protectedFiles || protectedFiles
      if (mode === 'workspace') {
        const guard = checkInWorkspace(cmd, root, { protectedFiles: pf })
        if (!guard.ok) throw new Error('工作区限制：' + guard.reason)
      } else if (pf?.length) {
        const guard = checkInWorkspace(cmd, root, { protectedFiles: pf })
        if (!guard.ok && guard.reason.includes('.elys')) throw new Error('工作区限制：' + guard.reason)
      }

      const workdir = cwd ? path.resolve(root, cwd) : root
      if (mode === 'workspace' && !isInsideReal(workdir, root)) {
        throw new Error('工作区限制：cwd 越界 ' + workdir)
      }

      for (const re of DANGEROUS) {
        if (re.test(cmd)) throw new Error('命令被拒（危险模式）：' + cmd.slice(0, 60))
      }

      const started = Date.now()
      const sh = defaultShell()
      const fullCmd = withUtf8Shell(sh.bin, cmd)
      const out = await exec(sh.bin, sh.args(fullCmd), { cwd: workdir, timeoutMs, signal })
      const text = (out.stdout || '') + (out.stderr ? '\n[stderr]\n' + out.stderr : '')
      const truncated = out.truncated || text.length > maxOutput
      return {
        code: out.code,
        ms: Date.now() - started,
        truncated,
        output: text.length > maxOutput ? text.slice(0, maxOutput) : text,
        ...(truncated ? { note: `输出被截断：共 ${text.length} 字符，只返回前 ${maxOutput}` } : {}),
      }
    },
  }
}

// 路径检查与跨平台解释器统一来自 sandbox.mjs / paths.mjs（见文件头 import）
export { checkInWorkspace }

export default { makeShellTool, checkInWorkspace }
