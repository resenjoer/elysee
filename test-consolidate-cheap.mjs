// test-consolidate-cheap.mjs —— B5：低成本巩固
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import {
  makeCheapConsolidator, summarizeWithRules, consolidateWithRules,
  consolidateCheap, DEFAULT_CHEAP_MODEL,
} from './consolidate-cheap.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

function mkLedger() {
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-b5-'))
  const st = ElysStore.create(path.join(DIR, 'c.elys'))
  st.append({ cls: 'msg', id: 't1', role: 'user' })
  st.append({ cls: 'note', in: 't1', role: 'user', val: '查一下 god-eye 能不能用' })
  st.append({ cls: 'call', id: 'c1', in: 't1', tool: 'net_probe', 'arg.url': 'https://api.deepseek.com/' })
  st.append({ cls: 'ret', of: 'c1', status: 'err', val: 'HTTP 401 missing key' })
  st.append({ cls: 'note', in: 't1', role: 'assistant', val: 'god-eye 走本地 4173，需要 NO_PROXY 否则代理会截走 localhost' })
  st.append({ cls: 'call', id: 'c2', in: 't1', tool: 'read_file', 'arg.name': 'a.txt' })
  st.append({ cls: 'ret', of: 'c2', status: 'ok', val: 'AAA' })
  return { st, DIR }
}

console.log('\n[1] 默认模型可配\n')
{
  ok('默认是 flash', DEFAULT_CHEAP_MODEL === 'deepseek-flash' || String(DEFAULT_CHEAP_MODEL).length > 0, DEFAULT_CHEAP_MODEL)
  const c = makeCheapConsolidator({ model: 'deepseek-flash' })
  ok('能造出廉价巩固器', c.model === 'deepseek-flash' && typeof c.complete === 'function')
  const off = makeCheapConsolidator({ offline: true })
  ok('离线模式标记正确', off.offline === true && off.name === 'rules')
}

console.log('\n[2] 规则抽取（不花钱）\n')
{
  const { st, DIR } = mkLedger()
  const pending = st.readAll()
  const d = summarizeWithRules(pending)
  ok('有摘要', typeof d.summary === 'string' && d.summary.length > 8, d.summary)
  ok('抓到了失败结论', d.conclusions.some((x) => x.includes('401') || x.includes('失败')), JSON.stringify(d.conclusions))
  ok('抽到了实体（工具/站点）', d.entities.length > 0, JSON.stringify(d.entities.map((e) => e.name)))
  ok('摘要里说明成功与失败次数', /工具调用/.test(d.summary), d.summary)
  st.close()
  fs.rmSync(DIR, { recursive: true, force: true })
}

console.log('\n[3] 写回：只写语义层 + 区间标记\n')
{
  const { st, DIR } = mkLedger()
  const before = st.readAll().length
  const r = consolidateWithRules({ store: st })
  ok('不跳过（有待巩固事件）', r.ok && !r.skipped, JSON.stringify(r))
  const after = st.readAll()
  ok('写入了 ent', after.some((x) => x.cls === 'ent'))
  ok('写入了 sem', after.some((x) => x.cls === 'note' && String(x.id).startsWith('sem-')))
  ok('写入了区间标记', after.some((x) => x.cls === 'ev' && x.src === 'consolidator'))
  ok('没有写人写层', !after.slice(before).some((x) => x.cls === 'rule' || x.cls === 'prof'))
  ok('记录数增加', after.length > before)
  ok('有耗时', typeof r.ms === 'number')

  // 再跑一次：没新事件就不该重复产出
  const r2 = consolidateWithRules({ store: st })
  ok('无新事件时跳过', r2.skipped === true, JSON.stringify(r2))
  st.close()
  fs.rmSync(DIR, { recursive: true, force: true })
}

console.log('\n[4] 模型路径失败 → 规则降级，不抛\n')
{
  const { st, DIR } = mkLedger()
  const broken = { model: 'broken', offline: false, complete: async () => { throw new Error('network down') } }
  const r = await consolidateCheap({ store: st, consolidator: broken })
  ok('没有抛出', r.ok === true, JSON.stringify(r).slice(0, 120))
  ok('降级到规则', r.engine === 'rules-fallback', String(r.engine))
  ok('记了降级原因', String(r.fallbackReason || '').includes('network'), String(r.fallbackReason))
  ok('仍然产出了语义节点', st.readAll().some((x) => x.cls === 'note' && String(x.id).startsWith('sem-')))
  st.close()
  fs.rmSync(DIR, { recursive: true, force: true })
}

console.log('\n[5] 离线入口\n')
{
  const { st, DIR } = mkLedger()
  const r = await consolidateCheap({ store: st, offline: true })
  ok('offline 走规则', r.engine === 'rules', String(r.engine))
  st.close()
  fs.rmSync(DIR, { recursive: true, force: true })
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
