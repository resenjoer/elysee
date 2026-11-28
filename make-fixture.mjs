// make-fixture.mjs —— 生成自包含的测试样本（tests 不依赖 E 盘）
import fs from 'node:fs'
import { ElysStore } from './store.mjs'

const DIR = 'D:/ai content/ds/exo/elys/fixtures'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

const st = ElysStore.create(DIR + '/demo.elys')
st.append({ cls: 'msg', id: 't1', role: 'user' })
st.append({ cls: 'note', in: 't1', role: 'user', val: '查一下网络出口' })
st.append({ cls: 'call', id: 'c1', in: 't1', of: 't1', tool: 'net_probe', 'arg.url': 'https://api.deepseek.com/' })
st.append({ cls: 'ret', of: 'c1', status: 'ok', val: '401 reachable', ev: 'e1', ref: 'a7f3' })
st.append({ cls: 'ev', id: 'e1', kind: 'auth', src: 'header', detail: 'no api key' })
st.append({ cls: 'art', id: 'a7f3', mime: 'application/json', bytes: 812, path: 'store/a7f3.json' })
st.append({ cls: 'ret', of: 'c1', status: 'superseded', val: '已被 seq=8 修正' })
st.append({ cls: 'ret', of: 'c1', revises: '42#7', status: 'ok', val: '401 reachable（已复核）', ev: 'e1', ref: 'a7f3' })
st.append({ cls: 'call', id: 'c2', in: 't1', tool: 'curl', 'arg.url': 'https://earthquake.usgs.gov/feed', 'arg.timeout': 10000 })
st.append({ cls: 'ret', of: 'c2', status: 'err', val: 'timeout', ev: 'e2' })
st.append({ cls: 'ev', id: 'e2', kind: 'net', src: 'curl', detail: 'exit code 28' })
st.append({ cls: 'ent', id: 'x1', kind: 'tool', name: 'god-eye', 'alias.1': '全球新闻', 'alias.2': '看地图的那个' })
st.append({ cls: 'rel', id: 'r1', from: 'x1', to: 'c1', kind: 'uses', depth: 3 })
st.append({ cls: 'time', id: 'tm1', kind: 'at', val: '2026-11-18T20:28:51+08:00', types: { val: 't' } })
st.append({ cls: 'note', in: 't1', role: 'assistant', val: '结论：模型端点通，USGS 被墙' })
st.close()

console.log('fixture 生成：', DIR + '/demo.elys', '（', st.lastSeq, '条）')
