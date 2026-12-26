// subagent.mjs —— 子代理（隔离子会话）
//
// 用户指导（2026-11-21）：
//   · 长时间等待的任务，开子代理
//   · 项目中出现"可以交给子代理的单独小项目"时，交给子代理
//
// 设计要点：
//   · **隔离**：子代理有自己的账本文件（sub-*.elys），不污染主线
//   · **可追溯**：父账本记 call + ret，ret 里带子账本路径（POSIX）
//   · **有界**：深度上限（默认 1，子代理不能再开子代理）+ 步数/工具数/超时
//   · **可复算**：子账本是完整 ELYS，独立可重放

import fs from 'node:fs'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { Loop } from './loop.mjs'
import { relativize } from './paths.mjs'

export const SUBAGENT_TOOL = 'spawn_subagent'

/**
 * 跑一个子代理。
 * @param {object} o
 * @param {string} o.task 任务描述
 * @param {object} o.model 模型适配器
 * @param {object} o.tools 工具表（可传子集）
 * @param {string} o.dir 子账本目录
 * @param {object} [o.budget] 预算（tokens/maxSteps/maxToolCalls/approve/fullAccess）
 * @param {number} [o.depth] 当前深度（父为 0）
 * @param {number} [o.maxDepth] 允许的最大深度
 * @param {AbortSignal} [o.signal] 取消信号
 * @returns {Promise<{ok:boolean, id:string, file:string, answer:string, steps:number, toolCalls:number, tokens:number, stopReason:string, error?:string}>}
 */
export async function runSubagent({ task, model, tools, dir, budget = {}, depth = 0, maxDepth = 1, signal } = {}) {
  if (depth > maxDepth) {
    return { ok: false, id: null, file: null, answer: '', steps: 0, toolCalls: 0, tokens: 0, stopReason: 'depth_limit', error: `子代理深度已达上限（${maxDepth}），不允许再开` }
  }
  if (signal?.aborted) {
    return { ok: false, id: null, file: null, answer: '', steps: 0, toolCalls: 0, tokens: 0, stopReason: 'aborted', error: 'aborted' }
  }

  fs.mkdirSync(dir, { recursive: true })
  const id = 'sub' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const file = path.join(dir, id + '.elys')
  const store = ElysStore.create(file)

  const loop = new Loop({
    store,
    model,
    tools,
    artifactDir: path.join(dir, 'artifacts'),
    budget: {
      tokens: budget.tokens ?? 32000,
      maxSteps: budget.maxSteps ?? 12,
      maxToolCalls: budget.maxToolCalls ?? 24,
      recall: budget.recall ?? false,     // 子代理默认不召回（避免噪声）
      consolidateEvery: 0,
      approve: budget.approve,
      fullAccess: budget.fullAccess,
      destructive: budget.destructive,
    },
  })

  let r
  try {
    r = await loop.runTurn(task, { signal })
  } catch (e) {
    store.close()
    return { ok: false, id, file, answer: '', steps: 0, toolCalls: 0, tokens: 0, stopReason: 'error', error: String(e.message || e) }
  }

  const recs = store.readAll()
  const answer = recs.filter((x) => x.cls === 'note' && x.role === 'assistant').map((x) => String(x.val)).join('\n').trim()
  const proj = loop.lastProjection
  store.sync?.()
  store.close()

  return {
    ok: r.stopReason === 'completed',
    id, file,
    answer,
    steps: r.steps, toolCalls: r.toolCalls,
    tokens: proj?.tokens ?? 0,
    stopReason: r.stopReason,
  }
}

/**
 * 把子代理包装成工具，供主循环调用。
 *
 * 注意：注册这个工具后，**子代理的工具表里要把自己去掉**（否则递归）。
 */
export function makeSubagentTool({ model, tools, workspace, budget = {}, maxDepth = 1 }) {
  return {
    effects: 'write',      // 会写子账本
    concurrencySafe: true,  // 但多个子代理之间互不影响，可并发
    description: '把一个独立的小任务交给子代理（它有独立账本，不污染主线）。适合长耗时或可拆分的工作。',
    timeoutMs: budget.timeoutMs ?? 300000,   // 默认 5 分钟
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '交给子代理的完整任务描述（它看不到主线上下文）' },
        maxSteps: { type: 'number', description: '子代理最大步数，默认 12' },
      },
      required: ['task'],
    },
    run: async ({ task, maxSteps }, { signal } = {}) => {
      // 子代理工具表：剔除自己，防递归
      const childTools = Object.fromEntries(Object.entries(tools).filter(([k]) => k !== SUBAGENT_TOOL).map(([k, t]) => [k, readonlyView(t)]))
      const r = await runSubagent({
        task, model, tools: childTools,
        dir: path.join(workspace, '.subagents'),
        budget: { ...budget, maxSteps: maxSteps ?? budget.maxSteps ?? 12 },
        depth: (budget.parentDepth ?? 0) + 1, maxDepth,
        signal,
      })
      if (!r.id) throw new Error(r.error || 'subagent failed to start')
      return {
        ok: r.ok,
        subagent: r.id,
        ledger: relativize(workspace, r.file),
        stopReason: r.stopReason,
        steps: r.steps,
        toolCalls: r.toolCalls,
        answer: r.answer.slice(0, 1500),
      }
    },
  }
}

/**
 * 把父工作区的写工具降级为只读视图：
 * 子代理可以"看"父工作区，但不能改（用户指导 2026-11-30）。
 */
export function readonlyView(tool) {
  const effects = tool.effects || 'readonly'
  if (effects !== 'write' && effects !== 'destructive') return tool
  return {
    ...tool,
    effects: 'readonly',
    description: (tool.description || '') + '（子代理只读）',
    run: async () => {
      const e = new Error('子代理只能读取父工作区，不能写入')
      e.code = 'BLOCKED'
      throw e
    },
  }
}

export default { runSubagent, makeSubagentTool, readonlyView, SUBAGENT_TOOL }
