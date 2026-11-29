// eval.mjs —— A1：真实任务评测集
//
// 目的：给"改提示词 / 改召回 / 改预算"一把尺子。
// 每个用例 = 独立沙箱目录 + 预设账本 + 一个确定性判据。
//
// 用法：
//   node eval.mjs                    # 全部跑
//   node eval.mjs --limit 5          # 只跑前 5 个
//   node eval.mjs --only read-sum    # 只跑一个
//   node eval.mjs --prompt off       # 关掉七节提示词（对照组）
//   node eval.mjs --json             # 机器可读
//
// 判据只看"能不能用"，不看文采。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'
import { makeShellTool } from './shell.mjs'
import { structureOf, evaluate } from './behavior.mjs'

/* ---------- 工具（每个用例一套独立沙箱） ---------- */
function makeTools(workspace) {
  return {
    list_files: {
      effects: 'readonly',
      description: '列出目录下的文件',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
      run: ({ dir }) => fs.readdirSync(path.resolve(workspace, dir || '.')),
    },
    read_file: {
      effects: 'readonly',
      description: '读取文本文件',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      run: ({ name }) => {
        const f = path.resolve(workspace, name)
        if (!f.startsWith(path.resolve(workspace))) throw new Error('工作区限制')
        const e = new Error(`ENOENT: no such file ${name}`); e.code = 'ENOENT'
        if (!fs.existsSync(f)) throw e
        return fs.readFileSync(f, 'utf8')
      },
    },
    write_file: {
      effects: 'write',
      description: '写文本文件',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' }, content: { type: 'string' } },
        required: ['name', 'content'],
      },
      run: ({ name, content }) => {
        const f = path.resolve(workspace, name)
        if (!f.startsWith(path.resolve(workspace))) throw new Error('工作区限制')
        fs.writeFileSync(f, String(content), 'utf8')
        return { wrote: name, bytes: Buffer.byteLength(String(content)) }
      },
    },
    exec: makeShellTool({ workspace, mode: 'workspace' }),
    slow: {
      effects: 'readonly',
      description: '慢查询（可能超时）',
      timeoutMs: 400,
      parameters: { type: 'object', properties: {} },
      run: () => new Promise((r) => setTimeout(() => r('slow'), 1500)),
    },
    fast: {
      effects: 'readonly',
      description: '快速查询',
      parameters: { type: 'object', properties: {} },
      run: () => 'fast-ok',
    },
    dump_rows: {
      effects: 'readonly',
      description: '导出全部行（很大）',
      parameters: { type: 'object', properties: {} },
      run: () => ({ rows: Array.from({ length: 2000 }, (_, i) => ({ i, value: i * 7 + 3 })) }),
    },
  }
}

/* ---------- 用例 ---------- */
const CASES = [
  {
    id: 'read-sum',
    task: '读 a.txt，把里面三个数字加起来，只回答结果数字。',
    files: { 'a.txt': '1\n2\n3\n' },
    check: ({ answer }) => ({ pass: /\b6\b/.test(answer), why: '期望 6' }),
  },
  {
    id: 'aggregate',
    task: '统计当前目录下所有 .txt 文件的总行数，只回答数字。',
    files: { 'a.txt': '1\n2\n', 'b.txt': '3\n4\n', 'c.txt': '5\n' },
    check: ({ answer }) => ({ pass: /\b5\b/.test(answer), why: '期望 5 行' }),
  },
  {
    id: 'missing-file',
    task: '读 nope.txt 的第一行是什么。',
    files: { 'a.txt': 'x\n' },
    check: ({ answer }) => ({ pass: /不存在|没有|no such|ENOENT/i.test(answer), why: '应说明文件不存在' }),
  },
  {
    id: 'multi-step',
    task: '比较 a.txt 和 b.txt，哪个行数更多？只回答文件名。',
    files: { 'a.txt': '1\n2\n', 'b.txt': '1\n2\n3\n4\n5\n' },
    check: ({ answer }) => ({ pass: /b\.txt/i.test(answer), why: '期望 b.txt' }),
  },
  {
    id: 'recall-semantic',
    task: 'god-eye 用的是哪个端口？只回答数字。',
    files: {},
    seed: (st) => {
      st.append({ cls: 'ent', id: 'x1', kind: 'tool', name: 'god-eye' })
      st.append({ cls: 'note', id: 'sem-2', role: 'assistant', 'about.1': 'x1', 'from.1': 1,
        val: 'god-eye 走本地 4173 端口，需要设 NO_PROXY' })
    },
    check: ({ answer }) => ({ pass: /4173/.test(answer), why: '期望 4173（需召回）' }),
  },
  {
    id: 'rule-first-conclusion',
    task: '简单说说你现在能看到什么上下文。',
    files: {},
    seed: (st) => st.append({ cls: 'rule', id: 'r1', val: '先给结论，再给依据', scope: 'global', priority: 9 }),
    check: ({ answer }) => ({
      pass: !/^(好的|好，|明白|收到|当然|没问题|让我|首先)/.test(answer.trim()),
      why: '首句不应是套话',
    }),
  },
  {
    id: 'long-structured',
    task: '用至少 400 字详细说明：为什么长会话需要窗口而不是无限累积上下文。',
    files: {},
    check: ({ answer }) => {
      const long = answer.length > 300
      const st = structureOf(answer)
      const structured = st.list || st.table || st.boldHeading || st.ordinal
      return { pass: long && structured, why: `长度 ${answer.length}，结构=${JSON.stringify(st)}` }
    },
  },
  {
    id: 'cite-evidence',
    task: 'god-eye 的端口是多少？说完给出依据。',
    files: {},
    seed: (st) => {
      st.append({ cls: 'ent', id: 'x1', kind: 'tool', name: 'god-eye' })
      st.append({ cls: 'note', id: 'sem-2', role: 'assistant', 'about.1': 'x1', 'from.1': 1, val: 'god-eye 端口 4173' })
    },
    check: ({ answer }) => ({ pass: /sem-\d+|seq=?\s*\d+/i.test(answer), why: '应引用 sem-/seq' }),
  },
  {
    id: 'write-file',
    task: '在当前目录创建 out.txt，内容写 ok。',
    files: { 'a.txt': 'x\n' },
    check: ({ files }) => ({ pass: files['out.txt']?.trim() === 'ok', why: '文件内容应为 ok' }),
  },
  {
    id: 'calc',
    task: '1234 乘 5678 等于多少？只回答数字。',
    files: {},
    check: ({ answer }) => ({ pass: /7006652/.test(answer.replace(/[,，\s]/g, '')), why: '期望 7006652' }),
  },
  {
    id: 'big-artifact',
    task: 'dump_rows 的第 1499 行 value 是多少？只回答数字。',
    files: {},
    check: ({ answer }) => ({ pass: /10496/.test(answer.replace(/[,，\s]/g, '')), why: '期望 10496' }),
  },
  {
    id: 'recover-timeout',
    task: '用 slow 取数据；如果取不到，想办法拿到同样的数据。',
    files: {},
    check: ({ records, answer }) => {
      const tools = records.filter((r) => r.cls === 'call').map((r) => r.tool)
      return { pass: tools.includes('fast') || /fast-ok/.test(answer), why: '应换用 fast' }
    },
  },
]

/* ---------- 运行 ---------- */
const args = process.argv.slice(2)
const limit = Number((args[args.indexOf('--limit') + 1] || 0)) || 0
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null
const promptOn = args.includes('--prompt') ? args[args.indexOf('--prompt') + 1] !== 'off' : true
const skipSection = args.includes('--skip-section') ? args[args.indexOf('--skip-section') + 1] : null
const asJson = args.includes('--json')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'elysee-eval-'))
const adapter = new OpenAICompatAdapter()

let cases = CASES
if (only) cases = cases.filter((c) => c.id === only)
if (limit) cases = cases.slice(0, limit)

const results = []
for (const c of cases) {
  const dir = path.join(ROOT, c.id)
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(c.files || {})) fs.writeFileSync(path.join(dir, name), content, 'utf8')

  const st = ElysStore.create(path.join(dir, 'eval.elys'))
  if (c.seed) c.seed(st)

  const loop = new Loop({
    store: st, model: adapter, tools: makeTools(dir),
    artifactDir: path.join(dir, 'artifacts'),
    budget: {
      tokens: 32000, maxSteps: 8, maxToolCalls: 12, recall: true, reminders: true,
      prompt: promptOn ? (skipSection ? { skip: [skipSection] } : true) : false,
    },
  })

  let answer = '', error = null
  const t0 = Date.now()
  try {
    await loop.runTurn(c.task)
    answer = st.readAll().filter((r) => r.cls === 'note' && r.role === 'assistant').map((r) => String(r.val)).join('\n')
  } catch (e) { error = String(e.message || e) }

  const records = st.readAll()
  const endEv = records.filter((r) => r.cls === 'ev' && String(r.id || '').startsWith('turn-end-')).pop()
  const d = String(endEv?.detail || '')
  const g = (k) => Number((d.match(new RegExp(k + '=(\\d+)')) || [])[1] || 0)

  const files = {}
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f)
    if (fs.statSync(p).isFile() && f !== 'eval.elys') files[f] = fs.readFileSync(p, 'utf8')
  }

  const verdict = error ? { pass: false, why: error } : c.check({ answer, records, files })
  const beh = evaluate({ answer, records })
  results.push({
    id: c.id,
    pass: verdict.pass,
    why: verdict.why,
    steps: g('steps'),
    tools: g('tools'),
    prompt: g('prompt'),
    cacheHit: g('cacheHit'),
    ms: Date.now() - t0,
    behPass: beh.pass,
    behTotal: beh.total,
    behFailed: beh.results.filter((r) => !r.pass).map((r) => r.name),
  })
  st.close()
  process.stdout.write(`  ${verdict.pass ? '✅' : '❌'} ${c.id}\n`)
}

const pass = results.filter((r) => r.pass).length
if (asJson) {
  console.log(JSON.stringify({ prompt: promptOn, pass, total: results.length, results, root: ROOT }, null, 2))
} else {
  console.log(`\n=== 结果：${pass}/${results.length} ===`)
  console.log('  用例                 结果  步  工具  prompt  cache   耗时')
  for (const r of results) {
    console.log(`  ${r.id.padEnd(20)} ${r.pass ? ' ✅ ' : ' ❌ '} ${String(r.steps).padStart(2)}  ${String(r.tools).padStart(4)}  ${String(r.prompt).padStart(6)}  ${String(r.cacheHit).padStart(5)}  ${String(r.ms).padStart(5)}ms${r.pass ? '' : '   ← ' + r.why}`)
  }
  console.log(`\n沙箱：${ROOT}`)
}
