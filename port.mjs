// port.mjs —— 宿主端口（内核只认这个，不认任何外部 harness 的 API）
//
// 目的：让"接 DSH 插件 / CC 特色"这类事，全部发生在端口之外。
//   · 内核（loop/viewport/账本）只依赖 port 的**接口形状**
//   · 具体实现（ELYS 自身 / DSH 兼容层 / 别的）都是可插拔的
//   · 不加载任何扩展时，port 依然存在但**没有任何额外能力**——零耦合
//
// 端口面（camelCase，刻意保持小）：
//   tools      读写工具表                 （可选实现）
//   approval   请求人批                    （可选；没有就 fail-closed）
//   sandbox    执行器工厂                  （可选；没有就不能跑命令）
//   projection 追加上下文块                （可选）
//   events     记录扩展事件                （可选）
//
// 任何扩展都必须先声明 requires，端口供不上就**拒绝加载**，不允许半残运行。

export const SURFACES = ['tools', 'approval', 'sandbox', 'projection', 'events']

/**
 * @param {object} deps
 * @param {Record<string, object>} [deps.tools]
 * @param {(req:object)=>Promise<boolean>|boolean} [deps.approval]
 * @param {(opts:object)=>Function} [deps.sandbox]
 * @param {(block:string)=>void} [deps.projection]
 * @param {(ev:object)=>void} [deps.events]
 */
export function createPort(deps = {}) {
  const port = {
    tools: deps.tools || null,
    approval: deps.approval || null,
    sandbox: deps.sandbox || null,
    projection: deps.projection || null,
    events: deps.events || null,
  }

  /** 端口自述：哪些面可用 */
  port.capabilities = () => SURFACES.filter((s) => typeof port[s] === 'function' || (s === 'tools' && port.tools))

  /** 能力检查：返回 { ok, missing } */
  port.can = (requires = []) => {
    const have = new Set(port.capabilities())
    const missing = requires.filter((r) => !have.has(r))
    return { ok: missing.length === 0, missing }
  }

  /** 冻结：防止扩展篡改端口面 */
  return Object.freeze(port)
}

/** 一个空端口：什么都不提供（用于"完全关闭扩展"） */
export function emptyPort() {
  return createPort({})
}

export default { SURFACES, createPort, emptyPort }
