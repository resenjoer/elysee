// bench-lang.mjs —— 中文 vs 英文：token 效率与思考质量
//
// 三个问题分开测：
//   A 同样内容，中英各写一遍 → prompt_tokens 谁少
//   B 同样任务，中英各问一遍 → completion_tokens 谁少、正确率谁高
//   C 让模型"用中文思考" / "用英文思考" → 总 token 与正确率
//
// 注意：这是单模型（deepseek-chat）的实测，换模型可能不同。

import { OpenAICompatAdapter } from './adapter.mjs'

const adapter = new OpenAICompatAdapter()
await adapter.complete({ messages: [{ role: 'user', content: '预热' }] }).catch(() => {})

/* ---------- A：同内容双语 ---------- */

const PAIRS = [
  {
    name: '技术说明',
    zh: '视窗模型把会话看成日志上的一个可移动窗口。每次调用模型时，只取最近若干条记录加上少量固定事实，因此单轮成本恒定，不随会话变长而增长。',
    en: 'The viewport model treats a session as a movable window over a log. On each model call it takes only the most recent records plus a small set of pinned facts, so per-turn cost stays constant instead of growing with the session.',
  },
  {
    name: '步骤清单',
    zh: '第一步，写回合头。第二步，写用户输入。第三步，检查预算。第四步，投影上下文。第五步，调用模型。第六步，执行工具。第七步，写结果。第八步，记录结束原因。',
    en: 'Step one, write the turn header. Step two, write the user input. Step three, check the budget. Step four, project the context. Step five, call the model. Step six, run the tools. Step seven, write the results. Step eight, record why it stopped.',
  },
  {
    name: '对话片段',
    zh: '用户问：网络通不通？助手说：我先查一下。工具返回：可达，状态码 401。助手说：模型端点通，但需要密钥。',
    en: 'User asks: is the network reachable? Assistant says: let me check first. Tool returns: reachable, status 401. Assistant says: the model endpoint is up but requires a key.',
  },
]

console.log('=== A：同一内容的中英 token 对比 ===\n')
console.log('  片段        中文字符  中文tokens  英文字符  英文tokens  中文/英文')

let zhTotal = 0, enTotal = 0
for (const p of PAIRS) {
  const [rz, re] = await Promise.all([
    adapter.complete({ messages: [{ role: 'user', content: '请原样复述下面这段话，不要增删：\n' + p.zh }] }),
    adapter.complete({ messages: [{ role: 'user', content: '请原样复述下面这段话，不要增删：\n' + p.en }] }),
  ])
  const tz = rz.usage?.prompt_tokens ?? 0
  const te = re.usage?.prompt_tokens ?? 0
  zhTotal += tz; enTotal += te
  console.log(`  ${p.name.padEnd(8)}  ${String(p.zh.length).padStart(8)}  ${String(tz).padStart(10)}  ${String(p.en.length).padStart(8)}  ${String(te).padStart(10)}  ${((tz / te) * 100).toFixed(0)}%`)
}
console.log(`\n  合计：中文 ${zhTotal} tokens vs 英文 ${enTotal} tokens → 中文为英文的 ${((zhTotal / enTotal) * 100).toFixed(0)}%`)

/* ---------- B：同任务双语提问 ---------- */

const TASKS = [
  { id: 'r1', zh: '一个数加上它的一半等于 36，这个数是多少？只给数字。', en: 'A number plus half of itself equals 36. What is the number? Answer with the number only.', expect: '24' },
  { id: 'r2', zh: '如果所有的 A 都是 B，且没有 B 是 C，那么有没有 A 是 C？只回答有或没有。', en: 'If all A are B, and no B is C, can any A be C? Answer yes or no only.', expect: '没' },
  { id: 'r3', zh: '把这句话里的因果顺序列出来：他因为下雨所以没去。只写两个字概括。', en: 'Name the cause in this sentence in one word: he did not go because it rained.', expect: '雨' },
  { id: 'r4', zh: '三个连续整数之和是 33，最小的是几？只给数字。', en: 'Three consecutive integers sum to 33. What is the smallest? Answer with the number only.', expect: '10' },
]

console.log('\n=== B：同样任务，中英各问一遍 ===\n')
console.log('  任务  中文tokens  英文tokens  中文对  英文对')

let bz = 0, be = 0, okz = 0, oke = 0
for (const t of TASKS) {
  const [rz, re] = await Promise.all([
    adapter.complete({ messages: [{ role: 'user', content: t.zh }] }),
    adapter.complete({ messages: [{ role: 'user', content: t.en }] }),
  ])
  const cz = rz.usage?.completion_tokens ?? 0
  const ce = re.usage?.completion_tokens ?? 0
  const gz = (rz.text || '').includes(t.expect) ? 1 : 0
  // 英文任务用数字/yes-no 判据，单独看
  const ge = (re.text || '').toLowerCase().includes(t.expect.toLowerCase()) || ((re.text || '').includes('No') && t.id === 'r2') ? 1 : 0
  bz += cz; be += ce; okz += gz; oke += ge
  console.log(`  ${t.id}    ${String(cz).padStart(8)}  ${String(ce).padStart(10)}  ${gz ? ' ✓' : ' ✗'}      ${ge ? '✓' : '✗'}`)
}
console.log(`\n  输出合计：中文 ${bz} tokens ／ 英文 ${be} tokens → 中文为英文的 ${((bz / be) * 100).toFixed(0)}%`)
console.log(`  中文答对 ${okz}/${TASKS.length} ／ 英文答对 ${oke}/${TASKS.length}`)

/* ---------- C：指定思考语言 ---------- */

console.log('\n=== C：指定"用中文/英文思考" ===\n')

const THINK_TASK = '一个水池有两个进水口，甲口单独注满需要 6 小时，乙口单独注满需要 4 小时。同时打开，多少小时注满？给出分数形式的答案。'

const STYLES = {
  '中文思考': '先用中文逐步推理，最后一行写：答案=<结果>',
  '英文思考': 'Reason step by step in English first, then write the last line as: 答案=<result>',
}

for (const [label, instr] of Object.entries(STYLES)) {
  const r = await adapter.complete({
    messages: [
      { role: 'system', content: instr },
      { role: 'user', content: THINK_TASK },
    ],
  })
  const total = (r.usage?.prompt_tokens ?? 0) + (r.usage?.completion_tokens ?? 0)
  const ok = /12\/5|2\.4/.test(r.text || '')
  console.log(`  [${label}] 总 tokens ${total}（输入 ${r.usage?.prompt_tokens} + 输出 ${r.usage?.completion_tokens}），答案${ok ? '正确' : '错误或格式不符'}`)
  console.log(`    ${(r.text || '').replace(/\n/g, ' ').slice(0, 110)}`)
}

console.log('\n注：C 只跑一次，样本量为 1，不足以判定优劣，仅看 token 量级。')
