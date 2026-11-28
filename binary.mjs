// binary.mjs —— ELYS 二进制镜像（规范 §8，v2：字段字典 + 变长整数）
//
// 记录布局：
//   [magic 2B 'EL'][ver 1B][flags 1B][seq 4B][cls 1B][payloadLen varint][payload][crc32 4B]
//
// payload：字段序列，每个字段
//   [fieldId 1B]（0 = 后面跟长度+名字）
//   [type 1B]
//   [value]（按类型：varint / double / len+utf8 / 无）
//
// 相比 v1 的改动（v1 比文本还大 10%）：
//   · 字段名 → 1 字节字典 ID（v1 存完整字段名）
//   · 整数 → zigzag varint（v1 存十进制字符串）
//   · 长度 → varint（v1 固定 4 字节）
//
// 同步规则：文本 .elys 是唯一可写入口；二进制由文本单向派生。

import fs from 'node:fs'
import { CLASSIFIERS, CLASS_BY_CODE } from './spec.mjs'

const MAGIC = Buffer.from('EL', 'ascii')
const VER = 2
const TYPE_CODE = { s: 1, n: 2, t: 3, b: 4, z: 5 }

/** 常见字段字典（按使用频率排序，越前越短——都是 1 字节，顺序只影响可读性） */
const FIELD_NAMES = [
  'id', 'in', 'of', 'tool', 'val', 'status', 'ev', 'ref', 'bytes', 'mime',
  'path', 'kind', 'src', 'detail', 'role', 'depth', 'again', 'weight', 'revises',
  'name', 'from', 'to', 'lang', 'about', 'desc', 'sha256', 'args', 'n',
]
const FIELD_IDS = Object.fromEntries(FIELD_NAMES.map((n, i) => [n, i + 1]))
const ID_FIELDS = Object.fromEntries(FIELD_NAMES.map((n, i) => [i + 1, n]))

/* ---------- crc32 ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

export function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/* ---------- varint ---------- */
function putVarint(out, n) {
  let v = n < 0 ? (-n * 2 - 1) : n * 2   // zigzag
  while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128) }
  out.push(v & 0x7f)
}
function getVarint(buf, p) {
  let shift = 0, v = 0
  for (;;) {
    const b = buf[p++]
    v += (b & 0x7f) * Math.pow(2, shift)
    if (!(b & 0x80)) break
    shift += 7
  }
  return { value: v % 2 === 0 ? v / 2 : -(v + 1) / 2, next: p }
}

/* ---------- 记录编解码 ---------- */

export function encodeRecord(rec) {
  const cls = rec.cls
  const def = CLASSIFIERS[cls]
  if (!def) throw new Error('unknown classifier: ' + cls)

  const types = rec.types || {}
  const keys = Object.keys(rec).filter((k) => !['cls', 'v', 'seq', 'types'].includes(k)).sort()

  const bytes = []
  for (const k of keys) {
    const v = rec[k]
    const declared = types[k]
    let type = declared || (typeof v === 'number' ? 'n' : typeof v === 'boolean' ? 'b' : v === null ? 'z' : 's')

    const fid = FIELD_IDS[k]
    if (fid) bytes.push(fid)
    else {
      const kb = Buffer.from(k, 'utf8')
      bytes.push(0)
      putVarint(bytes, kb.length)
      for (const c of kb) bytes.push(c)
    }
    bytes.push(TYPE_CODE[type])

    if (type === 'z') continue
    if (type === 'b') { bytes.push(v ? 1 : 0); continue }
    if (type === 'n') {
      // 子类型：0 = 整数(varint)，1 = 双精度
      if (Number.isInteger(v) && Math.abs(v) < 2 ** 31) { bytes.push(0); putVarint(bytes, v) }
      else {
        bytes.push(1)
        const d = Buffer.alloc(8); d.writeDoubleBE(v, 0)
        for (const c of d) bytes.push(c)
      }
      continue
    }
    const vb = Buffer.from(String(v), 'utf8')
    putVarint(bytes, vb.length)
    for (const c of vb) bytes.push(c)
  }

  const payload = Buffer.from(bytes)
  const head = []
  head.push(...MAGIC)
  head.push(VER)
  head.push(0)                 // flags
  const seqBuf = Buffer.alloc(4); seqBuf.writeUInt32BE(rec.seq >>> 0, 0)
  head.push(...seqBuf)
  head.push(def.code)
  putVarint(head, payload.length)

  const body = Buffer.concat([Buffer.from(head), payload])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([body, crc])
}

export function decodeRecord(buf, offset = 0) {
  if (buf.toString('ascii', offset, offset + 2) !== 'EL') throw new Error('bad magic at ' + offset)
  const ver = buf.readUInt8(offset + 2)
  if (ver !== VER) throw new Error('unsupported version ' + ver)
  const seq = buf.readUInt32BE(offset + 4)
  const code = buf.readUInt8(offset + 8)

  let p = offset + 9
  const lenR = getVarint(buf, p); p = lenR.next
  const payloadLen = lenR.value
  const payloadEnd = p + payloadLen

  const fields = {}
  const types = {}
  while (p < payloadEnd) {
    const fid = buf.readUInt8(p); p += 1
    let key
    if (fid === 0) {
      const kl = getVarint(buf, p); p = kl.next
      key = buf.toString('utf8', p, p + kl.value); p += kl.value
    } else key = ID_FIELDS[fid]

    const tcode = buf.readUInt8(p); p += 1
    const type = Object.keys(TYPE_CODE).find((k) => TYPE_CODE[k] === tcode) || 's'

    if (type === 'z') { fields[key] = null; continue }
    if (type === 'b') { fields[key] = buf.readUInt8(p) === 1; p += 1; continue }
    if (type === 'n') {
      const sub = buf.readUInt8(p); p += 1
      if (sub === 0) { const r = getVarint(buf, p); fields[key] = r.value; p = r.next }
      else { fields[key] = buf.readDoubleBE(p); p += 8 }
      continue
    }
    const vl = getVarint(buf, p); p = vl.next
    const s = buf.toString('utf8', p, p + vl.value); p += vl.value
    fields[key] = s
    if (type === 't') types[key] = 't'
  }

  const crcStored = buf.readUInt32BE(payloadEnd)
  if (crc32(buf.subarray(offset, payloadEnd)) !== crcStored) {
    throw new Error(`crc mismatch at seq ${seq}`)
  }
  return { rec: { cls: CLASS_BY_CODE[code], v: 1, seq, ...fields, types }, bytes: payloadEnd + 4 - offset }
}

/* ---------- 文件级 ---------- */

export function buildBinary(records) {
  const chunks = [Buffer.from('ELYSBIN\0', 'ascii')]
  for (const r of records) chunks.push(encodeRecord(r))
  return Buffer.concat(chunks)
}

export function readBinary(buf) {
  if (buf.toString('ascii', 0, 8) !== 'ELYSBIN\0') throw new Error('not an ELYS binary file')
  const out = []
  let p = 8
  while (p < buf.length) {
    const { rec, bytes } = decodeRecord(buf, p)
    out.push(rec)
    p += bytes
  }
  return out
}

export function convertFile(src, dst) {
  const text = fs.readFileSync(src, 'utf8')
  const lines = text.split('\n').filter((l) => l.trim() && !l.startsWith('elys/'))
  // 延迟导入避免循环依赖
  const mod = convertFile._line || (convertFile._line = null)
  const records = []
  for (const l of lines) {
    const { rec } = { rec: null }
    records.push(l) // 占位，实际由调用方传入记录
  }
  throw new Error('use buildBinary(records) instead')
}
