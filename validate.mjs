// validate.mjs —— .elys 行级校验器（v0.1.1）
// 用法: node validate.mjs <file.elys>
//
// 字段语法：name=value  或  name:type=value（如 val:s="x"）
// 引用规则（两级）：
//   in / of     必须向后引用（结构性从属，父先于子）
//   ev / ref    允许向前引用（注解性引用），文件末尾统一解析
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLASSIFIERS, ENUMS, VERSION } from './spec.mjs'

const REQUIRED_ENUM = {
  'ret.status': ENUMS.retStatus,
  'ev.kind': ENUMS.evKind,
  'tool.effects': ENUMS.toolEffects,
  'msg.role': ENUMS.role,
  'rel.kind': ENUMS.relKind,
}

const BACKWARD_REFS = ['in', 'of', 'about']
const FORWARD_REFS = ['ev', 'ref']

const fieldRe = (name) =>
  new RegExp(`(?:^|\\s)${name.replace('.', '\\.').replace('*', '[\\w.-]*')}(?::[a-z])?=`)

const valueRe = (name) =>
  new RegExp(`(?:^|\\s)${name}(?::[a-z])?=([\\w.:-]+)`)

export function validate(text) {
  const lines = text.split(/\r?\n/)
  const errors = []
  const warnings = []
  const ids = new Set()
  const pending = [] // 前向引用待解析
  let lastSeq = 0
  let count = 0

  const header = lines.find((l) => l.trim().startsWith('elys/'))
  if (!header) errors.push('缺少头行 elys/<version>')
  else if (header.trim() !== VERSION) warnings.push(`头行版本 ${header.trim()} ≠ ${VERSION}`)

  lines.forEach((raw, idx) => {
    const ln = raw.trim()
    if (!ln || ln.startsWith('elys/') || ln.startsWith('#')) return
    const lnNo = idx + 1
    count++

    const seqM = ln.match(/^(\d+)\s+/)
    if (!seqM) errors.push(`line${lnNo}: 缺行首 seq`)
    else {
      const seq = Number(seqM[1])
      if (seq <= lastSeq) errors.push(`line${lnNo}: seq ${seq} 非递增（上一条 ${lastSeq}）`)
      lastSeq = seq
    }
    if (!/\bend$/.test(ln)) errors.push(`line${lnNo}: 未以 end 收束`)

    const clsM = ln.match(/\bcls=([a-z]+)(?:\/(\d+))?/)
    const opM = ln.match(/\bop=([a-z]+)/)
    if (!clsM && !opM) { errors.push(`line${lnNo}: 既无 cls 也无 op`); return }
    if (opM) return

    const [, name, ver] = clsM
    const def = CLASSIFIERS[name]
    if (!def) { errors.push(`line${lnNo}: 未知分类器 ${name}`); return }
    if (!ver) warnings.push(`line${lnNo}: ${name} 缺版本号`)

    for (const f of def.required) {
      if (!fieldRe(f).test(ln)) errors.push(`line${lnNo}: ${name} 缺必填 ${f}`)
    }

    for (const [key, allowed] of Object.entries(REQUIRED_ENUM)) {
      const [c, f] = key.split('.')
      if (c !== name) continue
      const m = ln.match(new RegExp(`(?:^|\\s)${f}(?::[a-z])?=([a-z]+)`))
      if (m && !allowed.includes(m[1])) errors.push(`line${lnNo}: ${key}=${m[1]} 不在枚举内`)
    }

    if (/\bof=\d+#/.test(ln)) errors.push(`line${lnNo}: of 不得用地址（应为 id）`)
    if (/=[a-z]:/.test(ln)) warnings.push(`line${lnNo}: 类型前缀写在等号后（应为 name:type=）`)

    const idM = ln.match(/(?:^|\s)id(?::[a-z])?=([\w-]+)/)
    const selfId = idM ? idM[1] : null
    if (selfId) ids.add(selfId)

    for (const f of BACKWARD_REFS) {
      const m = ln.match(valueRe(f))
      if (!m) continue
      const t = m[1]
      if (t.startsWith('nothere')) continue
      if (!ids.has(t)) errors.push(`line${lnNo}: ${f}=${t} 必须向后引用（该 id 尚未出现）`)
    }
    // 多值引用 about.1 / about.2 同样必须向后（巩固器会写这种形态）
    for (const m of ln.matchAll(/(?:^|\s)about\.[\w.-]+(?::[a-z])?=([\w.-]+)/g)) {
      if (m[1].startsWith('nothere') || ids.has(m[1])) continue
      errors.push(`line${lnNo}: about.*=${m[1]} 必须向后引用（该 id 尚未出现）`)
    }
    for (const f of FORWARD_REFS) {
      const m = ln.match(valueRe(f))
      if (!m) continue
      const t = m[1]
      if (t.startsWith('nothere') || ids.has(t)) continue
      pending.push({ lnNo, f, id: t })
    }
  })

  for (const p of pending) {
    if (!ids.has(p.id)) warnings.push(`line${p.lnNo}: ${p.f}=${p.id} 全文未定义（应写 nothere:${p.id}）`)
  }

  return { ok: errors.length === 0, count, errors, warnings }
}

// 仅当本文件被直接执行时才跑 CLI（被 import 时不执行）
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain && process.argv[2]) {
  const r = validate(fs.readFileSync(process.argv[2], 'utf8'))
  console.log(`记录 ${r.count} 条 | 错误 ${r.errors.length} | 警告 ${r.warnings.length}`)
  for (const e of r.errors) console.log('  ✗ ' + e)
  for (const w of r.warnings) console.log('  ! ' + w)
  console.log(r.ok ? '✅ 通过' : '❌ 未通过')
  process.exit(r.ok ? 0 : 1)
}
