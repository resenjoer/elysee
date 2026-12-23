// loop-budget.mjs —— 预算检查 + 附言编排（从 loop.mjs 拆出，P1.2）
//
// 职责：步数/工具数/中断的停止判定、预算将尽提醒、事件级与会话级附言、
//       回合开始前的会话检查、回合结束的归因记录。

import { annotationFor, sessionAnnotationFor, SESSION_EVENTS } from './reminders.mjs'
import { projectViewport } from './viewport.mjs'

/** 该不该停（每步开头问一次） */
export function nextStopReason({ steps, toolCalls, budget, signal }) {
  if (signal?.aborted) return 'aborted'
  if (steps >= budget.maxSteps) return 'max_steps'
  if (toolCalls >= budget.maxToolCalls) return 'max_tool_calls'
  return null
}

/** 是否到了"最后一步"（要在模型调用前提醒它收尾） */
export function isLastStep(steps, budget) {
  return steps === budget.maxSteps - 1
}

/**
 * 附言写手：工具级（事件后紧跟）与会话级（回合开始/结束）。
 * @param {object} o
 * @param {object} o.store
 * @param {boolean} o.remindersOn
 * @param {(rec:object, opt?:object)=>object} o.append
 */
export function makeAnnotators({ store, remindersOn, append }) {
  function event(turnId, info) {
    if (!remindersOn || !info) return null
    const text = annotationFor(info.event, info.data)
    if (!text) return null
    return append({ cls: 'note', in: turnId, role: 'system', val: text }, { validate: true })
  }

  function session(turnId, ev, data) {
    if (!remindersOn || !ev) return null
    const text = sessionAnnotationFor(ev, data)
    if (!text) return null
    return append({ cls: 'note', in: turnId, role: 'system', val: text }, { validate: true })
  }

  return { event, session }
}

/**
 * 回合开始前的会话检查：孤儿调用（崩溃遗留）、窗口被截断。
 * @returns {object[]} 写下的记录
 */
export function sessionStartChecks({ records, turnId, window, budgetTokens, pins, annotateSession }) {
  const written = []
  const retIds = new Set(records.filter((r) => r.cls === 'ret').map((r) => r.of))
  const orphans = records.filter((r) => r.cls === 'call' && !retIds.has(r.id)).length
  if (orphans > 0) {
    const ann = annotateSession(turnId, SESSION_EVENTS.RESUMED, { orphans })
    if (ann) written.push(ann)
  }
  const pre = projectViewport(records, { turnId, window, budgetTokens, pins, blocks: [] })
  if (pre.truncated) {
    const dropped = records.length - pre.windowSize
    const ann = annotateSession(turnId, SESSION_EVENTS.WINDOW_TRUNCATED, { dropped })
    if (ann) written.push(ann)
  }
  return written
}

/** 回合结束时的归因附言（为什么停） */
export function endTurnAnnotations({ annotateSession, turnId, stopReason, lastSig }) {
  const written = []
  const push = (ev, data) => {
    const ann = annotateSession(turnId, ev, data)
    if (ann) written.push(ann)
  }
  if (stopReason === 'max_steps' || stopReason === 'max_tool_calls') {
    push(SESSION_EVENTS.BUDGET_EXHAUSTED, { reason: stopReason })
  } else if (stopReason === 'loop_detected') {
    push(SESSION_EVENTS.LOOP_DETECTED, { tool: lastSig?.split('|')[0] })
  } else if (stopReason === 'model_error') {
    push(SESSION_EVENTS.MODEL_ERROR, { error: 'model_error' })
  }
  return written
}

/** 回合归因记录（供 stats.mjs / 标定用） */
export function turnEndRecord({ turnId, stopReason, steps, toolCalls, usage, modelMs }) {
  return {
    cls: 'ev', id: 'turn-end-' + turnId, kind: 'limit', src: 'loop',
    detail: `stop=${stopReason} steps=${steps} tools=${toolCalls}` +
      ` prompt=${usage.prompt} completion=${usage.completion}` +
      ` cacheHit=${usage.cacheHit} cacheMiss=${usage.cacheMiss}` +
      ` modelMs=${modelMs}`,
  }
}

export default { nextStopReason, isLastStep, makeAnnotators, sessionStartChecks, endTurnAnnotations, turnEndRecord }
