// test-v1-core.mjs —— Track 1 核心存储、适配器与沙箱/Shell 加固测试
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { ElysStore } from './store.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'
import {
  isInside, isInsideReal, samePath, cleanChildEnv, checkInWorkspace, exec as sandboxExec,
} from './sandbox.mjs'
import { makeShellTool } from './shell.mjs'

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✅ ' + name) }
  else { fail++; console.log('  ❌ ' + name + (extra ? '  ' + extra : '')) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-v1-core-'))

/* ============================================================
 * 1. store.mjs 持久化与并发自愈加固
 * ============================================================ */
console.log('\n[1] store.mjs：UTF-8 跨块 / 双实例并发 / idx 损坏自愈 / 头部读取')

// 1a. UTF-8 多字节中文跨越 256KB (#scanTail) 与 4MB (readAll) 块边界
{
  const f = path.join(TMP, 'utf8-chunk.elys')
  const st = ElysStore.create(f)
  // 构造一条 ~4.3MB 的含中文记录，使 3 字节中文字符必然横跨 256KB 和 4MB 块边界
  const unit = '汉' // UTF-8: 3 bytes (0xE6 0xB1 0x89)
  const bigStr = 'A' + unit.repeat(1450000) + 'B' // ~4.35MB
  const s1 = st.append({ cls: 'note', val: bigStr })
  const s2 = st.append({ cls: 'note', val: '最后一条中文记录' })
  st.close()

  const st2 = ElysStore.open(f)
  ok('#scanTail 跨 256KB 块恢复 lastSeq=2', st2.lastSeq === 2 && s1 === 1 && s2 === 2, `lastSeq=${st2.lastSeq}`)
  const all = st2.readAll()
  ok('readAll 跨 4MB 块无 \\uFFFD 撕裂', all.length === 2 && all[0].val === bigStr && !all[0].val.includes('\uFFFD'))
  ok('readAll 末条中文完整', all[1].val === '最后一条中文记录')
  st2.close()
}

// 1b. 非 ELYS 头文件拒绝打开且不泄漏句柄
{
  const bad = path.join(TMP, 'bad.elys')
  fs.writeFileSync(bad, 'not-an-elys-header\n1 cls=note val:s=x end\n', 'utf8')
  let threw = false
  try { ElysStore.open(bad) } catch (e) { threw = /not an ELYS file/.test(e.message) }
  ok('非 elys/ 头拒绝打开', threw)
  fs.unlinkSync(bad)
}

// 1c. 同进程双实例交错 append 不撞 seq
{
  const f = path.join(TMP, 'concurrent.elys')
  const stInit = ElysStore.create(f)
  stInit.append({ cls: 'note', val: 'init' })
  stInit.close()

  const a = ElysStore.open(f)
  const b = ElysStore.open(f)
  const seqs = []
  seqs.push(a.append({ cls: 'note', val: 'from-a-1' }))
  seqs.push(b.append({ cls: 'note', val: 'from-b-1' }))
  seqs.push(a.append({ cls: 'note', val: 'from-a-2' }))
  seqs.push(b.append({ cls: 'note', val: 'from-b-2' }))
  seqs.push(b.append({ cls: 'note', val: 'from-b-3' }))
  seqs.push(a.append({ cls: 'note', val: 'from-a-3' }))
  a.close()
  b.close()

  ok('双实例交错 append seq 严格递增', JSON.stringify(seqs) === JSON.stringify([2, 3, 4, 5, 6, 7]), JSON.stringify(seqs))
  const c = ElysStore.open(f)
  const all = c.readAll()
  const monotonic = all.every((r, i) => r.seq === i + 1)
  ok('重开读取 7 条且 seq 唯一单调', all.length === 7 && monotonic, `len=${all.length}`)
  c.close()
}

// 1d. .idx 损坏与偏移越界自动重建自愈 + 无残留 .tmp
{
  const f = path.join(TMP, 'idx-heal.elys')
  const st = ElysStore.create(f)
  for (let i = 0; i < 1005; i++) st.append({ cls: 'note', val: 'r' + i })
  st.close()

  const idx = f + '.idx'
  const leftovers = fs.readdirSync(TMP).filter((x) => x.startsWith('idx-heal.elys.idx.tmp'))
  ok('原子写 idx 无残留临时文件', leftovers.length === 0, JSON.stringify(leftovers))

  // 写入坏行
  fs.writeFileSync(idx, 'corrupt-line-no-tab\n', 'utf8')
  const stBad = ElysStore.open(f)
  const healed1 = fs.readFileSync(idx, 'utf8')
  ok('.idx 格式损坏时打开自动重建自愈', /^1\t\d+\n1001\t\d+\n$/.test(healed1), JSON.stringify(healed1))
  stBad.close()

  // 写入越界偏移
  fs.writeFileSync(idx, '1\t999999999\n', 'utf8')
  const stOob = ElysStore.open(f)
  const healed2 = fs.readFileSync(idx, 'utf8')
  const firstOffset = Number(healed2.split('\n')[0].split('\t')[1])
  ok('.idx 偏移越界时自动重建自愈', firstOffset > 0 && firstOffset < stOob.bytes && /^1\t\d+\n1001\t\d+\n$/.test(healed2), healed2)
  stOob.close()
}

/* ============================================================
 * 2. adapter.mjs 流式容错与中文错误诊断
 * ============================================================ */
console.log('\n[2] adapter.mjs：取消立停 / 首包前重试 / 流空闲超时 / listModels / 中文诊断')

// 2a. complete() 与 completeStream() 用户取消立即停止，绝不重试
{
  let hits = 0
  const abortFetch = (_url, { signal }) => {
    hits++
    return new Promise((_resolve, reject) => {
      if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })
  }
  const ad = new OpenAICompatAdapter({ apiKey: 'k', retries: 3, timeoutMs: 5000, fetch: abortFetch })
  const ac1 = new AbortController()
  setTimeout(() => ac1.abort(), 20)
  let err1 = null
  try { await ad.complete({ messages: [{ role: 'user', content: 'hi' }], signal: ac1.signal }) } catch (e) { err1 = e }
  ok('complete 用户取消立停不重试', err1?.name === 'AbortError' && hits === 1, `hits=${hits}, name=${err1?.name}`)

  hits = 0
  const ac2 = new AbortController()
  setTimeout(() => ac2.abort(), 20)
  let err2 = null
  try { await ad.completeStream({ messages: [{ role: 'user', content: 'hi' }], signal: ac2.signal }) } catch (e) { err2 = e }
  ok('completeStream 用户取消立停不重试', err2?.name === 'AbortError' && hits === 1, `hits=${hits}, name=${err2?.name}`)
}

// 2b. combineSignals：传入外部未取消 signal 时 timeoutMs 仍生效
{
  const neverAbort = new AbortController()
  const slowFetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    const keepAlive = setTimeout(() => {}, 5000)
    signal?.addEventListener('abort', () => {
      clearTimeout(keepAlive)
      reject(signal.reason || new DOMException('Timeout', 'TimeoutError'))
    }, { once: true })
  })
  const ad = new OpenAICompatAdapter({ apiKey: 'k', retries: 0, timeoutMs: 60, fetch: slowFetch })
  let err = null
  try { await ad.complete({ messages: [{ role: 'user', content: 'hi' }], signal: neverAbort.signal }) } catch (e) { err = e }
  ok('传入外部 signal 时仍受 timeoutMs 约束', err?.name === 'TimeoutError' && /超时/.test(err.message), `${err?.name}: ${err?.message}`)
}

// 2c. completeStream 首包前 429/500 重试成功；已 emit 后错误不重复重试
{
  let attempt = 0
  const sseBody = (chunks) => new ReadableStream({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(new TextEncoder().encode(c))
      ctrl.close()
    },
  })
  const retryFetch = async () => {
    attempt++
    if (attempt === 1) return new Response('rate limit', { status: 429 })
    if (attempt === 2) return new Response('upstream down', { status: 503 })
    return new Response(sseBody([
      'data: {"choices":[{"delta":{"content":"重"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"试成功"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const ad = new OpenAICompatAdapter({ apiKey: 'k', retries: 2, fetch: retryFetch })
  const deltas = []
  const res = await ad.completeStream({ messages: [{ role: 'user', content: 'hi' }], onDelta: (d) => deltas.push(d) })
  ok('completeStream 首包前 429/503 重试成功', attempt === 3 && res.text === '重试成功' && deltas.join('') === '重试成功', `attempt=${attempt}`)

  // 已开始 emit 后流中断不重试
  let postEmitHits = 0
  const midDropFetch = async () => {
    postEmitHits++
    const body = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"部分"}}]}\n\n'))
        setTimeout(() => ctrl.error(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), 10)
      },
    })
    return new Response(body, { status: 200 })
  }
  const ad2 = new OpenAICompatAdapter({ apiKey: 'k', retries: 2, fetch: midDropFetch })
  let midErr = null
  try { await ad2.completeStream({ messages: [{ role: 'user', content: 'hi' }] }) } catch (e) { midErr = e }
  ok('completeStream 已输出 delta 后断流不再重试', postEmitHits === 1 && midErr?.code === 'ECONNRESET', `hits=${postEmitHits}, code=${midErr?.code}`)
}

// 2d. completeStream chunk 空闲超时保护（本地真实 HTTP 半开模拟）
{
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"首包"}}]}\n\n')
    // 故意不结束也不发后续 chunk
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const ad = new OpenAICompatAdapter({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k', retries: 0, timeoutMs: 5000 })
  let idleErr = null
  try {
    await ad.completeStream({ messages: [{ role: 'user', content: 'hi' }], chunkTimeoutMs: 80 })
  } catch (e) {
    idleErr = e
  }
  ok('completeStream chunk 空闲超时触发保护', idleErr?.code === 'ETIMEDOUT' && /空闲超时/.test(idleErr.message), `${idleErr?.code}: ${idleErr?.message}`)
  srv.closeAllConnections?.()
  srv.close()
}

// 2e. listModels 校验 !res.ok 与 JSON 结构
{
  const ad401 = new OpenAICompatAdapter({
    apiKey: 'bad',
    fetch: async () => new Response('{"error":{"message":"bad key"}}', { status: 401 }),
  })
  let e401 = null
  try { await ad401.listModels() } catch (e) { e401 = e }
  ok('listModels 401 报错不假阳性', e401?.status === 401 && /API Key 无效或已过期/.test(e401.message), e401?.message)

  const adBadJson = new OpenAICompatAdapter({
    apiKey: 'k',
    fetch: async () => new Response('<html>oops</html>', { status: 200 }),
  })
  let eJson = null
  try { await adBadJson.listModels() } catch (e) { eJson = e }
  ok('listModels 非法 JSON 报错', /合法 JSON/.test(eJson?.message || ''), eJson?.message)

  const adBadShape = new OpenAICompatAdapter({
    apiKey: 'k',
    fetch: async () => new Response('{"ok":true}', { status: 200 }),
  })
  let eShape = null
  try { await adBadShape.listModels() } catch (e) { eShape = e }
  ok('listModels 缺少 data 数组报错', /data 数组/.test(eShape?.message || ''), eShape?.message)

  const adOk = new OpenAICompatAdapter({
    apiKey: 'k',
    fetch: async () => new Response('{"data":[{"id":"deepseek-chat"},{"id":"deepseek-reasoner"}]}', { status: 200 }),
  })
  const models = await adOk.listModels()
  ok('listModels 正常返回模型列表', JSON.stringify(models) === JSON.stringify(['deepseek-chat', 'deepseek-reasoner']))
}

// 2f. 中文错误翻译覆盖 HTTP 401/402/403/404/429/503 与 cause.code
{
  const httpCases = [
    [401, /API Key 无效或已过期/],
    [402, /账户余额不足/],
    [403, /权限不足/],
    [404, /接口地址或模型不存在/],
    [429, /请求频率超限/],
    [503, /上游服务暂不可用/],
  ]
  for (const [status, re] of httpCases) {
    const ad = new OpenAICompatAdapter({
      apiKey: 'k', retries: 0,
      fetch: async () => new Response('err', { status }),
    })
    let err = null
    try { await ad.complete({ messages: [{ role: 'user', content: 'hi' }] }) } catch (e) { err = e }
    ok(`HTTP ${status} 中文诊断且保留 status`, err?.status === status && re.test(err.message), err?.message)
  }

  const netCases = [
    ['ENOTFOUND', /域名解析失败/],
    ['ECONNREFUSED', /连接被拒绝/],
    ['ETIMEDOUT', /请求超时/],
    ['ECONNRESET', /连接被对端重置/],
    ['CERT_HAS_EXPIRED', /证书校验失败/],
  ]
  for (const [code, re] of netCases) {
    const ad = new OpenAICompatAdapter({
      apiKey: 'k', retries: 0,
      fetch: async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) }) },
    })
    let err = null
    try { await ad.complete({ messages: [{ role: 'user', content: 'hi' }] }) } catch (e) { err = e }
    ok(`网络错误 ${code} 中文诊断且保留 code`, err?.code === code && re.test(err.message), err?.message)
  }
}

/* ============================================================
 * 3. sandbox.mjs & shell.mjs 健壮性、密钥隔离与账本保护
 * ============================================================ */
console.log('\n[3] sandbox.mjs & shell.mjs：路径边界 / symlink / 脱敏 / 账本保护 / UTF-8')

{
  const ws = path.join(TMP, 'ws')
  const outside = path.join(TMP, 'outside')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret', 'utf8')

  // 3a. isInside('..foo.txt', root)
  ok('isInside 放行合法 ..foo.txt', isInside('..foo.txt', ws) === true)
  ok('isInside 拦截 ..', isInside('..', ws) === false)
  ok('isInside 拦截 ../outside', isInside('../outside/secret.txt', ws) === false)

  // 3b. samePath
  ok('samePath 规范化相等', samePath(path.join(ws, 'a', '..', 'b'), path.join(ws, 'b')) === true)
  if (process.platform === 'win32') {
    ok('samePath Windows 大小写不敏感', samePath(ws.toUpperCase(), ws.toLowerCase() + '\\') === true)
  } else {
    ok('samePath POSIX 大小写敏感', samePath(path.join(ws, 'Abc'), path.join(ws, 'abc')) === false)
  }

  // 3c. isInsideReal 防 symlink / junction 逃逸
  const linkPath = path.join(ws, 'escape-link')
  let linkCreated = false
  try {
    fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    linkCreated = true
  } catch {}
  if (linkCreated) {
    ok('isInsideReal 拦截 symlink/junction 逃逸（已存在文件）', isInsideReal(path.join(linkPath, 'secret.txt'), ws) === false)
    ok('isInsideReal 拦截 symlink/junction 逃逸（新文件）', isInsideReal(path.join(linkPath, 'new.txt'), ws) === false)
  } else {
    ok('isInsideReal 正常嵌套未创建路径放行', isInsideReal(path.join(ws, 'sub', 'new.txt'), ws) === true)
  }
  ok('isInsideReal 工作区内合法新文件放行', isInsideReal('sub/ok.txt', ws) === true)

  // 3d. cleanChildEnv 脱敏
  const cleaned = cleanChildEnv({
    PATH: '/usr/bin',
    ELYS_MODEL: 'deepseek-chat',
    DEEPSEEK_API_KEY: 'sk-1',
    OPENAI_API_KEY: 'sk-2',
    ANTHROPIC_API_KEY: 'sk-3',
    GEMINI_API_KEY: 'sk-4',
    ELYSEE_API_KEY: 'sk-5',
    DASHSCOPE_API_KEY: 'sk-6',
    API_KEY: 'sk-7',
    MY_CUSTOM_API_KEY: 'sk-8',
  })
  ok('cleanChildEnv 保留非敏感环境变量', cleaned.PATH === '/usr/bin' && cleaned.ELYS_MODEL === 'deepseek-chat')
  ok('cleanChildEnv 剔除所有 API_KEY', !('DEEPSEEK_API_KEY' in cleaned) && !('OPENAI_API_KEY' in cleaned)
    && !('ANTHROPIC_API_KEY' in cleaned) && !('GEMINI_API_KEY' in cleaned)
    && !('ELYSEE_API_KEY' in cleaned) && !('DASHSCOPE_API_KEY' in cleaned)
    && !('API_KEY' in cleaned) && !('MY_CUSTOM_API_KEY' in cleaned), JSON.stringify(cleaned))

  // 3e. checkInWorkspace 受保护 .elys 账本拦截
  const ledger = path.join(ws, 'ActiveSession.elys')
  const ledgerIdx = ledger + '.idx'
  const pf = [ledger, ledgerIdx]
  const expectedReason = '禁止通过 shell 直接读写原始 .elys 账本文件，请改用 read_ledger / read_artifact 工具'

  const g1 = checkInWorkspace(`Get-Content "${ledger}"`, ws, { protectedFiles: pf })
  ok('拦截完整路径读 .elys', g1.ok === false && g1.reason === expectedReason, JSON.stringify(g1))

  const g2 = checkInWorkspace('cat activesession.elys', ws, { protectedFiles: pf })
  ok('拦截大小写不同文件名引用', g2.ok === false && g2.reason === expectedReason, JSON.stringify(g2))

  const g3 = checkInWorkspace(`echo x > "${ledgerIdx.replace(/\\/g, '/')}"`, ws, { protectedFiles: pf })
  ok('拦截正斜杠 .elys.idx 写入', g3.ok === false && g3.reason === expectedReason, JSON.stringify(g3))

  const g4 = checkInWorkspace('Get-Content another.elys', ws)
  ok('拦截通用 *.elys 读取操作', g4.ok === false && g4.reason === expectedReason, JSON.stringify(g4))

  const g5 = checkInWorkspace('Set-Content ..foo.txt -Value hi', ws, { protectedFiles: pf })
  ok('放行工作区内 ..foo.txt 写入', g5.ok === true, JSON.stringify(g5))

  // 3f. shell.mjs + sandbox.mjs exec: 信号取消、子进程脱敏、protectedFiles、超长截断、中文 UTF-8
  const shTool = makeShellTool({ workspace: ws, mode: 'workspace', maxOutput: 60, protectedFiles: pf })

  // 受保护文件在 shell 工具中被拒
  let ledgerBlocked = false
  try { await shTool.run({ cmd: 'type ActiveSession.elys' }) } catch (e) { ledgerBlocked = e.message.includes(expectedReason) }
  ok('shell 工具拦截受保护 .elys 文件', ledgerBlocked)

  // UTF-8 中文输出不乱码
  const cnCmd = process.platform === 'win32' ? 'Write-Output "中文无乱码测试"' : 'echo "中文无乱码测试"'
  const cnRes = await shTool.run({ cmd: cnCmd })
  ok('shell 中文 UTF-8 输出无乱码', cnRes.output.includes('中文无乱码测试'), JSON.stringify(cnRes.output))

  // 子进程不继承敏感 API_KEY
  const prevKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'sk-secret-must-not-leak'
  try {
    const envCmd = process.platform === 'win32'
      ? 'if ($env:DEEPSEEK_API_KEY) { Write-Output "LEAKED" } else { Write-Output "CLEAN" }'
      : 'if [ -n "$DEEPSEEK_API_KEY" ]; then echo LEAKED; else echo CLEAN; fi'
    const envRes = await shTool.run({ cmd: envCmd })
    ok('shell 子进程剔除 DEEPSEEK_API_KEY', envRes.output.includes('CLEAN') && !envRes.output.includes('LEAKED'), envRes.output)
  } finally {
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevKey
  }

  // signal 取消透传
  const acShell = new AbortController()
  setTimeout(() => acShell.abort(), 50)
  let shellAborted = false
  try {
    const waitCmd = process.platform === 'win32' ? 'Start-Sleep -Seconds 5' : 'sleep 5'
    await shTool.run({ cmd: waitCmd }, { signal: acShell.signal })
  } catch (e) {
    shellAborted = e?.name === 'AbortError'
  }
  ok('shell 工具透传 signal 取消进程', shellAborted)

  // sandbox.exec 超长输出安全截断保留前 maxOutput 字符
  const longCmd = process.platform === 'win32' ? 'Write-Output ("A" * 500)' : 'printf "A%.0s" {1..500}'
  const longRes = await sandboxExec(longCmd, { cwd: ws, maxOutput: 40 })
  ok('sandbox.exec 超长输出安全截断保留前缀', longRes.truncated === true && longRes.stdout.length === 40 && longRes.stdout === 'A'.repeat(40), JSON.stringify(longRes))
}

fs.rmSync(TMP, { recursive: true, force: true })
console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
