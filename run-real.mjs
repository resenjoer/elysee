// run-real.mjs —— 真任务：真 API + 真工具 + 规则层 + 视窗预算
//
// 任务：统计目录下 .mjs 文件数量与总行数，指出最大的那个文件。
// 校验：脚本自己算一遍真值，和模型答案对比。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'
import { addRule } from './rules.mjs'
import { renderRecord } from './render.mjs'

const ROOT = 'D:/ai content/ds/exo/elys'
// 用系统临时目录（mkdtemp 自带唯一名），不再硬编码删除某个固定路径
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elysee-real-'))

/* ---------- 真值（脚本自己算） ---------- */
const files = fs.readdirSync(ROOT).filter((f) => f.endsWith('.mjs'))
const stats = files.map((f) => {
  const p = path.join(ROOT, f)
  const text = fs.readFileSync(p, 'utf8')
  return { name: f, lines: text.split('\n').length, bytes: fs.statSync(p).size }
})
const truth = {
  count: stats.length,
  totalLines: stats.reduce((n, s) => n + s.lines, 0),
  biggest: stats.slice().sort((a, b) => b.lines - a.lines)[0],
}

/* ---------- 工具（真读盘） ---------- */
const tools = {
  list_mjs: {
    effects: 'readonly',
    description: '列出目录下所有 .mjs 文件名与字节数',
    parameters: { type: 'object', properties: { dir: { type: 'string' } }, required: ['dir'] },
    run: ({ dir }) => fs.readdirSync(dir)
      .filter((f) => f.endsWith('.mjs'))
      .map((f) => ({ name: f, bytes: fs.statSync(path.join(dir, f)).size })),
  },
  count_lines: {
    effects: 'readonly',
    description: '统计行数：给 dir 则批量统计该目录下所有 .mjs；给 file 则只统计单个文件',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '目录路径（批量模式）' },
        file: { type: 'string', description: '单文件路径（单文件模式）' },
      },
    },
    run: ({ dir, file }) => {
      if (file) return { file: path.basename(file), lines: fs.readFileSync(file, 'utf8').split('\n').length }
      if (!dir) throw new Error('需要 dir 或 file 参数')
      const list = fs.readdirSync(dir).filter((f) => f.endsWith('.mjs'))
      const rows = list.map((f) => ({ name: f, lines: fs.readFileSync(path.join(dir, f), 'utf8').split('\n').length }))
      rows.sort((a, b) => b.lines - a.lines)
      return { count: rows.length, totalLines: rows.reduce((n, r) => n + r.lines, 0), top5: rows.slice(0, 5) }
    },
  },
}

/* ---------- 账本：一条规则 + 一条语义记忆 ---------- */
const st = ElysStore.create(DIR + '/run.elys')
addRule(st, { id: 'answer-first', val: '先给结论（一句话），再给依据；不要铺垫', scope: 'global', priority: 9 })
st.append({ cls: 'ent', id: 'x1', kind: 'project', name: 'elys' })
st.append({ cls: 'note', id: 'sem-2', role: 'assistant', 'about.1': 'x1', 'from.1': 1,
  val: 'elys 代码目录是 D:/ai content/ds/exo/elys' })
// 塞点闲聊把语义节点挤出窗口，强制走召回
for (let i = 0; i < 20; i++) {
  st.append({ cls: 'note', in: 't0', role: i % 2 ? 'assistant' : 'user', val: `闲聊${i}：无实质内容。` })
}

const adapter = new OpenAICompatAdapter()
const loop = new Loop({
  store: st, model: adapter, tools,
  artifactDir: DIR + '/artifacts',
  budget: { tokens: 32000, recall: true, recallBudget: 400 },
})

console.log('=== 真任务：统计 .mjs ===\n')
console.log('真值：', JSON.stringify(truth), '\n')

const t0 = Date.now()
const r = await loop.runTurn('统计 elys 代码目录下所有 .mjs 文件的数量和总行数，并指出行数最多的那个文件。目录请自己去查。')
const ms = Date.now() - t0

console.log('回合结果：', JSON.stringify(r))
console.log('投影：', JSON.stringify({ tokens: loop.lastProjection?.tokens, windowSize: loop.lastProjection?.windowSize, recall: loop.lastRecall?.length }))
console.log('耗时：', ms, 'ms\n')

const recs = st.readAll()
console.log('=== 账本（本轮） ===')
for (const rec of recs.filter((x) => x.seq > 22)) console.log(renderRecord(rec))

const answer = recs.filter((x) => x.cls === 'note' && x.role === 'assistant').map((x) => String(x.val)).join('\n')
console.log('\n=== 模型最终回答 ===\n' + answer.slice(-800))

/* ---------- 判分 ---------- */
const okCount = answer.includes(String(truth.count))
const okLines = answer.replace(/[,，\s]/g, '').includes(String(truth.totalLines))
const okBiggest = answer.includes(truth.biggest.name.replace('.mjs', ''))
console.log('\n=== 判分 ===')
console.log(`  文件数 ${truth.count}：${okCount ? '✅ 命中' : '❌ 未命中'}`)
console.log(`  总行数 ${truth.totalLines}：${okLines ? '✅ 命中' : '❌ 未命中'}`)
console.log(`  最大文件 ${truth.biggest.name}：${okBiggest ? '✅ 命中' : '❌ 未命中'}`)
st.close()
