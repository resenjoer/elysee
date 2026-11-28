// attenuation.mjs —— ELYS ⇄ JSON 的信息衰减实测
//
// 定义：衰减 = 转成 JSON 再转回 ELYS 后，与原记录**逐字节不同**，或某类信息无法判断。
//
// 两种转换：
//   naive  直接 JSON.stringify（丢类型表）
//   typed  附带 _types 类型表（保留每个字段的 ELYS 类型）
//
// 输出：衰减条数、涉及字段、字节开销。

import fs from 'node:fs'
import { parseLine, flatten, serializeRecord } from './line.mjs'

const FILE = process.argv[2] || 'E:/repo-vault/notes/elys-v0.1/examples/demo.elys'
const text = fs.readFileSync(FILE, 'utf8')

const lines = text.split('\n').filter((l) => l.trim() && !l.startsWith('elys/'))
const recs = lines.map((l) => flatten(parseLine(l)))

/* ---------- 两种转换 ---------- */

/** 朴素：只保留值 */
const toJsonNaive = (r) => {
  const { types, ...rest } = r
  return rest
}

/** 带类型表：值 + 每字段的 ELYS 类型 */
const toJsonTyped = (r) => {
  const { types, ...rest } = r
  return { ...rest, _types: types }
}

/** JSON → ELYS 记录（供 serializeRecord 用） */
const fromJson = (j) => {
  const { _types, ...rest } = j
  return { ...rest, types: _types || {} }
}

/* ---------- 度量 ---------- */

function roundtrip(rec, toJson, label) {
  const seq = rec.seq
  const before = serializeRecord(seq, rec)
  const json = toJson(rec)
  const jsonStr = JSON.stringify(json)
  const back = serializeRecord(seq, fromJson(JSON.parse(jsonStr)))
  return { seq, ok: before === back, before, back, jsonSize: jsonStr.length }
}

function analyze(name, toJson) {
  const rows = recs.map((r) => roundtrip(r, toJson, name))
  const bad = rows.filter((r) => !r.ok)
  const origSize = recs.reduce((n, r) => n + serializeRecord(r.seq, r).length, 0)
  const jsonSize = rows.reduce((n, r) => n + r.jsonSize, 0)
  return { name, total: rows.length, bad, origSize, jsonSize }
}

console.log('=== ELYS → JSON 衰减实测 ===')
console.log(`账本：${FILE}`)
console.log(`记录：${recs.length} 条\n`)

const naive = analyze('naive', toJsonNaive)
const typed = analyze('typed', toJsonTyped)

const report = (a) => {
  const pct = ((a.bad.length / a.total) * 100).toFixed(0)
  console.log(`[${a.name}]`)
  console.log(`  逐字节还原：${a.total - a.bad.length}/${a.total} 条一致（衰减 ${a.bad.length} 条，${pct}%）`)
  console.log(`  体积：ELYS ${a.origSize} 字符 → JSON ${a.jsonSize} 字符（${((a.jsonSize / a.origSize) * 100).toFixed(0)}%）`)
  if (a.bad.length) {
    console.log('  差异样例：')
    for (const b of a.bad.slice(0, 3)) {
      console.log(`    seq ${b.seq}`)
      console.log(`      原: ${b.before}`)
      console.log(`      回: ${b.back}`)
    }
  }
  console.log('')
}

report(naive)
report(typed)

/* ---------- 分类：哪些信息会丢 ---------- */

console.log('=== 信息类别逐项判定 ===\n')
const checks = [
  ['字符串值', '无损', 'JSON string ↔ ELYS s:'],
  ['布尔值', '无损', 'JSON bool ↔ ELYS b:'],
  ['空值', '无损', 'JSON null ↔ ELYS z:'],
  ['整数', '**有损**', 'JSON 只有 number；1 与 1.0 无法区分，回写时按 isInteger 猜类型'],
  ['浮点', '**有损**', '整数值的浮点（如 2.0）会退化为 i:'],
  ['时间', '**类型丢失**', 'ELYS t: 变 JSON 字符串，回写只能靠 _types 恢复'],
  ['字段顺序', '有损', 'JSON 对象无序；本实现按名排序，故稳定'],
  ['行序', '无损', '数组顺序 + seq 显式'],
  ['分类器版本', '无损', 'cls + v 字段'],
  ['嵌套结构', '**结构差异**', 'ELYS 扁平 arg.url；JSON 可嵌套，需展开约定'],
  ['引用完整性', '**不在数据里**', '校验器保证，JSON 本身不检查'],
]

for (const [k, v, note] of checks) {
  console.log(`  ${k.padEnd(10)} ${v.padEnd(12)} ${note}`)
}

/* ---------- 结论 ---------- */

console.log('\n=== 结论 ===')
const naiveLoss = naive.bad.length
console.log(`  朴素转换：${recs.length} 条里 ${naiveLoss} 条还原不一致`)
console.log(`  带类型表：${recs.length - typed.bad.length}/${recs.length} 条一致${typed.bad.length === 0 ? '（**无损**）' : ''}`)
console.log(`  代价：JSON 体积为 ELYS 的 ${((typed.jsonSize / typed.origSize) * 100).toFixed(0)}%（多出的主要是引号与 _types）`)
