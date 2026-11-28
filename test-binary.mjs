// test-binary.mjs —— D6：二进制镜像往返与损坏检测
import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { parseLine, flatten } from './line.mjs'
import { encodeRecord, decodeRecord, buildBinary, readBinary, crc32 } from './binary.mjs'

const DIR = 'D:/ai content/ds/_out/elys-d6'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

/* 造一份覆盖各类字段的账本 */
const st = ElysStore.create(DIR + '/src.elys')
st.append({ cls: 'msg', id: 't1', role: 'user' })
st.append({ cls: 'note', in: 't1', role: 'user', val: '中文与空格 "引号" 混排' })
st.append({ cls: 'call', id: 'c1', in: 't1', tool: 'net_probe', 'arg.url': 'https://a.b/c?d=1', 'arg.timeout': 10000 })
st.append({ cls: 'ret', of: 'c1', status: 'ok', val: 'http=401 reachable=true', bytes: 812 })
st.append({ cls: 'art', id: 'a1', mime: 'application/json', bytes: 812 })
st.append({ cls: 'time', id: 'tm1', kind: 'at', val: '2026-11-19T09:00:00+08:00', types: { val: 't' } })
st.append({ cls: 'ent', id: 'x1', kind: 'tool', name: 'god-eye', 'alias.1': '全球新闻' })
st.append({ cls: 'rel', id: 'r1', from: 'x1', to: 'c1', kind: 'uses', weight: 0.75, depth: 3 })
const records = st.readAll()
st.close()
console.log(`\n[D6] 二进制镜像（${records.length} 条记录）\n`)

/* 1. 单条往返 */
{
  let bad = 0
  for (const r of records) {
    const buf = encodeRecord(r)
    const { rec } = decodeRecord(buf)
    for (const k of Object.keys(r)) {
      if (k === 'types' || r[k] === undefined) continue
      if (String(rec[k]) !== String(r[k])) { bad++; break }
    }
  }
  ok('全部记录单条往返一致', bad === 0, 'bad=' + bad)
}

/* 2. 字段类型保真 */
{
  const art = records.find((r) => r.cls === 'art')
  const { rec } = decodeRecord(encodeRecord(art))
  ok('数字仍是数字', typeof rec.bytes === 'number' && rec.bytes === 812, typeof rec.bytes)
  const rel = records.find((r) => r.cls === 'rel')
  const { rec: r2 } = decodeRecord(encodeRecord(rel))
  ok('浮点保真', r2.weight === 0.75, String(r2.weight))
  const tm = records.find((r) => r.cls === 'time')
  const { rec: r3 } = decodeRecord(encodeRecord(tm))
  ok('时间类型保住 t', r3.types && r3.types.val === 't', JSON.stringify(r3.types))
}

/* 3. 整文件往返 */
{
  const buf = buildBinary(records)
  fs.writeFileSync(DIR + '/out.elb', buf)
  const back = readBinary(buf)
  ok('整文件条数一致', back.length === records.length, back.length + ' vs ' + records.length)
  ok('首条 cls 一致', back[0].cls === records[0].cls)
  ok('末条 id 一致', back.at(-1).id === records.at(-1).id)
  const size = fs.statSync(DIR + '/out.elb').size
  const textSize = fs.statSync(DIR + '/src.elys').size
  console.log(`    体积：文本 ${textSize} B → 二进制 ${size} B（${((size / textSize) * 100).toFixed(0)}%）`)
}

/* 4. 损坏检测 */
{
  const buf = buildBinary([records[0]])
  const corrupt = Buffer.from(buf)
  corrupt[corrupt.length - 10] ^= 0xff // 改 payload 里一个字节
  let caught = false
  try { readBinary(corrupt) } catch (e) { caught = String(e.message).includes('crc') }
  ok('篡改被 CRC 抓住', caught)
}

/* 5. 截断检测 */
{
  const buf = buildBinary(records.slice(0, 3))
  const cut = buf.subarray(0, buf.length - 6)
  let caught = false
  try { readBinary(cut) } catch { caught = true }
  ok('截断被拒绝', caught)
}

/* 6. 体积对照：数字越多越省 */
{
  const many = Array.from({ length: 1000 }, (_, i) => ({ cls: 'art', v: 1, seq: i + 1, id: 'a' + i, mime: 'application/json', bytes: 1000 + i }))
  const buf = buildBinary(many)
  const textLen = many.map((r) => `cls=art/1 bytes:n=${r.bytes} id:s=${r.id} mime:s=application/json end`).join('\n').length
  console.log(`    1000 条 art：文本 ${textLen} B ／ 二进制 ${buf.length} B（${((buf.length / textLen) * 100).toFixed(0)}%）`)
  ok('二进制可用', readBinary(buf).length === 1000)
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
