// store.mjs —— ELYS 追加式存储
//
// 契约（规范 §7）：
//   · 只追加（O_APPEND），永不原地改
//   · 一行一条记录，行首 seq 单调递增
//   · 断流：半行丢弃并报告，不静默吞掉
//   · 索引：seq → 字节偏移锚点，可随时重建（不构成第二真源）
//
// 验收：杀掉进程后能尾读到最后一条完整记录。

import fs from 'node:fs'
import path from 'node:path'
import { serializeRecord, parseLine, flatten } from './line.mjs'
import { VERSION, checkRecord } from './spec.mjs'

const ANCHOR_EVERY = 1000

export class ElysStore {
  #fd
  #file
  #idxFile
  #lastSeq = 0
  #bytes = 0
  #anchors = [] // [{seq, offset}]

  constructor(file) {
    this.#file = file
    this.#idxFile = file + '.idx'
  }

  /* ---------- 打开 / 创建 ---------- */

  static create(file) {
    if (fs.existsSync(file)) throw new Error('exists: ' + file)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, VERSION + '\n', 'utf8')
    return ElysStore.open(file)
  }

  static open(file) {
    if (!fs.existsSync(file)) throw new Error('not found: ' + file)
    const head = fs.readFileSync(file, 'utf8').slice(0, 32).split('\n')[0].trim()
    if (head && !head.startsWith('elys/')) {
      throw new Error(`not an ELYS file (header="${head}")`)
    }
    const st = new ElysStore(file)
    st.#openFd()
    st.#scanTail()
    st.#loadIndex()
    return st
  }

  #openFd() {
    this.#fd = fs.openSync(this.#file, 'a+') // 追加写 + 可读
  }

  /* ---------- 定位最后一条完整记录 ---------- */

  #scanTail() {
    const size = fs.fstatSync(this.#fd).size
    this.#bytes = size
    if (size === 0) return
    // 从文件尾向后逐块扫描，直到找到一条完整记录的行头。
    // 不能用固定窗口：单条记录可能超过窗口（args 可存大 JSON），
    // 那样会错过 lastSeq → 下次 append 重复分配 seq。
    let pos = size
    let carry = ''
    const CHUNK = 256 * 1024
    // 文件尾无换行 → 最后一行是未完成的半行，必须跳过（否则 lastSeq 会被污染）
    const lastByte = Buffer.alloc(1)
    fs.readSync(this.#fd, lastByte, 0, 1, size - 1)
    let skipTail = lastByte[0] !== 0x0a
    while (pos > 0) {
      const take = Math.min(CHUNK, pos)
      pos -= take
      const buf = Buffer.alloc(take)
      fs.readSync(this.#fd, buf, 0, take, pos)
      const text = buf.toString('utf8') + carry
      const lines = text.split('\n')
      const keepFirst = pos > 0
      const complete = keepFirst ? lines.slice(1) : lines
      if (skipTail && complete.length) { complete.pop(); skipTail = false }
      carry = lines[0]
      for (let i = complete.length - 1; i >= 0; i--) {
        const ln = complete[i].trim()
        if (!ln || ln.startsWith('elys/')) continue
        const m = ln.match(/^(\d+)\s/)
        if (m) { this.#lastSeq = Number(m[1]); return }
      }
    }
  }

  /* ---------- 索引 ---------- */

  #loadIndex() {
    if (!fs.existsSync(this.#idxFile)) return
    const lines = fs.readFileSync(this.#idxFile, 'utf8').split('\n')
    for (const ln of lines) {
      const m = ln.match(/^(\d+)\t(\d+)$/)
      if (m) this.#anchors.push({ seq: Number(m[1]), offset: Number(m[2]) })
    }
  }

  rebuildIndex() {
    this.#anchors = []
    let offset = VERSION.length + 1
    const data = fs.readFileSync(this.#file, 'utf8')
    for (const raw of data.split('\n')) {
      if (!raw) continue
      const m = raw.match(/^(\d+)\s/)
      if (m && Number(m[1]) % ANCHOR_EVERY === 1) {
        this.#anchors.push({ seq: Number(m[1]), offset })
      }
      offset += Buffer.byteLength(raw, 'utf8') + 1
    }
    this.#writeIndex()
    return this.#anchors.length
  }

  #writeIndex() {
    const body = this.#anchors.map((a) => `${a.seq}\t${a.offset}`).join('\n') + '\n'
    fs.writeFileSync(this.#idxFile, body, 'utf8')
  }

  /* ---------- 写 ---------- */

  /** @returns {number} 分配的 seq */
  append(rec, { validate = false } = {}) {
    if (validate) {
      const errs = checkRecord(rec)
      if (errs.length) throw new Error('invalid record: ' + errs.join('; '))
    }
    const seq = this.#lastSeq + 1
    const line = serializeRecord(seq, rec) + '\n'
    fs.writeSync(this.#fd, line, null, 'utf8')
    if (seq % ANCHOR_EVERY === 1) {
      this.#anchors.push({ seq, offset: this.#bytes })
      this.#writeIndex()
    }
    this.#bytes += Buffer.byteLength(line, 'utf8')
    this.#lastSeq = seq
    return seq
  }

  appendMany(recs) {
    const out = []
    for (const r of recs) out.push(this.append(r))
    return out
  }

  sync() { fs.fsyncSync(this.#fd) }

  /* ---------- 读 ---------- */

  get file() { return this.#file }
  get lastSeq() { return this.#lastSeq }
  get bytes() { return this.#bytes }

  readAll() {
    // 分块读，避免大文件一次进内存（每块 4 MB）
    const CHUNK = 4 * 1024 * 1024
    const size = fs.fstatSync(this.#fd).size
    const out = []
    let pos = 0
    let carry = ''
    const buf = Buffer.alloc(CHUNK)
    while (pos < size) {
      const n = fs.readSync(this.#fd, buf, 0, Math.min(CHUNK, size - pos), pos)
      if (n <= 0) break
      pos += n
      const text = carry + buf.toString('utf8', 0, n)
      const lines = text.split('\n')
      carry = lines.pop() // 最后一段可能不完整，留到下一块
      for (const raw of lines) {
        const ln = raw.trim()
        if (!ln || ln.startsWith('elys/')) continue
        try { out.push(flatten(parseLine(ln))) } catch { /* 坏行跳过，由 recover 报告 */ }
      }
    }
    const last = carry.trim()
    if (last && !last.startsWith('elys/')) {
      try { out.push(flatten(parseLine(last))) } catch {}
    }
    return out
  }

  /** 尾读最近 n 条（走索引，不扫全文件） */
  tail(n = 1) {
    const size = fs.fstatSync(this.#fd).size
    const back = Math.min(size, 512 * 1024)
    const buf = Buffer.alloc(back)
    fs.readSync(this.#fd, buf, 0, back, size - back)
    const text = buf.toString('utf8')
    const lines = text.split('\n').filter((l) => l.trim() && !l.startsWith('elys/'))
    const picked = lines.slice(-n)
    return picked.map((l) => flatten(parseLine(l)))
  }

  readFrom(seq) {
    return this.readAll().filter((r) => r.seq >= seq)
  }

  /* ---------- 恢复 ---------- */

  /**
   * 检测并处理断流：如果文件末尾是半行（无换行），把它截掉并报告。
   * 返回 { truncated: bool, bytes: number, partial: string, lastGoodSeq: number }
   */
  recover({ repair = true } = {}) {
    const size = fs.fstatSync(this.#fd).size
    if (size === 0) return { truncated: false, bytes: 0, partial: '', lastGoodSeq: 0 }
    const back = Math.min(size, 64 * 1024)
    const buf = Buffer.alloc(back)
    fs.readSync(this.#fd, buf, 0, back, size - back)
    const text = buf.toString('utf8')
    if (text.endsWith('\n') || size === 0) {
      return { truncated: false, bytes: 0, partial: '', lastGoodSeq: this.#lastSeq }
    }
    const cut = text.lastIndexOf('\n')
    // 若尾窗内找不到换行，说明半行可能超过窗口，无法定位边界 —— 拒绝修复，只报告
    if (cut < 0) {
      return { truncated: true, bytes: -1, partial: text.slice(0, 200) + '…', lastGoodSeq: this.#lastSeq, refused: 'partial exceeds recovery window' }
    }
    const partial = text.slice(cut + 1)
    const keep = size - Buffer.byteLength(partial, 'utf8')
    if (repair) {
      // Windows: 以 'a+' 打开的句柄不允许 ftruncate（EPERM）。
      // 必须换一个 'r+' 句柄截断，再切回追加句柄。
      fs.closeSync(this.#fd)
      const rw = fs.openSync(this.#file, 'r+')
      try { fs.ftruncateSync(rw, keep) } finally { fs.closeSync(rw) }
      this.#openFd()
      this.#bytes = keep
      this.#scanTail()
    }
    return {
      truncated: true,
      bytes: Buffer.byteLength(partial, 'utf8'),
      partial: partial.slice(0, 200),
      lastGoodSeq: this.#lastSeq,
    }
  }

  close() {
    try { this.sync() } catch {}
    try { fs.closeSync(this.#fd) } catch {}
  }
}

export default ElysStore
