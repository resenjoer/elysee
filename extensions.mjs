// extensions.mjs —— 扩展加载器（可整体关闭）
//
// 用户问题（2026-11-21）：ctx 契约能做成可关闭的吗？
// 答案：能。这个模块就是那个开关。
//
// 语义：
//   extensions: false / []        → 一个都不加载，端口为空，零耦合
//   extensions: [{name, requires, setup}]
//                                 → 逐个做能力协商；供不上就拒绝（不是半残运行）
//
// 关键保证：
//   · 关闭状态下 **不 import 任何外部适配器代码**（由调用方延迟 import）
//   · 关闭状态下 **不产生任何账本记录**（不污染格式）
//   · 加载失败是显式报告，不是静默降级

import { emptyPort } from './port.mjs'

/**
 * @param {object} o
 * @param {object} o.port 已构建的端口
 * @param {Array<{name:string, requires?:string[], setup:(port:object)=>any, optional?:boolean}>} [o.extensions]
 * @param {boolean} [o.enabled=true] 总开关
 * @returns {Promise<{enabled:boolean, loaded:string[], failed:Array<{name:string,reason:string}>, values:object}>}
 */
export async function loadExtensions({ port, extensions = [], enabled = true } = {}) {
  const result = { enabled, loaded: [], failed: [], values: {} }

  if (!enabled) {
    result.skipped = 'extensions disabled'
    return result
  }

  for (const ext of extensions) {
    const name = ext?.name || '(unnamed)'
    const requires = ext?.requires || []

    if (typeof ext?.setup !== 'function') {
      result.failed.push({ name, reason: 'missing setup()' })
      continue
    }

    const check = port.can(requires)
    if (!check.ok) {
      // 强制扩展缺能力 → 拒绝；optional 扩展跳过但不报错
      if (ext.optional) continue
      result.failed.push({ name, reason: `端口缺少能力：${check.missing.join(', ')}` })
      continue
    }

    try {
      result.values[name] = await ext.setup(port)
      result.loaded.push(name)
    } catch (e) {
      result.failed.push({ name, reason: String(e.message || e) })
    }
  }

  return result
}

/** 关闭扩展时的标准端口（给不想接任何东西的场景） */
export function disabledPort() {
  return emptyPort()
}

export default { loadExtensions, disabledPort }
