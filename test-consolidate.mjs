// test-consolidate.mjs —— 巩固器测试（用假 adapter，不花钱）
import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { consolidate, pendingRecords, maybeConsolidate } from './consolidate.mjs'

const DIR = 'D:/ai content/ds/_out/elys-conso'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

/** 假 adapter：固定返回一段结构化归纳 */
const fakeAdapter = (payload) => ({
  complete: async () => ({
    text: JSON.stringify(payload),
    usage: { prompt_tokens: 300, completion_tokens: 120 },
    latencyMs: 5,
  }),
})

const mkLedger = (name, turns = 3) => {
  const st = ElysStore.create(`${DIR}/${name}.elys`)
  for (let t = 1; t <= turns; t++) {
    st.append({ cls: 'msg', id: 't' + t, role: 'user' })
    st.append({ cls: 'note', in: 't' + t, role: 'user', val: `第${t}轮：查 god-eye 的网络出口` })
    st.append({ cls: 'call', id: 'c' + t, in: 't' + t, tool: 'net_probe', 'arg.url': 'https://api.deepseek.com/' })
    st.append({ cls: 'ret', of: 'c' + t, status: 'ok', val: 'http=401 reachable=true' })
  }
  return st
}

console.log('\n[1] pendingRecords：找出未巩固的段')
{
  const st = mkLedger('p1', 2)
  const p = pendingRecords(st.readAll())
  ok('识别出未巩固记录', p.length === 8, 'got ' + p.length)
  st.close()
}

console.log('\n[2] consolidate：写回语义节点 + 实体 + 关系 + 标记')
{
  const st = mkLedger('c1', 3)
  const before = st.lastSeq
  const adapter = fakeAdapter({
    summary: '三轮都在查 god-eye 的网络出口，结论是端点可达但缺密钥。',
    entities: ['god-eye', 'net_probe'],
    conclusions: ['401 表示可达但缺密钥', '火山数据源被墙'],
    relations: [{ from: 'god-eye', kind: 'uses', to: 'net_probe' }],
  })
  const r = await consolidate({ store: st, adapter })
  ok('执行成功', r.ok === true, JSON.stringify(r).slice(0, 120))
  ok('覆盖区间正确', r.from === 1 && r.to === before, `${r.from}..${r.to}`)

  const recs = st.readAll()
  const sem = recs.find((x) => x.cls === 'note' && String(x.id).startsWith('sem-'))
  ok('写了语义节点', !!sem, JSON.stringify(sem))
  ok('语义节点带摘要', String(sem.val).includes('god-eye'), String(sem.val).slice(0, 60))
  ok('带 about（指向实体）', Object.keys(sem).some((k) => k.startsWith('about.')), JSON.stringify(sem).slice(0, 160))
  ok('带 from（回指来源）', Object.keys(sem).some((k) => k.startsWith('from.')), JSON.stringify(sem).slice(0, 160))

  const ents = recs.filter((x) => x.cls === 'ent')
  ok('建了实体', ents.length === 2, 'got ' + ents.length)
  const rels = recs.filter((x) => x.cls === 'rel')
  ok('建了关系边', rels.length === 1, 'got ' + rels.length)

  const marker = recs.find((x) => x.cls === 'ev' && x.src === 'consolidator')
  ok('写了巩固标记', !!marker && String(marker.detail).includes('from=1'), JSON.stringify(marker))
  st.close()
}

console.log('\n[3] 幂等：再跑一次不重复巩固')
{
  const st = ElysStore.open(`${DIR}/c1.elys`)
  const r2 = await consolidate({ store: st, adapter: fakeAdapter({ summary: 'x', entities: [], conclusions: [], relations: [] }) })
  ok('没有新记录可巩固 → 跳过', r2.skipped === true, JSON.stringify(r2))
  st.close()
}

console.log('\n[4] 新增回合后才继续巩固')
{
  const st = ElysStore.open(`${DIR}/c1.elys`)
  st.append({ cls: 'msg', id: 't9', role: 'user' })
  st.append({ cls: 'note', in: 't9', role: 'user', val: '新一轮' })
  st.append({ cls: 'ret', of: 'c9', status: 'ok', val: '新结果' })
  const r = await consolidate({ store: st, adapter: fakeAdapter({ summary: '新一段', entities: ['god-eye'], conclusions: ['复用已有实体'] }) })
  ok('只巩固新增段', r.ok && r.from > 1, JSON.stringify({ from: r.from, to: r.to }))
  const ents = st.readAll().filter((x) => x.cls === 'ent' && x.name === 'god-eye')
  ok('实体去重（不重复建）', ents.length === 1, 'got ' + ents.length)
  st.close()
}

console.log('\n[5] maybeConsolidate：每 10 轮触发')
{
  const st = mkLedger('m1', 5)  // 5 轮 → 不到 10，不该触发
  const r = await maybeConsolidate({ store: st, adapter: fakeAdapter({ summary: 'x', entities: [], conclusions: [], relations: [] }), every: 10 })
  ok('5 轮不触发', r === null, String(r))
  st.close()
}

console.log('\n[6] 坏 JSON 处理')
{
  const st = mkLedger('bad', 2)
  const r = await consolidate({ store: st, adapter: { complete: async () => ({ text: '这不是 JSON', usage: {}, latencyMs: 1 }) } })
  ok('坏 JSON 返回失败', r.ok === false, JSON.stringify(r).slice(0, 100))
  const ev = st.readAll().find((x) => x.cls === 'ev' && x.src === 'consolidator')
  ok('留下失败证据', !!ev, JSON.stringify(ev))
  st.close()
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
