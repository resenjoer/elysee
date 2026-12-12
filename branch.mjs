// branch.mjs —— B6：单账本分支（账本树化）
//
// 模型：账本只有一个文件、seq 全局单调；分支靠 `br` 字段 + 可见性过滤表达。
//
//   main:  ... seq 1..120 ...... seq 121..  (br 省略或 = main)
//                    \ fork(point=120, name=b1)
//   b1:    ... seq 121' .. 130'  (br=b1)
//
// 可见性：在分支 b1 里能看到的 = main 中 seq <= 分叉点 的记录 + br=b1 的记录。
//
// 合并：**不替人拍板冲突策略**（C1 未定）。这里只提供：
//   · fastForward —— 目标分支没有分叉，直接改头指针（无冲突）
//   · merge —— 两边都有新记录时，必须由调用方给 onConflict 回调决定；
//              不给就抛错，绝不静默覆盖。

import { ElysStore } from './store.mjs'

export const MAIN = 'main'

const brOf = (r) => String(r.br || MAIN)

/** fork 记录：cls=ev, kind=human, src=branch, detail="name=b1 from=<seq>" */
export function forkPointOf(records, name) {
  for (const r of records) {
    if (r.cls === 'ev' && r.src === 'branch' && String(r.id) === `fork-${name}`) {
      const m = String(r.detail || '').match(/from=(\d+)/)
      if (m) return Number(m[1])
    }
  }
  return null
}

/**
 * 开一个分支。
 * @param {ElysStore} store
 * @param {{name:string, fromSeq?:number}} o
 */
export function fork(store, { name, fromSeq } = {}) {
  if (!name) throw new Error('fork 需要 name')
  const all = store.readAll()
  if (forkPointOf(all, name) !== null) throw new Error(`分支已存在: ${name}`)
  const point = fromSeq ?? store.lastSeq
  const rec = store.append({
    cls: 'ev', id: `fork-${name}`, kind: 'human', src: 'branch',
    detail: `name=${name} from=${point}`,
  }, { validate: true })
  return { name, fromSeq: point, record: rec }
}

/**
 * 可见性过滤。
 * @param {object[]} records
 * @param {string} [branch] 不传 = main（原样返回，向后兼容）
 */
export function visible(records, branch = MAIN) {
  // main 也过滤：别人的分支记录不属于 main
  if (!branch || branch === MAIN) return records.filter((r) => brOf(r) === MAIN)
  const point = forkPointOf(records, branch)
  if (point === null) throw new Error(`未知分支: ${branch}`)
  return records.filter((r) => {
    const b = brOf(r)
    if (b === branch) return true
    if (b === MAIN) return Number(r.seq) <= point
    return false                                    // 别的分支一律不可见
  })
}

/** 某分支自己的记录（不含继承） */
export function ownRecords(records, branch = MAIN) {
  return records.filter((r) => brOf(r) === branch)
}

/**
 * 合并骨架。**冲突策略由调用方定**（C1 未定），这里只做机械检查。
 * @param {ElysStore} store
 * @param {object} o
 * @param {string} o.from 源分支
 * @param {string} [o.into] 目标分支（默认 main）
 * @param {(ctx:object)=>object|null} [o.onConflict] 返回 {resolve:'fast-forward'|'take-source'|'keep-target'} 或 null
 */
export function merge(store, { from, into = MAIN, onConflict } = {}) {
  const all = store.readAll()
  const srcPoint = forkPointOf(all, from)
  if (srcPoint === null) throw new Error(`未知源分支: ${from}`)
  if (into !== MAIN && forkPointOf(all, into) === null) throw new Error(`未知目标分支: ${into}`)

  // fork/merge 这类"分支基础设施"记录不算业务新记录
  const isInfra = (r) => r.src === 'branch'
  const srcOwn = ownRecords(all, from).filter((r) => !isInfra(r))
  const tgtOwn = (into === MAIN
    ? all.filter((r) => brOf(r) === MAIN && Number(r.seq) > srcPoint)
    : ownRecords(all, into)).filter((r) => !isInfra(r))

  const ctx = { from, into, fromSeq: srcPoint, sourceCount: srcOwn.length, targetCount: tgtOwn.length }

  // 快进：目标在分叉后没有新记录，直接采纳源
  if (tgtOwn.length === 0) {
    const rec = store.append({
      cls: 'ev', id: `merge-${from}-${store.lastSeq + 1}`, kind: 'human', src: 'branch',
      detail: `from=${from} into=${into} mode=fast-forward n=${srcOwn.length}`,
    }, { validate: true })
    return { mode: 'fast-forward', ...ctx, record: rec }
  }

  // 两边都有新记录：必须由人定策略
  const decision = onConflict ? onConflict(ctx) : null
  if (!decision?.resolve) {
    throw new Error(
      `合并冲突：${from} 与 ${into} 在 seq>${srcPoint} 都有新记录（${srcOwn.length} vs ${tgtOwn.length}）。` +
      '冲突策略未定（C1），请传 onConflict 返回 {resolve:"fast-forward"|"take-source"|"keep-target"}。',
    )
  }

  const rec = store.append({
    cls: 'ev', id: `merge-${from}-${store.lastSeq + 1}`, kind: 'human', src: 'branch',
    detail: `from=${from} into=${into} mode=${decision.resolve} n=${srcOwn.length}/${tgtOwn.length}`,
  }, { validate: true })
  return { mode: decision.resolve, ...ctx, record: rec }
}

export default { MAIN, fork, visible, ownRecords, merge, forkPointOf }
