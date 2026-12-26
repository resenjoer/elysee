// test-v1-web.mjs —— Elysee v1.0.0 Track 2：工具防自指 Quine + 取消闭环 + 网关稳定与运维 API
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { createTooling } from './loop-tools.mjs'
import { runSubagent, makeSubagentTool, SUBAGENT_TOOL } from './subagent.mjs'
import { createServer } from './web.mjs'

let pass = 0
let fail = 0
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++
    console.log('  ✅ ' + name)
  } else {
    fail++
    console.log('  ❌ ' + name + (detail ? '  ' + detail : ''))
  }
}

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-v1-web-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

try {
  /* ---------- [1] read_file / write_file 防护 + 二进制探测 + 定长窗口 ---------- */
  console.log('\n[1] read_file / write_file 账本拦截、二进制探测、定长窗口与空 content 校验\n')
  {
    const ws = path.join(DIR, 'ws1')
    fs.mkdirSync(ws, { recursive: true })
    const ledger = path.join(ws, 'main.elys')
    const st = ElysStore.create(ledger)
    st.append({ cls: 'msg', id: 't1', role: 'user' }, { validate: true })
    st.append({ cls: 'note', in: 't1', role: 'user', val: '包含\\转义和"引号"\n以及换行' }, { validate: true })
    st.sync?.()
    st.close()
    fs.writeFileSync(ledger + '.idx', '1\t7\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'other.elys'), 'elys/1\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42, 0x43]))
    fs.writeFileSync(path.join(ws, 'big.txt'), 'A'.repeat(15000) + 'B'.repeat(10000), 'utf8')
    fs.writeFileSync(path.join(ws, 'keep.txt'), 'keep-me-intact', 'utf8')

    let step = 0
    let action = 'read_ledger_file'
    const adapter = () => ({
      complete: async () => ({ text: 'done', toolCalls: [], usage: {}, latencyMs: 1 }),
      completeStream: async () => {
        step++
        if (step === 1) {
          if (action === 'read_ledger_file') {
            return { toolCalls: [{ id: 'c1', name: 'read_file', arguments: { name: 'main.elys' } }] }
          }
          if (action === 'read_idx_file') {
            return { toolCalls: [{ id: 'c2', name: 'read_file', arguments: { name: 'main.elys.idx' } }] }
          }
          if (action === 'write_ledger_file') {
            return { toolCalls: [{ id: 'c3', name: 'write_file', arguments: { name: 'other.elys', content: 'hijack' } }] }
          }
          if (action === 'read_bin') {
            return { toolCalls: [{ id: 'c4', name: 'read_file', arguments: { name: 'bin.dat' } }] }
          }
          if (action === 'read_big_1') {
            return { toolCalls: [{ id: 'c5', name: 'read_file', arguments: { name: 'big.txt' } }] }
          }
          if (action === 'read_big_2') {
            return { toolCalls: [{ id: 'c6', name: 'read_file', arguments: { name: 'big.txt', offset: 14995, limit: 20 } }] }
          }
          if (action === 'write_no_content') {
            return { toolCalls: [{ id: 'c7', name: 'write_file', arguments: { name: 'keep.txt' } }] }
          }
        }
        return { text: 'ok', toolCalls: [], usage: {}, latencyMs: 1 }
      },
    })

    const srv = createServer({ file: ledger, port: 0, workspace: ws, adapterFactory: adapter })
    const port = await srv.listen()
    const base = `http://127.0.0.1:${port}`
    const post = async (u, d) => {
      const r = await fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(d) })
      return { status: r.status, body: await r.json() }
    }
    const get = async (u) => {
      const r = await fetch(base + u)
      return { status: r.status, body: await r.json() }
    }
    const lastRet = async () => (await get('/api/records?cls=ret&limit=500')).body.records.at(-1)

    // allowWrite + auto approval so write_file executes tool.run directly
    await post('/api/config', { approvalMode: 'auto' })

    step = 0; action = 'read_ledger_file'
    await post('/api/turn', { text: 'read main.elys' })
    const rReadLedger = await lastRet()
    ok('read_file 拦截活跃 .elys 返回 BLOCKED',
      rReadLedger?.status === 'err' && rReadLedger?.code === 'BLOCKED' && String(rReadLedger?.val).includes('read_ledger'),
      JSON.stringify(rReadLedger))

    step = 0; action = 'read_idx_file'
    await post('/api/turn', { text: 'read idx' })
    const rReadIdx = await lastRet()
    ok('read_file 拦截 .elys.idx 返回 BLOCKED',
      rReadIdx?.status === 'err' && rReadIdx?.code === 'BLOCKED',
      JSON.stringify(rReadIdx))

    step = 0; action = 'write_ledger_file'
    await post('/api/turn', { text: 'write other.elys' })
    const rWriteLedger = await lastRet()
    ok('write_file 拦截账本目录 .elys 返回 BLOCKED',
      rWriteLedger?.status === 'err' && rWriteLedger?.code === 'BLOCKED' && fs.readFileSync(path.join(ws, 'other.elys'), 'utf8') === 'elys/1\n',
      JSON.stringify(rWriteLedger))

    step = 0; action = 'read_bin'
    await post('/api/turn', { text: 'read bin' })
    const rBin = await lastRet()
    ok('read_file 拒绝含 NUL 二进制文件',
      rBin?.status === 'err' && /二进制|NUL/.test(String(rBin?.val)),
      JSON.stringify(rBin))

    step = 0; action = 'read_big_1'
    await post('/api/turn', { text: 'read big 1' })
    const rBig1 = await lastRet()
    const big1Parsed = JSON.parse(String(rBig1?.val || '{}'))
    ok('read_file 大文件定长窗口返回 truncated=true 与 totalBytes=25000',
      rBig1?.status === 'ok' && big1Parsed.path === 'big.txt' && big1Parsed.truncated === true && big1Parsed.totalBytes === 25000 && big1Parsed.content.length === 12000,
      JSON.stringify({ status: rBig1?.status, len: big1Parsed.content?.length, truncated: big1Parsed.truncated, totalBytes: big1Parsed.totalBytes }))

    const sysNotesAfterTrunc = (await get('/api/records?cls=note&limit=500')).body.records.filter((r) => r.role === 'system')
    ok('loop 透传 truncated/bytes 使 EVENTS.TRUNCATED 系统附言生效',
      sysNotesAfterTrunc.some((n) => String(n.val).includes('输出被截断了') && String(n.val).includes('25000') && String(n.val).includes('12000')),
      JSON.stringify(sysNotesAfterTrunc.map((n) => n.val)))

    step = 0; action = 'read_big_2'
    await post('/api/turn', { text: 'read big 2' })
    const rBig2 = await lastRet()
    const big2Parsed = JSON.parse(String(rBig2?.val || '{}'))
    ok('read_file 支持 offset/limit 精确窗口读取',
      big2Parsed.content === 'AAAAABBBBBBBBBBBBBBB' && big2Parsed.truncated === true,
      JSON.stringify(big2Parsed))

    step = 0; action = 'write_no_content'
    await post('/api/turn', { text: 'write without content' })
    const rNoContent = await lastRet()
    ok('write_file 缺少 content 拒绝执行且不清空原文件',
      rNoContent?.status === 'err' && fs.readFileSync(path.join(ws, 'keep.txt'), 'utf8') === 'keep-me-intact',
      JSON.stringify(rNoContent))

    await srv.close()
  }

  /* ---------- [2] read_ledger 工具解码、过滤自指与长度上限 ---------- */
  console.log('\n[2] read_ledger 结构化解码、过滤自指 call/ret 与输出上限\n')
  {
    const ledger = path.join(DIR, 'rl.elys')
    const st = ElysStore.create(ledger)
    const seqMsg = st.append({ cls: 'msg', id: 't1', role: 'user' }, { validate: true })
    const seqNote = st.append({ cls: 'note', in: 't1', role: 'user', val: '明文内容\n第二行 "带引号" \\斜杠\\' }, { validate: true })
    const seqLong = st.append({ cls: 'note', in: 't1', role: 'assistant', val: 'Z'.repeat(2500) }, { validate: true })

    let step = 0
    const tools = {}
    const loop = new Loop({
      store: st,
      model: {
        complete: async () => {
          step++
          if (step === 1) return { toolCalls: [{ id: 'rl1', name: 'read_ledger', arguments: { limit: 20 } }] }
          if (step === 2) return { toolCalls: [{ id: 'rl2', name: 'read_ledger', arguments: { seq: seqNote } }] }
          if (step === 3) return { toolCalls: [{ id: 'rl3', name: 'read_ledger', arguments: { cls: 'note', q: '带引号' } }] }
          return { text: 'done' }
        },
      },
      tools,
      artifactDir: path.join(DIR, 'art-rl'),
    })
    ok('installArtifactReader 自动安装 read_ledger', typeof tools.read_ledger?.run === 'function')
    await loop.runTurn('检查账本')

    const rl1Res = tools.read_ledger.run({ limit: 100 })
    ok('read_ledger 跳过自身 call/ret（不出现 read_ledger 自指套娃）',
      rl1Res.items.every((it) => !(it.cls === 'call' && it.tool === 'read_ledger'))
      && rl1Res.items.every((it) => !['rl1', 'rl2', 'rl3'].includes(it.of)),
      JSON.stringify(rl1Res.items))
    ok('read_ledger 单字段截断 <= 1200',
      rl1Res.items.find((it) => it.seq === seqLong)?.val?.length <= 1200,
      String(rl1Res.items.find((it) => it.seq === seqLong)?.val?.length))
    ok('read_ledger 总输出严格 <= 6000 字符', JSON.stringify(rl1Res).length <= 6000)

    const bySeq = tools.read_ledger.run({ seq: seqNote })
    ok('read_ledger(seq) 返回干净解码字段',
      bySeq.seq === seqNote && bySeq.cls === 'note' && bySeq.val === '明文内容\n第二行 "带引号" \\斜杠\\' && !('types' in bySeq),
      JSON.stringify(bySeq))

    const byFilter = tools.read_ledger.run({ cls: 'note', q: '带引号' })
    ok('read_ledger(cls, q) 过滤准确',
      byFilter.count === 1 && byFilter.total === 1 && byFilter.items[0].seq === seqNote,
      JSON.stringify(byFilter))

    // 大量记录测试 6000 字符硬上限
    for (let i = 0; i < 30; i++) {
      st.append({ cls: 'note', in: 't1', role: 'assistant', val: `batch-${i}-` + 'M'.repeat(900) }, { validate: true })
    }
    const capped = tools.read_ledger.run({ limit: 50 })
    ok('read_ledger 超过 6000 字符时自动截断并标 truncated=true',
      capped.truncated === true && JSON.stringify(capped).length <= 6000 && capped.count === capped.items.length && capped.items.length < capped.total,
      JSON.stringify({ count: capped.count, total: capped.total, truncated: capped.truncated, len: JSON.stringify(capped).length }))
    void seqMsg
    st.close()
  }

  /* ---------- [3] 取消闭环：loop / loop-tools / subagent ---------- */
  console.log('\n[3] 取消闭环：execTool、runBatch 串行、loop 与 subagent 信号中止\n')
  {
    const ac = new AbortController()
    const st = ElysStore.create(path.join(DIR, 'abort-batch.elys'))
    const executed = []
    const tooling = createTooling({
      store: st,
      tools: {
        step1: {
          effects: 'write',
          run: async () => {
            executed.push('step1')
            ac.abort()
            return 'ok1'
          },
        },
        step2: {
          effects: 'write',
          run: async () => {
            executed.push('step2')
            return 'ok2'
          },
        },
        hang: {
          effects: 'readonly',
          timeoutMs: 10000,
          run: () => new Promise(() => {}),
        },
      },
      policy: { allowWrite: true, allowDestructive: false, allowUndeclared: false },
      fullAccess: false,
      destructiveMode: 'ask',
      approve: null,
      getBudgetTokens: () => 32000,
      getArtifactDir: () => path.join(DIR, 'art-ab'),
      append: (rec, opt) => st.append(rec, opt),
    })

    const outBatch = await tooling.runBatch([
      { id: 'b1', name: 'step1', arguments: {} },
      { id: 'b2', name: 'step2', arguments: {} },
    ], ac.signal)
    ok('runBatch 串行在 signal.aborted 后不执行残余调用', executed.length === 1 && executed[0] === 'step1' && outBatch.length === 1, JSON.stringify({ executed, outBatch }))

    const acExec = new AbortController()
    setTimeout(() => acExec.abort(), 40)
    const t0 = Date.now()
    const rHang = await tooling.execTool('h1', 'hang', {}, acExec.signal)
    const elapsed = Date.now() - t0
    ok('execTool 在 signal 触发时立刻中止等待', rHang.status === 'interrupted' && rHang.code === 'ABORTED' && elapsed < 1000, JSON.stringify({ rHang, elapsed }))
    st.close()

    // subagent signal 透传中止
    const acSub = new AbortController()
    const slowChildModel = {
      complete: ({ signal }) => new Promise((_, rej) => {
        signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true })
      }),
    }
    setTimeout(() => acSub.abort(), 40)
    const subRes = await runSubagent({
      task: '慢子任务',
      model: slowChildModel,
      tools: {},
      dir: path.join(DIR, 'sub-ab'),
      signal: acSub.signal,
    })
    ok('runSubagent 接收 signal 后同步中止', subRes.ok === false && subRes.stopReason === 'aborted', JSON.stringify(subRes))

    const acParent = new AbortController()
    const subTool = makeSubagentTool({ model: slowChildModel, tools: {}, workspace: DIR })
    setTimeout(() => acParent.abort(), 40)
    const stP = ElysStore.create(path.join(DIR, 'parent-ab.elys'))
    const loopP = new Loop({
      store: stP,
      model: { complete: async () => ({ toolCalls: [{ id: 'sc1', name: SUBAGENT_TOOL, arguments: { task: '子任务' } }] }) },
      tools: { [SUBAGENT_TOOL]: subTool },
      artifactDir: path.join(DIR, 'art-sub-p'),
    })
    const rp = await loopP.runTurn('调子代理并取消', { signal: acParent.signal })
    ok('makeSubagentTool 透传 signal 至子循环同步中止', rp.stopReason === 'aborted', JSON.stringify(rp))
    stP.close()
  }

  /* ---------- [4] 运维 API + readBody 校验 + /api/turn/stream 并发 409 不误杀 ---------- */
  console.log('\n[4] 运维 API、readBody(400/413) 与 /api/turn/stream 并发 409 不误杀\n')
  {
    const wsOps = path.join(DIR, 'ws-ops')
    fs.mkdirSync(wsOps, { recursive: true })
    const opsLedger = path.join(DIR, 'ops.elys')
    const stOps = ElysStore.create(opsLedger)
    stOps.append({ cls: 'msg', id: 't1', role: 'user' }, { validate: true })
    stOps.append({ cls: 'note', in: 't1', role: 'assistant', val: '已记录一条有效记录' }, { validate: true })
    stOps.sync?.()
    stOps.close()
    fs.writeFileSync(opsLedger + '.idx', '1\t7\n', 'utf8')

    let slowMode = false
    const opsAdapter = () => ({
      complete: async () => ({ text: 'ok', toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 4, prompt_cache_miss_tokens: 6 }, latencyMs: 2 }),
      completeStream: async ({ signal, onDelta }) => {
        if (slowMode) {
          onDelta('开始')
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 350)
            signal?.addEventListener('abort', () => {
              clearTimeout(t)
              reject(new Error('aborted'))
            }, { once: true })
          })
          if (signal?.aborted) throw new Error('aborted')
        }
        onDelta('完成')
        return {
          text: '完成',
          toolCalls: [],
          usage: { prompt_tokens: 12, completion_tokens: 6, prompt_cache_hit_tokens: 8, prompt_cache_miss_tokens: 4 },
          latencyMs: 3,
        }
      },
    })

    const srv = createServer({ file: opsLedger, port: 0, workspace: wsOps, adapterFactory: opsAdapter })
    const port = await srv.listen()
    const base = `http://127.0.0.1:${port}`
    const get = async (u) => { const r = await fetch(base + u); return { status: r.status, body: await r.json() } }
    const post = async (u, d) => {
      const r = await fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: d === undefined ? '' : JSON.stringify(d) })
      return { status: r.status, body: await r.json() }
    }

    const h = await get('/api/health')
    ok('GET /api/health 返回健康契约',
      h.status === 200 && h.body.ok === true && typeof h.body.version === 'string' && typeof h.body.uptimeMs === 'number' && h.body.running === false && h.body.ledger === 'ops.elys' && h.body.workspace === path.resolve(wsOps),
      JSON.stringify(h.body))

    const stView = await get('/api/state')
    ok('GET /api/state 包含 meta.version',
      stView.status === 200 && typeof stView.body.meta?.version === 'string' && stView.body.meta.version === h.body.version,
      JSON.stringify(stView.body.meta))

    const diag = await get('/api/diagnostics')
    ok('GET /api/diagnostics 返回完整诊断信息',
      diag.status === 200
      && diag.body.ok === true
      && diag.body.node === process.version
      && diag.body.ledger?.name === 'ops.elys'
      && diag.body.ledger?.records === 2
      && diag.body.validation?.ok === true
      && Boolean(diag.body.sandbox?.supported)
      && typeof diag.body.model?.hasKey === 'boolean'
      && typeof diag.body.memory?.rules === 'number',
      JSON.stringify(diag.body))

    const val = await get('/api/ledger/validate')
    ok('GET /api/ledger/validate 返回健康报告',
      val.status === 200 && val.body.ok === true && Array.isArray(val.body.errors) && val.body.errors.length === 0 && val.body.stats?.count === 2,
      JSON.stringify(val.body))

    const bk = await post('/api/ledger/backup', {})
    ok('POST /api/ledger/backup 成功备份账本与 .idx',
      bk.status === 200
      && bk.body.ok === true
      && bk.body.name.startsWith('ops-')
      && bk.body.name.endsWith('.elys')
      && fs.existsSync(bk.body.backupFile)
      && fs.existsSync(bk.body.backupFile + '.idx')
      && bk.body.bytes > 0,
      JSON.stringify(bk.body))

    // readBody 非法 JSON -> 400；空请求体 -> {}；超大请求体 -> 413
    const badJsonRes = await fetch(base + '/api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    })
    ok('readBody 非法 JSON 返回 HTTP 400', badJsonRes.status === 400, String(badJsonRes.status))

    const emptyBodyRes = await post('/api/turn/abort', undefined)
    ok('readBody 空请求体仍正常处理', emptyBodyRes.status === 200 && emptyBodyRes.body.ok === false, JSON.stringify(emptyBodyRes))

    const bigPayload = JSON.stringify({ text: 'X'.repeat(2 * 1024 * 1024 + 100) })
    const bigRes = await new Promise((resolve) => {
      const req = http.request(base + '/api/turn', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(bigPayload) },
      }, (res) => {
        res.resume()
        res.on('end', () => resolve({ status: res.statusCode }))
      })
      req.on('error', (err) => resolve({ error: err.message }))
      req.end(bigPayload)
    })
    ok('readBody 超过 2MB 返回 HTTP 413', bigRes.status === 413, JSON.stringify(bigRes))

    // /api/config/test 缺 key 返回明确中文提示 + ms
    const cfgTestEmpty = await post('/api/config/test', { apiKey: '' })
    ok('/api/config/test 缺 Key 返回 400 中文提示与 ms',
      cfgTestEmpty.status === 400 && cfgTestEmpty.body.ok === false && typeof cfgTestEmpty.body.ms === 'number' && /Key/.test(cfgTestEmpty.body.error),
      JSON.stringify(cfgTestEmpty.body))

    // 并发 /api/turn/stream：第 2 个请求返回 409，且不误杀第 1 个已运行的流
    slowMode = true
    const req1Promise = fetch(base + '/api/turn/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '第一路流' }),
    }).then(async (r) => ({ status: r.status, text: await r.text() }))

    await sleep(60)
    const req2 = await fetch(base + '/api/turn/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '第二路并发流' }),
    })
    const req2Body = await req2.json()
    ok('并发 /api/turn/stream 返回 409 BUSY',
      req2.status === 409 && req2Body.ok === false && req2Body.code === 'BUSY',
      JSON.stringify({ status: req2.status, req2Body }))

    const req1Res = await req1Promise
    ok('并发 409 请求不误杀已在运行的流且 done 含统计字段',
      req1Res.status === 200
      && /event: done/.test(req1Res.text)
      && /"stop":"completed"/.test(req1Res.text)
      && /"elapsedMs":/.test(req1Res.text)
      && /"cacheHit":8/.test(req1Res.text)
      && /"cacheMiss":4/.test(req1Res.text)
      && /"promptTokens":12/.test(req1Res.text)
      && /"completionTokens":6/.test(req1Res.text),
      req1Res.text)

    // 客户端主动断开当前流会触发当前回合 abort，且下一回合仍可恢复运行
    const acStream = new AbortController()
    const abortedStreamPromise = fetch(base + '/api/turn/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '会被客户端断开的流' }),
      signal: acStream.signal,
    }).catch(() => null)
    await sleep(60)
    acStream.abort()
    await abortedStreamPromise
    await sleep(60)
    slowMode = false
    const afterAbort = await post('/api/turn', { text: '断开后新回合' })
    ok('当前流客户端断开取消本轮后，服务恢复可接新回合',
      afterAbort.status === 200 && afterAbort.body.ok === true,
      JSON.stringify(afterAbort))

    // 验证 /api/export?format=elys 正常导出
    const exp = await fetch(base + '/api/export?format=elys')
    ok('/api/export?format=elys 正常返回 200', exp.status === 200 && (await exp.text()).startsWith('elys/1'))

    await srv.close()
  }
} finally {
  fs.rmSync(DIR, { recursive: true, force: true })
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
