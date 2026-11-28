// make-cases.mjs —— 生成覆盖全部值类型的测试账本
import fs from 'node:fs'
import { ElysStore } from './store.mjs'

const DIR = 'D:/ai content/ds/_out/elys-atten'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

const st = ElysStore.create(DIR + '/types.elys')

st.append({ cls: 'msg', id: 't1', role: 'user' })
st.append({ cls: 'note', in: 't1', role: 'user', val: '中文与空格 "引号" 混排' })
st.append({ cls: 'art', id: 'a1', mime: 'application/json', bytes: 812 })
st.append({ cls: 'rel', id: 'r1', from: 'a1', to: 't1', kind: 'uses', weight: 0.75 })
st.append({ cls: 'art', id: 'a2', mime: 'text/plain', bytes: 2.0 })
st.append({ cls: 'time', id: 'tm1', kind: 'at', val: '2026-11-19T09:00:00+08:00', types: { val: 't' } })
st.append({
  cls: 'call', id: 'c1', in: 't1', tool: 'net_probe',
  'arg.url': 'https://a.b/c?d=1', 'arg.timeout': 10000, 'arg.ratio': 1.0,
})
st.append({ cls: 'ret', of: 'c1', status: 'ok', val: '{"http":401,"reachable":true}' })
st.append({ cls: 'ent', id: 'x1', kind: 'tool', name: 'god-eye', 'alias.1': '全球新闻', 'alias.2': '看地图的' })
st.append({ cls: 'ev', id: 'e1', kind: 'auth', src: 'header', detail: 'no api key' })
st.close()

console.log('生成', st.lastSeq, '条 →', DIR + '/types.elys')
