// test-adapt.mjs —— 编译器往返测试（v0.3：args 整体存 x:）
// 验收：JSON → call 记录 → 行编解码 → JSON，规范 JSON 必须逐字节一致。
import { toolCallToRecord, recordToToolCall, stableStringify } from './adapt.mjs'
import { serializeRecord, parseLine, flatten } from './line.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

/** 完整路径往返：JSON args → 记录 → 行 → 解析 → JSON args */
function roundtrip(args, meta = {}) {
  const rec = toolCallToRecord({ name: 'net_probe', arguments: args }, meta)
  const line = serializeRecord(3, rec)
  const back = recordToToolCall(flatten(parseLine(line)))
  return { line, rec, back }
}

console.log('\n[A] 参数往返（含曾经出过 bug 的形状）\n')
const CASES = [
  ['单字符串', { url: 'https://api.deepseek.com/' }],
  ['数字整/浮', { timeout: 10000, ratio: 0.75 }],
  ['布尔', { dry: true, verbose: false }],
  ['null', { cursor: null }],
  ['含空格引号中文', { q: '查 一下 "网络"', note: '中文' }],
  ['含换行', { q: '第一行\n第二行' }],
  ['空字符串', { s: '' }],
  ['一层嵌套', { opts: { a: 1, b: 'x' } }],
  ['空对象', { o: {} }],
  ['空数组', { tags: [] }],
  ['数组含对象（v0.2 曾拒绝）', { items: [{ a: 1 }, { b: 2 }] }],
  ['数组含数组', { m: [[1, 2], [3]] }],
  ['数字键对象（曾误压数组）', { m: { '0': 'a', '1': 'b' } }],
  ['键名带点（曾被误拆路径）', { 'arg.url': 'https://a.b/c', n: 1 }],
  ['深层混合', { o: { list: ['p', 'q'], flag: true, deep: { z: null } } }],
]
for (const [name, args] of CASES) {
  let r, err = null
  try { r = roundtrip(args) } catch (e) { err = e.message }
  const same = !err && stableStringify(args) === stableStringify(r.back.arguments)
  ok(name, same, err || `\n      in : ${stableStringify(args)}\n      out: ${stableStringify(r && r.back.arguments)}`)
}

console.log('\n[B] 工具名与 meta\n')
{
  const r = roundtrip({}, { id: 'c1', in: 't1', of: 't1' })
  ok('工具名一致', r.back.name === 'net_probe')
  ok('args 在行里是 x:', r.line.includes('args:x='), r.line)
  ok('行可读', r.line.includes('tool:s=net_probe'), r.line)
  let threw = false
  try { toolCallToRecord({}) } catch { threw = true }
  ok('缺工具名抛错', threw)
}

console.log('\n[C] 循环引用拒绝\n')
{
  const a = {}; a.self = a
  let threw = false
  try { roundtrip(a) } catch { threw = true }
  ok('循环引用抛错', threw)
}

console.log('\n[D] 旧格式兼容：v0.2 的 arg.* 平铺仍可读\n')
{
  const oldLine = '3  cls=call/1 arg.url:s="https://a.b" id:s=c1 in:s=t1 tool:s=x end'
  const rec = flatten(parseLine(oldLine))
  ok('旧 arg.url 读出', rec['arg.url'] === 'https://a.b', JSON.stringify(rec))
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
