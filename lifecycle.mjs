// lifecycle.mjs —— 副循环：账本一致性恢复与记忆巩固调度
//
// 定位：维护账本一致性与长期记忆的后台生命周期管理器，绝不阻塞或污染主循环 ReAct 步进。

import { ElysStore } from './store.mjs'
import { consolidate, maybeConsolidate } from './consolidate.mjs'

/**
 * 扫描账本中未闭合的 call（无对应 ret），补写 interrupted 记录。
 * @param {ElysStore} store
 * @param {{branch?:string|null}} [opts]
 * @returns {{fixed:number, callIds:string[]}}
 */
export function recoverOrphans(store, { branch = null } = {}) {
  if (!store) return { fixed: 0, callIds: [] }
  const recs = store.readAll()
  const rets = new Set(recs.filter((r) => r.cls === 'ret').map((r) => r.of))
  const callIds = []
  for (const c of recs) {
    if (c.cls !== 'call' || rets.has(c.id)) continue
    const br = c.br || (branch && branch !== 'main' ? branch : null)
    store.append(
      { cls: 'ret', of: c.id, status: 'interrupted', val: 'resumed: no result recorded', ...(br ? { br } : {}) },
      { validate: true },
    )
    rets.add(c.id)
    callIds.push(c.id)
  }
  if (callIds.length > 0) store.sync?.()
  return { fixed: callIds.length, callIds }
}

/**
 * 副循环调度器：崩溃孤儿恢复 + 周期性/手动记忆巩固 + 防重入互斥锁。
 */
export class Lifecycle {
  #consolidateEvery
  #autoRecover
  #runBackground
  #onEvent
  #turnsSinceConsolidate = 0
  #turnsObserved = 0
  #consolidating = false
  #lastConsolidation = null
  #lastRecovery = null
  #recoveredFiles = new Set()
  #activeTask = null

  /**
   * @param {{consolidateEvery?:number, autoRecover?:boolean, runBackground?:boolean, onEvent?:Function|null}} [opts]
   */
  constructor({ consolidateEvery = 0, autoRecover = true, runBackground = false, onEvent = null } = {}) {
    this.#consolidateEvery = Number(consolidateEvery) || 0
    this.#autoRecover = autoRecover !== false
    this.#runBackground = runBackground === true
    this.#onEvent = typeof onEvent === 'function' ? onEvent : null
  }

  #emit(ev) {
    if (!this.#onEvent) return
    try { this.#onEvent(ev) } catch { /* 事件回调异常不得影响主/副循环 */ }
  }

  /**
   * 对尚未检查过的账本文件执行一次孤儿恢复；传 { force: true } 可强制复检。
   * @param {ElysStore} store
   * @param {{force?:boolean, branch?:string|null}} [opts]
   */
  ensureRecovered(store, { force = false, branch = null } = {}) {
    if (!store) return { fixed: 0, callIds: [] }
    if (!this.#autoRecover && !force) return { fixed: 0, callIds: [], skipped: true }
    const key = store.file || '__memory__'
    if (!force && this.#recoveredFiles.has(key)) {
      return { fixed: 0, callIds: [], cached: true }
    }
    const res = recoverOrphans(store, { branch })
    this.#recoveredFiles.add(key)
    this.#lastRecovery = { at: new Date().toISOString(), file: store.file, ...res }
    if (res.fixed > 0) {
      this.#emit({ type: 'lifecycle_recovered', file: store.file, ...res })
    }
    return res
  }

  /**
   * 在防重入互斥锁下执行一次巩固任务，隔离所有异常并安全处理 store 生命周期。
   */
  async #runLocked({ store = null, file = null, background = false, task }) {
    let activeStore = store
    let openedLocally = false
    try {
      if (background) await Promise.resolve()
      const targetFile = file || store?.file || null
      if (background) {
        if (!targetFile) throw new Error('runBackground requires store.file or file')
        activeStore = ElysStore.open(targetFile)
        openedLocally = true
      } else if (!activeStore) {
        if (!targetFile) throw new Error('store or file is required')
        activeStore = ElysStore.open(targetFile)
        openedLocally = true
      } else if (targetFile) {
        try {
          activeStore.readAll()
        } catch {
          activeStore = ElysStore.open(targetFile)
          openedLocally = true
        }
      }

      const raw = await task(activeStore)
      if (openedLocally || raw?.ok) {
        try { activeStore.sync?.() } catch {}
      }
      const at = new Date().toISOString()
      const record = raw === null
        ? { at, ok: false, skipped: true, reason: 'interval not reached' }
        : { at, ok: Boolean(raw?.ok), skipped: Boolean(raw?.skipped), ...raw }
      this.#lastConsolidation = record
      this.#emit({ type: 'lifecycle_consolidated', ...record })
      return record
    } catch (err) {
      const at = new Date().toISOString()
      const record = { at, ok: false, skipped: false, error: String(err?.message || err) }
      this.#lastConsolidation = record
      this.#emit({ type: 'lifecycle_consolidated', ...record })
      return record
    } finally {
      if (openedLocally && activeStore) {
        try { activeStore.sync?.() } catch {}
        try { activeStore.close?.() } catch {}
      }
      this.#consolidating = false
    }
  }

  /**
   * 回合结束钩子：递增观察计数，到达周期时触发巩固（受防重入锁保护）。
   * @param {{store?:ElysStore, file?:string, adapter:{complete:Function}, turnId?:string, stopReason?:string}} o
   */
  async onTurnEnd({ store = null, file = null, adapter = null, turnId = null, stopReason = null } = {}) {
    this.#turnsObserved++
    this.#turnsSinceConsolidate++
    if (this.#consolidateEvery <= 0 || this.#turnsSinceConsolidate < this.#consolidateEvery) {
      return { triggered: false, skipped: true, reason: 'interval not reached', turnId, stopReason }
    }
    if (this.#consolidating) {
      return { triggered: false, busy: true, skipped: true, reason: 'consolidating', turnId, stopReason }
    }
    if (!adapter || typeof adapter.complete !== 'function') {
      return { triggered: false, skipped: true, reason: 'no adapter', turnId, stopReason }
    }
    if (!store && !file) {
      return { triggered: false, skipped: true, reason: 'no store', turnId, stopReason }
    }

    this.#consolidating = true
    this.#turnsSinceConsolidate = 0
    const every = this.#consolidateEvery
    const promise = this.#runLocked({
      store,
      file,
      background: this.#runBackground,
      task: (s) => maybeConsolidate({ store: s, adapter, every }),
    })
    this.#activeTask = promise
    if (this.#runBackground) {
      return { triggered: true, background: true, promise, turnId, stopReason }
    }
    return await promise
  }

  /**
   * 手动/定时触发一次完整巩固（共用防重入互斥锁）。
   * @param {{file?:string, store?:ElysStore, adapter:{complete:Function}}} o
   */
  async runConsolidationNow({ file = null, store = null, adapter = null } = {}) {
    if (this.#consolidating) {
      return { ok: false, busy: true, error: '巩固任务正在运行中' }
    }
    if (!adapter || typeof adapter.complete !== 'function') {
      return { ok: false, error: 'adapter 不可用' }
    }
    if (!store && !file) {
      return { ok: false, error: '缺少 store 或 file' }
    }
    this.#consolidating = true
    const promise = this.#runLocked({
      store,
      file,
      background: false,
      task: (s) => consolidate({ store: s, adapter }),
    })
    this.#activeTask = promise
    return await promise
  }

  /** 等待当前正在执行的后台巩固任务结束。 */
  async flush() {
    if (this.#activeTask) await this.#activeTask
  }

  /** 返回生命周期监控快照。 */
  status() {
    return {
      consolidateEvery: this.#consolidateEvery,
      consolidating: this.#consolidating,
      lastRecovery: this.#lastRecovery,
      lastConsolidation: this.#lastConsolidation,
      turnsObserved: this.#turnsObserved,
    }
  }
}

export function createLifecycle(opts) {
  return new Lifecycle(opts)
}

export default Lifecycle
