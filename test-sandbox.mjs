// test-sandbox.mjs —— 沙箱后端（可开关）
import { probeSandbox, makeRunner, toWslPath } from './sandbox.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

const DIR = 'D:/ai content/ds/_out/elys-sandbox'
import fs from 'node:fs'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

console.log('\n[沙箱]\n')

const probe = probeSandbox()
ok('能探测到解释器', !!probe.shell, JSON.stringify(probe))
ok('能探测到工作区后端', probe.workspace === true)

/* none 后端：本机执行 */
{
  const run = makeRunner({ backend: 'none', workspace: DIR })
  const r = await run(process.platform === 'win32' ? 'Write-Output "hi"' : 'echo hi')
  ok('none 后端可执行', r.stdout.includes('hi'), r.stdout.trim())
}

/* 不可用后端必须报错，不允许静默降级 */
if (!probe.docker) {
  let threw = false
  try { makeRunner({ backend: 'docker', workspace: DIR }) } catch (e) { threw = /不可用/.test(e.message) }
  ok('docker 缺失时构造即报错', threw)
}

if (!probe.wsl) {
  let threw = false
  try { makeRunner({ backend: 'wsl', workspace: DIR }) } catch { threw = true }
  ok('wsl 缺失时构造即报错', threw)
}

/* 路径转换（WSL 用） */
ok('盘符转 /mnt', toWslPath('D:\\ai content\\x') === '/mnt/d/ai content/x', toWslPath('D:\\ai content\\x'))

/* 容器配置：网络默认关闭（安全默认） */
{
  const src = fs.readFileSync('sandbox.mjs', 'utf8')
  ok('容器默认 --network none', src.includes("'--network', 'none'"))
  ok('工作区挂载到 /work', src.includes(':/work'))
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
