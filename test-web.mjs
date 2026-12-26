// test-web.mjs —— P4：web 网关（所有新老路由 + SSE + abort + 管理接口）
// 全程本地：adapterFactory 注入假模型，不调真实 API。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { ElysStore } from './store.mjs'
import { createServer, buildTurns, maskKey } from './web.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-web-'))
const FILE = path.join(DIR, 'main.elys')
ElysStore.create(FILE).close()

let streamMode = 'fast'
const streaming = () => ({
  complete: async () => ({ text: '假回答', toolCalls: [], usage: {}, latencyMs: 1 }),
  completeStream: async ({ signal, onDelta }) => {
    if (streamMode === 'slow') {
      onDelta('第一段')
      await new Promise((_, rej) => {
        signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e) })
      })
    }
    onDelta('你'); onDelta('好')
    return { text: '你好', toolCalls: [], usage: {}, latencyMs: 1 }
  },
})

const { server, listen } = createServer({ file: FILE, port: 0, adapterFactory: streaming })
const port = await listen()
const base = `http://127.0.0.1:${port}`

const jget = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() } }
const jpost = async (p, data) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data || {}) })
  return { status: r.status, body: await r.json() }
}

console.log('\n[1] 只读路由\n')
{
  const s = await jget('/api/state')
  ok('/api/state 200', s.status === 200 && s.body.summary)
  ok('/api/turns 200', (await jget('/api/turns')).status === 200)
  ok('/api/records 200', (await jget('/api/records')).status === 200)
  ok('/api/recall 200', (await jget('/api/recall?q=x')).status === 200)
}

console.log('\n[2] /api/turn 与串答修复\n')
{
  const r1 = await jpost('/api/turn', { text: '第一问' })
  ok('回合成功', r1.status === 200 && r1.body.ok === true, JSON.stringify(r1.body).slice(0, 80))
  ok('answer 只含本回合', r1.body.answer === '你好', JSON.stringify(r1.body.answer))
  const r2 = await jpost('/api/turn', { text: '第二问' })
  ok('第二次 answer 也只含本回合', r2.body.answer === '你好', JSON.stringify(r2.body.answer))
  ok('turns 里有两轮', (await jget('/api/turns')).body.turns.length >= 2)
  ok('空 text 返回 400', (await jpost('/api/turn', { text: '' })).status === 400)
}

console.log('\n[3] SSE 流式\n')
{
  streamMode = 'fast'
  const r = await fetch(base + '/api/turn/stream', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '流式问' }) })
  const text = await r.text()
  ok('content-type 是 text/event-stream', (r.headers.get('content-type') || '').includes('text/event-stream'))
  ok('有 delta 事件', /event: delta/.test(text), text.slice(0, 120))
  ok('有 done 事件', /event: done/.test(text))
  ok('done 里有答案', /"answer":"你好"/.test(text))
}

console.log('\n[4] abort\n')
{
  ok('没在跑时 abort 返回 false', (await jpost('/api/turn/abort')).body.ok === false)

  streamMode = 'slow'
  const ctrl = new AbortController()
  const p = fetch(base + '/api/turn/stream', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '慢问' }), signal: ctrl.signal })
  await new Promise((r) => setTimeout(r, 300))
  const a = await jpost('/api/turn/abort')
  ok('跑着时 abort 返回 true', a.body.ok === true, JSON.stringify(a.body))
  try { await p } catch { /* 客户端已取消 */ }
  await new Promise((r) => setTimeout(r, 200))
  streamMode = 'fast'
}

console.log('\n[5] 管理接口\n')
{
  const l = await jget('/api/ledgers')
  ok('/api/ledgers 列出当前账本', l.body.ledgers.some((x) => x.name === 'main.elys'), JSON.stringify(l.body.ledgers))
  ok('新建账本', (await jpost('/api/ledgers', { name: 'second.elys' })).status === 200)
  ok('非法名字 400', (await jpost('/api/ledgers', { name: '../evil.elys' })).status === 400)

  const rule = await jpost('/api/rules', { val: '先给结论', priority: 9 })
  ok('加规则成功', rule.status === 200 && rule.body.seq > 0, JSON.stringify(rule.body))
  ok('规则出现在 state', (await jget('/api/state')).body.rules.some((x) => x.val === '先给结论'))

  const prof = await jpost('/api/profile', { val: '偏好中文', level: 2 })
  ok('加画像成功', prof.status === 200)
  ok('画像出现在 state', (await jget('/api/state')).body.profile.some((x) => x.val === '偏好中文'))

  const f = await jpost('/api/branches/fork', { name: 'exp1' })
  ok('开分支成功', f.status === 200 && f.body.name === 'exp1', JSON.stringify(f.body))
  ok('branches 能看到', (await jget('/api/branches')).body.branches.some((b) => b.name === 'exp1'))

  const c = await jpost('/api/consolidate', {})
  ok('consolidate 不崩（200 或 400）', c.status === 200 || c.status === 400, `${c.status} ${JSON.stringify(c.body).slice(0, 60)}`)
}

console.log('\n[6] 无凭据时 consolidate 返回 400 而不是崩\n')
{
  const { server: s2, listen: l2 } = createServer({ file: FILE, port: 0, adapterFactory: () => { throw new Error('no key') } })
  const p2 = await l2()
  const r = await fetch(`http://127.0.0.1:${p2}/api/consolidate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  ok('缺 key → 400 JSON', r.status === 400)
  const j = await r.json()
  ok('错误信息可读', /缺少/.test(j.error), JSON.stringify(j))
  s2.close()
}

console.log('\n[7] buildTurns 辅助\n')
{
  const recs = [
    { cls: 'msg', id: 't1', role: 'user', seq: 1 },
    { cls: 'note', in: 't1', role: 'user', val: '问', seq: 2 },
    { cls: 'note', in: 't1', role: 'assistant', val: '答', seq: 3 },
  ]
  const t = buildTurns(recs)
  ok('组装出 1 轮', t.length === 1 && t[0].assistant === '答')
  ok('buildTurns 补充 branch 与 lastSeq', t[0].branch === 'main' && t[0].lastSeq === 3, JSON.stringify(t[0]))
}

console.log('\n[8] /api/state 新字段与 /api/records?cls= 过滤\n')
{
  const s = await jget('/api/state')
  ok('state 含 currentLedger 与 currentBranch', s.body.currentLedger === 'main.elys' && s.body.currentBranch === 'main')
  ok('state 含 pendingConsolidation 与 running', typeof s.body.pendingConsolidation === 'number' && s.body.running === false)
  ok('state 含 model/baseUrl/hasKey', Boolean(s.body.model) && Boolean(s.body.baseUrl) && typeof s.body.hasKey === 'boolean')

  const recRule = await jget('/api/records?cls=rule')
  ok('records?cls=rule 过滤生效', recRule.status === 200 && recRule.body.total >= 1 && recRule.body.records.every((r) => r.cls === 'rule'))
}

console.log('\n[9] 规则同 id supersedes 覆盖\n')
{
  const r1 = await jpost('/api/rules', { id: 'r-tone', val: '先给结论再展开', scope: 'global', priority: 5 })
  ok('首条固定 id 规则写入', r1.status === 200 && r1.body.id === 'r-tone', JSON.stringify(r1.body))
  const r2 = await jpost('/api/rules', { id: 'r-tone', val: '三句话内给结论', scope: 'task', priority: 8 })
  ok('同 id 规则覆盖返回新 id', r2.status === 200 && r2.body.id !== 'r-tone', JSON.stringify(r2.body))
  const st = await jget('/api/state')
  ok('state 只保留覆盖后的规则', st.body.rules.some((x) => x.val === '三句话内给结论') && !st.body.rules.some((x) => x.val === '先给结论再展开'))
  ok('规则 priority 非整数返回 400', (await jpost('/api/rules', { val: 'bad', priority: 1.5 })).status === 400)
}

console.log('\n[10] 画像 level 0 升 2 / 降 0 覆盖\n')
{
  const p0 = await jpost('/api/profile', { id: 'p-food', val: '不吃香菜', level: 0, topic: 'diet' })
  ok('level 0 画像写入', p0.status === 200 && p0.body.id === 'p-food')
  const p1 = await jpost('/api/profile', { id: 'p-food', val: '不吃香菜和葱', level: 1, topic: 'diet' })
  ok('同 id 覆盖 level 0 成功', p1.status === 200 && p1.body.id !== 'p-food', JSON.stringify(p1.body))
  const st1 = await jget('/api/state')
  ok('旧 level 0 画像已被顶掉', st1.body.profile.some((x) => x.val === '不吃香菜和葱') && !st1.body.profile.some((x) => x.val === '不吃香菜'))
  ok('非法 level 返回 400', (await jpost('/api/profile', { val: 'x', level: 3 })).status === 400)

  const ps = await jpost('/api/profile', { id: 'p-sleep', val: '早睡', level: 0, topic: 'habit' })
  ok('再写一条 level 0 画像', ps.status === 200 && ps.body.id === 'p-sleep')
  const up = await jpost('/api/profile/level', { id: 'p-sleep', level: 2 })
  ok('level 0 升 2 成功', up.status === 200 && up.body.level === 2 && up.body.id !== 'p-sleep', JSON.stringify(up.body))
  const st2 = await jget('/api/state')
  const upItem = st2.body.profile.find((x) => x.id === up.body.id)
  ok('升 2 后保持 val 与 topic', upItem && upItem.level === 2 && upItem.val === '早睡' && upItem.topic === 'habit')

  const down = await jpost('/api/profile/level', { id: up.body.id, level: 0 })
  ok('level 2 降 0 成功', down.status === 200 && down.body.level === 0)
  const st3 = await jget('/api/state')
  ok('降 0 后状态为 0 且旧记录被覆盖', st3.body.profile.some((x) => x.id === down.body.id && x.level === 0) && !st3.body.profile.some((x) => x.id === up.body.id))
  ok('profile/level 不存在 id 返回 404', (await jpost('/api/profile/level', { id: 'no-such-id', level: 1 })).status === 404)
  ok('profile/level 非法 level 返回 400', (await jpost('/api/profile/level', { id: down.body.id, level: 9 })).status === 400)
}

console.log('\n[11] 切换账本（含 404 / 400 / 运行中 409）\n')
{
  const sw = await jpost('/api/ledgers/switch', { name: 'second.elys' })
  ok('切换到 second.elys 成功', sw.status === 200 && sw.body.current === 'second.elys' && sw.body.branch === 'main', JSON.stringify(sw.body))
  const s = await jget('/api/state')
  ok('切换后 state 为 second.elys', s.body.currentLedger === 'second.elys' && s.body.summary.turns === 0)
  ok('切换不存在账本返回 404', (await jpost('/api/ledgers/switch', { name: 'nope.elys' })).status === 404)
  ok('切换非法账本名返回 400', (await jpost('/api/ledgers/switch', { name: '../nope.elys' })).status === 400)

  streamMode = 'slow'
  const ctrl = new AbortController()
  const runningReq = fetch(base + '/api/turn/stream', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '占位慢跑' }), signal: ctrl.signal })
  await new Promise((r) => setTimeout(r, 250))
  ok('运行中切换账本返回 409', (await jpost('/api/ledgers/switch', { name: 'main.elys' })).status === 409)
  ok('运行中切换分支返回 409', (await jpost('/api/branches/switch', { name: 'main' })).status === 409)
  await jpost('/api/turn/abort')
  try { await runningReq } catch { /* 已取消 */ }
  await new Promise((r) => setTimeout(r, 150))
  streamMode = 'fast'
}

console.log('\n[12] 分支切换与分支内回合隔离\n')
{
  const m1 = await jpost('/api/turn', { text: '主干提问' })
  ok('second.elys main 回合成功', m1.status === 200 && m1.body.branch === 'main')

  const fk = await jpost('/api/branches/fork', { name: 'feat', switchTo: true })
  ok('fork 并 switchTo 成功', fk.status === 200 && fk.body.current === 'feat', JSON.stringify(fk.body))

  const b1 = await jpost('/api/turn', { text: '分支提问' })
  ok('分支内自动按 activeBranch 跑回合', b1.status === 200 && b1.body.branch === 'feat')

  const sr = await fetch(base + '/api/turn/stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '分支流式', branch: 'feat' }),
  })
  const stxt = await sr.text()
  ok('流式 done 含 tokens 与 branch', /"branch":"feat"/.test(stxt) && /"tokens":/.test(stxt), stxt.slice(-160))

  const featTurns = await jget('/api/turns')
  ok('feat 分支可见 4 轮且含 lastSeq', featTurns.body.branch === 'feat' && featTurns.body.turns.length === 4 && featTurns.body.turns[0].lastSeq >= featTurns.body.turns[0].seq, `len=${featTurns.body.turns.length}`)
  const mainTurns = await jget('/api/turns?branch=main')
  ok('main 分支隔离（只见主干 2 轮，不含 feat 回合）', mainTurns.body.branch === 'main' && mainTurns.body.turns.length === 2 && mainTurns.body.turns.every((t) => t.branch === 'main'), JSON.stringify(mainTurns.body.turns))

  ok('未知 branch 查询 turns 返回 400', (await jget('/api/turns?branch=unknown-br')).status === 400)
  ok('未知 branch 跑 turn 返回 400', (await jpost('/api/turn', { text: 'x', branch: 'unknown-br' })).status === 400)
  ok('未知 branch 跑 stream 返回 400', (await jpost('/api/turn/stream', { text: 'x', branch: 'unknown-br' })).status === 400)

  const brList = await jget('/api/branches')
  const featInfo = brList.body.branches.find((b) => b.name === 'feat')
  ok('branches 含 mainCount 与 ownCount', brList.body.current === 'feat' && brList.body.mainCount > 0 && featInfo && featInfo.ownCount > 0, JSON.stringify(brList.body))
  ok('切换未知分支返回 404', (await jpost('/api/branches/switch', { name: 'unknown-br' })).status === 404)
  ok('切换回 main 成功', (await jpost('/api/branches/switch', { name: 'main' })).body.current === 'main')
}

console.log('\n[13] consolidate skipped / semantic / expand / artifact\n')
{
  await jpost('/api/ledgers', { name: 'third.elys' })
  await jpost('/api/ledgers/switch', { name: 'third.elys' })

  const sk = await jpost('/api/consolidate', {})
  ok('待巩固不足时诚实返回 skipped', sk.status === 200 && sk.body.ok === true && sk.body.skipped === true && sk.body.pending === 0, JSON.stringify(sk.body))

  const thirdFile = path.join(DIR, 'third.elys')
  const st = ElysStore.open(thirdFile)
  const sMsg = st.append({ cls: 'msg', id: 't1', role: 'user' }, { validate: true })
  const sNote = st.append({ cls: 'note', in: 't1', role: 'user', val: '记住 Alice 用 React' }, { validate: true })
  const sEntA = st.append({ cls: 'ent', id: 'e1', kind: 'person', name: 'Alice' }, { validate: true })
  const sEntB = st.append({ cls: 'ent', id: 'e2', kind: 'tool', name: 'React' }, { validate: true })
  const sRel = st.append({ cls: 'rel', id: 'rel-1', from: 'e1', to: 'e2', kind: 'uses', weight: 0.9 }, { validate: true })
  const sSem1 = st.append({ cls: 'note', id: 'sem-1', role: 'assistant', val: '旧结论', 'from.1': sMsg, 'about.1': 'e1' }, { validate: true })
  const sSem2 = st.append({ cls: 'note', id: 'sem-2', role: 'assistant', val: 'Alice 使用 React', 'from.1': sNote, 'about.1': 'e1', 'about.2': 'e2' }, { validate: true })
  fs.mkdirSync(path.join(DIR, 'artifacts'), { recursive: true })
  fs.writeFileSync(path.join(DIR, 'artifacts', 'a1.txt'), '0123456789abcdef', 'utf8')
  st.append({ cls: 'art', id: 'a1', mime: 'text/plain', bytes: 16, path: 'artifacts/a1.txt' }, { validate: true })
  st.append({ cls: 'art', id: 'a-bad', mime: 'text/plain', bytes: 5, path: '../outside.txt' }, { validate: true })
  st.sync?.(); st.close()
  void sEntA; void sEntB; void sRel; void sSem1

  const sem = await jget('/api/semantic')
  ok('/api/semantic 返回倒序 semantics/entities/relations',
    sem.status === 200
    && sem.body.semantics.length === 2
    && sem.body.semantics[0].id === 'sem-2'
    && sem.body.semantics[0].from.includes(sNote)
    && sem.body.semantics[0].about.includes('e2')
    && sem.body.entities.length === 2
    && sem.body.relations.length === 1,
    JSON.stringify(sem.body))

  ok('/api/expand seq=0 返回 400', (await jget('/api/expand?seq=0')).status === 400)
  ok('/api/expand 不存在返回 404', (await jget('/api/expand?seq=9999')).status === 404)
  const exp = await jget(`/api/expand?seq=${sSem2}`)
  ok('/api/expand 成功返回 record 与 sources',
    exp.status === 200
    && exp.body.ok === true
    && exp.body.record.id === 'sem-2'
    && exp.body.sources.length === 1
    && exp.body.sources[0].seq === sNote
    && exp.body.sources[0].val === '记住 Alice 用 React',
    JSON.stringify(exp.body))

  const art = await jget('/api/artifact?id=a1&offset=4&limit=6')
  ok('/api/artifact 切片读取成功',
    art.status === 200
    && art.body.ok === true
    && art.body.content === '456789'
    && art.body.total === 16
    && art.body.returned === 6,
    JSON.stringify(art.body))
  ok('/api/artifact 不存在返回 404', (await jget('/api/artifact?id=nope')).status === 404)
  ok('/api/artifact 越界路径返回 403', (await jget('/api/artifact?id=a-bad')).status === 403)
}

console.log('\n[14] 静态路径越界防护\n')
{
  const r = await fetch(base + '/..%2fweb.mjs')
  ok('越界静态路径返回 403', r.status === 403, `status=${r.status}`)
}

server.close()

console.log('\n[15] /api/config 配置读写、脱敏与 /api/config/test\n')
{
  ok('maskKey 脱敏格式正确', maskKey('sk-1234567890abcd') === 'sk-****abcd' && maskKey('') === '' && maskKey('abc') === '****')

  const ws1 = path.join(DIR, 'ws1')
  fs.mkdirSync(ws1, { recursive: true })
  const cfgFile = path.join(DIR, 'cfg', 'elys.config.json')
  const ledgerCfg = path.join(DIR, 'cfg-main.elys')
  ElysStore.create(ledgerCfg).close()

  const sCfg = createServer({ file: ledgerCfg, port: 0, workspace: ws1, configPath: cfgFile, adapterFactory: streaming })
  const pCfg = await sCfg.listen()
  const baseCfg = `http://127.0.0.1:${pCfg}`
  const cget = async (u) => { const r = await fetch(baseCfg + u); return { status: r.status, body: await r.json() } }
  const cpost = async (u, d) => {
    const r = await fetch(baseCfg + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(d || {}) })
    return { status: r.status, body: await r.json() }
  }

  const g0 = await cget('/api/config')
  ok('GET /api/config 初始字段完整且无明文 apiKey',
    g0.status === 200
    && g0.body.persisted === true
    && g0.body.approvalMode === 'ask_exec'
    && g0.body.workspace === path.resolve(ws1)
    && !('apiKey' in g0.body),
    JSON.stringify(g0.body))

  // 本地 mock OpenAI /models 服务用于测试 /api/config/test
  const mockApi = http.createServer((req, res) => {
    if (req.url === '/models' && req.headers.authorization === 'Bearer sk-mockkey9999') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'mock-chat-v1' }, { id: 'mock-reasoner' }] }))
    }
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'bad key' } }))
  })
  await new Promise((r) => mockApi.listen(0, '127.0.0.1', r))
  const mockUrl = `http://127.0.0.1:${mockApi.address().port}`

  const p1 = await cpost('/api/config', {
    baseUrl: mockUrl,
    model: 'mock-chat-v1',
    apiKey: 'sk-mockkey9999',
    approvalMode: 'ask_destructive',
  })
  ok('POST /api/config 更新成功且脱敏返回',
    p1.status === 200
    && p1.body.ok === true
    && p1.body.hasKey === true
    && p1.body.keyMask === 'sk-****9999'
    && p1.body.keySource === 'config'
    && p1.body.approvalMode === 'ask_destructive'
    && !('apiKey' in p1.body),
    JSON.stringify(p1.body))
  ok('configPath 已持久化落盘', fs.existsSync(cfgFile) && JSON.parse(fs.readFileSync(cfgFile, 'utf8')).model === 'mock-chat-v1')

  const pKeep = await cpost('/api/config', { apiKey: '' })
  ok('POST /api/config 空 apiKey 不覆盖原值', pKeep.status === 200 && pKeep.body.keyMask === 'sk-****9999')
  ok('POST /api/config 非法 approvalMode 返回 400', (await cpost('/api/config', { approvalMode: 'invalid' })).status === 400)

  const tOk = await cpost('/api/config/test', {})
  ok('POST /api/config/test 成功列出模型', tOk.status === 200 && tOk.body.ok === true && tOk.body.models.includes('mock-chat-v1'), JSON.stringify(tOk.body))
  const tBad = await cpost('/api/config/test', { baseUrl: 'http://127.0.0.1:1', apiKey: 'sk-bad1234' })
  ok('POST /api/config/test 不可达返回 400', tBad.status === 400 && tBad.body.ok === false, JSON.stringify(tBad.body))

  const pClr = await cpost('/api/config', { clearApiKey: true })
  ok('POST /api/config clearApiKey 清空已保存 key', pClr.status === 200 && pClr.body.keySource !== 'config', JSON.stringify(pClr.body))

  await sCfg.close()
  mockApi.close()

  // 重建实例应从 configPath 恢复保存配置
  const sReload = createServer({ file: ledgerCfg, port: 0, configPath: cfgFile, adapterFactory: streaming })
  const pReload = await sReload.listen()
  const rCfg = await (await fetch(`http://127.0.0.1:${pReload}/api/config`)).json()
  ok('重启实例从 configPath 恢复 model/approvalMode/workspace',
    rCfg.model === 'mock-chat-v1' && rCfg.approvalMode === 'ask_destructive' && rCfg.workspace === path.resolve(ws1),
    JSON.stringify(rCfg))
  await sReload.close()
}

console.log('\n[16] /api/workspace 切换与最近列表\n')
{
  const wsA = path.join(DIR, 'wsA')
  const wsB = path.join(DIR, 'wsB')
  const notDir = path.join(DIR, 'a-file.txt')
  fs.mkdirSync(wsA, { recursive: true })
  fs.mkdirSync(wsB, { recursive: true })
  fs.writeFileSync(notDir, 'hi', 'utf8')

  const cfgFile = path.join(DIR, 'ws-cfg.json')
  const sWs = createServer({ file: FILE, port: 0, workspace: wsA, configPath: cfgFile, adapterFactory: streaming })
  const pWs = await sWs.listen()
  const baseWs = `http://127.0.0.1:${pWs}`
  const wget = async (u) => { const r = await fetch(baseWs + u); return { status: r.status, body: await r.json() } }
  const wpost = async (u, d) => {
    const r = await fetch(baseWs + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(d || {}) })
    return { status: r.status, body: await r.json() }
  }

  const g = await wget('/api/workspace')
  ok('GET /api/workspace 返回 workspace 与 ledgerDir', g.status === 200 && g.body.workspace === path.resolve(wsA) && g.body.ledgerDir === path.resolve(DIR))
  ok('POST /api/workspace 空路径 400', (await wpost('/api/workspace', { path: '' })).status === 400)
  ok('POST /api/workspace 不存在目录 400', (await wpost('/api/workspace', { path: path.join(DIR, 'nope-dir') })).status === 400)
  ok('POST /api/workspace 非目录文件 400', (await wpost('/api/workspace', { path: notDir })).status === 400)

  const sw = await wpost('/api/workspace', { path: wsB })
  ok('POST /api/workspace 切换成功并记入 recentWorkspaces',
    sw.status === 200 && sw.body.ok === true && sw.body.workspace === path.resolve(wsB) && sw.body.recentWorkspaces[0] === path.resolve(wsB),
    JSON.stringify(sw.body))
  await wpost('/api/workspace', { path: wsA })
  const swAgain = await wpost('/api/workspace', { path: wsB })
  ok('recentWorkspaces 去重且最新在前',
    swAgain.body.recentWorkspaces.filter((x) => x === path.resolve(wsB)).length === 1 && swAgain.body.recentWorkspaces[0] === path.resolve(wsB))

  const st = await wget('/api/state')
  ok('/api/state 反映最新 workspace 与 approvalMode', st.body.workspace === path.resolve(wsB) && st.body.approvalMode === 'ask_exec' && st.body.pendingApprovals === 0)

  await sWs.close()
}

console.log('\n[17] /api/fs/tree 与 /api/fs/file\n')
{
  const wsFs = path.join(DIR, 'ws-fs')
  fs.mkdirSync(path.join(wsFs, '.git'), { recursive: true })
  fs.mkdirSync(path.join(wsFs, 'node_modules', 'pkg'), { recursive: true })
  fs.mkdirSync(path.join(wsFs, 'alpha'), { recursive: true })
  fs.writeFileSync(path.join(wsFs, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  fs.writeFileSync(path.join(wsFs, 'node_modules', 'pkg', 'index.js'), 'x', 'utf8')
  fs.writeFileSync(path.join(wsFs, 'alpha', 'nested.txt'), 'hello nested', 'utf8')
  fs.writeFileSync(path.join(wsFs, 'readme.txt'), 'top file', 'utf8')
  fs.writeFileSync(path.join(wsFs, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42, 0x43]))
  fs.writeFileSync(path.join(wsFs, 'huge.txt'), 'a'.repeat(65000), 'utf8')

  const sFs = createServer({ file: FILE, port: 0, workspace: wsFs, adapterFactory: streaming })
  const pFs = await sFs.listen()
  const baseFs = `http://127.0.0.1:${pFs}`
  const fget = async (u) => { const r = await fetch(baseFs + u); return { status: r.status, body: await r.json() } }

  const tree = await fget('/api/fs/tree?depth=2')
  ok('/api/fs/tree 200 且跳过 .git/node_modules',
    tree.status === 200
    && tree.body.ok === true
    && !tree.body.items.some((x) => x.name === '.git' || x.name === 'node_modules'),
    JSON.stringify(tree.body.items))
  ok('/api/fs/tree 目录在前且使用 POSIX 斜杠',
    tree.body.items[0].type === 'dir'
    && tree.body.items[0].name === 'alpha'
    && tree.body.items[0].children[0].rel === 'alpha/nested.txt',
    JSON.stringify(tree.body.items[0]))
  ok('/api/fs/tree 越界返回 403', (await fget('/api/fs/tree?dir=..')).status === 403)

  const fTxt = await fget('/api/fs/file?path=alpha/nested.txt')
  ok('/api/fs/file 文本读取成功', fTxt.status === 200 && fTxt.body.binary === false && fTxt.body.truncated === false && fTxt.body.content === 'hello nested')
  const fBin = await fget('/api/fs/file?path=bin.dat')
  ok('/api/fs/file 二进制检测正确', fBin.status === 200 && fBin.body.binary === true && fBin.body.bytes === 4 && !('content' in fBin.body))
  const fBig = await fget('/api/fs/file?path=huge.txt')
  ok('/api/fs/file 超长文本截断至 64000', fBig.status === 200 && fBig.body.truncated === true && fBig.body.content.length === 64000)
  ok('/api/fs/file 越界返回 403', (await fget('/api/fs/file?path=../outside.txt')).status === 403)
  ok('/api/fs/file 不存在返回 404', (await fget('/api/fs/file?path=nope.txt')).status === 404)
  ok('/api/fs/file 读取目录返回 400', (await fget('/api/fs/file?path=alpha')).status === 400)

  await sFs.close()
}

console.log('\n[18] /api/git/status 与 /api/git/diff\n')
{
  const wsNonGit = path.join(DIR, 'ws-nongit')
  fs.mkdirSync(wsNonGit, { recursive: true })
  const sNg = createServer({ file: FILE, port: 0, workspace: wsNonGit, adapterFactory: streaming })
  const pNg = await sNg.listen()
  const ngStatus = await (await fetch(`http://127.0.0.1:${pNg}/api/git/status`)).json()
  ok('非 git 目录 status 优雅返回 isGit: false', ngStatus.isGit === false && Array.isArray(ngStatus.files) && ngStatus.files.length === 0)
  const ngDiff = await (await fetch(`http://127.0.0.1:${pNg}/api/git/diff`)).json()
  ok('非 git 目录 diff 优雅返回 isGit: false', ngDiff.isGit === false && ngDiff.diff === '')
  const ngEvil = await fetch(`http://127.0.0.1:${pNg}/api/git/diff?file=../evil.txt`)
  ok('/api/git/diff 越界返回 403', ngEvil.status === 403)
  await sNg.close()

  let hasGit = false
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); hasGit = true } catch { /* ignore */ }
  if (hasGit) {
    const wsGit = path.join(DIR, 'ws-git')
    fs.mkdirSync(wsGit, { recursive: true })
    execFileSync('git', ['init'], { cwd: wsGit, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: wsGit, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: wsGit, stdio: 'ignore' })
    fs.writeFileSync(path.join(wsGit, 'a.txt'), 'line1\n', 'utf8')
    execFileSync('git', ['add', 'a.txt'], { cwd: wsGit, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: wsGit, stdio: 'ignore' })
    fs.writeFileSync(path.join(wsGit, 'a.txt'), 'line1\nline2\n', 'utf8')
    fs.writeFileSync(path.join(wsGit, 'new.txt'), 'brand new\n', 'utf8')

    const sGit = createServer({ file: FILE, port: 0, workspace: wsGit, adapterFactory: streaming })
    const pGit = await sGit.listen()
    const gs = await (await fetch(`http://127.0.0.1:${pGit}/api/git/status`)).json()
    ok('git 仓库 status 返回 isGit: true 与变更文件',
      gs.isGit === true && gs.files.some((f) => f.path === 'a.txt' && f.added >= 1) && gs.files.some((f) => f.path === 'new.txt' && f.untracked === true),
      JSON.stringify(gs))
    const gdMod = await (await fetch(`http://127.0.0.1:${pGit}/api/git/diff?file=a.txt`)).json()
    ok('git diff 已跟踪文件含 +line2', gdMod.isGit === true && gdMod.diff.includes('+line2'), gdMod.diff)
    const gdNew = await (await fetch(`http://127.0.0.1:${pGit}/api/git/diff?file=new.txt`)).json()
    ok('git diff 未跟踪文件生成 + 预览', gdNew.isGit === true && gdNew.diff.includes('+brand new'), gdNew.diff)
    await sGit.close()
  }
}

console.log('\n[19] 流式 approval_request 与 POST /api/approval 允许/拒绝闭环\n')
{
  const wsAppr = path.join(DIR, 'ws-appr')
  fs.mkdirSync(wsAppr, { recursive: true })
  const apprLedger = path.join(DIR, 'appr.elys')
  ElysStore.create(apprLedger).close()

  let callStep = 0
  let targetName = 'approved.txt'
  const toolAdapter = () => ({
    complete: async () => ({ text: 'done', toolCalls: [], usage: {}, latencyMs: 1 }),
    completeStream: async ({ onDelta }) => {
      callStep++
      if (callStep === 1) {
        return {
          text: null,
          toolCalls: [{ id: 'tc-w1', name: 'write_file', arguments: { name: targetName, content: 'hello-approved' } }],
          usage: {},
          latencyMs: 1,
        }
      }
      onDelta('完成')
      return { text: '完成', toolCalls: [], usage: {}, latencyMs: 1 }
    },
  })

  const sAp = createServer({ file: apprLedger, port: 0, workspace: wsAppr, adapterFactory: toolAdapter })
  const pAp = await sAp.listen()
  const baseAp = `http://127.0.0.1:${pAp}`

  const runStreamWithApproval = async (approvedDecision) => {
    const res = await fetch(baseAp + '/api/turn/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '写文件测试' }),
    })
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let full = ''
    let apprEvent = null
    let apprResp = null

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      const chunk = dec.decode(value, { stream: true })
      buf += chunk
      full += chunk
      let sep
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, sep)
        buf = buf.slice(sep + 2)
        const evMatch = block.match(/^event:\s*(.+)$/m)
        const dataMatch = block.match(/^data:\s*(.+)$/m)
        if (evMatch && dataMatch && evMatch[1].trim() === 'approval_request') {
          apprEvent = JSON.parse(dataMatch[1])
          const r = await fetch(baseAp + '/api/approval', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: apprEvent.id, approved: approvedDecision }),
          })
          apprResp = { status: r.status, body: await r.json() }
        }
      }
    }
    return { full, apprEvent, apprResp }
  }

  // 允许闭环
  callStep = 0
  targetName = 'approved.txt'
  const allowRes = await runStreamWithApproval(true)
  ok('SSE 收到 approval_request 事件', Boolean(allowRes.apprEvent && allowRes.apprEvent.tool === 'write_file' && allowRes.apprEvent.id.startsWith('appr-')))
  ok('POST /api/approval 允许返回 200', allowRes.apprResp?.status === 200 && allowRes.apprResp?.body?.approved === true)
  ok('允许后工具执行成功并写入文件',
    /"status":"ok"/.test(allowRes.full)
    && fs.existsSync(path.join(wsAppr, 'approved.txt'))
    && fs.readFileSync(path.join(wsAppr, 'approved.txt'), 'utf8') === 'hello-approved')

  // 拒绝闭环
  callStep = 0
  targetName = 'denied.txt'
  const denyRes = await runStreamWithApproval(false)
  ok('POST /api/approval 拒绝返回 200 且 approved=false', denyRes.apprResp?.status === 200 && denyRes.apprResp?.body?.approved === false)
  ok('拒绝后工具被拦截且未写文件',
    /"code":"BLOCKED"/.test(denyRes.full) && !fs.existsSync(path.join(wsAppr, 'denied.txt')),
    denyRes.full.slice(0, 300))

  const badAppr = await fetch(baseAp + '/api/approval', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'appr-not-exist', approved: true }),
  })
  ok('POST /api/approval 不存在 id 返回 404', badAppr.status === 404)

  await sAp.close()
}

console.log('\n[20] 可开关沙箱（sandboxBackend 探测/切换/越界与解除限制）\n')
{
  const wsSb = path.join(DIR, 'ws-sb')
  const outsideDir = path.join(DIR, 'outside-sb')
  fs.mkdirSync(wsSb, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  const outsideReadFile = path.join(outsideDir, 'secret.txt')
  const outsideWriteFile = path.join(outsideDir, 'written.txt')
  fs.writeFileSync(outsideReadFile, 'outside-secret-content', 'utf8')

  const sbLedger = path.join(DIR, 'sb-main.elys')
  const sbCfg = path.join(DIR, 'sb-cfg.json')
  ElysStore.create(sbLedger).close()

  let sbStep = 0
  let sbMode = 'read'
  const sbAdapter = () => ({
    complete: async () => ({ text: 'ok', toolCalls: [], usage: {}, latencyMs: 1 }),
    completeStream: async () => {
      sbStep++
      if (sbStep === 1) {
        const tc = sbMode === 'write'
          ? { id: 'tc-sb-w', name: 'write_file', arguments: { name: outsideWriteFile, content: 'wrote-outside' } }
          : { id: 'tc-sb-r', name: 'read_file', arguments: { name: outsideReadFile } }
        return { text: null, toolCalls: [tc], usage: {}, latencyMs: 1 }
      }
      return { text: '沙箱回合结束', toolCalls: [], usage: {}, latencyMs: 1 }
    },
  })

  const sSb = createServer({ file: sbLedger, port: 0, workspace: wsSb, configPath: sbCfg, adapterFactory: sbAdapter })
  const pSb = await sSb.listen()
  const baseSb = `http://127.0.0.1:${pSb}`
  const sbGet = async (u) => { const r = await fetch(baseSb + u); return { status: r.status, body: await r.json() } }
  const sbPost = async (u, d) => {
    const r = await fetch(baseSb + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(d || {}) })
    return { status: r.status, body: await r.json() }
  }

  const cfg0 = await sbGet('/api/config')
  const st0 = await sbGet('/api/state')
  ok('/api/config 含 sandboxBackend 与 sandboxProbe',
    cfg0.status === 200
    && cfg0.body.sandboxBackend === 'workspace'
    && cfg0.body.sandboxProbe?.none === true
    && cfg0.body.sandboxProbe?.workspace === true
    && cfg0.body.sandboxProbe?.['win-acl'] === false,
    JSON.stringify(cfg0.body))
  ok('/api/state 含 sandboxBackend 与 sandboxProbe',
    st0.status === 200 && st0.body.sandboxBackend === 'workspace' && Boolean(st0.body.sandboxProbe))

  ok('非法 sandboxBackend 返回 400', (await sbPost('/api/config', { sandboxBackend: 'unknown-sb' })).status === 400)
  ok('win-acl 后端返回 400 fail-closed', (await sbPost('/api/config', { sandboxBackend: 'win-acl' })).status === 400)

  const unavail = ['docker', 'bwrap', 'seatbelt'].find((b) => !cfg0.body.sandboxProbe[b])
  if (unavail) {
    const rUnavail = await sbPost('/api/config', { sandboxBackend: unavail })
    ok(`不可用后端 ${unavail} 返回 400 fail-closed`, rUnavail.status === 400 && rUnavail.body.ok === false, JSON.stringify(rUnavail.body))
  } else {
    ok('不可用后端 fail-closed 检查（本机三大后端均已安装，跳过）', true)
  }

  // 默认 workspace 模式：read_file 越界被拒
  sbStep = 0; sbMode = 'read'
  const tBlocked = await sbPost('/api/turn', { text: '读工作区外文件' })
  ok('workspace 模式回合正常结束', tBlocked.status === 200 && tBlocked.body.ok === true)
  const recsBlocked = await sbGet('/api/records?cls=ret')
  const lastRetBlocked = recsBlocked.body.records.at(-1)
  ok('workspace 模式 read_file 越界被拒',
    lastRetBlocked && lastRetBlocked.status === 'err' && /工作区限制/.test(lastRetBlocked.val) && !String(lastRetBlocked.val).includes('outside-secret-content'),
    JSON.stringify(lastRetBlocked))

  // 切换到 none + auto：允许读写工作区外路径
  const swNone = await sbPost('/api/config', { sandboxBackend: 'none', approvalMode: 'auto' })
  ok('切到 sandboxBackend=none + approvalMode=auto 成功',
    swNone.status === 200 && swNone.body.sandboxBackend === 'none' && swNone.body.approvalMode === 'auto',
    JSON.stringify(swNone.body))

  sbStep = 0; sbMode = 'read'
  const tAllowRead = await sbPost('/api/turn', { text: '无墙模式读工作区外文件' })
  ok('none 模式读外部文件回合成功', tAllowRead.status === 200 && tAllowRead.body.ok === true)
  const recsRead = await sbGet('/api/records?cls=ret')
  const lastRetRead = recsRead.body.records.at(-1)
  ok('none 模式 read_file 成功读取工作区外文件',
    lastRetRead && lastRetRead.status === 'ok' && String(lastRetRead.val).includes('outside-secret-content'),
    JSON.stringify(lastRetRead))

  sbStep = 0; sbMode = 'write'
  const tAllowWrite = await sbPost('/api/turn', { text: '无墙模式写工作区外文件' })
  ok('none + auto 模式 write_file 成功写工作区外文件',
    tAllowWrite.status === 200 && fs.existsSync(outsideWriteFile) && fs.readFileSync(outsideWriteFile, 'utf8') === 'wrote-outside',
    JSON.stringify(tAllowWrite.body))

  await sSb.close()

  // 验证重启后 sandboxBackend 从 configPath 恢复
  const sSbReload = createServer({ file: sbLedger, port: 0, configPath: sbCfg, adapterFactory: sbAdapter })
  const pSbReload = await sSbReload.listen()
  const reloadedCfg = await (await fetch(`http://127.0.0.1:${pSbReload}/api/config`)).json()
  ok('重启实例从 configPath 恢复 sandboxBackend=none', reloadedCfg.sandboxBackend === 'none', JSON.stringify(reloadedCfg))
  await sSbReload.close()
}

console.log('\n[21] 副循环接入（孤儿恢复 / /api/lifecycle/recover / consolidateEvery / 后台巩固）\n')
{
  const lcDir = path.join(DIR, 'lc-dir')
  fs.mkdirSync(lcDir, { recursive: true })
  const lcMain = path.join(lcDir, 'lc-main.elys')
  const lcSecond = path.join(lcDir, 'lc-second.elys')
  const lcCfg = path.join(DIR, 'lc-cfg.json')

  const stInit = ElysStore.create(lcMain)
  stInit.append({ cls: 'msg', id: 't-orphan-1', role: 'user' }, { validate: true })
  stInit.append({ cls: 'call', id: 'c-orphan-init', in: 't-orphan-1', tool: 'read_file', args: { name: 'a.txt' } }, { validate: true })
  stInit.sync?.(); stInit.close()

  const stSw = ElysStore.create(lcSecond)
  stSw.append({ cls: 'msg', id: 't-orphan-2', role: 'user' }, { validate: true })
  stSw.append({ cls: 'call', id: 'c-orphan-sw', in: 't-orphan-2', tool: 'exec', args: { cmd: 'echo hi' } }, { validate: true })
  stSw.sync?.(); stSw.close()

  const lcAdapter = () => ({
    complete: async () => ({
      text: JSON.stringify({
        summary: '副循环自动巩固总结',
        entities: ['Elysee'],
        conclusions: ['副循环已正常完成后台巩固'],
        relations: [],
      }),
      toolCalls: [],
      usage: {},
      latencyMs: 1,
    }),
    completeStream: async ({ onDelta }) => {
      onDelta('好')
      return { text: '好', toolCalls: [], usage: {}, latencyMs: 1 }
    },
  })

  const sLc = createServer({ file: lcMain, port: 0, configPath: lcCfg, adapterFactory: lcAdapter })
  const pLc = await sLc.listen()
  const baseLc = `http://127.0.0.1:${pLc}`
  const lget = async (u) => { const r = await fetch(baseLc + u); return { status: r.status, body: await r.json() } }
  const lpost = async (u, d) => {
    const r = await fetch(baseLc + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(d || {}) })
    return { status: r.status, body: await r.json() }
  }

  const st0 = await lget('/api/state')
  ok('启动时自动恢复孤儿 call 并返回 lifecycle 状态',
    st0.status === 200
    && st0.body.consolidateEvery === 0
    && st0.body.lifecycle?.consolidateEvery === 0
    && st0.body.lifecycle?.lastRecovery?.fixed === 1
    && st0.body.lifecycle?.lastRecovery?.callIds?.includes('c-orphan-init'),
    JSON.stringify(st0.body.lifecycle))

  const recsMain = await lget('/api/records?cls=ret')
  ok('lc-main 已补写 ret(interrupted)',
    recsMain.body.records.some((r) => r.of === 'c-orphan-init' && r.status === 'interrupted'),
    JSON.stringify(recsMain.body.records))

  const swRes = await lpost('/api/ledgers/switch', { name: 'lc-second.elys' })
  ok('切换账本成功', swRes.status === 200 && swRes.body.current === 'lc-second.elys')
  const stSwAfter = await lget('/api/state')
  ok('切换账本自动恢复孤儿 call',
    stSwAfter.body.lifecycle?.lastRecovery?.fixed === 1
    && stSwAfter.body.lifecycle?.lastRecovery?.callIds?.includes('c-orphan-sw'),
    JSON.stringify(stSwAfter.body.lifecycle))

  // 手动构造孤儿后调 /api/lifecycle/recover
  const stManual = ElysStore.open(lcSecond)
  stManual.append({ cls: 'msg', id: 't-orphan-3', role: 'user' }, { validate: true })
  stManual.append({ cls: 'call', id: 'c-orphan-manual', in: 't-orphan-3', tool: 'list_files', args: {} }, { validate: true })
  stManual.sync?.(); stManual.close()

  const recRes = await lpost('/api/lifecycle/recover', {})
  ok('POST /api/lifecycle/recover 强制修复孤儿',
    recRes.status === 200 && recRes.body.ok === true && recRes.body.fixed === 1 && recRes.body.callIds.includes('c-orphan-manual'),
    JSON.stringify(recRes.body))
  const recAgain = await lpost('/api/lifecycle/recover', {})
  ok('重复调用 /api/lifecycle/recover 返回 fixed=0', recAgain.status === 200 && recAgain.body.fixed === 0)

  // consolidateEvery 校验与更新
  ok('consolidateEvery 负数返回 400', (await lpost('/api/config', { consolidateEvery: -1 })).status === 400)
  ok('consolidateEvery 小数返回 400', (await lpost('/api/config', { consolidateEvery: 1.5 })).status === 400)
  ok('consolidateEvery 非数字返回 400', (await lpost('/api/config', { consolidateEvery: 'abc' })).status === 400)

  const setCe = await lpost('/api/config', { consolidateEvery: 2 })
  ok('consolidateEvery=2 更新成功', setCe.status === 200 && setCe.body.consolidateEvery === 2, JSON.stringify(setCe.body))

  // 跑两轮触发后台自动巩固
  await lpost('/api/turn', { text: '第一轮触发' })
  await lpost('/api/turn', { text: '第二轮触发' })
  for (let i = 0; i < 20; i++) {
    const s = await lget('/api/state')
    if (s.body.lifecycle?.lastConsolidation) break
    await new Promise((r) => setTimeout(r, 30))
  }
  const stAfterTurns = await lget('/api/state')
  ok('两轮后副循环记录 turnsObserved>=2 且完成后台巩固',
    stAfterTurns.body.consolidateEvery === 2
    && stAfterTurns.body.lifecycle?.consolidateEvery === 2
    && stAfterTurns.body.lifecycle?.turnsObserved >= 2
    && stAfterTurns.body.lifecycle?.lastConsolidation?.ok === true,
    JSON.stringify(stAfterTurns.body.lifecycle))

  // 巩固后待巩固不足，手动 /api/consolidate 走 lifecycle.runConsolidationNow 返回 skipped
  const manConso = await lpost('/api/consolidate', {})
  ok('巩固后手动 /api/consolidate 走副循环返回 skipped',
    manConso.status === 200 && manConso.body.ok === true && manConso.body.skipped === true,
    JSON.stringify(manConso.body))

  await sLc.close()
}

console.log('\n[22] maxSteps / maxToolCalls 配置持久化、无限制 15 次工具调用与 reasoning 流式通道\n')
{
  const wsBud = path.join(DIR, 'ws-bud')
  fs.mkdirSync(wsBud, { recursive: true })
  const budLedger = path.join(DIR, 'bud-main.elys')
  const budCfg = path.join(DIR, 'bud-cfg.json')
  ElysStore.create(budLedger).close()

  let toolStep = 0
  let mode = 'tools15'
  // 注意：loop.mjs 有 dedupeLimit=3（连续 3 次完全相同 tool+args 会触发 loop_detected），
  // 因此用不同的子目录参数验证连续 15 次不同工具调用不被 12 次截断。
  for (let i = 1; i <= 15; i++) {
    fs.mkdirSync(path.join(wsBud, `d${i}`), { recursive: true })
  }
  const budAdapterDistinct = () => ({
    complete: async () => ({ text: 'ok', reasoning: null, toolCalls: [], usage: {}, latencyMs: 1 }),
    completeStream: async ({ onDelta, onReasoning }) => {
      if (mode === 'reasoning') {
        if (onReasoning) {
          onReasoning('先分析问题，')
          onReasoning('再给出答案。')
        }
        if (onDelta) {
          onDelta('最终')
          onDelta('回答')
        }
        return { text: '最终回答', reasoning: '先分析问题，再给出答案。', toolCalls: [], usage: {}, latencyMs: 1 }
      }
      toolStep++
      if (toolStep <= 15) {
        return {
          text: null,
          toolCalls: [{ id: `tc-15-${toolStep}`, name: 'list_files', arguments: { dir: `d${toolStep}` } }],
          usage: {},
          latencyMs: 1,
        }
      }
      if (onDelta) onDelta('15次工具完成')
      return { text: '15次工具完成', toolCalls: [], usage: {}, latencyMs: 1 }
    },
  })

  const sBud = createServer({ file: budLedger, port: 0, workspace: wsBud, configPath: budCfg, adapterFactory: budAdapterDistinct })
  const pBud = await sBud.listen()
  const baseBud = `http://127.0.0.1:${pBud}`
  const bget = async (u) => { const r = await fetch(baseBud + u); return { status: r.status, body: await r.json() } }
  const bpost = async (u, d) => {
    const r = await fetch(baseBud + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(d || {}) })
    return { status: r.status, body: await r.json() }
  }

  const cfgDefault = await bget('/api/config')
  ok('默认 GET /api/config 返回 maxSteps=60 与 maxToolCalls=240',
    cfgDefault.status === 200 && cfgDefault.body.maxSteps === 60 && cfgDefault.body.maxToolCalls === 240,
    JSON.stringify(cfgDefault.body))

  const stDefault = await bget('/api/state')
  ok('默认 GET /api/state config 内含 maxSteps=60 与 maxToolCalls=240',
    stDefault.status === 200 && stDefault.body.config?.maxSteps === 60 && stDefault.body.config?.maxToolCalls === 240,
    JSON.stringify(stDefault.body.config))

  ok('POST /api/config maxSteps 负数返回 400', (await bpost('/api/config', { maxSteps: -1 })).status === 400)
  ok('POST /api/config maxToolCalls 负数返回 400', (await bpost('/api/config', { maxToolCalls: -5 })).status === 400)
  ok('POST /api/config maxSteps 小数返回 400', (await bpost('/api/config', { maxSteps: 1.5 })).status === 400)
  ok('POST /api/config maxToolCalls 非数字返回 400', (await bpost('/api/config', { maxToolCalls: 'abc' })).status === 400)

  const setUnlim = await bpost('/api/config', { maxSteps: 0, maxToolCalls: 0 })
  ok('POST /api/config 可设为 maxSteps=0, maxToolCalls=0',
    setUnlim.status === 200 && setUnlim.body.maxSteps === 0 && setUnlim.body.maxToolCalls === 0,
    JSON.stringify(setUnlim.body))
  const diskCfg = JSON.parse(fs.readFileSync(budCfg, 'utf8'))
  ok('maxSteps=0 与 maxToolCalls=0 已持久化到 config.json',
    diskCfg.maxSteps === 0 && diskCfg.maxToolCalls === 0,
    JSON.stringify(diskCfg))

  toolStep = 0
  mode = 'tools15'
  const r15 = await bpost('/api/turn', { text: '连续15次工具调用' })
  ok('maxSteps=0, maxToolCalls=0 时连续 15 次工具调用不被 12 次截断',
    r15.status === 200 && r15.body.ok === true && r15.body.calls?.length === 15 && r15.body.stop === 'completed' && r15.body.answer === '15次工具完成',
    JSON.stringify(r15.body))

  mode = 'reasoning'
  const rStream = await fetch(baseBud + '/api/turn/stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '带思维链的流式提问' }),
  })
  const sseText = await rStream.text()
  ok('/api/turn/stream 遇到 onReasoning 下发 event: reasoning',
    /event: reasoning\ndata: \{"type":"reasoning","text":"先分析问题，"\}/.test(sseText)
    && /event: reasoning\ndata: \{"type":"reasoning","text":"再给出答案。"\}/.test(sseText),
    sseText)
  ok('reasoning 不污染最终 done.answer',
    /event: done/.test(sseText)
    && /"answer":"最终回答"/.test(sseText)
    && !/"answer":"[^"]*先分析问题/.test(sseText),
    sseText)

  await sBud.close()

  // 重启实例从 config.json 恢复 maxSteps=0, maxToolCalls=0
  const sBudReload = createServer({ file: budLedger, port: 0, configPath: budCfg, adapterFactory: budAdapterDistinct })
  const pBudReload = await sBudReload.listen()
  const reloadedBud = await (await fetch(`http://127.0.0.1:${pBudReload}/api/config`)).json()
  ok('重启实例从 config.json 恢复 maxSteps=0 与 maxToolCalls=0',
    reloadedBud.maxSteps === 0 && reloadedBud.maxToolCalls === 0,
    JSON.stringify(reloadedBud))
  await sBudReload.close()

  // 验证 OpenAICompatAdapter 本身对 reasoning_content / reasoning 的流式与非流式解析
  const mockCotApi = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}')
      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '想1' } }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning: '想2' } }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '答1' } }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '答2' }, finish_reason: 'stop' }] }) + '\n\n')
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { content: '非流正文', reasoning_content: '非流思维链' }, finish_reason: 'stop' }],
        usage: { total_tokens: 10 },
      }))
    })
  })
  await new Promise((r) => mockCotApi.listen(0, '127.0.0.1', r))
  const cotAdapter = new OpenAICompatAdapter({ baseUrl: `http://127.0.0.1:${mockCotApi.address().port}`, apiKey: 'test-key' })
  const gotReason = []
  const gotDelta = []
  const sRes = await cotAdapter.completeStream({
    messages: [{ role: 'user', content: 'hi' }],
    onReasoning: (r) => gotReason.push(r),
    onDelta: (d) => gotDelta.push(d),
  })
  ok('adapter.completeStream 分离 reasoning 与 delta 且不污染 text',
    gotReason.join('') === '想1想2' && gotDelta.join('') === '答1答2' && sRes.text === '答1答2' && sRes.reasoning === '想1想2',
    JSON.stringify({ gotReason, gotDelta, sRes }))
  const cRes = await cotAdapter.complete({ messages: [{ role: 'user', content: 'hi' }] })
  ok('adapter.complete 返回 reasoning 且不污染 text',
    cRes.text === '非流正文' && cRes.reasoning === '非流思维链',
    JSON.stringify(cRes))
  mockCotApi.close()
}

console.log('\n[23] GET /api/ledger/raw 与 GET /api/export?format=elys\n')
{
  const rawDir = path.join(DIR, 'raw-dir')
  fs.mkdirSync(rawDir, { recursive: true })
  const missingLedger = path.join(rawDir, 'missing.elys')
  const rawLedger = path.join(rawDir, 'sample.elys')

  // 先测不存在的空账本保护
  const sMissing = createServer({ file: missingLedger, port: 0, adapterFactory: streaming })
  const pMissing = await sMissing.listen()
  const baseMissing = `http://127.0.0.1:${pMissing}`
  const mRaw = await (await fetch(baseMissing + '/api/ledger/raw')).json()
  ok('空/未落盘账本 /api/ledger/raw 安全返回 0 行',
    mRaw.ok === true
    && mRaw.name === 'missing.elys'
    && mRaw.bytes === 0
    && mRaw.totalLines === 0
    && mRaw.matchedLines === 0
    && mRaw.startLine === 1
    && mRaw.endLine === 0
    && mRaw.hasPrev === false
    && mRaw.hasNext === false
    && mRaw.truncated === false
    && Array.isArray(mRaw.lines)
    && mRaw.lines.length === 0,
    JSON.stringify(mRaw))
  const mExp = await fetch(baseMissing + '/api/export?format=elys')
  const mExpText = await mExp.text()
  ok('空/未落盘账本 /api/export?format=elys 返回 elys/1\\n',
    mExp.status === 200
    && (mExp.headers.get('content-type') || '').includes('text/plain')
    && (mExp.headers.get('content-disposition') || '').includes('missing.elys')
    && mExpText === 'elys/1\n',
    JSON.stringify({ status: mExp.status, mExpText }))
  await sMissing.close()

  // 创建含多条记录的真实 .elys 账本
  const stRaw = ElysStore.create(rawLedger)
  for (let i = 1; i <= 12; i++) {
    stRaw.append({
      cls: 'note',
      id: `n-${i}`,
      role: i % 2 === 0 ? 'assistant' : 'user',
      val: i === 5 ? 'AlphaNeedle Keyword Line' : `第${i}条原始记录`,
    }, { validate: true })
  }
  stRaw.sync?.()
  stRaw.close()

  const sRaw = createServer({ file: rawLedger, port: 0, adapterFactory: streaming })
  const pRaw = await sRaw.listen()
  const baseRaw = `http://127.0.0.1:${pRaw}`
  const rget = async (u) => { const r = await fetch(baseRaw + u); return { status: r.status, body: await r.json() } }

  // 1) 默认末尾页（limit=5，共 13 行：1 header + 12 records）
  const tailRes = await rget('/api/ledger/raw?limit=5')
  ok('默认末尾页返回最新 5 行且含真实行号',
    tailRes.status === 200
    && tailRes.body.ok === true
    && tailRes.body.name === 'sample.elys'
    && tailRes.body.totalLines === 13
    && tailRes.body.matchedLines === 13
    && tailRes.body.startLine === 9
    && tailRes.body.endLine === 13
    && tailRes.body.hasPrev === true
    && tailRes.body.hasNext === false
    && tailRes.body.lines.length === 5
    && tailRes.body.lines[0].lineNo === 9
    && tailRes.body.lines[4].lineNo === 13
    && tailRes.body.lines[4].text.startsWith('12 '),
    JSON.stringify(tailRes.body))

  // 2) 指定 startLine + limit 翻页
  const page1 = await rget('/api/ledger/raw?startLine=1&limit=4')
  ok('startLine=1&limit=4 返回前 4 行（含 elys/1 头）',
    page1.status === 200
    && page1.body.startLine === 1
    && page1.body.endLine === 4
    && page1.body.hasPrev === false
    && page1.body.hasNext === true
    && page1.body.lines[0].lineNo === 1
    && page1.body.lines[0].text === 'elys/1'
    && page1.body.lines[3].lineNo === 4,
    JSON.stringify(page1.body))

  const page2 = await rget('/api/ledger/raw?startLine=5&limit=4')
  ok('startLine=5&limit=4 翻页正确',
    page2.status === 200
    && page2.body.startLine === 5
    && page2.body.endLine === 8
    && page2.body.hasPrev === true
    && page2.body.hasNext === true
    && page2.body.lines[0].lineNo === 5,
    JSON.stringify(page2.body))

  // 3) q 大小写不敏感搜索过滤并保留真实行号
  const qRes = await rget('/api/ledger/raw?q=alphaneedle')
  ok('q 搜索忽略大小写并返回真实行号',
    qRes.status === 200
    && qRes.body.matchedLines === 1
    && qRes.body.lines.length === 1
    && qRes.body.lines[0].lineNo === 6
    && qRes.body.lines[0].text.includes('AlphaNeedle'),
    JSON.stringify(qRes.body))

  // 4) seq 精准按行头匹配单条（seq=1 不会误匹配 seq=10/11/12）
  const seq1 = await rget('/api/ledger/raw?seq=1')
  ok('seq=1 精准匹配单条且不误匹配 10/11/12',
    seq1.status === 200
    && seq1.body.matchedLines === 1
    && seq1.body.lines.length === 1
    && seq1.body.lines[0].lineNo === 2
    && /^1\s/.test(seq1.body.lines[0].text),
    JSON.stringify(seq1.body))
  ok('非法 seq=0 返回 400', (await rget('/api/ledger/raw?seq=0')).status === 400)

  // 5) 忽略任意路径参数，严格只读当前 activeFile
  const evilPathRes = await rget('/api/ledger/raw?file=../web.mjs&path=../package.json')
  ok('传入伪造路径参数仍严格只读当前账本',
    evilPathRes.status === 200 && evilPathRes.body.name === 'sample.elys',
    JSON.stringify(evilPathRes.body))

  // 6) GET /api/export?format=elys 返回真实 .elys 文件内容
  const expRes = await fetch(baseRaw + '/api/export?format=elys')
  const expText = await expRes.text()
  const diskText = fs.readFileSync(rawLedger, 'utf8')
  ok('/api/export?format=elys 返回真实 .elys 原文与下载头',
    expRes.status === 200
    && (expRes.headers.get('content-type') || '').includes('text/plain')
    && (expRes.headers.get('content-disposition') || '').includes('sample.elys')
    && expText === diskText,
    `len=${expText.length} vs ${diskText.length}`)

  // 7) 单次返回字符硬保护（超过 260000 字符截断并标记 truncated: true）
  const bigLedger = path.join(rawDir, 'big.elys')
  const stBig = ElysStore.create(bigLedger)
  const chunkStr = 'X'.repeat(100000)
  for (let i = 1; i <= 4; i++) {
    stBig.append({ cls: 'note', id: `big-${i}`, role: 'user', val: chunkStr }, { validate: true })
  }
  stBig.sync?.(); stBig.close()
  await sRaw.close()

  const sBig = createServer({ file: bigLedger, port: 0, adapterFactory: streaming })
  const pBig = await sBig.listen()
  const bigRes = await (await fetch(`http://127.0.0.1:${pBig}/api/ledger/raw?startLine=1&limit=10`)).json()
  ok('超过 260000 字符触发截断保护并标记 truncated=true',
    bigRes.ok === true && bigRes.truncated === true && bigRes.hasNext === true && bigRes.lines.length < 5,
    JSON.stringify({ truncated: bigRes.truncated, count: bigRes.lines.length, hasNext: bigRes.hasNext }))
  await sBig.close()
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
