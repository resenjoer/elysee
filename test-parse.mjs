// test-parse.mjs —— 前缀解析测试
// 核心验收：对任意截断位置，都不抛异常、都能渲染出「到目前为止」的样子。
import fs from 'node:fs'
import { parseLinePrefix, parseStream, renderPartial } from './parse.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

import { fileURLToPath } from 'node:url'
import pathMod from 'node:path'
const HERE = pathMod.dirname(fileURLToPath(import.meta.url))
const LOCAL = pathMod.join(HERE, 'fixtures', 'demo.elys')
const DEMO = fs.existsSync(LOCAL) ? LOCAL : 'E:/repo-vault/notes/elys-v0.1/examples/demo.elys'

console.log('\n[A] 完整行')
{
  const p = parseLinePrefix('3  cls=call/1 id=c1 tool=s:net_probe arg.url=s:"https://a.b/" end')
  ok('complete=true', p.complete === true)
  ok('seq=3', p.seq === 3)
  ok('cls=call', p.cls === 'call')
  ok('字段齐全', p.fields.tool === 'net_probe' && p.fields['arg.url'] === 'https://a.b/')
  ok('渲染', renderPartial(p).startsWith('正在调用 net_probe'), renderPartial(p))
}

console.log('\n[B] 无 end（半行）')
{
  const p = parseLinePrefix('5  cls=note/1 val:s="写了一半')
  ok('complete=false', p.complete === false)
  ok('引号未闭合', p.unterminated === true)
  ok('值是可渲染前缀', p.fields.val === '写了一半', JSON.stringify(p.fields.val))
  ok('渲染带标记', renderPartial(p).includes('未完成'), renderPartial(p))
}

console.log('\n[C] 断在字段中间')
{
  const p1 = parseLinePrefix('7  cls=call/1 id=c2 tool=s:cur')
  ok('tool 值已到 cur', p1.fields.tool === 'cur')
  ok('未完成', p1.complete === false)

  const p2 = parseLinePrefix('7  cls=call/1 id=c2 tool=')
  ok('值空但字段存在', p2.fields.tool === '')
  ok('无 cls 丢失', p2.cls === 'call')

  const p3 = parseLinePrefix('7  cls=ca')
  ok('cls 未写完时不当成已知分类器', p3.cls === 'ca' || p3.cls === null, String(p3.cls))
}

console.log('\n[D] 流式：多行 + 尾部半行')
{
  const text = 'elys/1\n1  cls=msg/1 id=t1 role=user end\n2  cls=note/1 in=t1 val:s="完整" end\n3  cls=call/1 id=c1 tool=s:net'
  const r = parseStream(text)
  ok('header 识别', r.header === 'elys/1')
  ok('完整记录 2 条', r.records.length === 2, 'got ' + r.records.length)
  ok('partial 存在', !!r.partial)
  ok('partial.cls=call', r.partial.cls === 'call')
  ok('partial 能渲染', renderPartial(r.partial).includes('net_probe') === false && renderPartial(r.partial).includes('net'))
}

console.log('\n[E] 空 / 只有头行')
{
  ok('空文本不崩', parseStream('').records.length === 0)
  const r = parseStream('elys/1\n')
  ok('只有头行 → 无记录无 partial', r.records.length === 0 && r.partial === null)
}

console.log('\n[F] 模糊测试：对 demo.elys 的每个字节位置截断')
{
  const full = fs.readFileSync(DEMO, 'utf8')
  const total = full.length
  let threw = 0
  let monotonic = true
  let prev = -1
  let maxRecords = 0
  let partialSeen = 0

  for (let cut = 0; cut <= total; cut++) {
    const slice = full.slice(0, cut)
    let r
    try { r = parseStream(slice) } catch { threw++; continue }
    const n = r.records.length
    if (n < prev) monotonic = false // 记录数只能增不能减
    prev = n
    maxRecords = Math.max(maxRecords, n)
    if (r.partial) partialSeen++
    // 每个 partial 都必须能渲染成字符串而不抛错
    try { renderPartial(r.partial) } catch { threw++ }
  }
  ok('全 ' + total + ' 个截断点均不抛错', threw === 0, 'threw=' + threw)
  ok('记录数单调不减', monotonic)
  ok('出现过 partial（说明真在流式渲染）', partialSeen > 0, 'count=' + partialSeen)
  const expectCount = full.split('\n').filter((l) => l.trim() && !l.startsWith('elys/')).length
  ok('截到完整长度时记录数 = ' + expectCount, maxRecords === expectCount, 'max=' + maxRecords)
}

console.log('\n[G] 渲染抽样（同一行在不同截断点的样子）')
{
  const line = '13 cls=ent/1 id=x1 kind=tool name=s:god-eye alias.1=s:"全球新闻" end'
  for (const cut of [8, 16, 30, 45, line.length]) {
    const p = parseLinePrefix(line.slice(0, cut))
    console.log('    ' + String(cut).padStart(3) + ' 字符 → ' + renderPartial(p))
  }
  ok('渲染不抛错', true)
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
