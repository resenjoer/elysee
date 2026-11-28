// line.mjs —— ELYS 行编码/解码（v0.1.2）
//
// 一行 = "<seq>  <marks> end"
// 字段 = name=value 或 name:type=value（如 val:s="x"）
//
// 关键约束：
//   · 序列化必须是确定性的（字段按名排序）—— 否则往返字节不等，无法做 golden 测试
//   · btn 类型必须能还原（Number/Boolean/时间戳），否则 parse→serialize 会退化成 s
//   · seq 是行地址，不是字段，序列化时必须剔除

import { CLASSIFIERS, ENUM_FIELDS } from './spec.mjs'

/* ---------- 值编解码 ---------- */

export function encodeValue(v) {
  if (v === undefined) return null          // 未定义：跳过该字段
  if (v === null) return ['z', 'null']    // 空值：必须落盘，否则往返会静默丢字段
  if (typeof v === 'boolean') return ['b', v ? 'true' : 'false']
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('non-finite number')
    return ['n', String(v)]   // v0.2：整数与浮点统一
  }
  if (v instanceof Date) return ['t', v.toISOString()]
  if (typeof v === 'string') return ['s', v]
  if (Array.isArray(v) || (v !== null && typeof v === 'object')) {
    return ['x', canonicalStringify(v)]
  }
  throw new Error('unsupported value type: ' + typeof v)
}

/** 规范 JSON：键递归排序、环检测。用于 x: 复合类型的编码。 */
export function canonicalStringify(v, _seen = new Set()) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (_seen.has(v)) throw new Error('circular structure cannot be encoded')
  _seen.add(v)
  let out
  if (Array.isArray(v)) out = '[' + v.map((x) => canonicalStringify(x, _seen)).join(',') + ']'
  else {
    out = '{' + Object.keys(v).sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalStringify(v[k], _seen))
      .join(',') + '}'
  }
  _seen.delete(v)
  return out
}

export const needQuote = (s) => s === '' || /[\s"=]/.test(s)

// 换行必须转义：一行一条记录是分帧前提，值里带裸换行会撕裂记录（曾导致静默丢记录）
export const quote = (s) =>
  '"' +
  s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n') +
  '"'

export const unquote = (s) =>
  s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"'
    ? s.slice(1, -1).replace(/\\(n|r|.)/g, (_, c) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c))
    : s

/* ---------- 记录 → 行 ---------- */

const RESERVED = new Set(['cls', 'v', 'seq', 'types'])

/**
 * @param {number} seq
 * @param {{cls:string, [k:string]:any, types?:Record<string,string>}} rec
 */
export function serializeRecord(seq, rec) {
  const cls = rec.cls
  if (!cls) throw new Error('record must have cls')
  const ver = rec.v ?? CLASSIFIERS[cls]?.ver ?? 1
  const forced = rec.types || {}

  const keys = Object.keys(rec)
    .filter((k) => !RESERVED.has(k))
    .sort() // 确定性

  const parts = [`cls=${cls}/${ver}`]
  const enumMap = ENUM_FIELDS[cls] || {}
  for (const k of keys) {
    const v = rec[k]
    // D2：枚举字段裸写（status=ok），省前缀、便于按位置定位与人工编辑
    if (enumMap[k] && typeof v === 'string') { parts.push(`${k}=${v}`); continue }
    let type = forced[k]
    let enc
    if (type === 't' && typeof v === 'string') enc = ['t', v] // 保持原类型
    else enc = encodeValue(v)
    if (!enc) continue
    const [ty, text] = enc
    const body = ty === 's' && needQuote(text) ? quote(text) : text
    parts.push(`${k}:${ty}=${body}`)
  }
  parts.push('end')
  return `${seq}  ${parts.join(' ')}`
}

/* ---------- 行 → 记录 ---------- */

export function parseLine(line) {
  const s = line.trim()
  const m = s.match(/^(\d+)\s+(.*)$/)
  if (!m) throw new Error('missing seq: ' + line.slice(0, 40))
  const seq = Number(m[1])
  let rest = m[2]
  if (!/\bend$/.test(rest)) throw new Error('line not terminated by end: ' + seq)
  rest = rest.replace(/\s+end$/, '')

  const rec = { seq, clsv: 1, fields: {}, types: {} }
  const tokens = []
  let cur = ''
  let inQ = false
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i]
    if (c === '"' && rest[i - 1] !== '\\') inQ = !inQ
    if (c === ' ' && !inQ) { if (cur) tokens.push(cur); cur = ''; continue }
    cur += c
  }
  if (cur) tokens.push(cur)

  for (const tk of tokens) {
    const mm = tk.match(/^([\w.$-]+)(?::([a-z]))?=(.*)$/)
    if (!mm) throw new Error(`bad token "${tk}" in seq ${seq}`)
    let [, name, type, rawVal] = mm
    if (!type) {
      const legacy = String(rawVal).match(/^([sfitbxn]):(.*)$/s)
      if (legacy) { type = legacy[1]; rawVal = legacy[2] }
    }
    let val = unquote(rawVal)
    if (type === 'n' || type === 'i' || type === 'f') val = Number(val)   // i/f 为 v0.1 旧文件兼容
    else if (type === 'b') val = val === 'true'
    else if (type === 'z') val = null
    else if (type === 'x') { try { val = JSON.parse(val) } catch { /* 坏 JSON 保留原串，交给校验器 */ } }
    // t 保留 ISO 字符串，但记下类型，供再序列化还原

    if (name === 'cls') {
      const cm = String(val).match(/^([a-z]+)(?:\/(\d+))?$/)
      rec.cls = cm ? cm[1] : String(val)
      rec.clsv = cm && cm[2] ? Number(cm[2]) : 1
    } else {
      rec.fields[name] = val
      if (type) rec.types[name] = type
    }
  }
  return rec
}

/** 记录 → 扁平对象（带 types，供无损再序列化） */
export function flatten(rec) {
  return { cls: rec.cls, v: rec.clsv ?? 1, seq: rec.seq, ...rec.fields, types: rec.types }
}
