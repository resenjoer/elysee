// import-memory.mjs —— M1：把 exo/memory 导入 ELYS 账本
//
// 输入（只读，不改原文件）：
//   exo/memory/digests/_write.jsonl   窗口摘要（同 id 取最新）
//   exo/memory/concepts/logic.md      概念树（按 ## / ### 切节）
//   exo/memory/terms/registry.json    术语表（只取名字，建实体）
//
// 输出：目标账本追加记录
//   ent(kind=project|concept) + note(sem-mem-*) + rel(可选)
//
// 幂等：写一条 ev(src=memory-import, detail=源文件哈希)；同哈希再跑直接跳过。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { ElysStore } from './store.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/**
 * 记忆库默认位置：优先环境变量，其次相对本模块定位（不写死盘符）。
 * EXO_MEMORY_DIR=/path/to/exo/memory
 */
const DEFAULT_MEM_DIR = process.env.EXO_MEMORY_DIR
  ? path.resolve(process.env.EXO_MEMORY_DIR)
  : path.resolve(HERE, '..', 'memory')

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)

export function importMemory({ targetFile, memDir = DEFAULT_MEM_DIR, dryRun = false } = {}) {
  const sources = {
    digests: path.join(memDir, 'digests', '_write.jsonl'),
    concepts: path.join(memDir, 'concepts', 'logic.md'),
    terms: path.join(memDir, 'terms', 'registry.json'),
  }
  const present = Object.entries(sources).filter(([, f]) => fs.existsSync(f))
  if (!present.length) throw new Error('找不到任何记忆库文件: ' + memDir)

  const finger = sha(present.map(([k, f]) => k + ':' + sha(fs.readFileSync(f, 'utf8'))).join('|'))

  const st = ElysStore.open(targetFile)
  const already = st.readAll().some((r) => r.cls === 'ev' && r.src === 'memory-import' && String(r.detail || '').includes(finger))
  if (already) {
    st.close()
    return { skipped: true, reason: '同一份源已导入过', finger }
  }

  const stats = { windows: 0, concepts: 0, terms: 0, records: 0 }
  const write = (rec) => {
    stats.records++
    if (!dryRun) st.append(rec, { validate: true })
  }

  /* ---------- 1. 窗口摘要 ---------- */
  if (fs.existsSync(sources.digests)) {
    const lines = fs.readFileSync(sources.digests, 'utf8').split('\n').filter(Boolean)
    const latest = new Map()
    for (const l of lines) {
      try {
        const j = JSON.parse(l)
        if (!j.id || !j.text) continue
        const prev = latest.get(j.id)
        if (!prev || String(j.at || '') > String(prev.at || '')) latest.set(j.id, j)
      } catch { /* 跳过坏行 */ }
    }
    for (const [id, j] of latest) {
      const entId = 'mem:' + id
      if (!dryRun && !st.readAll().some((r) => r.cls === 'ent' && r.id === entId)) {
        write({ cls: 'ent', id: entId, kind: 'project', name: id })
      }
      write({
        cls: 'note', id: 'sem-mem-' + id, role: 'assistant',
        'about.1': entId, 'from.1': 1,
        val: String(j.text).replace(/\s+/g, ' ').slice(0, 800),
      })
      stats.windows++
    }
  }

  /* ---------- 2. 概念树 ---------- */
  if (fs.existsSync(sources.concepts)) {
    const md = fs.readFileSync(sources.concepts, 'utf8')
    const blocks = md.split(/\n(?=#{2,3}\s)/)
    let i = 0
    for (const b of blocks) {
      const m = b.match(/^#{2,3}\s+(.+)/)
      if (!m) continue
      const title = m[1].trim()
      const body = b.replace(/^#{2,3}\s+.+\n?/, '').trim()
      if (body.length < 20) continue          // 只留真正有内容的节
      i++
      const entId = 'mem:concept:' + i
      write({ cls: 'ent', id: entId, kind: 'concept', name: title.slice(0, 40) })
      write({
        cls: 'note', id: 'sem-conc-' + i, role: 'assistant',
        'about.1': entId, 'from.1': 1,
        val: `${title}：${body}`.replace(/\s+/g, ' ').slice(0, 800),
      })
      stats.concepts++
      if (stats.concepts >= 200) break        // 防爆
    }
  }

  /* ---------- 3. 术语 ---------- */
  if (fs.existsSync(sources.terms)) {
    try {
      const j = JSON.parse(fs.readFileSync(sources.terms, 'utf8'))
      const map = j.map || {}
      let k = 0
      for (const term of Object.keys(map)) {
        if (!term || term.length > 40) continue
        k++
        write({ cls: 'ent', id: 'mem:term:' + k, kind: 'concept', name: term })
        stats.terms++
        if (stats.terms >= 200) break
      }
    } catch { /* 术语表坏了不影响主流程 */ }
  }

  write({
    cls: 'ev', id: 'ev-memimport-' + (st.lastSeq + 1), kind: 'human', src: 'memory-import',
    detail: `finger=${finger} windows=${stats.windows} concepts=${stats.concepts} terms=${stats.terms}`,
  })

  st.sync?.()
  st.close()
  return { skipped: false, ...stats, finger }
}

/* ---------- CLI ---------- */
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, ''))) {
  const target = process.argv[2]
  if (!target) {
    console.error('用法: node import-memory.mjs <目标账本.elys> [--dry]')
    process.exit(1)
  }
  const dryRun = process.argv.includes('--dry')
  if (!fs.existsSync(target)) {
    const st = ElysStore.create(target); st.close()
  }
  const r = importMemory({ targetFile: target, dryRun })
  console.log(JSON.stringify(r, null, 2))
}
