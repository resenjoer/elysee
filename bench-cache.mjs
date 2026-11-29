// bench-cache.mjs —— 量 KV 缓存命中：多轮同一账本
//
// 对比两种前缀结构：
//   legacy：提示词 → 规则 → 画像 → 召回(易变) → [pin + 近期]
//   stable：提示词 → 规则 → 画像 → pin(稳定) → 召回(易变) → 近期
//
// 用法：node bench-cache.mjs [legacy|stable]

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'

const mode = process.argv[2] || 'stable'
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), `elysee-cache-${mode}-`))
const adapter = new OpenAICompatAdapter()

const st = ElysStore.create(path.join(DIR, 'c.elys'))
st.append({ cls: 'rule', id: 'r1', val: '先给结论', scope: 'global', priority: 9 })
st.append({ cls: 'ent', id: 'x1', kind: 'tool', name: 'god-eye' })
st.append({ cls: 'note', id: 'sem-2', role: 'assistant', 'about.1': 'x1', 'from.1': 1, val: 'god-eye 端口 4173' })
// 塞一些历史，让窗口有内容
for (let i = 0; i < 12; i++) st.append({ cls: 'note', in: 't0', role: i % 2 ? 'assistant' : 'user', val: `历史第${i}条：无关内容。` })

const loop = new Loop({
  store: st, model: adapter, tools: {},
  artifactDir: path.join(DIR, 'art'),
  budget: { tokens: 32000, recall: true, pinsInPrefix: mode === 'stable' },
})
loop.pin(4)   // 钉住 sem-2（seq 4）

const TURNS = [
  '简单回答：1+1 等于几？',
  '再回答一次：2+2 等于几？',
  '继续：3+3 等于几？',
  '最后一个：4+4 等于几？',
]

const rows = []
for (const [i, q] of TURNS.entries()) {
  await loop.runTurn(q)
  const ev = st.readAll().filter((r) => r.cls === 'ev' && String(r.id || '').startsWith('turn-end-')).pop()
  const d = String(ev?.detail || '')
  const g = (k) => Number((d.match(new RegExp(k + '=(\\d+)')) || [])[1] || 0)
  const prompt = g('prompt'), hit = g('cacheHit'), miss = g('cacheMiss')
  rows.push({ turn: i + 1, prompt, hit, miss, rate: prompt ? ((hit / (hit + miss)) * 100).toFixed(1) : '-' })
  console.log(`  第 ${i + 1} 轮  prompt=${prompt}  hit=${hit}  miss=${miss}  命中率=${rows.at(-1).rate}%`)
}

const totalHit = rows.reduce((n, r) => n + r.hit, 0)
const totalMiss = rows.reduce((n, r) => n + r.miss, 0)
console.log(`\n[${mode}] 合计命中共 ${(totalHit / (totalHit + totalMiss) * 100).toFixed(1)}%（hit ${totalHit} / miss ${totalMiss}）`)
st.close()
fs.rmSync(DIR, { recursive: true, force: true })
