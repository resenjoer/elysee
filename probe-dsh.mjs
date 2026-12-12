// probe-dsh.mjs —— 看 DSH 会话格式（只读，不打印隐私内容全文）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 按魔数切多帧并逐帧解压 */
export function decompressMultiFrame(buf) {
  const parts = []
  let start = -1
  for (let i = 0; i < buf.length - 3; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) {
      if (start >= 0) parts.push(buf.subarray(start, i))
      start = i
    }
  }
  if (start >= 0) parts.push(buf.subarray(start))
  const out = []
  for (const p of parts) {
    try { out.push(zlib.zstdDecompressSync(p).toString('utf8')) } catch { /* 跳过坏帧 */ }
  }
  return out.join('')
}

const root = path.join(os.homedir(), '.dsh', 'sessions')
const dirs = fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory())
const target = process.argv[2] || dirs.find((d) => d.includes('ds'))

let picked = null
for (const d of [target]) {
  const dir = path.join(root, d)
  const files = fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.zstd'))
  if (files.length) picked = path.join(dir, files.sort((a, b) => fs.statSync(path.join(dir, b)).size - fs.statSync(path.join(dir, a)).size)[0])
}
console.log('目录:', target)
console.log('文件:', picked ? path.basename(picked) : '(无)', picked ? `${(fs.statSync(picked).size / 1024).toFixed(0)} KB` : '')

const text = decompressMultiFrame(fs.readFileSync(picked))
const lines = text.split('\n').filter(Boolean)
console.log(`解压后 ${(text.length / 1024).toFixed(0)} KB / ${lines.length} 行`)

const kinds = new Map()
for (const l of lines) {
  try {
    const j = JSON.parse(l)
    const k = j.type || j.kind || j.role || Object.keys(j).slice(0, 3).join(',')
    kinds.set(k, (kinds.get(k) || 0) + 1)
  } catch { kinds.set('(bad json)', (kinds.get('(bad json)') || 0) + 1) }
}
console.log('行类型分布:')
for (const [k, v] of [...kinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  ${k} × ${v}`)

console.log('\n前 3 行的键（不打印值）:')
for (const l of lines.slice(0, 3)) {
  try { console.log('  ' + Object.keys(JSON.parse(l)).join(', ').slice(0, 160)) } catch { console.log('  (解析失败)') }
}
