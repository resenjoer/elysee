// recall.mjs —— 语义召回（四线 + 指针 + 预算）
//
// 设计要点（用户 2026-11-21）：
//   · 类指针：返回指针 + 一行摘要，正文留在账本里，按需 expand
//   · 多线：实体 / 关系 / 时间 / 文本 四条独立入口，合并排序
//   · 防环：关系图 BFS 带 visited + 深度上限；from.* 召回时绝不展开
//   · 路径入摘要：每条指针带 `<账本路径>#<seq>`，模型可引用、人可直接打开
//
// 纯函数、零依赖；不写账本，不做任何副作用。

import { estimateTokens } from './viewport.mjs'

const DEFAULT_BUDGET = 800      // tokens
const DEFAULT_MAX = 10
const REL_DEPTH = 2
const RECENT_SEMS = 3

/* ---------- 索引 ---------- */

/**
 * @param {object[]} records 账本记录（store.readAll 的结果）
 * @param {{file?:string}} [meta] 账本文件路径（写进指针里）
 */
export function buildIndex(records, { file = '' } = {}) {
  const byEntity = new Map()   // entId -> seq[]
  const byAlias = new Map()    // name/alias -> entId
  const rels = new Map()       // entId -> [{to, kind, weight, seq}]
  const sems = []              // 语义节点
  const byWord = new Map()     // 词 -> seq[]

  for (const r of records) {
    if (r.cls === 'ent') {
      if (r.name) byAlias.set(String(r.name), r.id)
      for (const k of Object.keys(r)) {
        if (k.startsWith('alias.') && r[k]) byAlias.set(String(r[k]), r.id)
      }
    } else if (r.cls === 'rel') {
      const w = typeof r.weight === 'number' ? r.weight : 0.5
      if (!rels.has(r.from)) rels.set(r.from, [])
      if (!rels.has(r.to)) rels.set(r.to, [])
      rels.get(r.from).push({ to: r.to, kind: r.kind, weight: w, seq: r.seq })
      rels.get(r.to).push({ to: r.from, kind: r.kind, weight: w, seq: r.seq, back: true })
    } else if (r.cls === 'note' && String(r.id || '').startsWith('sem-')) {
      const about = Object.keys(r).filter((k) => k.startsWith('about.')).map((k) => r[k])
      const from = Object.keys(r).filter((k) => k.startsWith('from.')).map((k) => r[k])
      sems.push({ id: r.id, seq: r.seq, text: String(r.val || ''), about, from })
      for (const a of about) {
        if (!byEntity.has(a)) byEntity.set(a, [])
        byEntity.get(a).push(r.seq)
      }
      for (const w of words(String(r.val || ''))) {
        if (!byWord.has(w)) byWord.set(w, [])
        byWord.get(w).push(r.seq)
      }
    }
  }

  return { file, byEntity, byAlias, rels, sems, byWord, version: records.length ? records.at(-1).seq : 0 }
}

/** 中文友好切词：2-4 字滑窗 + 英文/数字整词 */
function words(s) {
  const out = new Set()
  for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_.-]{1,}/g)) out.add(m[0].toLowerCase())
  const cjk = s.replace(/[^\u4e00-\u9fa5]/g, ' ')
  for (const seg of cjk.split(/\s+/)) {
    for (let n = 2; n <= 4; n++) {
      for (let i = 0; i + n <= seg.length; i++) out.add(seg.slice(i, i + n))
    }
  }
  return out
}

/* ---------- 四条线 ---------- */

function lineEntity(query, index) {
  const hits = []
  for (const [name, entId] of index.byAlias) {
    if (!name || name.length < 2) continue
    if (!query.includes(name)) continue
    for (const seq of index.byEntity.get(entId) || []) hits.push({ seq, why: 'E', via: entId })
  }
  return hits
}

function lineRel(seedEnts, index) {
  const out = []
  const visited = new Set()               // 实体级防环
  let frontier = [...seedEnts]
  for (const e of frontier) visited.add(e)
  for (let depth = 1; depth <= REL_DEPTH; depth++) {
    const next = []
    for (const e of frontier) {
      for (const edge of index.rels.get(e) || []) {
        if (visited.has(edge.to)) continue   // ← 环在这里被切断
        visited.add(edge.to)
        next.push(edge.to)
        for (const seq of index.byEntity.get(edge.to) || []) {
          out.push({ seq, why: 'R', via: edge.to, depth, weight: edge.weight })
        }
      }
    }
    frontier = next
    if (!frontier.length) break
  }
  return out
}

function lineRecent(index) {
  const primary = index.sems.filter((s) => !/^sem-dsh-.*-t\d+$/.test(String(s.id || '')))
  const pool = primary.length >= RECENT_SEMS ? primary : index.sems
  return pool.slice(-RECENT_SEMS).map((s) => ({ seq: s.seq, why: 'T' }))
}

function lineText(query, index) {
  const q = words(query)
  const score = new Map()
  for (const w of q) {
    for (const seq of index.byWord.get(w) || []) score.set(seq, (score.get(seq) || 0) + 1)
  }
  return [...score.entries()].map(([seq, n]) => ({ seq, why: 'X', hits: n }))
}

/* ---------- 合并打分 ---------- */

const WHY_WEIGHT = { E: 3, R: 2, T: 0.5, X: 1 }

/** 来源层级权重：手写摘要/概念树 > 巩固结论 > 会话摘要 > 原始会话片段 */
export function sourceTierWeight(id) {
  const s = String(id || '')
  if (s.startsWith('sem-mem-') || s.startsWith('sem-conc-')) return 1.25
  if (/^sem-dsh-.*-t\d+$/.test(s)) return 0.55
  if (s.startsWith('sem-dsh-')) return 0.75
  return 1.0
}

export function recall(query, { index, budgetTokens = DEFAULT_BUDGET, maxItems = DEFAULT_MAX } = {}) {
  if (!index || !query) return []
  const seedEnts = []
  for (const [name, entId] of index.byAlias) {
    if (name && name.length >= 2 && query.includes(name)) seedEnts.push(entId)
  }

  const hits = [
    ...lineEntity(query, index),
    ...lineRel(seedEnts, index),
    ...lineRecent(index),
    ...lineText(query, index),
  ]

  // 按 seq 合并，取最高层
  const merged = new Map()
  for (const h of hits) {
    const cur = merged.get(h.seq)
    const w = WHY_WEIGHT[h.why] || 1
    if (!cur || w > WHY_WEIGHT[cur.why]) merged.set(h.seq, { ...h, base: w })
    else if (cur) cur.base = Math.max(cur.base, w)
  }

  const semBySeq = new Map(index.sems.map((s) => [s.seq, s]))
  const maxSeq = index.version || 1

  const items = []
  for (const [seq, h] of merged) {
    const sem = semBySeq.get(seq)
    if (!sem) continue
    const recency = seq / maxSeq                    // 0..1
    const relW = h.weight || 0
    const textBonus = Math.min((h.hits || 0) * 0.4, 1.2)
    const tier = sourceTierWeight(sem.id)
    const score = ((h.base || 1) + 0.5 * recency + 0.3 * relW + textBonus) * tier
    items.push({
      kind: 'sem',
      id: sem.id,
      seq,
      path: index.file ? `${index.file}#${seq}` : `seq=${seq}`,   // ← 路径入摘要
      score: Number(score.toFixed(2)),
      why: h.why,
      preview: firstLine(sem.text),
      from: sem.from,
    })
  }

  items.sort((a, b) => b.score - a.score)

  // 预算裁剪（按摘要 token 估算）
  const out = []
  let used = 0
  for (const it of items) {
    const cost = estimateTokens(it.preview) + 12   // id/path/标记的开销
    if (out.length >= maxItems) break
    if (used + cost > budgetTokens && out.length) break
    out.push(it); used += cost
  }
  return out
}

const firstLine = (s) => String(s).split('\n')[0].slice(0, 120)

/* ---------- 渲染注入块 ---------- */

export function renderRecallBlock(items, { header = '已知结论' } = {}) {
  if (!items.length) return `【${header}】（无相关记忆）`
  const lines = [`【${header}】需要原文时说「展开 <id>」，路径可直接打开`]
  for (const it of items) {
    lines.push(`· ${it.id}  ${it.preview}   [${it.why}] ${it.path}`)
  }
  return lines.join('\n')
}

/* ---------- 第二段：按指针展开 ---------- */

/**
 * 展开一条指针为原文（不递归，防环）
 * @returns {{ok:boolean, text?:string, path?:string, error?:string}}
 */
export function expand(ptr, { records, file = '' } = {}) {
  const rec = records.find((r) => r.seq === ptr.seq)
  if (!rec) return { ok: false, error: 'seq not found: ' + ptr.seq }
  const from = Object.keys(rec).filter((k) => k.startsWith('from.')).map((k) => rec[k])
  const srcs = from.map((s) => records.find((r) => r.seq === s)).filter(Boolean)
  const detail = srcs.map((r) => `#${r.seq} ${r.cls}: ${String(r.val ?? r.tool ?? '').slice(0, 200)}`)
  return {
    ok: true,
    path: file ? `${file}#${rec.seq}` : `seq=${rec.seq}`,
    text: [String(rec.val || ''), '', '依据：', ...detail].join('\n'),
  }
}

export default { buildIndex, recall, renderRecallBlock, expand, sourceTierWeight }
