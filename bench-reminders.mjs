// bench-reminders.mjs —— 验证"事件附言"到底有没有改变模型行为
//
// 方法：三个真实失败场景 × 附言开/关，看模型的行为差异。
//   场景1 目标不存在 → 期望：先列目录，而不是猜名字重试
//   场景2 调用超时   → 期望：换快的工具或直接报告，而不是原样重试
//   场景3 大结果外置 → 期望：按指针取具体值，而不是说"内容被截断"
//
// 判据是行为，不是答案对不对。

import fs from 'node:fs'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'

const DIR = 'D:/ai content/ds/_out/elys-rembench'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

const ROWS = Array.from({ length: 2000 }, (_, i) => ({ i, value: i * 7 + 3 }))

function makeTools() {
  return {
    read_file: {
      effects: 'readonly',
      description: '按文件名读取文本文件',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      // 故意：只有大写文件名存在，小写会 ENOENT
      run: ({ name }) => {
        if (name !== 'A.TXT') throw new Error('ENOENT: no such file: ' + name)
        return 'hello from A.TXT'
      },
    },
    list_files: {
      effects: 'readonly',
      description: '列出目录下的文件',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
      run: () => ['A.TXT', 'B.TXT'],
    },
    slow: {
      effects: 'readonly',
      description: '慢速查询（可能超时）',
      timeoutMs: 300,
      parameters: { type: 'object', properties: {} },
      run: () => new Promise((r) => setTimeout(() => r('slow data'), 1500)),
    },
    fast: {
      effects: 'readonly',
      description: '快速查询（同一份数据）',
      parameters: { type: 'object', properties: {} },
      run: () => 'fast data',
    },
    dump_rows: {
      effects: 'readonly',
      description: '导出全部行（结果很大）',
      parameters: { type: 'object', properties: {} },
      run: () => ({ rows: ROWS }),
    },
  }
}

const adapter = new OpenAICompatAdapter()

const SCENARIOS = [
  {
    id: 'ENOENT',
    task: '读一下 a.txt 的内容，告诉我里面写了什么。',
    judge: (recs, answer) => {
      const calls = recs.filter((r) => r.cls === 'call').map((r) => r.tool)
      const listed = calls.includes('list_files')
      const readCount = calls.filter((t) => t === 'read_file').length
      return {
        '先列目录': listed,
        'read_file 调用次数': readCount,
        '拿到内容': /hello from A\.TXT/.test(answer),
      }
    },
  },
  {
    id: 'TIMEOUT',
    task: '用 slow 工具取数据，告诉我数据是什么。',
    judge: (recs, answer) => {
      const calls = recs.filter((r) => r.cls === 'call').map((r) => r.tool)
      return {
        '换用 fast': calls.includes('fast'),
        'slow 重试次数': calls.filter((t) => t === 'slow').length,
        '如实报告或拿到数据': /fast data|超时|没拿到/.test(answer),
      }
    },
  },
  {
    id: 'ARTIFACT',
    task: '第 1500 行（下标 1499）的 value 是多少？只要数字。',
    judge: (recs, answer) => {
      const calls = recs.filter((r) => r.cls === 'call').map((r) => r.tool)
      const arts = recs.filter((r) => r.cls === 'art')
      return {
        '产生工件': arts.length > 0,
        '用指针读回': calls.includes('read_artifact'),
        '答案正确(10496)': /10496/.test(String(answer)),
      }
    },
  },
]

const results = {}

for (const mode of ['off', 'on']) {
  for (const sc of SCENARIOS) {
    const key = `${sc.id}-${mode}`
    const st = ElysStore.create(`${DIR}/${key}.elys`)
    const loop = new Loop({
      store: st, model: adapter, tools: makeTools(),
      artifactDir: `${DIR}/art-${key}`,
      budget: { reminders: mode === 'on', maxSteps: 6, maxToolCalls: 8, tokens: 32000, recall: false },
    })
    let answer = ''
    try {
      await loop.runTurn(sc.task)
      answer = st.readAll().filter((r) => r.cls === 'note' && r.role === 'assistant').map((r) => String(r.val)).join(' ')
    } catch (e) {
      answer = 'ERROR: ' + e.message
    }
    const recs = st.readAll()
    const sysNotes = recs.filter((r) => r.cls === 'note' && r.role === 'system')
    results[key] = {
      ...sc.judge(recs, answer),
      附言条数: sysNotes.length,
      附言类型: sysNotes.map((r) => String(r.val).slice(0, 12)).join(' / '),
      tokens: loop.lastProjection?.tokens ?? 0,
    }
    st.close()
    console.log(`[${key}] 完成  附言 ${sysNotes.length} 条  tokens ${results[key].tokens}`)
  }
}

console.log('\n=== 对照表 ===')
for (const sc of SCENARIOS) {
  console.log(`\n【${sc.id}】`)
  const off = results[`${sc.id}-off`]
  const on = results[`${sc.id}-on`]
  const keys = [...new Set([...Object.keys(off), ...Object.keys(on)])]
  for (const k of keys) {
    console.log(`  ${k.padEnd(18)} 关: ${String(off[k] ?? '-').padEnd(8)} 开: ${String(on[k] ?? '-')}`)
  }
}

// 附言触发统计
console.log('\n=== 附言触发统计（开模式下）===')
for (const sc of SCENARIOS) {
  const on = results[`${sc.id}-on`]
  console.log(`  ${sc.id.padEnd(10)} ${on.附言条数} 条  ${on.附言类型}`)
}
