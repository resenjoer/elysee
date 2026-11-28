// adapt.mjs —— 编译器：JSON tool_call ⇄ ELYS 记录（v0.3：参数整体存为 x: 复合）
//
// 分工（规范 §10）：模型侧永远说 JSON；账本侧永远是 ELYS。本文件是唯一的桥。
//
// v0.3 变更（审查 2026-11-21）：
//   废掉"点号平铺 + :n 计数"的参数扁平化方案。它在模糊测试里连中四枪：
//     ① `arg.tags:n` 的 `:n` 与 `name:type=` 语法撞车
//     ② 数字键对象 {"0":"a"} 被误压成数组
//     ③ 键名里的点被误当路径分隔
//     ④ 空对象 {} 在扁平化后凭空消失
//   根因：用点和冒号当"语法字符"来描述用户数据，而用户数据里什么字符都可能有。
//   修法：参数整体存为 `args:x=<规范 JSON>`。往返退化为 JSON.parse/stringify，
//   以上四类问题全部消失。参数级寻址交给外部 JSON Pointer 工具，不进核心。

import { canonicalStringify } from './line.mjs'

/* ---------- 规范 JSON ---------- */

export function canonical(v) {
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map(canonical)
  const out = {}
  for (const k of Object.keys(v).sort()) out[k] = canonical(v[k])
  return out
}

export const stableStringify = (v) => canonicalStringify(canonical(v))

/* ---------- tool_call ⇄ call 记录 ---------- */

/**
 * @param {{name?:string, tool?:string, arguments?:object, args?:object, id?:string}} call
 * @param {{id?:string, in?:string, of?:string}} meta
 */
export function toolCallToRecord(call, meta = {}) {
  const name = call.name ?? call.tool
  if (!name) throw new Error('tool call missing name')
  const args = call.arguments ?? call.args ?? {}

  const rec = {
    cls: 'call',
    id: meta.id ?? call.id ?? name + '-1',
    tool: name,
    args, // 对象 → x: 复合编码（见 line.mjs）
  }
  if (meta.in) rec.in = meta.in
  if (meta.of) rec.of = meta.of
  return rec
}

/** call 记录 → { name, arguments } */
export function recordToToolCall(rec) {
  if (rec.cls !== 'call') throw new Error('not a call record')
  const args = rec.args ?? {}
  return { name: rec.tool, arguments: args }
}

export default { canonical, stableStringify, toolCallToRecord, recordToToolCall }
