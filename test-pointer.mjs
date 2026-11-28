// test-pointer.mjs —— 统一寻址：seq#字段/路径
import fs from 'node:fs'
import { parsePtr, getAt, shapeOf, sampleOf, resolvePtr } from './pointer.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[1] 解析指针\n')
{
  const a = parsePtr('a27#/0/name')
  ok('工件指针', a.kind === 'art' && a.id === 'a27' && a.path.join('/') === '0/name', JSON.stringify(a))
  const b = parsePtr('27#args/url')
  ok('记录字段指针', b.kind === 'rec' && b.id === 27 && b.field === 'args' && b.path.join('/') === 'url', JSON.stringify(b))
  const c = parsePtr('27')
  ok('纯记录指针', c.kind === 'rec' && c.id === 27 && !c.field, JSON.stringify(c))
  const d = parsePtr('a1#/a~1b')
  ok('转义 ~1 还原为 /', d.path[0] === 'a/b', JSON.stringify(d.path))
}

console.log('\n[2] 取值\n')
{
  const doc = { list: [{ name: 'a' }, { name: 'b' }], n: 3 }
  ok('数组下标', getAt(doc, ['list', '1', 'name']) === 'b')
  ok('字段', getAt(doc, ['n']) === 3)
  let threw = false
  try { getAt(doc, ['list', '9']) } catch { threw = true }
  ok('越界抛错', threw)
  let threw2 = false
  try { getAt(doc, ['nope']) } catch { threw2 = true }
  ok('缺键抛错', threw2)
}

console.log('\n[3] 形状清单\n')
{
  ok('数组形状', shapeOf([{ a: 1, b: 'x' }]).startsWith('list[1] of obj{2}'), shapeOf([{ a: 1, b: 'x' }]))
  ok('对象形状', shapeOf({ name: 'x', bytes: 12 }).includes('name:string'), shapeOf({ name: 'x', bytes: 12 }))
  ok('空数组', shapeOf([]) === 'list[0]')
  ok('取样含下标', sampleOf([{ a: 1 }, { a: 2 }, { a: 3 }]).includes('0='), sampleOf([{ a: 1 }, { a: 2 }, { a: 3 }]))
}

console.log('\n[4] 端到端：记录内与工件内\n')
{
  const DIR = 'D:/ai content/ds/_out/elys-ptr'
  fs.rmSync(DIR, { recursive: true, force: true })
  fs.mkdirSync(DIR, { recursive: true })
  fs.writeFileSync(DIR + '/a5.json', JSON.stringify([{ name: 'x', bytes: 1 }, { name: 'y', bytes: 2 }]))
  const records = [
    { cls: 'call', seq: 3, tool: 'list_mjs', args: { url: 'https://a.b', opts: { deep: [10, 20] } } },
    { cls: 'art', seq: 4, id: 'a5', mime: 'application/json', bytes: 40, path: 'a5.json' },
  ]
  const artifact = (id) => (id === 'a5' ? { path: DIR + '/a5.json' } : null)
  const readFile = (f) => fs.readFileSync(f, 'utf8')

  const r1 = resolvePtr({ records, ptr: '3#args/opts/deep/1', artifact, readFile })
  ok('记录字段内取值', r1.ok && r1.value === 20, JSON.stringify(r1))

  const r2 = resolvePtr({ records, ptr: 'a5#/1/name', artifact, readFile })
  ok('工件内取值', r2.ok && r2.value === 'y', JSON.stringify(r2))

  const r3 = resolvePtr({ records, ptr: 'a5', artifact, readFile })
  ok('整份工件', r3.ok && Array.isArray(r3.value) && r3.value.length === 2)

  const r4 = resolvePtr({ records, ptr: '999#x', artifact, readFile })
  ok('不存在时报错', r4.ok === false, JSON.stringify(r4))
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
