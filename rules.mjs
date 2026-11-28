// rules.mjs —— 人写层（规则/禁忌/风格）
//
// 两层架构（用户 2026-11-21）：
//   · 人写层 = 规则。**可调用**（注入上下文、可查询），由人或 API 写。
//   · 巩固层 = 语义节点。自动生成，**不可触碰人写层**。
//
// 存储：cls=rule 记录。改规则不是原地改，而是追加一条新记录 + supersedes 指向旧 id。
//       —— 账本只追加，历史不改写。

export const RULE_CLS = 'rule'

/* ---------- 读取 ---------- */

/** 取当前生效的规则：(按 scope 优先、priority 降序、seq 升序) */
export function listRules(records, { scope } = {}) {
  const all = records.filter((r) => r.cls === RULE_CLS)
  const superseded = new Set(all.map((r) => r.supersedes).filter(Boolean))
  const active = all.filter((r) => !superseded.has(r.id))
  const SCOPE_RANK = { global: 0, project: 1, task: 2 }
  return active
    .filter((r) => !scope || r.scope === scope)
    .sort((a, b) => (SCOPE_RANK[a.scope] ?? 9) - (SCOPE_RANK[b.scope] ?? 9)
      || (b.priority ?? 0) - (a.priority ?? 0)
      || a.seq - b.seq)
}

export function getRule(records, id) {
  return listRules(records).find((r) => r.id === id) || null
}

/* ---------- 写入（人 / API） ---------- */

/**
 * 追加一条规则。同 id 再写一次 = 用 supersedes 顶掉旧的那条（旧记录保留在账本里）。
 * @param {import('./store.mjs').ElysStore} store
 * @param {{id:string, val:string, scope?:string, priority?:number}} rule
 */
export function addRule(store, rule) {
  if (!rule?.id) throw new Error('rule.id required')
  if (!rule.val) throw new Error('rule.val required')
  const rec = {
    cls: RULE_CLS,
    id: String(rule.id),
    val: String(rule.val),
  }
  if (rule.scope) rec.scope = rule.scope
  if (rule.priority !== undefined) rec.priority = rule.priority

  const existing = listRules(store.readAll()).find((r) => r.id === rule.id)
  if (existing) {
    rec.id = rule.id + '-v' + (store.lastSeq + 1)   // 新 id
    rec.supersedes = rule.id                         // 顶掉旧的
  }
  return store.append(rec, { validate: true })
}

/* ---------- 渲染注入 ---------- */

/**
 * 规则块永远排在上下文最前面（人写层优先于自动召回）。
 * 空则返回空串，不占 token。
 */
export function renderRulesBlock(rules, { header = '规则' } = {}) {
  if (!rules.length) return ''
  const lines = [`【${header}】必须遵守`]
  for (const r of rules) {
    const tag = r.scope && r.scope !== 'global' ? `(${r.scope}) ` : ''
    lines.push(`· ${tag}${r.val}`)
  }
  return lines.join('\n')
}

/* ---------- 守护 ---------- */

/** 巩固器（或任何自动流程）写记录前的守门员：不得写 rule */
export function assertNotHumanLayer(rec, who = 'automation') {
  if (rec?.cls === RULE_CLS) {
    throw new Error(`${who} 不允许写人写层（cls=rule）；规则只能由人或 API 写入`)
  }
  return rec
}

export default { listRules, getRule, addRule, renderRulesBlock, assertNotHumanLayer, RULE_CLS }
