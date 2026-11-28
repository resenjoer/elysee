// archive.mjs —— 工件归档（不是删除）
//
// 原则（用户 2026-11-21）：
//   · 工件与模型精度、注意力召回相关 —— 有价值，不该删
//   · 长期不用的 → 打包压缩
//   · 人工定期清理，程序不自动删
//
// 做法：
//   packs/<name>.elyspack.gz  = gzip( magic + JSON 条目数组 )
//   packs/index.json          = { id → { pack, mime, bytes, sha256 } }（可重建）
//   归档后删除原件，但**内容**保存在包里，且用 sha256 校验回读一致。
//   账本追加一条 ev(src=archiver) 留痕。

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { toPosix } from './paths.mjs'

const MAGIC = 'ELYSPACK/1\n'

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

/* ---------- 包读写 ---------- */

function readPack(file) {
  const raw = zlib.gunzipSync(fs.readFileSync(file))
  const s = raw.toString('utf8')
  if (!s.startsWith(MAGIC)) throw new Error('not an elyspack: ' + file)
  return JSON.parse(s.slice(MAGIC.length)).entries
}

function writePack(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const body = MAGIC + JSON.stringify({ version: 1, entries })
  fs.writeFileSync(file, zlib.gzipSync(Buffer.from(body, 'utf8')))
}

/* ---------- 索引 ---------- */

export function packIndex(dir) {
  const idxFile = path.join(dir, 'index.json')
  if (!fs.existsSync(idxFile)) return {}
  try { return JSON.parse(fs.readFileSync(idxFile, 'utf8')) } catch { return {} }
}

export function rebuildIndex(dir) {
  const idx = {}
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.elyspack.gz')) continue
    const file = path.join(dir, f)
    let entries
    try { entries = readPack(file) } catch { continue }   // 坏包跳过，不阻塞索引重建
    for (const e of entries) {
      idx[e.id] = { pack: f, mime: e.mime, bytes: e.bytes, sha256: e.sha256 }
    }
  }
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(idx, null, 2))
  return idx
}

/* ---------- 归档 ---------- */

/**
 * 把工件打包。
 * @param {object} o
 * @param {string} o.artifactDir 工件目录（原文件所在地）
 * @param {string} o.packDir 包目录
 * @param {string[]} o.ids 要归档的工件 id
 * @param {string} [o.name] 包名（默认按时间）
 * @returns {{pack:string, ids:string[], bytesBefore:number, bytesAfter:number, lost:string[]}}
 */
export function packArtifacts({ artifactDir, packDir, ids, name }) {
  const packName = (name || 'pack-' + new Date().toISOString().slice(0, 10)) + '.elyspack.gz'
  const packFile = path.join(packDir, packName)

  const existing = fs.existsSync(packFile) ? readPack(packFile) : []
  const byId = new Map(existing.map((e) => [e.id, e]))

  const entries = []
  const lost = []
  let bytesBefore = 0

  for (const id of ids) {
    if (byId.has(id)) continue
    const file = findArtifactFile(artifactDir, id)
    if (!file) { lost.push(id); continue }
    const buf = fs.readFileSync(file)
    bytesBefore += buf.length
    entries.push({
      id,
      mime: path.extname(file).slice(1) === 'json' ? 'application/json' : 'application/octet-stream',
      bytes: buf.length,
      sha256: sha256(buf),
      data: buf.toString('base64'),
      originalPath: toPosix(path.relative(artifactDir, file)),
    })
  }

  if (!entries.length) return { pack: null, ids: [], bytesBefore: 0, bytesAfter: 0, lost }

  writePack(packFile, [...existing, ...entries])

  // 校验回读一致后才删原件
  const check = new Map(readPack(packFile).map((e) => [e.id, e]))
  for (const e of entries) {
    const got = check.get(e.id)
    if (!got || sha256(Buffer.from(got.data, 'base64')) !== e.sha256) {
      throw new Error('pack verify failed for ' + e.id + '（原件未删除）')
    }
  }
  for (const e of entries) {
    const file = findArtifactFile(artifactDir, e.id)
    if (file) fs.rmSync(file, { force: true })
  }

  rebuildIndex(packDir)
  const bytesAfter = fs.statSync(packFile).size
  return { pack: packName, ids: entries.map((e) => e.id), bytesBefore, bytesAfter, lost }
}

/** 在工件目录里按 id 找文件（a4 → a4.json / a4.bin 等） */
export function findArtifactFile(artifactDir, id) {
  if (!fs.existsSync(artifactDir)) return null
  for (const f of fs.readdirSync(artifactDir)) {
    if (f === id || f.startsWith(id + '.')) return path.join(artifactDir, f)
  }
  return null
}

/* ---------- 还原 ---------- */

export function restore({ packDir, id, artifactDir }) {
  const idx = packIndex(packDir)
  const hit = idx[id]
  if (!hit) {
    rebuildIndex(packDir)
    if (!packIndex(packDir)[id]) return { ok: false, error: 'not in any pack: ' + id }
  }
  const meta = packIndex(packDir)[id]
  let entries
  try { entries = readPack(path.join(packDir, meta.pack)) } catch (err) {
    return { ok: false, error: 'pack unreadable (corrupted): ' + meta.pack }
  }
  const e = entries.find((x) => x.id === id)
  if (!e) return { ok: false, error: 'entry missing in pack' }
  const buf = Buffer.from(e.data, 'base64')
  if (sha256(buf) !== e.sha256) return { ok: false, error: 'sha256 mismatch (pack corrupted)' }
  fs.mkdirSync(artifactDir, { recursive: true })
  const out = path.join(artifactDir, ...String(e.originalPath || id + '.json').split('/'))
  fs.writeFileSync(out, buf)
  return { ok: true, path: out, bytes: buf.length }
}

/* ---------- 选择冷工件 ---------- */

/**
 * 按"最后修改时间早于 N 天"挑工件；也可传 ids 显式指定。
 * 不自动删除，只返回候选，由人确认。
 */
export function findColdArtifacts(artifactDir, { olderThanDays = 30, ids = null } = {}) {
  if (!fs.existsSync(artifactDir)) return []
  const cut = Date.now() - olderThanDays * 86400_000
  const out = []
  for (const f of fs.readdirSync(artifactDir)) {
    const full = path.join(artifactDir, f)
    const st = fs.statSync(full)
    if (!st.isFile()) continue
    const id = f.replace(/\.[^.]+$/, '')
    if (ids && !ids.includes(id)) continue
    if (!ids && st.mtimeMs > cut) continue
    out.push({ id, file: full, bytes: st.size, ageDays: Math.floor((Date.now() - st.mtimeMs) / 86400_000) })
  }
  return out
}
