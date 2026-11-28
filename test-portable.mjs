// test-portable.mjs —— 可移植性：CRLF、POSIX 路径、跨系统 shell
// 目标：账本在 Windows 写、Linux 读（以及反过来）都不出错。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { ElysStore } from './store.mjs'
import { toPosix, fromPosix, resolveStored, relativize, defaultShell } from './paths.mjs'
import { probeSandbox, makeRunner, checkInWorkspace } from './sandbox.mjs'

const DIR = 'D:/ai content/ds/_out/elys-portable'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[1] 路径：账本只存 POSIX\n')
{
  ok('toPosix 反斜杠→斜杠', toPosix('art\\a4.json') === 'art/a4.json', toPosix('art\\a4.json'))
  ok('fromPosix 斜杠→系统', fromPosix('art/a4.json') === path.join('art', 'a4.json'))
  const base = path.join(os.tmpdir(), 'data')
  const rel = relativize(base, path.join(base, 'art', 'a4.json'))
  ok('relativize 给 POSIX', rel === 'art/a4.json', rel)
  const abs = resolveStored(base, 'art/a4.json')
  ok('resolveStored 还原', abs === path.join(base, 'art', 'a4.json'), abs)
}

console.log('\n[2] CRLF：Windows 编辑器改过的账本仍可读\n')
{
  const f = DIR + '/crlf.elys'
  const body = 'elys/1\n1  cls=note/1 val:s=第一行 end\n2  cls=note/1 val:s=第二行 end\n'
  fs.writeFileSync(f, body.replace(/\n/g, '\r\n'), 'utf8')
  const st = ElysStore.open(f)
  const recs = st.readAll()
  ok('条数正确', recs.length === 2, String(recs.length))
  ok('值无残留 \\r', !String(recs[0].val).includes('\r'), JSON.stringify(recs[0].val))
  ok('lastSeq 正确', st.lastSeq === 2, String(st.lastSeq))
  st.close()
}

console.log('\n[3] 工件路径在账本里是 POSIX\n')
{
  const f = DIR + '/p.elys'
  const st = ElysStore.create(f)
  const art = { cls: 'art', id: 'a1', mime: 'application/json', bytes: 2, path: 'art/a1.json' }
  st.append(art, { validate: true })
  const line = fs.readFileSync(f, 'utf8').split('\n').find((l) => l.includes('cls=art'))
  ok('账本里没有反斜杠', !line.includes('\\\\'), line)
  ok('路径是 art/a1.json', line.includes('art/a1.json'), line)
  st.close()
}

console.log('\n[4] 跨系统解释器\n')
{
  const sh = defaultShell()
  ok('有解释器路径', typeof sh.bin === 'string' && sh.bin.length > 0, sh.bin)
  ok('args 是函数', typeof sh.args === 'function')
  const args = sh.args('echo hi')
  ok('产生的命令行可执行', Array.isArray(args) && args.length > 0, JSON.stringify(args))
  const probe = probeSandbox()
  ok('平台已上报', ['win32', 'linux', 'darwin'].includes(probe.platform), probe.platform)
  ok('后端能力是布尔值', typeof probe.docker === 'boolean' && typeof probe.workspace === 'boolean')
}

console.log('\n[5] 沙箱后端：不可用即失败（fail-closed）\n')
{
  let threw = false
  try { makeRunner({ backend: 'win-acl', workspace: DIR }) } catch (e) { threw = /未实现/.test(e.message) }
  ok('win-acl 明确报未实现', threw)

  let threw2 = false
  try { makeRunner({ backend: '不存在的后端', workspace: DIR }) } catch { threw2 = true }
  ok('未知后端报错', threw2)

  const run = makeRunner({ backend: 'none', workspace: DIR })
  const r = await run(process.platform === 'win32' ? 'Write-Output "ok"' : 'echo ok')
  ok('none 后端可执行', String(r.stdout).includes('ok'), String(r.stdout).trim())
}

console.log('\n[6] 工作区检查：跨平台都能拦住越界写\n')
{
  const root = path.resolve(DIR)
  if (process.platform === 'win32') {
    ok('Windows 越界写被拒', checkInWorkspace('Set-Content D:\\evil.txt -Value x', root).ok === false)
    ok('Windows 区内写放行', checkInWorkspace(`Set-Content ${path.join(DIR, 'ok.txt')} -Value x`, root).ok === true)
  } else {
    ok('POSIX 越界写被拒', checkInWorkspace('echo x > /etc/passwd', root).ok === false)
  }
}

console.log('\n[7] POSIX 模拟（isWin=false）：Linux 上的行为\n')
{
  const root = '/work'
  ok('POSIX 越界写被拒', checkInWorkspace('echo x > /etc/passwd', root, { isWin: false }).ok === false)
  ok('POSIX 区内写放行', checkInWorkspace('echo x > ./out.txt', root, { isWin: false }).ok === true)
  ok('相对子目录放行', checkInWorkspace('cp a.txt sub/b.txt', root, { isWin: false }).ok === true)
  ok('切到 /etc 被拒', checkInWorkspace('cd /etc && ls', root, { isWin: false }).ok === false)
  ok('纯读命令放行', checkInWorkspace('ls -la', root, { isWin: false }).ok === true)
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
