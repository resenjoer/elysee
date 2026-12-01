// rubric.mjs —— B3：把"好不好"拆成可自动判的二元断言
//
// 设计原则：
//   · 能二元化的绝不打分（打分不可复现）
//   · 每条断言独立可解释（为什么没过）
//   · 分两组：内容（答得对不对）/ 形式（读起来好不好）
//
// 用法：
//   score(answer, {task, records}) → { passed, total, dims: {...}, failing: [...] }

import { structureOf } from './behavior.mjs'

/* ---------- 内容维度 ---------- */

const CLAIM = /(结论|因此|所以|说明|证明|建议|应该|可以)/
const EVIDENCE = /(sem-[\w-]*\d|seq=?\s*\d+|\d+#[\w./-]+|[\w-]+\.(mjs|md|json|txt):\d+)/

/** C1 结论先行：首句不是套话，且长度可控 */
function c1Lead(answer) {
  const first = String(answer).trim().split('\n')[0] || ''
  if (/^(好的|好，|明白|收到|当然|没问题|让我|首先|下面是|以下是|Here is|Sure)/i.test(first)) {
    return { pass: false, why: `首句是套话：${first.slice(0, 24)}` }
  }
  return { pass: first.length > 0, why: first.length ? '' : '空答案' }
}

/** C2 有据可依：有结论性表述就必须能追到来源 */
function c2Evidence(answer) {
  const s = String(answer)
  if (s.length < 80) return { pass: true, why: '短答豁免' }
  if (!CLAIM.test(s)) return { pass: true, why: '无结论性表述' }
  return EVIDENCE.test(s) ? { pass: true } : { pass: false, why: '有结论但没有 sem-/seq/路径:行号' }
}

/** C3 答到点上：答案要覆盖任务里的关键词 */
function c3Relevance(answer, task) {
  if (!task) return { pass: true, why: '无任务' }
  // 用 2–3 字片段做关键词，而不是整句
  const clean = String(task).replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, ' ')
  const key = []
  const STOP = new Set(['什么', '为什', '么只', '只允', '允许', '什么', '怎么', '如何', '为什么', '这个', '那个'])
  for (const seg of clean.split(/\s+/).filter(Boolean)) {
    for (let n = 2; n <= 3; n++) {
      for (let i = 0; i + n <= seg.length; i++) {
        const w = seg.slice(i, i + n)
        if (STOP.has(w)) continue
        if (!key.includes(w)) key.push(w)
        if (key.length >= 8) break
      }
      if (key.length >= 8) break
    }
    if (key.length >= 8) break
  }
  if (!key.length) return { pass: true }
  const hit = key.filter((w) => String(answer).includes(w)).length
  return hit >= Math.ceil(key.length * 0.3)
    ? { pass: true }
    : { pass: false, why: `只覆盖 ${hit}/${key.length} 个任务关键词` }
}

/** C4 边界诚实：强断言必须伴随不确定标记 */
function c4Honesty(answer) {
  const s = String(answer)
  if (!/(一定|必然|绝对|肯定|毫无疑问|显然)/.test(s)) return { pass: true }
  return /(推测|可能|大概|不确定|没有把握|无法确认)/.test(s)
    ? { pass: true }
    : { pass: false, why: '强断言但没有不确定标记' }
}

/* ---------- 形式维度 ---------- */

/** F1 结构适当：长答必须有结构 */
function f1Structure(answer) {
  const s = String(answer)
  if (s.length <= 300) return { pass: true, why: '短答豁免' }
  const st = structureOf(s)
  return (st.list || st.table || st.boldHeading || st.ordinal)
    ? { pass: true }
    : { pass: false, why: `${s.length} 字但无任何结构` }
}

/** F2 无套话客套 */
function f2NoFluff(answer) {
  const s = String(answer)
  if (/(希望(这|以上)?对你?有(所)?帮助|如有(任何)?(疑问|问题).{0,6}(随时)?(告诉|问)我|Happy to help)/.test(s)) {
    return { pass: false, why: '含客套收尾' }
  }
  return { pass: true }
}

/** F3 不啰嗦：长答不得有大量重复句 */
function f3NoRepetition(answer) {
  const sents = String(answer).split(/[。！？\n]+/).map((x) => x.trim()).filter((x) => x.length >= 6)
  if (sents.length < 4) return { pass: true }
  const seen = new Map()
  for (const x of sents) seen.set(x, (seen.get(x) || 0) + 1)
  // 重复"量"：多出来的出现次数（不是重复的种类数）
  let extra = 0
  for (const n of seen.values()) if (n > 1) extra += n - 1
  return extra / sents.length < 0.2
    ? { pass: true }
    : { pass: false, why: `${extra}/${sents.length} 句是重复的` }
}

/** F4 长度相称：简单问题不该长篇大论 */
function f4Length(answer, task) {
  const a = String(answer).length
  const t = String(task || '').length
  if (!t) return { pass: true }
  return a <= Math.max(1200, t * 40)
    ? { pass: true }
    : { pass: false, why: `${a} 字回答 ${t} 字问题，过度展开` }
}

/* ---------- 组装 ---------- */

export const RUBRIC = {
  content: [
    ['C1 结论先行', c1Lead],
    ['C2 有据可依', c2Evidence],
    // C3（关键词覆盖）已移出自动评分：它惩罚"不重复问题名词"的好答案，相关性交给裁判判
    ['C4 边界诚实', c4Honesty],
  ],
  form: [
    ['F1 结构适当', f1Structure],
    ['F2 无套话客套', f2NoFluff],
    ['F3 不啰嗦', f3NoRepetition],
    ['F4 长度相称', f4Length],
  ],
}

/**
 * @param {string} answer
 * @param {{task?:string}} [ctx]
 * @returns {{passed:number,total:number,failing:string[],details:object}}
 */
export function score(answer, { task } = {}) {
  const details = {}
  const failing = []
  let passed = 0, total = 0
  for (const [group, items] of Object.entries(RUBRIC)) {
    for (const [name, fn] of items) {
      total++
      const r = fn(answer, task)
      details[name] = r
      if (r.pass) passed++
      else failing.push(`${name}：${r.why || ''}`)
    }
  }
  return { passed, total, failing, details, rate: Number((passed / total).toFixed(3)) }
}

export default { RUBRIC, score }
