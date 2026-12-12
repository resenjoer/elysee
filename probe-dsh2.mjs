// probe-dsh2.mjs —— 看 message 的 data 形状（只看结构，不打印正文）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { decompressMultiFrame } from './zstd-frame.mjs'

const root = path.join(os.homedir(), '.dsh', 'sessions')
const dir = path.join(root, '--D-ai~0020content-ds--')
const files = fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.zstd'))
const file = path.join(dir, files.sort((a, b) => fs.statSync(path.join(dir, b)).size - fs.statSync(path.join(dir, a)).size)[0])

const lines = decompressMultiFrame(fs.readFileSync(file)).split('\n').filter(Boolean)
const seen = new Set()
for (const l of lines) {
  let j
  try { j = JSON.parse(l) } catch { continue }
  if (!['user/message', 'assistant/message', 'tool/call', 'tool/result'].includes(j.type)) continue
  if (seen.has(j.type)) continue
  seen.add(j.type)
  const d = j.data || {}
  const shape = (v, depth = 0) => {
    if (v === null) return 'null'
    if (Array.isArray(v)) return `[${v.length ? shape(v[0], depth + 1) : ''}]`
    if (typeof v === 'object') return depth > 1 ? '{…}' : '{' + Object.keys(v).slice(0, 8).join(',') + '}'
    return typeof v
  }
  console.log(`${j.type}:`)
  for (const [k, v] of Object.entries(d).slice(0, 10)) console.log(`  ${k}: ${shape(v)}`)
  console.log('')
}
