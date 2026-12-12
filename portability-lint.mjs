// portability-lint.mjs —— 静态可移植性检查
//
// 规则（见 MIGRATION.md）：
//   平台相关代码只允许出现在 paths.mjs / sandbox.mjs / shell.mjs
//   账本里不允许出现 Windows 盘符或反斜杠路径（测试数据除外）
//
// 用法：node portability-lint.mjs   → 有违规时退出码 1

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ALLOW = new Set(['paths.mjs', 'sandbox.mjs', 'shell.mjs'])
const SKIP = /^(test-|bench|run-real|run-consolidate|make-|verify-|portability-lint|arxiv|feasibility|attenuation|trace)/

const PATTERNS = [
  { re: /powershell|PowerShell/, why: '写死了 PowerShell 解释器' },
  { re: /\bwin32\b/, why: '写死了平台分支（应集中在 paths/sandbox）' },
  { re: /process\.platform/, why: '平台判断散落（应集中在 paths/sandbox）' },
  { re: /[A-Za-z]:\\\\/, why: '写死了 Windows 盘符路径（反斜杠）' },
  { re: /['"`][A-Za-z]:\//, why: '写死了 Windows 盘符路径（正斜杠，旧规则会漏）' },
  { re: /path\.win32/, why: '显式使用 win32 路径 API' },
]

const files = fs.readdirSync('.')
  .filter((f) => f.endsWith('.mjs') && !SKIP.test(f))

let violations = 0
const report = []

for (const f of files) {
  if (ALLOW.has(f)) continue
  const src = fs.readFileSync(f, 'utf8')
  const lines = src.split('\n')
  lines.forEach((line, i) => {
    if (/^\s*\/\//.test(line)) return
    for (const p of PATTERNS) {
      if (p.re.test(line)) {
        violations++
        report.push(`  ${f}:${i + 1}  ${p.why}\n      ${line.trim().slice(0, 100)}`)
      }
    }
  })
}

console.log('=== 可移植性静态检查 ===\n')
console.log(`扫描 ${files.length} 个模块（允许平台代码的：${[...ALLOW].join(', ')}）\n`)

if (violations === 0) {
  console.log('✅ 内核里没有平台相关代码')
} else {
  console.log(`❌ 发现 ${violations} 处违规：\n`)
  report.forEach((r) => console.log(r))
}

/* 附加检查：账本文件里不应有反斜杠路径
   目录来源：环境变量 ELYS_LEDGER_DIRS（用 ; 或 : 分隔），否则用相对本目录的默认值 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ledgerDirs = process.env.ELYS_LEDGER_DIRS
  ? process.env.ELYS_LEDGER_DIRS.split(/[;:]/).filter(Boolean)
  : [
      path.resolve(HERE, '..', '_out', 'elys-real-run'),
      path.resolve(HERE, '..', '_out', 'elys-archdemo'),
    ]
let badLedger = 0
for (const d of ledgerDirs) {
  if (!fs.existsSync(d)) continue
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.elys'))) {
    const txt = fs.readFileSync(path.join(d, f), 'utf8')
    const bad = txt.split('\n').filter((l) => /path:s="[^"]*\\\\/.test(l))
    if (bad.length) { badLedger += bad.length; console.log(`  ⚠ ${f} 有 ${bad.length} 条反斜杠路径`) }
  }
}
console.log(badLedger === 0 ? '\n✅ 现有账本里没有反斜杠路径' : `\n⚠ 旧账本有 ${badLedger} 条需要重写`)

process.exit(violations ? 1 : 0)
