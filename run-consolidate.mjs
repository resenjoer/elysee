// run-consolidate.mjs —— 用真 API 跑一次巩固，看产出质量
import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'
import { consolidate } from './consolidate.mjs'
import { renderRecord } from './render.mjs'

const DIR = 'D:/ai content/ds/_out/elys-conso-real'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })
const st = ElysStore.create(DIR + '/real.elys')

/* 造一段有信息量的真实感记录 */
st.append({ cls: 'msg', id: 't1', role: 'user' })
st.append({ cls: 'note', in: 't1', role: 'user', val: '查一下 god-eye 这个 MCP 能不能用，顺便看网络出口' })
st.append({ cls: 'call', id: 'c1', in: 't1', tool: 'net_probe', 'arg.url': 'https://api.deepseek.com/' })
st.append({ cls: 'ret', of: 'c1', status: 'ok', val: 'http=401 reachable=true latency=311ms' })
st.append({ cls: 'ev', id: 'e1', kind: 'auth', src: 'header', detail: 'no api key' })

st.append({ cls: 'msg', id: 't2', role: 'user' })
st.append({ cls: 'note', in: 't2', role: 'user', val: '那地震数据源呢' })
st.append({ cls: 'call', id: 'c2', in: 't2', tool: 'net_probe', 'arg.url': 'https://earthquake.usgs.gov/feed' })
st.append({ cls: 'ret', of: 'c2', status: 'err', val: 'timeout' })
st.append({ cls: 'ev', id: 'e2', kind: 'net', src: 'curl', detail: 'exit code 28' })

st.append({ cls: 'msg', id: 't3', role: 'user' })
st.append({ cls: 'call', id: 'c3', in: 't3', tool: 'gods_eye_situation', 'arg.area': 'Shanghai' })
st.append({ cls: 'ret', of: 'c3', status: 'ok', val: '27 earthquakes M2.5+, strongest M6.1 near Japan' })
st.append({ cls: 'note', in: 't3', role: 'assistant', val: 'god-eye 走本地 4173 端口，需要 NO_PROXY 否则代理会截走 localhost 请求' })

const adapter = new OpenAICompatAdapter()
console.log('巩固中…（真实 API）\n')
const r = await consolidate({ store: st, adapter })
console.log('结果：', JSON.stringify({ ok: r.ok, from: r.from, to: r.to, pending: r.pending, entities: r.entities, relations: r.relations, tokens: r.usage?.total_tokens, ms: r.latencyMs }, null, 0))

console.log('\n=== 巩固产出的记录 ===\n')
const all = st.readAll()
for (const rec of all.filter((x) => ['ent', 'rel'].includes(x.cls) || String(x.id || '').startsWith('sem-'))) {
  console.log(renderRecord(rec))
  if (rec.cls === 'note') console.log('    原始 JSON:', JSON.stringify(rec))
}
st.close()
console.log('\n账本：', DIR + '/real.elys')
