// shell.mjs —— 受控 shell 工具（两级权限）
//
// 分级（用户 2026-11-21）：
//   workspace —— 只能在工作区内活动：cwd 固定、拒绝指向工作区外的绝对路径
//   full      —— 完全权限（仍受 loop 的 effects 闸门约束）
//
// 设计参考 HarnessRouter / DSH：原生 shell，但按会话隔离工作区。
//
// 输出一律截断（默认 8000 字符），并显式告知被截断——否则模型会误判"这就是全部"。

import { execFile } from 'node:child_process'
import { checkInWorkspace, isInside } from './sandbox.mjs'
import { defaultShell } from './paths.mjs'
import path from 'node:path'
import fs from 'node:fs'

const PS = defaultShell().bin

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
 * @returns {object} 可直接注册进 loop 的工具
 */
export function makeShellTool({ workspace, mode = 'workspace', timeoutMs = 30000, maxOutput = 8000 } = {}) {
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
    run: async ({ cmd, cwd }) => {
      const guard = mode === 'workspace' ? checkInWorkspace(cmd, root) : { ok: true }
      if (!guard.ok) throw new Error('工作区限制：' + guard.reason)

      const workdir = cwd ? path.resolve(root, cwd) : root
      if (mode === 'workspace' && !isInside(workdir, root)) {
        throw new Error('工作区限制：cwd 越界 ' + workdir)
      }

      for (const re of DANGEROUS) {
        if (re.test(cmd)) throw new Error('命令被拒（危险模式）：' + cmd.slice(0, 60))
      }

      const started = Date.now()
      const out = await runPs(cmd, workdir, timeoutMs)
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
}

function runPs(cmd, cwd, timeoutMs) {
  // 解释器与参数都来自 paths.defaultShell()：Windows=PowerShell，Linux/macOS=bash
  const sh = defaultShell()
  return new Promise((resolve, reject) => {
    execFile(sh.bin, sh.args(cmd),
      { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err && err.killed) return reject(new Error('命令超时（' + timeoutMs + 'ms）'))
        resolve({ code: err?.code ?? 0, stdout, stderr })
      })
  })
}

// 路径检查与跨平台解释器统一来自 sandbox.mjs / paths.mjs（见文件头 import）
export { checkInWorkspace }

export default { makeShellTool, checkInWorkspace }
