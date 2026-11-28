// profile.mjs —— 用户画像（三级权重）
//
// 用户指导（2026-11-21）：用户画像全都记录，不留隐私边界；
// 但设置三级权重，决定"要不要根据画像来回答"。
//
// 三级：
//   0 = 只记录，不注入（沉默档案）
//   1 = 背景信息注入，模型可参考但不必遵循（默认）
//   2 = 必须遵循（硬约束，等同规则）
//
// 改级不是原地改：追加新记录 + supersedes 旧的（账本只追加）。

export const PROFILE_CLS = 'prof'
export const LEVELS = [0, 1, 2]

export const LEVEL_LABEL = {
  0: '仅记录',
  1: '可参考',
  2: '必须遵循',
}

/* ---------- 写入 ---------- */

/**
 * @param {import('./store.mjs').ElysStore} store
 * @param {{id:string, val:string, level?:number, topic?:string}} p
 */
export function addProfile(store, p) {
  if (!p?.id) throw new Error('profile.id required')
  if (!p.val) throw new Error('profile.val required')
  const level = p.level ?? 1
  if (!LEVELS.includes(level)) throw new Error('level must be 0|1|2')

  const existing = listProfile(store.readAll()).find((r) => r.id === p.id)
  const rec = { cls: PROFILE_CLS, id: p.id, val: String(p.val), level }
  if (p.topic) rec.topic = p.topic
  if (existing) {
    rec.id = p.id + '-v' + (store.lastSeq + 1)
    rec.supersedes = p.id
  }
  return store.append(rec, { validate: true })
}

/** 调整某条的权重 */
export function setProfileLevel(store, id, level) {
  // 注意：必须包含 level 0，否则"把沉默档案提上来"会找不到自己
  const cur = listProfile(store.readAll(), { minLevel: 0 }).find((r) => r.id === id)
  if (!cur) throw new Error('no such profile: ' + id)
  if (!LEVELS.includes(level)) throw new Error('level must be 0|1|2')
  return addProfile(store, { id, val: cur.val, level, topic: cur.topic })
}

/* ---------- 读取 ---------- */

export function listProfile(records, { minLevel = 1 } = {}) {
  const all = records.filter((r) => r.cls === PROFILE_CLS)
  const superseded = new Set(all.map((r) => r.supersedes).filter(Boolean))
  return all
    .filter((r) => !superseded.has(r.id))
    .filter((r) => (r.level ?? 1) >= minLevel)
    .sort((a, b) => (b.level ?? 1) - (a.level ?? 1) || a.seq - b.seq)
}

/* ---------- 渲染 ---------- */

/**
 * 画像块。level 2 归入"必须遵循"，level 1 归入"背景"。
 * 返回空串表示没有可注入的画像（不占 token）。
 */
export function renderProfileBlock(records, { header = '关于用户' } = {}) {
  const items = listProfile(records, { minLevel: 1 })
  if (!items.length) return ''
  const hard = items.filter((r) => (r.level ?? 1) >= 2)
  const soft = items.filter((r) => (r.level ?? 1) === 1)
  const lines = [`【${header}】`]
  for (const r of hard) lines.push(`· (必须${r.topic ? '/' + r.topic : ''}) ${r.val}`)
  for (const r of soft) lines.push(`· (参考${r.topic ? '/' + r.topic : ''}) ${r.val}`)
  return lines.join('\n')
}

export default { addProfile, setProfileLevel, listProfile, renderProfileBlock, LEVELS, LEVEL_LABEL }
