// export.mjs —— 轨迹导出（给微调用）+ 通用 JSON 导出
//
// 用户指导（2026-11-21）：轨迹导出要用，后期做小模型微调（预训练+后训练）。
//
// 三种格式：
//   jsonl   —— 每条记录一行（无损，供自己再加工）
//   json    —— 全量数组（通用交换格式，便于迁移）
//   ft      —— 微调样本：一个回合一条 {"messages":[...],"tools":[...]}（OpenAI 风格）

/* ---------- 无损导出 ---------- */

export function toJsonl(records) {
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n'
}

export function toJson(records) {
  return JSON.stringify({
    format: 'elys-export/1',
    exportedAt: new Date().toISOString(),
    count: records.length,
    records,
  }, null, 2)
}

/* ---------- 微调样本 ---------- */

/**
 * 把一个回合压成一条训练样本。
 * 结构：{"messages":[{role,content}...],"tools":[...],"meta":{...}}
 *
 * 关键：工具调用与结果都保留，否则学不到"什么时候调工具"。
 */
export function toFinetune(records, { tools = [] } = {}) {
  const turns = []
  let cur = null

  for (const r of records) {
    if (r.cls === 'msg' && r.role === 'user') {
      if (cur) turns.push(cur)
      cur = { id: r.id, messages: [], toolCalls: [], meta: { seq: r.seq } }
      continue
    }
    if (!cur) continue

    if (r.cls === 'note' && r.in === cur.id) {
      cur.messages.push({ role: r.role === 'user' ? 'user' : 'assistant', content: String(r.val || '') })
    } else if (r.cls === 'call' && r.in === cur.id) {
      cur.toolCalls.push({ id: r.id, name: r.tool, args: r.args ?? {} })
    } else if (r.cls === 'ret') {
      const call = cur.toolCalls.find((c) => c.id === r.of)
      if (call) {
        call.result = r.ref ? { ref: r.ref, summary: String(r.val || '') } : String(r.val || '')
        call.status = r.status
      }
    } else if (r.cls === 'ev' && String(r.id || '').startsWith('turn-end-')) {
      cur.meta.stop = String(r.detail || '')
    }
  }
  if (cur) turns.push(cur)

  return turns
    .filter((t) => t.messages.length)
    .map((t) => ({
      messages: t.messages,
      ...(t.toolCalls.length ? { tool_calls: t.toolCalls } : {}),
      ...(tools.length ? { tools } : {}),
      meta: t.meta,
    }))
}

export function toFinetuneJsonl(records, opts = {}) {
  return toFinetune(records, opts).map((s) => JSON.stringify(s)).join('\n') + '\n'
}

/** 统计：给"看看攒了多少可训练数据"用 */
export function finetuneStats(samples) {
  const msgs = samples.reduce((n, s) => n + s.messages.length, 0)
  const calls = samples.reduce((n, s) => n + (s.tool_calls?.length || 0), 0)
  const chars = samples.reduce((n, s) => n + JSON.stringify(s).length, 0)
  return { samples: samples.length, messages: msgs, toolCalls: calls, approxTokens: Math.ceil(chars / 2) }
}

export default { toJsonl, toJson, toFinetune, toFinetuneJsonl, finetuneStats }
