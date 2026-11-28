// test-shell.mjs —— 两级 shell：工作区 / 完全权限
import fs from 'node:fs'
import path from 'node:path'
import { makeShellTool, checkInWorkspace } from './shell.mjs'

const DIR = 'D:/ai content/ds/_out/elys-shell'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })
fs.writeFileSync(path.join(DIR, 'a.txt'), 'hello\nworld\n', 'utf8')

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[1] 工作区模式：基本执行\n')
const W = process.platform === 'win32'
const ws = makeShellTool({ workspace: DIR, mode: 'workspace' })
{
  const r = await ws.run({ cmd: W ? 'Get-Content a.txt' : 'cat a.txt' })
  ok('能读工作区文件', r.output.includes('hello'), r.output.slice(0, 60))
  ok('退出码 0', r.code === 0)
  ok('不是破坏性', ws.effects === 'write', ws.effects)
}

console.log('\n[2] 工作区模式：越界被拒\n')
{
  let threw = false
  try { await ws.run({ cmd: W ? 'Set-Content D:\\evil.txt -Value x' : 'echo x > /etc/evil.txt' }) } catch (e) { threw = /工作区限制/.test(e.message) }
  ok('工作区外写被拒', threw)

  let threw2 = false
  try { await ws.run({ cmd: W ? 'cd C:\\Windows' : 'cd /etc' }) } catch { threw2 = true }
  ok('切出工作区被拒', threw2)

  const g = checkInWorkspace('Get-Content D:\\ai content\\ds\\x.txt', DIR)
  ok('只读外部路径放行', g.ok === true, JSON.stringify(g))
}

console.log('\n[3] 完整权限模式\n')
{
  const full = makeShellTool({ workspace: DIR, mode: 'full' })
  ok('full 模式是 destructive', full.effects === 'destructive')
  const r = await full.run({ cmd: W ? 'Write-Output "ok"' : 'echo ok' })
  ok('full 能跑命令', r.output.includes('ok'))
}

console.log('\n[4] 危险命令拦截\n')
{
  for (const cmd of ['format c:', 'shutdown /s', 'reg delete HKLM\\x']) {
    let threw = false
    try { await ws.run({ cmd }) } catch (e) { threw = /危险/.test(e.message) }
    ok('拒绝 ' + cmd.split(' ')[0], threw)
  }
}

console.log('\n[5] 输出截断\n')
{
  const t = makeShellTool({ workspace: DIR, mode: 'workspace', maxOutput: 100 })
  const r = await t.run({ cmd: W ? 'Write-Output ("x" * 500)' : 'printf %0500d 0' })
  ok('标记截断', r.truncated === true)
  ok('长度受限', r.output.length <= 100, String(r.output.length))
  ok('给出提示', String(r.note || '').includes('截断'), String(r.note))
}

console.log('\n[6] 统计能力（这正是之前缺的）\n')
{
  const r = await ws.run({ cmd: W ? '(Get-Content a.txt | Measure-Object -Line).Lines' : 'wc -l < a.txt' })
  ok('能聚合行数', r.output.trim() === '2', r.output.trim())
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
