// test-all.mjs —— 统一测试入口
// 用法: node test-all.mjs
// 覆盖：行编解码往返 / 存储与断流恢复 / 示例文件校验
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { validate } from './validate.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const run = (script) => {
  const r = spawnSync(process.execPath, [path.join(here, script)], { encoding: 'utf8' })
  const out = (r.stdout || '') + (r.stderr || '')
  const m = out.match(/结果：通过 (\d+) \/ 失败 (\d+)/)
  return { code: r.status, pass: m ? Number(m[1]) : 0, fail: m ? Number(m[2]) : 0, out }
}

console.log('=== ELYS 测试套件 ===\n')
let totalPass = 0, totalFail = 0, badFiles = 0

const suites = ['test-line.mjs', 'test-store.mjs', 'test-parse.mjs', 'test-adapt.mjs', 'test-viewport.mjs', 'test-loop.mjs', 'test-lifecycle.mjs', 'test-cli.mjs', 'test-effects.mjs', 'test-binary.mjs', 'test-consolidate.mjs', 'test-archive.mjs', 'test-recall.mjs', 'test-rules.mjs', 'test-pointer.mjs', 'test-shell.mjs', 'test-sandbox.mjs', 'test-profile-export.mjs', 'test-portable.mjs', 'test-subagent.mjs', 'test-extensions.mjs', 'test-prompt-behavior.mjs', 'test-reminders.mjs', 'test-parallel.mjs', 'test-subagent-parallel.mjs', 'test-expand.mjs', 'test-vector.mjs', 'test-import-memory.mjs', 'test-rubric-judge.mjs', 'test-consolidate-cheap.mjs', 'test-budget.mjs', 'test-branch.mjs', 'test-import-dsh.mjs', 'test-stream.mjs', 'test-mcp-client.mjs', 'test-web.mjs', 'test-v1-core.mjs', 'test-v1-web.mjs']
  .filter((s) => s !== 'test-viewport.mjs' || fs.existsSync(path.join(here, s)))
for (const s of suites) {
  const r = run(s)
  totalPass += r.pass
  totalFail += r.fail
  console.log(`${s.padEnd(18)} 通过 ${String(r.pass).padStart(3)} / 失败 ${r.fail}  ${r.code === 0 ? '✅' : '❌'}`)
  if (r.code !== 0) {
    badFiles++
    console.log(r.out.split('\n').filter((l) => l.includes('❌')).map((l) => '    ' + l).join('\n'))
  }
}

// 示例文件校验（允许显式传入）
const localDemo = path.join(here, 'fixtures', 'demo.elys')
const demo = process.argv[2] || (fs.existsSync(localDemo) ? localDemo : 'E:/repo-vault/notes/elys-v0.1/examples/demo.elys')
if (fs.existsSync(demo)) {
  const v = validate(fs.readFileSync(demo, 'utf8'))
  console.log(`${'demo.elys'.padEnd(18)} 记录 ${v.count} / 错误 ${v.errors.length}  ${v.ok ? '✅' : '❌'}`)
  if (!v.ok) { badFiles++; v.errors.forEach((e) => console.log('    ✗ ' + e)) }
} else {
  console.log(`demo.elys          跳过（未找到 ${demo}）`)
}

console.log(`\n合计：通过 ${totalPass} / 失败 ${totalFail} ｜ 失败文件 ${badFiles}`)
process.exit(totalFail === 0 && badFiles === 0 ? 0 : 1)
