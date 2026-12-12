// test-branch.mjs —— B6：单账本分支
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { fork, visible, ownRecords, merge, forkPointOf, MAIN } from './branch.mjs'
import { projectViewport } from './viewport.mjs'
import { buildIndex, recall } from './recall.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

function mk() {
  const D = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-br-'))
  const st = ElysStore.create(path.join(D, 'b.elys'))
  st.append({ cls: 'msg', id: 't1', role: 'user' })
  st.append({ cls: 'note', in: 't1', role: 'user', val: '公共第一条：账本只追加' })
  return { st, D }
}

console.log('\n[1] 向后兼容：没有 br 的历史账本\n')
{
  const { st, D } = mk()
  const all = st.readAll()
  ok('main 原样返回', visible(all).length === all.length)
  ok('显式 main 同等', visible(all, MAIN).length === all.length)
  ok('老记录 br 视为 main', ownRecords(all, MAIN).length === all.length)
  st.close(); fs.rmSync(D, { recursive: true, force: true })
}

console.log('\n[2] 分叉与隔离\n')
{
  const { st, D } = mk()
  const point = st.lastSeq
  fork(st, { name: 'b1' })
  ok('分叉点被记录', forkPointOf(st.readAll(), 'b1') === point, String(forkPointOf(st.readAll(), 'b1')))
  ok('重复 fork 报错', (() => { try { fork(st, { name: 'b1' }); return false } catch { return true } })())

  // main 继续写
  st.append({ cls: 'note', id: 'sem-main', role: 'assistant', val: 'main 侧的新结论' })
  // b1 写自己
  st.append({ cls: 'note', id: 'sem-b1', role: 'assistant', br: 'b1', val: 'b1 侧的新结论' })

  const all = st.readAll()
  const vMain = visible(all, MAIN).map((r) => r.id)
  const vB1 = visible(all, 'b1').map((r) => r.id)
  ok('main 看不到 b1 的记录', !vMain.includes('sem-b1'))
  ok('b1 看得到 main 分叉前的记录', vB1.includes('t1'))
  ok('b1 看得到自己的记录', vB1.includes('sem-b1'))
  ok('b1 看不到 main 分叉后的记录', !vB1.includes('sem-main'))
  ok('seq 全局单调', all.every((r, i, a) => i === 0 || a[i - 1].seq < r.seq))
  ok('未知分支报错', (() => { try { visible(all, 'nope'); return false } catch { return true } })())

  // 上下文与召回都要按分支过滤
  const vpB1 = projectViewport(visible(all, 'b1'), { turnId: 't1', budgetTokens: 32000 })
  ok('投影只含可见记录', !vpB1.messages[0].content.includes('main 侧的新结论'))
  ok('投影含继承记录', vpB1.messages[0].content.includes('公共第一条'))

  const idx = buildIndex(visible(all, 'b1'), { file: 'x.elys' })
  const hits = recall('结论', { index: idx, budgetTokens: 500 }).map((h) => h.id)
  ok('b1 的召回不含 main 分叉后的记录', !hits.includes('sem-main'), JSON.stringify(hits))
  st.close(); fs.rmSync(D, { recursive: true, force: true })
}

console.log('\n[3] 合并：快进 / 冲突\n')
{
  const { st, D } = mk()
  const point = st.lastSeq
  fork(st, { name: 'b2' })
  st.append({ cls: 'note', id: 'sem-b2', role: 'assistant', br: 'b2', val: 'b2 的结论' })

  // 目标(main) 分叉后没有新记录 → 快进
  const r1 = merge(st, { from: 'b2' })
  ok('快进成功', r1.mode === 'fast-forward', JSON.stringify(r1))
  ok('留下合并记录', st.readAll().some((r) => r.cls === 'ev' && String(r.id).startsWith('merge-b2')))

  // 造冲突：两个分支都写
  fork(st, { name: 'b3' })
  st.append({ cls: 'note', id: 'sem-main2', role: 'assistant', val: 'main 又写了' })
  st.append({ cls: 'note', id: 'sem-b3', role: 'assistant', br: 'b3', val: 'b3 也写了' })
  let threw = false
  try { merge(st, { from: 'b3' }) } catch (e) { threw = /冲突策略未定/.test(String(e.message)) }
  ok('冲突时显式报错（不静默覆盖）', threw)

  // 给了回调才继续
  const r2 = merge(st, { from: 'b3', onConflict: () => ({ resolve: 'take-source' }) })
  ok('回调后按指定策略合并', r2.mode === 'take-source', JSON.stringify(r2))
  st.close(); fs.rmSync(D, { recursive: true, force: true })
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
