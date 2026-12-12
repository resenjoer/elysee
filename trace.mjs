// trace.mjs —— 把一轮"最小循环"的每一步打印出来（用假模型，不花钱）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIR = process.env.ELYS_TRACE_DIR
  ? path.resolve(process.env.ELYS_TRACE_DIR)
  : path.resolve(HERE, '..', '_out', 'elys-trace')
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

const F = `${DIR}/trace.elys`
const st = ElysStore.create(F)

// 假模型：第 1 次返回一个工具调用，第 2 次返回文本并收尾
let n = 0
const model = {
  async complete({ messages }) {
    n++
    if (n === 1) {
      return {
        text: '我先查一下网络出口。',
        toolCalls: [{ id: 'c1', name: 'net_probe', arguments: { url: 'https://api.deepseek.com/' } }],
        usage: { prompt_tokens: 120 },
      }
    }
    return { text: '结果是可达（401），任务完成。', toolCalls: [], usage: { prompt_tokens: 260 } }
  },
}

const tools = {
  net_probe: {
    effects: 'readonly',
    timeoutMs: 5000,
    description: '探测 URL 是否可达',
    run: (a) => ({ reachable: true, http: 401, url: a.url }),
  },
}

const loop = new Loop({ store: st, model, tools, artifactDir: DIR + '/art' })
const r = await loop.runTurn('查一下网络出口通不通')

console.log('=== 一轮结束 ===')
console.log('turnId =', r.turnId, '| steps =', r.steps, '| toolCalls =', r.toolCalls, '| stop =', r.stopReason)
console.log('\n=== 账本里留下了什么 ===')
for (const rec of st.readAll()) {
  const keys = Object.keys(rec).filter((k) => !['cls', 'v', 'seq', 'types'].includes(k))
  const brief = keys.map((k) => `${k}=${JSON.stringify(rec[k]).slice(0, 40)}`).join(' ')
  console.log(`#${String(rec.seq).padStart(2)} ${String(rec.cls).padEnd(5)} ${brief}`)
}
st.close()
console.log('\n文件：', F)
