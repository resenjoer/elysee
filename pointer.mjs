// pointer.mjs —— 统一寻址：seq 定位记录，# 后面是值内路径
//
// 一套词汇，三层定位：
//   27                  → 记录 27
//   27#args             → 记录 27 的 args 字段
//   27#args/0/name      → args 里第 0 个元素的 name
//   a27#/0/name         → 工件 a27（= 某条 ret 的 ref）的第 0 个元素的 name
//
// 为什么需要它：x: 复合类型的值是"黑盒字符串"，ELYS 只能指到字段。
// 这个模块把指针延伸进黑盒内部。**不是替代 ELYS，是补它的一层。**

/* ---------- 解析 ---------- */

/**
 * @param {string} s 指针字符串
 * @returns {{kind:'rec'|'art', id:string|number, field?:string, path:string[]}}
 */
export function parsePtr(s) {
  const raw = String(s || '').trim()
  if (!raw) throw new Error('empty pointer')

  const hash = raw.indexOf('#')
  const head = hash >= 0 ? raw.slice(0, hash) : raw
  const tail = hash >= 0 ? raw.slice(hash + 1) : ''

  const isArt = /^[a-z]/i.test(head) && /[a-z]/i.test(head)   // 字母开头 → 工件 id
  const id = isArt ? head : Number(head)
  if (!isArt && !Number.isInteger(id)) throw new Error('bad pointer head: ' + head)

  let field
  let pathPart = tail
  if (tail && !tail.startsWith('/')) {
    // 27#args/0/name → 先取字段
    const i = tail.indexOf('/')
    field = i < 0 ? tail : tail.slice(0, i)
    pathPart = i < 0 ? '' : tail.slice(i)
  }

  const path = pathPart.split('/').filter((x) => x !== '')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'))

  return { kind: isArt ? 'art' : 'rec', id, field, path }
}

/* ---------- 取值 ---------- */

export function getAt(value, path) {
  let cur = value
  for (const seg of path) {
    if (cur === null || cur === undefined) throw new Error('path hits null at: ' + seg)
    if (Array.isArray(cur)) {
      const i = Number(seg)
      if (!Number.isInteger(i) || i < 0 || i >= cur.length) throw new Error(`index out of range: ${seg}`)
      cur = cur[i]
    } else if (typeof cur === 'object') {
      if (!(seg in cur)) throw new Error('no such key: ' + seg)
      cur = cur[seg]
    } else {
      throw new Error('cannot descend into ' + typeof cur + ' at: ' + seg)
    }
  }
  return cur
}

/* ---------- 形状描述（清单） ---------- */

/** 生成"形状清单"：模型据此知道里面长什么样，而不必读全文 */
export function shapeOf(v, depth = 0) {
  if (v === null) return 'null'
  if (Array.isArray(v)) {
    if (!v.length) return 'list[0]'
    const inner = depth < 1 ? shapeOf(v[0], depth + 1) : '…'
    return `list[${v.length}] of ${inner}`
  }
  if (typeof v === 'object') {
    const keys = Object.keys(v)
    if (!keys.length) return 'obj{}'
    if (depth >= 1) return `obj{${keys.length}}`
    const parts = keys.slice(0, 6).map((k) => `${k}:${shapeOf(v[k], depth + 1)}`)
    return `obj{${keys.length}} {${parts.join(', ')}${keys.length > 6 ? ', …' : ''}}`
  }
  return typeof v
}

/** 首尾取样：让模型看到具体是什么样子 */
export function sampleOf(v, max = 2) {
  if (Array.isArray(v)) {
    const s = []
    for (let i = 0; i < Math.min(max, v.length); i++) s.push(`${i}=${brief(v[i])}`)
    if (v.length > max) s.push(`… ${v.length - max} more`)
    return s.join(' ')
  }
  if (v && typeof v === 'object') return brief(v)
  return String(v)
}

function brief(v) {
  if (v === null || typeof v !== 'object') return String(v)
  const s = JSON.stringify(v)
  return s.length > 80 ? s.slice(0, 77) + '…' : s
}

/* ---------- 解析到值 ---------- */

/**
 * @param {object} o
 * @param {object[]} o.records 账本记录
 * @param {string} o.ptr 指针
 * @param {(id:string)=>({path:string, mime?:string})} [o.artifact] 工件 id → 文件信息
 * @param {(file:string)=>string} [o.readFile] 读文件
 */
export function resolvePtr({ records, ptr, artifact, readFile }) {
  const p = parsePtr(ptr)

  if (p.kind === 'art') {
    if (!artifact || !readFile) return { ok: false, error: 'artifact reader not provided' }
    const info = artifact(String(p.id))
    if (!info) return { ok: false, error: 'no such artifact: ' + p.id }
    let doc
    const text = readFile(info.path)
    try { doc = JSON.parse(text) } catch { return { ok: false, error: 'artifact is not JSON; use offset/limit' } }
    const value = p.path.length ? getAt(doc, p.path) : doc
    return { ok: true, value, kind: 'art', ptr: ptr }
  }

  const rec = records.find((r) => r.seq === p.id)
  if (!rec) return { ok: false, error: 'no such seq: ' + p.id }
  let base = rec
  if (p.field) {
    if (!(p.field in rec)) return { ok: false, error: 'no such field: ' + p.field }
    base = rec[p.field]
  }
  const value = p.path.length ? getAt(base, p.path) : base
  return { ok: true, value, kind: 'rec', ptr: ptr }
}

export default { parsePtr, getAt, shapeOf, sampleOf, resolvePtr }
