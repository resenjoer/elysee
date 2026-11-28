// render.mjs —— 账本的人类视图（三种投影之一）
//
// 原则（规范 §5）：结构是唯一真源，视图随时可从结构重建。
// 这里只做「记录 → 人类可读文本」，不做任何写操作。

const CLS_ZH = {
  msg: '回合', note: '注记', tool: '工具', call: '调用', ret: '结果',
  art: '工件', ev: '证据', ent: '实体', rel: '关系', time: '时间',
}

const clip = (s, n = 60) => {
  const t = String(s ?? '')
  return t.length > n ? t.slice(0, n) + '…' : t
}

/** 单条记录 → 一行 */
export function renderRecord(r, { verbose = false } = {}) {
  const seq = String(r.seq ?? '?').padStart(4, ' ')
  const label = (CLS_ZH[r.cls] || r.cls || '?').padEnd(2, '　')

  switch (r.cls) {
    case 'note': {
      const who = r.role === 'user' ? '你' : r.role === 'assistant' ? '我' : ''
      return `${seq}  ${label} ${who ? who + '：' : ''}${clip(r.val, 100)}`
    }
    case 'call': {
      const n = Object.keys(r).filter((k) => k.startsWith('arg.')).length
      return `${seq}  ${label} ${r.tool}（${n} 个参数）`
    }
    case 'ret': {
      const flag = r.status === 'ok' ? '' : `[${r.status}] `
      return `${seq}  ${label} ${flag}${clip(r.val, 80)}${r.ref ? ` →${r.ref}` : ''}`
    }
    case 'ent': {
      const aliases = Object.keys(r).filter((k) => k.startsWith('alias.')).map((k) => r[k])
      return `${seq}  ${label} ${r.name || r.id}${aliases.length ? `（别名：${aliases.join('、')}）` : ''}`
    }
    case 'rel':
      return `${seq}  ${label} ${r.from} -${r.kind}-> ${r.to}`
    case 'ev':
      return `${seq}  ${label} [${r.kind}] ${clip(r.detail || r.src || '', 70)}`
    case 'art':
      return `${seq}  ${label} ${r.mime} ${r.bytes}B ${r.path || r.id}`
    case 'msg':
      return `${seq}  ${label} ${r.id}${r.role ? ' / ' + r.role : ''}`
    case 'time':
      return `${seq}  ${label} ${r.kind || ''} ${r.val}`
    default:
      return `${seq}  ${label} ${clip(JSON.stringify(r), 90)}`
  }
}

/** 一批记录 → 文本块（按回合分组） */
export function renderLedger(records, { verbose = false } = {}) {
  const lines = []
  let lastTurn = null
  for (const r of records) {
    const turn = r.in || (r.cls === 'msg' ? r.id : null)
    if (turn && turn !== lastTurn) {
      lines.push('')
      lines.push(`— 回合 ${turn} ${'─'.repeat(Math.max(0, 40 - String(turn).length))}`)
      lastTurn = turn
    }
    lines.push(renderRecord(r, { verbose }))
  }
  return lines.join('\n').replace(/^\n/, '')
}

/** 检索结果 → 文本 */
export function renderHits(hits, { query = '' } = {}) {
  if (!hits.length) return `没有命中「${query}」`
  return hits.map((r) => renderRecord(r)).join('\n')
}

export default { renderRecord, renderLedger, renderHits }
