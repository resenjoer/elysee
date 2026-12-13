// test-import-memory.mjs —— M1：从 exo/memory 导入（幂等、分类、计数）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ElysStore } from './store.mjs'
import { importMemory } from './import-memory.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

console.log('\n[M1 导入]\n')

// 造一个小型假记忆库
const MEM = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-mem-'))
fs.mkdirSync(path.join(MEM, 'digests'), { recursive: true })
fs.mkdirSync(path.join(MEM, 'concepts'), { recursive: true })
fs.mkdirSync(path.join(MEM, 'terms'), { recursive: true })

const digests = [
  { id: 'w1', at: '2026-10-01 10:00:00', text: '# 窗口摘要 · w1 旧版状态' },
  { id: 'w1', at: '2026-10-02 10:00:00', text: '# 窗口摘要 · w1 最新状态' },
  { id: 'w2', at: '2026-10-01 11:00:00', text: '# 窗口摘要 · w2 状态' },
]
fs.writeFileSync(path.join(MEM, 'digests', '_write.jsonl'), digests.map((d) => JSON.stringify(d)).join('\n'))

fs.writeFileSync(path.join(MEM, 'concepts', 'logic.md'), `# 概念树
## 只追加
账本只允许追加，改结论要写新记录并指回旧的记录。

## 视窗
上下文按预算裁剪，每轮成本恒定，不随会话增长而变化。
## 太短
短
`)
fs.writeFileSync(path.join(MEM, 'terms', 'registry.json'), JSON.stringify({ version: 1, map: { 账本: 3, 视窗: 2, 巩固: 1 } }))

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-imp-'))
const target = path.join(DIR, 'memory.elys')
ElysStore.create(target).close()

const r = importMemory({ targetFile: target, memDir: MEM })
ok('不为空', !r.skipped, JSON.stringify(r))
ok('窗口取最新（2 个窗口）', r.windows === 2, String(r.windows))
ok('概念节数（跳过过短的）', r.concepts === 2, String(r.concepts))
ok('术语数', r.terms === 3, String(r.terms))

const st = ElysStore.open(target)
const recs = st.readAll()
ok('有 ent', recs.some((x) => x.cls === 'ent'))
ok('有 sem 节点', recs.filter((x) => x.cls === 'note' && String(x.id).startsWith('sem-')).length === 4)
const w1 = recs.find((x) => x.id === 'sem-mem-w1')
ok('同一窗口取最新的那条', String(w1?.val).includes('最新状态'), String(w1?.val))
ok('写了导入标记', recs.some((x) => x.cls === 'ev' && x.src === 'memory-import'))
st.close()

// 幂等
const r2 = importMemory({ targetFile: target, memDir: MEM })
ok('二次导入被跳过', r2.skipped === true, JSON.stringify(r2))
const st2 = ElysStore.open(target)
ok('记录数没变', st2.readAll().length === recs.length, String(st2.readAll().length))
st2.close()

// CLI 入口冒烟（确保含空格路径下直接执行不静默跳过）
const cli = spawnSync(process.execPath, [path.join(HERE, 'import-memory.mjs'), path.join(DIR, 'cli-dry.elys'), '--dry'], {
  env: { ...process.env, EXO_MEMORY_DIR: MEM },
  encoding: 'utf8',
})
ok('CLI 入口正常执行', cli.status === 0 && (cli.stdout || '').includes('"windows"'), `status=${cli.status} out=${cli.stdout}`)

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
