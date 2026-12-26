// test-lifecycle.mjs —— 副循环测试（孤儿恢复 / 巩固调度 / 互斥锁 / 后台模式 / Loop 兼容）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { fork } from './branch.mjs'
import { validate } from './validate.mjs'
import { recoverOrphans, Lifecycle, createLifecycle } from './lifecycle.mjs'

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-lifecycle-'))

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

const mkStore = (name) => ElysStore.create(path.join(DIR, `${name}.elys`))

const fakeAdapter = (payload, { delayMs = 0, onCall = null } = {}) => ({
  complete: async (req) => {
    if (onCall) onCall(req)
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
    return {
      text: JSON.stringify(payload),
      usage: { prompt_tokens: 120, completion_tokens: 60 },
      latencyMs: delayMs || 2,
    }
  },
})

const seedTurns = (store, count = 2) => {
  for (let i = 1; i <= count; i++) {
    store.append({ cls: 'msg', id: `t${i}`, role: 'user' }, { validate: true })
    store.append({ cls: 'note', in: `t${i}`, role: 'user', val: `第${i}轮任务记录` }, { validate: true })
    store.append({ cls: 'note', in: `t${i}`, role: 'assistant', val: `第${i}轮结论确认` }, { validate: true })
  }
}

/* ---------- 1. recoverOrphans：含分支保留与幂等 ---------- */
console.log('\n[1] recoverOrphans：修复未闭合 call（含 br 保留）与幂等性')
{
  const st = mkStore('orphan')
  st.append({ cls: 'msg', id: 't1', role: 'user' }, { validate: true })
  st.append({ cls: 'call', id: 'c_main', in: 't1', tool: 'echo' }, { validate: true })
  fork(st, { name: 'exp1' })
  st.append({ cls: 'call', id: 'c_br', in: 't1', tool: 'echo', br: 'exp1' }, { validate: true })
  st.append({ cls: 'call', id: 'c_done', in: 't1', tool: 'echo' }, { validate: true })
  st.append({ cls: 'ret', of: 'c_done', status: 'ok', val: 'done' }, { validate: true })

  const r1 = recoverOrphans(st)
  ok('修复 2 条孤儿调用', r1.fixed === 2, JSON.stringify(r1))
  ok('callIds 包含 c_main 与 c_br', r1.callIds.includes('c_main') && r1.callIds.includes('c_br'), JSON.stringify(r1.callIds))

  const recs = st.readAll()
  const retMain = recs.find((x) => x.cls === 'ret' && x.of === 'c_main')
  const retBr = recs.find((x) => x.cls === 'ret' && x.of === 'c_br')
  ok('c_main 补写 interrupted 且无 br', retMain?.status === 'interrupted' && !retMain?.br, JSON.stringify(retMain))
  ok('c_br 补写 interrupted 且保留原 br=exp1', retBr?.status === 'interrupted' && retBr?.br === 'exp1', JSON.stringify(retBr))

  const r2 = recoverOrphans(st)
  ok('二次运行幂等返回 fixed: 0', r2.fixed === 0 && r2.callIds.length === 0, JSON.stringify(r2))
  st.close()
}

/* ---------- 2. Lifecycle.ensureRecovered：缓存与 force ---------- */
console.log('\n[2] Lifecycle.ensureRecovered：首次修复 / 缓存跳过 / force 复检')
{
  const st = mkStore('ensure')
  st.append({ cls: 'msg', id: 't1', role: 'user' }, { validate: true })
  st.append({ cls: 'call', id: 'c1', in: 't1', tool: 'echo' }, { validate: true })

  const events = []
  const lc = createLifecycle({ onEvent: (e) => events.push(e) })

  const r1 = lc.ensureRecovered(st)
  ok('首次修复 1 条', r1.fixed === 1, JSON.stringify(r1))
  ok('触发 lifecycle_recovered 事件', events.length === 1 && events[0].type === 'lifecycle_recovered' && events[0].fixed === 1, JSON.stringify(events))

  // 新增一条孤儿，但未传 force 时同文件应被缓存跳过
  st.append({ cls: 'call', id: 'c2', in: 't1', tool: 'echo' }, { validate: true })
  const r2 = lc.ensureRecovered(st)
  ok('同文件缓存跳过', r2.fixed === 0 && r2.cached === true, JSON.stringify(r2))

  const r3 = lc.ensureRecovered(st, { force: true })
  ok('force: true 复检修复 c2', r3.fixed === 1 && r3.callIds[0] === 'c2', JSON.stringify(r3))
  ok('status().lastRecovery 记录最新修复', lc.status().lastRecovery?.fixed === 1, JSON.stringify(lc.status().lastRecovery))
  st.close()
}

/* ---------- 3. Lifecycle.onTurnEnd：周期触发 / 并发锁 / 错误隔离 ---------- */
console.log('\n[3] Lifecycle.onTurnEnd：周期触发 / 防重入并发互斥锁 / 错误隔离')
{
  // 3a. 周期触发
  const st = mkStore('periodic')
  seedTurns(st, 2)
  const events = []
  let calls = 0
  const adapter = fakeAdapter(
    { summary: '周期巩固完成', entities: ['elysee'], conclusions: ['副循环独立运行'], relations: [] },
    { onCall: () => { calls++ } },
  )
  const lc = new Lifecycle({ consolidateEvery: 2, onEvent: (e) => events.push(e) })
  const t1 = await lc.onTurnEnd({ store: st, adapter, turnId: 't1', stopReason: 'completed' })
  ok('第 1 轮未达周期不触发', t1.triggered === false && calls === 0, JSON.stringify(t1))

  const t2 = await lc.onTurnEnd({ store: st, adapter, turnId: 't2', stopReason: 'completed' })
  ok('第 2 轮到达周期并触发巩固', t2.ok === true && calls === 1, JSON.stringify(t2))
  ok('turnsObserved === 2', lc.status().turnsObserved === 2, String(lc.status().turnsObserved))
  ok('写入语义节点', st.readAll().some((r) => r.cls === 'note' && String(r.id).startsWith('sem-')))
  ok('触发 lifecycle_consolidated 事件', events.some((e) => e.type === 'lifecycle_consolidated' && e.ok === true), JSON.stringify(events))
  st.close()

  // 3b. 防重入并发互斥锁
  const stLock = mkStore('mutex')
  seedTurns(stLock, 2)
  let concurrentCalls = 0
  const slowAdapter = fakeAdapter(
    { summary: '互斥测试', entities: [], conclusions: ['无并发破坏'], relations: [] },
    { delayMs: 40, onCall: () => { concurrentCalls++ } },
  )
  const lcLock = new Lifecycle({ consolidateEvery: 1 })
  const p1 = lcLock.onTurnEnd({ store: stLock, adapter: slowAdapter, turnId: 't1', stopReason: 'completed' })
  const busyManual = await lcLock.runConsolidationNow({ store: stLock, adapter: slowAdapter })
  const p2 = lcLock.onTurnEnd({ store: stLock, adapter: slowAdapter, turnId: 't2', stopReason: 'completed' })
  const [res1, res2] = await Promise.all([p1, p2])

  ok('并发 onTurnEnd 仅执行一次巩固', concurrentCalls === 1, 'calls=' + concurrentCalls)
  ok('第 1 次成功、第 2 次被互斥锁拦截', res1.ok === true && res2.busy === true && res2.triggered === false, JSON.stringify({ res1, res2 }))
  ok('runConsolidationNow 在锁占用时返回 busy', busyManual.ok === false && busyManual.busy === true && busyManual.error === '巩固任务正在运行中', JSON.stringify(busyManual))
  ok('结束后锁已释放', lcLock.status().consolidating === false)
  stLock.close()

  // 3c. 模型报错隔离不崩主流程
  const stErr = mkStore('err-iso')
  seedTurns(stErr, 2)
  const brokenAdapter = { complete: async () => { throw new Error('upstream 503') } }
  const lcErr = new Lifecycle({ consolidateEvery: 1 })
  let threw = false
  let errRes = null
  try {
    errRes = await lcErr.onTurnEnd({ store: stErr, adapter: brokenAdapter, turnId: 't1', stopReason: 'completed' })
  } catch {
    threw = true
  }
  ok('模型抛错不向上抛出异常', threw === false)
  ok('错误记录进 lastConsolidation 且释放锁', errRes?.ok === false && String(errRes?.error).includes('503') && lcErr.status().consolidating === false, JSON.stringify(errRes))
  stErr.close()
}

/* ---------- 4. 后台模式（runBackground: true） ---------- */
console.log('\n[4] Lifecycle 后台模式（runBackground: true）')
{
  const st = mkStore('bg')
  seedTurns(st, 2)
  const file = st.file
  st.sync()
  st.close() // 模拟主存储已关闭

  const events = []
  const adapter = fakeAdapter(
    { summary: '后台巩固成功', entities: ['bg-worker'], conclusions: ['独立 store 落盘关闭'], relations: [] },
    { delayMs: 25 },
  )
  const lc = new Lifecycle({ consolidateEvery: 1, runBackground: true, onEvent: (e) => events.push(e) })
  const r = await lc.onTurnEnd({ file, adapter, turnId: 't2', stopReason: 'completed' })

  ok('runBackground 立即返回不阻塞', r.triggered === true && r.background === true, JSON.stringify(r))
  ok('返回时后台任务持有锁', lc.status().consolidating === true)

  await lc.flush()
  ok('flush 后锁释放', lc.status().consolidating === false)
  ok('收到后台完成事件', events.some((e) => e.type === 'lifecycle_consolidated' && e.ok === true), JSON.stringify(events))

  const reopened = ElysStore.open(file)
  const recs = reopened.readAll()
  ok('后台巩固结果安全落盘', recs.some((x) => x.cls === 'note' && String(x.id).startsWith('sem-')))
  reopened.close()

  const v = validate(fs.readFileSync(file, 'utf8'))
  ok('后台写回后账本通过校验', v.ok, v.errors.join('; '))
}

/* ---------- 5. Loop 集成与向后兼容 ---------- */
console.log('\n[5] Loop 注入 Lifecycle / 旧版 budget.consolidateEvery / loop.resume() 兼容')
{
  const mkModel = () => {
    let n = 0
    return {
      complete: async ({ messages }) => {
        n++
        const sys = messages?.[0]?.content || ''
        if (sys.includes('记忆巩固器')) {
          return {
            text: JSON.stringify({ summary: 'Loop 触发巩固', entities: ['loop'], conclusions: ['兼容正常'], relations: [] }),
            usage: { prompt_tokens: 50, completion_tokens: 20 },
            latencyMs: 2,
          }
        }
        return { text: `回复#${n}`, usage: { prompt_tokens: 30, completion_tokens: 10 }, latencyMs: 1 }
      },
    }
  }

  // 5a. 外部注入 Lifecycle
  const stA = mkStore('loop-injected')
  const injectedLc = createLifecycle({ consolidateEvery: 2 })
  const loopA = new Loop({ store: stA, model: mkModel(), tools: {}, artifactDir: path.join(DIR, 'art-a'), lifecycle: injectedLc })
  await loopA.runTurn('第一句')
  ok('注入 Lifecycle 第 1 轮未巩固', injectedLc.status().turnsObserved === 1 && !stA.readAll().some((r) => String(r.id || '').startsWith('sem-')))
  await loopA.runTurn('第二句')
  ok('注入 Lifecycle 第 2 轮触发巩固', injectedLc.status().turnsObserved === 2 && stA.readAll().some((r) => String(r.id || '').startsWith('sem-')))
  stA.close()

  // 5b. 旧版 budget.consolidateEvery 兼容
  const stB = mkStore('loop-legacy')
  const loopB = new Loop({ store: stB, model: mkModel(), tools: {}, artifactDir: path.join(DIR, 'art-b'), budget: { consolidateEvery: 2 } })
  await loopB.runTurn('旧接口一')
  await loopB.runTurn('旧接口二')
  ok('旧版 budget.consolidateEvery 仍触发巩固', stB.readAll().some((r) => String(r.id || '').startsWith('sem-')))
  stB.close()

  // 5c. loop.resume() 兼容
  const stC = mkStore('loop-resume')
  stC.append({ cls: 'msg', id: 't1', role: 'user' }, { validate: true })
  stC.append({ cls: 'call', id: 'c_crash', in: 't1', tool: 'echo' }, { validate: true })
  const loopC = new Loop({ store: stC, model: mkModel(), tools: {}, artifactDir: path.join(DIR, 'art-c') })
  const fixed = loopC.resume()
  ok('loop.resume() 返回修复条数 1', fixed === 1, 'fixed=' + fixed)
  ok('loop.resume() 补写 interrupted', stC.readAll().some((r) => r.cls === 'ret' && r.of === 'c_crash' && r.status === 'interrupted'))
  stC.close()
}

fs.rmSync(DIR, { recursive: true, force: true })
console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
