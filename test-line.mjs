// test-line.mjs —— 行编解码往返测试（golden）
// 验收：任意记录 serialize → parse → serialize 必须逐字节一致。
import { serializeRecord, parseLine, flatten } from './line.mjs'
import { checkRecord } from './spec.mjs'

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✅ ' + name) }
  else { fail++; console.log('  ❌ ' + name + '  ' + (extra || '')) }
}

const CASES = [
  ['纯文本', { cls: 'note', val: 'hello' }],
  ['含空格', { cls: 'note', val: '查 一下 网络' }],
  ['含引号', { cls: 'note', val: '他说"通了"' }],
  ['含等号', { cls: 'note', val: 'a=b' }],
  ['空字符串', { cls: 'note', val: '' }],
  ['整数', { cls: 'art', id: 'a1', mime: 'application/json', bytes: 812 }],
  ['浮点', { cls: 'rel', id: 'r1', from: 'a', to: 'b', kind: 'uses', weight: 0.75 }],
  ['布尔', { cls: 'note', val: 'x', flag: true }],
  ['带点字段', { cls: 'call', id: 'c1', tool: 'net_probe', 'arg.url': 'https://a.b/c?d=1' }],
  ['中文', { cls: 'ent', id: 'x1', kind: 'tool', name: '上帝之眼', 'alias.1': '全球新闻' }],
  ['日期字符串保型', { cls: 'time', id: 'tm1', kind: 'at', val: '2026-11-18T20:28:51+08:00', types: { val: 't' } }],
  ['多字段', { cls: 'ret', of: 'c1', status: 'ok', val: '401', ev: 'e1', ref: 'a1' }],
]

console.log('\n[A] 往返无损')
for (const [name, rec] of CASES) {
  const l1 = serializeRecord(7, rec)
  let l2, err = null
  try {
    l2 = serializeRecord(7, flatten(parseLine(l1)))
  } catch (e) { err = e.message }
  ok(name, !err && l1 === l2, err || `\n      1: ${l1}\n      2: ${l2}`)
}

console.log('\n[B] seq 不作为字段输出')
{
  const l = serializeRecord(42, { cls: 'note', val: 'x' })
  ok('行内只有一个 seq 前缀', (l.match(/\bseq[=:]/g) || []).length === 0, l)
  ok('行首 seq=42', l.startsWith('42  '), l)
}

console.log('\n[C] 字段顺序确定性')
{
  const a = serializeRecord(1, { cls: 'call', tool: 'x', id: 'c1', 'arg.z': '1', 'arg.a': '2' })
  const b = serializeRecord(1, { cls: 'call', 'arg.a': '2', id: 'c1', 'arg.z': '1', tool: 'x' })
  ok('不同字面顺序 → 同一字节', a === b, '\n      ' + a + '\n      ' + b)
  ok('字段按名排序', /arg\.a.*arg\.z/.test(a), a)
}

console.log('\n[D] 非法输入被拒绝')
{
  const bad = [
    ['循环引用', (() => { const a = { cls: 'note' }; a.val = a; return a })()],
  ]
  for (const [name, rec] of bad) {
    let threw = false
    try { serializeRecord(1, rec) } catch { threw = true }
    ok(name + '应抛错', threw)
  }
  // v0.3：数组/对象合法（x: 复合），且往返无损
  {
    const rec = { cls: 'note', val: { a: 1, list: [1, 'x'] } }
    const line = serializeRecord(1, rec)
    ok('对象值走 x:', line.includes('val:x='), line)
    const back = flatten(parseLine(line))
    ok('对象往返无损', JSON.stringify(back.val) === JSON.stringify(rec.val), JSON.stringify(back.val))
  }
  let threw2 = false
  try { parseLine('3  cls=note/1 val:s="没结束') } catch { threw2 = true }
  ok('缺 end 应抛错', threw2)
  let threw3 = false
  try { parseLine('cls=note/1 val:s=x end') } catch { threw3 = true }
  ok('缺 seq 应抛错', threw3)
}

console.log('\n[E] 校验器联动')
{
  ok('未知字段被抓', checkRecord({ cls: 'call', id: 'c', tool: 't', bogus: 1 }).length === 1)
  ok('缺必填被抓', checkRecord({ cls: 'call', id: 'c' }).some((e) => e.includes('tool')))
  ok('枚举越界被抓', checkRecord({ cls: 'ret', of: 'c', val: 'x', status: 'weird' }).length === 1)
  ok('合法记录为空', checkRecord({ cls: 'ret', of: 'c', val: 'x', status: 'ok' }).length === 0)
}

console.log('\n[F] D1：整数约束来自声明，不来自值')
{
  const bad = checkRecord({ cls: 'art', id: 'a1', mime: 'text/plain', bytes: 2.5 })
  ok('bytes=2.5 被拒', bad.some((e) => e.includes('must be integer')), JSON.stringify(bad))
  ok('bytes=812 通过', checkRecord({ cls: 'art', id: 'a1', mime: 'text/plain', bytes: 812 }).length === 0)
  ok('weight=0.75 通过（未声明整数）', checkRecord({ cls: 'rel', id: 'r1', from: 'a', to: 'b', kind: 'uses', weight: 0.75 }).length === 0)
  const line = serializeRecord(1, { cls: 'art', id: 'a1', mime: 'text/plain', bytes: 812 })
  ok('数字写成 n=', line.includes('bytes:n=812'), line)
  ok('不再出现 i=/f=', !/[=:]i=|[=:]f=/.test(line), line)
}

console.log('\n[G] D2：枚举字段不带类型前缀')
{
  const r = serializeRecord(1, { cls: 'ret', of: 'c1', status: 'ok', val: 'x' })
  ok('status 裸写', r.includes('status=ok'), r)
  ok('kind 裸写', serializeRecord(2, { cls: 'ev', id: 'e1', kind: 'auth', src: 'h' }).includes('kind=auth'))
  ok('role 裸写', serializeRecord(3, { cls: 'msg', id: 't1', role: 'user' }).includes('role=user'))
  ok('非枚举仍带前缀', r.includes('of:s='), r)
  ok('枚举往返一致', serializeRecord(1, flatten(parseLine(r))) === r)
}

console.log('\n[H] 旧文件兼容：v0.1 的 i=/f= 仍可读')
{
  const rec = flatten(parseLine('5  cls=art/1 bytes:i=812 id:s=a1 mime:s=x end'))
  ok('旧 i= 读成数字', rec.bytes === 812 && typeof rec.bytes === 'number', String(rec.bytes))
  ok('重写为 n=', serializeRecord(5, rec).includes('bytes:n=812'))
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
