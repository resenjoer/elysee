// parse.mjs —— 前缀解析（ELYS 最核心的承诺：任意前缀都可用）
//
// 与 line.mjs 的分工：
//   line.mjs   只处理「完整行」，遇到半行就抛错
//   parse.mjs  处理「流」：完整行 → 记录；半行 → partial（可渲染的中间态）
//
// 三种中间态：
//   1. 无 end           → complete=false，字段已解析出的部分可用
//   2. 引号未闭合        → unterminated=true，值 = 已交付前缀
//   3. 尾部 token 不完整  → pendingToken 记录剩下的字符

const isSpace = (c) => c === ' ' || c === '\t'

/** 把一行切成 token，尊重引号；返回 token 列表与是否处于引号内 */
export function tokenize(s) {
  const tokens = []
  let cur = ''
  let inQ = false
  let escaped = false
  for (const c of s) {
    if (escaped) { cur += c; escaped = false; continue }
    if (c === '\\') { cur += c; escaped = true; continue }
    if (c === '"') { inQ = !inQ; cur += c; continue }
    if (isSpace(c) && !inQ) { if (cur) { tokens.push(cur); cur = '' } continue }
    cur += c
  }
  if (cur) tokens.push(cur)
  return { tokens, inQ }
}

const unquote = (s) =>
  s.length >= 2 && s[0] === '"' && s.at(-1) === '"' ? s.slice(1, -1).replace(/\\(.)/g, '$1') : s

/**
 * 解析一行（可能是半行）。
 * @returns {{
 *   seq:number|null, cls:string|null, clsv:number,
 *   fields:Record<string,any>, types:Record<string,string>,
 *   complete:boolean, unterminated:boolean, pendingToken:string|null
 * }}
 */
export function parseLinePrefix(line) {
  const raw = line.replace(/\r$/, '')
  const seqM = raw.match(/^\s*(\d+)\s+/)
  const seq = seqM ? Number(seqM[1]) : null
  let rest = seqM ? raw.slice(seqM[0].length) : raw.trim()

  const complete = /\bend\s*$/.test(rest) && !/"$/.test(rest)
  if (complete) rest = rest.replace(/\s*end\s*$/, '')

  const { tokens, inQ } = tokenize(rest)

  const out = {
    seq, cls: null, clsv: 1,
    fields: {}, types: {},
    complete, unterminated: inQ,
    pendingToken: null,
  }

  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i]
    const isLast = i === tokens.length - 1
    const m = tk.match(/^([\w.$-]+)(?::([a-z]))?=(.*)$/)
    if (!m) {
      // 不是字段：可能是尚未写完的字段名/多余 token
      if (isLast) out.pendingToken = tk
      continue
    }
    let [, name, type, rawVal] = m
    // 兼容旧写法 name=type:value（规范是 name:type=value）。
    // 容忍但不鼓励：校验器会告警。
    if (!type) {
      const legacy = rawVal.match(/^([sfitbx]):(.*)$/s)
      if (legacy) { type = legacy[1]; rawVal = legacy[2]; }
    }
    // 最后一个 token 且引号未闭合 → 值不完整
    const valueOpen = isLast && inQ
    let val = unquote(rawVal)
    if (valueOpen && rawVal.startsWith('"')) val = rawVal.slice(1)

    if (type === 'i' || type === 'f') {
      const n = Number(val)
      val = Number.isFinite(n) ? n : val
    } else if (type === 'b') {
      val = val === 'true'
    }

    if (name === 'cls') {
      const cm = String(val).match(/^([a-z]+)(?:\/(\d+))?$/)
      out.cls = cm ? cm[1] : String(val)
      out.clsv = cm && cm[2] ? Number(cm[2]) : 1
    } else {
      out.fields[name] = val
      if (type) out.types[name] = type
      if (valueOpen) out.pendingToken = tk
    }
  }
  return out
}

/**
 * 解析整段流（可能是任意截断位置）。
 * @returns {{header:string|null, records:object[], partial:object|null, lines:number}}
 */
export function parseStream(text) {
  const lines = text.split('\n')
  const header = lines[0]?.trim().startsWith('elys/') ? lines[0].trim() : null
  const body = header ? lines.slice(1) : lines

  const records = []
  let partial = null

  for (let i = 0; i < body.length; i++) {
    const ln = body[i]
    const isLast = i === body.length - 1
    if (!ln.trim()) continue

    const p = parseLinePrefix(ln)
    if (p.complete) {
      records.push(p)
    } else if (isLast) {
      partial = p // 只有最后一段可能是半行
    } else {
      // 中间行却不完整 → 视为坏行，跳过（由校验器报告）
      records.push({ ...p, broken: true })
    }
  }
  return { header, records, partial, lines: body.length }
}

/* ---------- 渲染 ---------- */

const clsZh = {
  msg: '回合', note: '注记', tool: '工具', call: '调用', ret: '结果',
  art: '工件', ev: '证据', ent: '实体', rel: '关系', time: '时间',
}

/** 渲染一条（可能不完整的）记录为人类可读一行 */
export function renderPartial(p, { detail = false } = {}) {
  if (!p) return ''
  if (!p.cls) {
    return p.pendingToken ? `…输入中：${p.pendingToken}` : '…（空）'
  }
  const label = clsZh[p.cls] || p.cls
  const keys = Object.keys(p.fields)
  const short = (k) => {
    const v = p.fields[k]
    const s = String(v)
    return `${k}=${s.length > 40 ? s.slice(0, 40) + '…' : s}`
  }

  let line
  if (p.cls === 'call') {
    line = `正在调用 ${p.fields.tool ?? '?'}`
    const args = keys.filter((k) => k.startsWith('arg.'))
    if (args.length) line += `（${args.length} 个参数）`
  } else if (p.cls === 'ret') {
    line = `结果 ${p.fields.status ?? '?'}：${p.fields.val ?? ''}`
  } else if (p.cls === 'note') {
    line = `注记：${p.fields.val ?? ''}`
  } else {
    line = `${label}${keys.length ? '：' + keys.slice(0, 3).map(short).join(' ') : ''}`
  }

  const flags = []
  if (!p.complete) flags.push('未完成')
  if (p.unterminated) flags.push('引号未闭合')
  if (p.pendingToken && p.cls) flags.push('尾部待续')
  if (detail && keys.length) line += `  [${keys.map(short).join(' ')}]`
  return flags.length ? `${line} 〈${flags.join(' · ')}〉` : line
}

export default { parseLinePrefix, parseStream, renderPartial, tokenize }
