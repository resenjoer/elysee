// embed.mjs —— 向量化（B2）
//
// 来源：Google `gemini-embedding-001`（3072 维，本机可达，凭据已有）
// 设计：可替换 provider；带磁盘缓存（同一文本只算一次）；输出单位向量（余弦=点积）
//
// 为什么不引依赖：HTTP 调用即可，保持 0 依赖。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const API = 'https://generativelanguage.googleapis.com/v1beta/models'
const DEFAULT_MODEL = 'gemini-embedding-001'

/** 从 ~/.dsh/.credentials.yaml 找 key（不打印） */
export function readCredential(name) {
  const f = path.join(os.homedir(), '.dsh', '.credentials.yaml')
  if (!fs.existsSync(f)) return null
  const txt = fs.readFileSync(f, 'utf8')
  const m = txt.match(new RegExp(`${name}\\s*:\\s*['"]?([^\\s'"#]+)`))
  return m ? m[1] : null
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

/**
 * @param {object} [o]
 * @param {string} [o.apiKey] 默认读 GOOGLE_API_KEY
 * @param {string} [o.model]
 * @param {string} [o.cacheFile] 缓存文件（默认在临时目录下）
 * @returns {{embed:(texts:string[])=>Promise<number[][]>, model:string, dim:number}}
 */
export function makeEmbedder({ apiKey, model = DEFAULT_MODEL, cacheFile } = {}) {
  const key = apiKey || process.env.GOOGLE_API_KEY || readCredential('GOOGLE_API_KEY')
  if (!key) throw new Error('缺少 GOOGLE_API_KEY（或 ~/.dsh/.credentials.yaml 里的同名项）')

  const cachePath = cacheFile || path.join(os.tmpdir(), 'elysee-embed-cache.json')
  let cache = {}
  try { if (fs.existsSync(cachePath)) cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')) } catch { cache = {} }
  let dirty = false

  const api = {
    model,
    get dim() { return Object.values(cache)[0]?.length || 3072 },

    async embed(texts, { taskType } = {}) {
      const out = new Array(texts.length)
      const todo = []
      texts.forEach((t, i) => {
        const h = sha((taskType || '') + '|' + t)
        if (cache[h]) out[i] = cache[h]
        else todo.push({ i, t, h })
      })

      if (todo.length) {
        // 分批（API 单次上限 100）
        for (let s = 0; s < todo.length; s += 64) {
          const batch = todo.slice(s, s + 64)
          const res = await fetch(`${API}/${model}:batchEmbedContents?key=${key}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              requests: batch.map((b) => ({ model: `models/${model}`, content: { parts: [{ text: b.t }] } })),
            }),
            signal: AbortSignal.timeout(60000),
          })
          if (!res.ok) throw new Error(`embedding HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`)
          const j = await res.json()
          const vecs = j.embeddings || []
          if (vecs.length !== batch.length) throw new Error(`embedding 数量不符: ${vecs.length}/${batch.length}`)
          batch.forEach((b, k) => {
            const v = normalize(vecs[k].values)
            cache[b.h] = v
            out[b.i] = v
            dirty = true
          })
        }
        if (dirty) {
          try { fs.writeFileSync(cachePath, JSON.stringify(cache)) } catch { /* 缓存失败不影响主流程 */ }
          dirty = false
        }
      }
      return out
    },
  }
  return api
}

export function normalize(v) {
  let n = 0
  for (const x of v) n += x * x
  n = Math.sqrt(n) || 1
  return v.map((x) => x / n)
}

export function cosine(a, b) {
  let s = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) s += a[i] * b[i]
  return s
}

export default { makeEmbedder, readCredential, normalize, cosine }
