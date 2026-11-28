// paths.mjs —— 路径可移植层
//
// 原则：**账本里只存 POSIX 风格路径**（正斜杠），使用磁盘时才转成当前系统的形式。
//
// 原因：账本是可迁移的。Windows 上写 `art\a4.json`，搬到 Linux 就找不到文件。
// 反过来 Linux 的 `/` 在 Windows 上 path.win32 也能接受，所以统一存 `/` 最省事。

import path from 'node:path'

/** 系统路径 → 账本存储形式（正斜杠） */
export function toPosix(p) {
  return String(p).split(path.sep).join('/').replace(/\\/g, '/')
}

/** 账本存储形式 → 当前系统可用路径 */
export function fromPosix(p) {
  return String(p).split('/').join(path.sep)
}

/** 相对基准解析（账本里的路径一律相对账本目录） */
export function resolveStored(baseDir, stored) {
  return path.resolve(baseDir, fromPosix(stored))
}

/** 生成"相对账本目录的 POSIX 路径"，用于写入账本 */
export function relativize(baseDir, absPath) {
  return toPosix(path.relative(baseDir, absPath))
}

/** 当前平台默认 shell（跨系统） */
export function defaultShell() {
  if (process.platform === 'win32') {
    return { bin: 'powershell.exe', args: (c) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', c] }
  }
  return { bin: '/bin/bash', args: (c) => ['-lc', c] }
}

export default { toPosix, fromPosix, resolveStored, relativize, defaultShell }
