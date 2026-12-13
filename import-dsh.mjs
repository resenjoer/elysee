// import-dsh.mjs —— B7-a：把 DSH 历史会话只读导入 ELYS 账本
//
// 严格只读：只读 session.v*.jsonl.zstd，绝不写回、不删原文件。
// 多帧：按魔数 28 b5 2f fd 切帧逐帧解压（Node 的 zstdDecompressSync 只解第一帧）。
// 隐私：默认排除人格目录（青花鱼 / persona），且只导文本摘要，不导工具原始参数。
// 幂等：按压缩文件内容哈希，重复导入跳过。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { ElysStore } from './store.mjs'
import { decompressMultiFrame } from './zstd-frame.mjs'

export const DEFAULT_DSH_DIR = process.env.DSH_SESSIONS_DIR
  ? path.resolve(process.env.DSH_SESSIONS_DIR)
  : path.join(os.homedir(), '.dsh', 'sessions')

/** 人格/私密目录：绝不导入 */
const EXCLUDE = [/9752~82B1~9C7C/, /persona/i, /私密/, /credentials/i, /\.dsh[\\/]keys/]


/** 拦截 DSH 内部注入的系统消息（不能当成人类提问或话题片段） */
const SYS_INJECTED = [
  /^The approval policy changed/i,
  /^Current runtime context\./i,
  /^Time sampled while preparing turn/i,
  /^Agent\s+[0-9a-f-]{8,}\s+sent a message:/i,
  /^(Additional\s+)?Instructions from:/i,
  /^<(system-reminder|turn_aborted|environment_context)/i,
]

export function isSystemInjected(text) {
  const t = String(text || '').trim()
  return !t || SYS_INJECTED.some((re) => re.test(t))
}

function bigrams(s) {
  const clean = String(s || '').toLowerCase().replace(/\s+/g, '')
  const set = new Set()
  for (let i = 0; i + 1 < clean.length; i++) set.add(clean.slice(i, i + 2))
  return set
}

export function jaccard(a, b) {
  const A = bigrams(a)
  const B = bigrams(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter++
  return inter / (A.size + B.size - inter)
}

/** 去掉含敏感标记的句子（保留其余内容） */
export function stripSensitive(text) {
  const SENSITIVE = /(system-reminder|青花鱼|人格侧写|persona|credentials|api[_-]?key|sk-[A-Za-z0-9]{10})/i
  return String(text || '').split(/(?<=[。；\n])/).filter((s) => !SENSITIVE.test(s)).join('').trim()
}
const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n)

/** 从 content 数组里取纯文本 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((p) => p && (p.type === 'text' || typeof p.text === 'string')).map((p) => p.text || '').join(' ')
}

/**
 * 解析一个会话（已解压的 JSONL 文本）。
 * @returns {{cwd:string, id:string, createdAt:string, userMsgs:string[], asstMsgs:string[], tools:object, errors:number, lines:number}}
 */
export function parseSession(text) {
  const out = { cwd: '', id: '', createdAt: '', userMsgs: [], asstMsgs: [], tools: {}, errors: 0, lines: 0 }
  for (const line of text.split('\n')) {
    if (!line) continue
    let j
    try { j = JSON.parse(line) } catch { continue }
    out.lines++
    if (j.cwd || j.id || j.createdAt) {
      out.cwd = out.cwd || String(j.cwd || '')
      out.id = out.id || String(j.id || '')
      out.createdAt = out.createdAt || String(j.createdAt || '')
    }
    const d = j.data || {}
    if (j.type === 'user/message') {
      const t = clip(textOf(d.content), 400)
      if (t && !isSystemInjected(t)) out.userMsgs.push(t)
    } else if (j.type === 'assistant/message') {
      const t = clip(textOf(d.message?.content), 400)
      if (t) out.asstMsgs.push(t)
    } else if (j.type === 'tool/call') {
      const n = String(d.name || '?')
      out.tools[n] = (out.tools[n] || 0) + 1
    } else if (j.type === 'tool/result') {
      if (d.message?.isError) out.errors++
    }
  }
  return out
}

/** 从用户提问里抽"话题片段"（过滤系统注入、去重、去寒暄、限长） */
export function topicFragments(userMsgs, max = 3) {
  const out = []
  // 噪声、系统注入与敏感内容：一律不导入（质量与隐私优先）
  const NOISE = /^(hi|hello|你好|在吗|ok|好的|继续|嗯|谢谢|test)/i
  const SENSITIVE = /(system-reminder|青花鱼|人格侧写|persona|credentials|api[_-]?key|sk-[A-Za-z0-9]{10})/i
  for (const m of userMsgs || []) {
    const v = clip(m, 160)
    if (v.length < 18 || isSystemInjected(v) || NOISE.test(v) || SENSITIVE.test(v)) continue
    // 去掉前缀或双字相似度过高的重复片段
    if (out.some((x) => x.slice(0, 12) === v.slice(0, 12) || jaccard(x, v) > 0.55)) continue
    out.push(v)
    if (out.length >= max) break
  }
  return out
}

export function summarizeSession(s) {
  const tools = Object.entries(s.tools).sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([k, v]) => `${k}×${v}`).join('、') || '无'
  const first = s.userMsgs[0] || ''
  const last = s.asstMsgs[s.asstMsgs.length - 1] || ''
  const wsName = String(s.cwd || '').split(/[\\/]/).filter(Boolean).pop() || 'session'
  const head = [first ? `首问：${clip(first, 120)}` : '', last ? `末答：${clip(last, 180)}` : ''].filter(Boolean).join('；')
  const meta = `${s.userMsgs.length} 问，工具 ${tools}${s.errors ? `，失败 ${s.errors}` : ''}`
  const summary = head ? `[${wsName}] ${head}（${meta}）` : `[${wsName}] （${meta}）`
  return { summary, tools, first, last, topics: topicFragments(s.userMsgs) }
}

/** 列出会话文件（带工作区名） */
export function listSessions({ root = DEFAULT_DSH_DIR, workspace = null, limit = 0 } = {}) {
  if (!fs.existsSync(root)) return []
  const out = []
  for (const dir of fs.readdirSync(root)) {
    const full = path.join(root, dir)
    if (!fs.statSync(full).isDirectory()) continue
    if (EXCLUDE.some((re) => re.test(dir))) continue
    if (workspace && !dir.includes(workspace)) continue
    for (const f of fs.readdirSync(full, { recursive: true })) {
      const p = path.join(full, String(f))
      if (!p.endsWith('.zstd')) continue
      if (EXCLUDE.some((re) => re.test(p))) continue
      out.push({ workspace: dir, file: p, size: fs.statSync(p).size })
    }
  }
  out.sort((a, b) => b.size - a.size)
  return limit ? out.slice(0, limit) : out
}

/**
 * 导入。
 * @param {object} o
 * @param {string} o.targetFile 目标账本
 * @param {string} [o.root] DSH sessions 目录
 * @param {string} [o.workspace] 只导这个工作区（目录名子串）
 * @param {number} [o.limit] 最多几个会话
 * @param {boolean} [o.dry]
 * @param {number} [o.maxBytes] 单文件上限（默认 64MB）
 */
export function importDsh({ targetFile, root = DEFAULT_DSH_DIR, workspace = null, limit = 0, dry = false, maxBytes = 64 * 1024 * 1024 } = {}) {
  const files = listSessions({ root, workspace, limit })
  if (!fs.existsSync(targetFile)) ElysStore.create(targetFile).close()   // 目标不存在就建
  const st = ElysStore.open(targetFile)
  const allRecs = st.readAll()
  const existing = new Set(
    allRecs.filter((r) => r.cls === 'note' && String(r.id || '').startsWith('sem-dsh-')).map((r) => r.id),
  )
  const existingTexts = allRecs
    .filter((r) => r.cls === 'note' && String(r.id || '').startsWith('sem-'))
    .map((r) => String(r.val || ''))

  const stats = { scanned: 0, imported: 0, skipped: 0, tooBig: 0, records: 0, workspaces: {} }
  for (const f of files) {
    stats.scanned++
    if (f.size > maxBytes) { stats.tooBig++; continue }
    let text
    try {
      text = decompressMultiFrame(fs.readFileSync(f.file))
    } catch { stats.skipped++; continue }
    const s = parseSession(text)
    if (!s.userMsgs.length) { stats.skipped++; continue }

    const h = crypto.createHash('sha256').update(text.slice(0, 200000)).digest('hex').slice(0, 12)
    const semId = `sem-dsh-${h}`
    if (existing.has(semId)) { stats.skipped++; continue }

    const sum = summarizeSession(s)
    const semSummary = clip(stripSensitive(sum.summary), 600)
    if (!semSummary) { stats.skipped++; continue }
    const entId = `dsh:${h}`
    if (!dry) {
      st.append({ cls: 'ent', id: entId, kind: 'project', name: clip(s.cwd || f.workspace, 60) }, { validate: true })
      st.append({
        cls: 'note', id: semId, role: 'assistant', 'about.1': entId, 'from.1': 1,
        val: semSummary,
      }, { validate: true })
      existingTexts.push(semSummary)
      stats.records += 2

      // 话题片段：质量门 + 跨会话去重，避免噪声挤掉高价值记忆
      for (const [i, topic] of sum.topics.entries()) {
        const tid = `${semId}-t${i + 1}`
        const tval = clip(stripSensitive(topic), 200)
        if (!tval || existing.has(tid)) continue
        if (existingTexts.some((old) => jaccard(old, tval) > 0.6)) continue
        st.append({
          cls: 'note', id: tid, role: 'user', 'about.1': entId, 'from.1': 1,
          val: tval,
        }, { validate: true })
        existing.add(tid)
        existingTexts.push(tval)
        stats.records += 1
      }
    }
    existing.add(semId)
    stats.imported++
    stats.workspaces[f.workspace] = (stats.workspaces[f.workspace] || 0) + 1
  }

  if (!dry) {
    st.append({
      cls: 'ev', id: `ev-dshimport-${st.lastSeq + 1}`, kind: 'human', src: 'dsh-import',
      detail: `workspace=${workspace || '*'} imported=${stats.imported} scanned=${stats.scanned}`,
    }, { validate: true })
    st.sync?.()
  }
  st.close()
  return stats
}

/* ---------- CLI ---------- */
const IS_MAIN = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (IS_MAIN) {
  const args = process.argv.slice(2)
  const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null }
  const target = arg('--out') || args.find((a) => a.endsWith('.elys'))
  if (!target) {
    console.error('用法: node import-dsh.mjs --out <账本.elys> [--workspace <名>] [--limit N] [--dry] [--root <目录>]')
    process.exit(1)
  }
  if (!fs.existsSync(target)) ElysStore.create(target).close()
  const stats = importDsh({
    targetFile: target,
    root: arg('--root') || DEFAULT_DSH_DIR,
    workspace: arg('--workspace'),
    limit: Number(arg('--limit') || 0),
    dry: args.includes('--dry'),
  })
  console.log(JSON.stringify(stats, null, 2))
}
