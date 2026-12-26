// loop-budget.mjs —— 预算检查 + 附言编排（从 loop.mjs 拆出，P1.2）
//
// 职责：步数/工具数/中断的停止判定、预算将尽提醒、事件级与会话级附言、
//       回合开始前的会话检查、回合结束的归因记录。

import { annotationFor, sessionAnnotationFor, SESSION_EVENTS } from './reminders.mjs'
import { projectViewport } from './viewport.mjs'
import { stableStringify } from './adapt.mjs'

/** 该不该停（每步开头问一次）；maxSteps/maxToolCalls <= 0 或非有限数表示不限 */
export function nextStopReason({ steps, toolCalls, budget, signal }) {
  if (signal?.aborted) return 'aborted'
  if (Number.isFinite(budget.maxSteps) && budget.maxSteps > 0 && steps >= budget.maxSteps) return 'max_steps'
  if (Number.isFinite(budget.maxToolCalls) && budget.maxToolCalls > 0 && toolCalls >= budget.maxToolCalls) return 'max_tool_calls'
  return null
}

/** 是否到了"最后一步"（要在模型调用前提醒它收尾）；maxSteps <= 0 或非有限数时返回 false */
export function isLastStep(steps, budget) {
  if (!Number.isFinite(budget.maxSteps) || budget.maxSteps <= 0) return false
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

const TARGET_KEYS = ['path', 'file', 'name', 'cmd', 'command', 'ptr', 'url', 'query', 'dir', 'target', 'pattern']
const BODY_KEYS = new Set(['content', 'text', 'body', 'code', 'script', 'patch', 'val', 'value', 'data'])

function extractTargetKey(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return String(args ?? '')
  const parts = []
  for (const k of TARGET_KEYS) {
    if (args[k] !== undefined) {
      const v = typeof args[k] === 'string' ? args[k].trim().slice(0, 120) : stableStringify(args[k])
      parts.push(`${k}=${v}`)
    }
  }
  if (parts.length) return parts.join('&')
  const rest = {}
  for (const k of Object.keys(args).sort()) {
    if (!BODY_KEYS.has(k)) rest[k] = args[k]
  }
  return Object.keys(rest).length ? stableStringify(rest) : ''
}

function normalizeOutput(val) {
  let s = typeof val === 'string' ? val : stableStringify(val ?? '')
  s = s.replace(/"(ms|bytes|latencyMs|durationMs|duration|elapsed|timestamp|ts)":\s*\d+(?:\.\d+)?/gi, '"$1":0')
  s = s.replace(/\b\d+(?:\.\d+)?\s*ms\b/gi, '0ms')
  s = s.replace(/\s+/g, ' ').trim()
  return s.slice(0, 240)
}

function findTailCycle(arr, maxCycleLen) {
  const limit = Math.min(maxCycleLen, Math.floor(arr.length / 2))
  for (let k = 1; k <= limit; k++) {
    let match = true
    const offA = arr.length - 2 * k
    const offB = arr.length - k
    for (let i = 0; i < k; i++) {
      if (arr[offA + i] !== arr[offB + i]) { match = false; break }
    }
    if (match) return k
  }
  return 0
}

/**
 * 多步周期 + 零进展两阶段检测器：
 * - checkCall: 兼容连续同参调用 dedupeLimit 立即熔断
 * - observeStep: 步级多周期(1..maxCycleLen) / 零进展 / 文本复读两阶段判定（先 warn 后 break）
 */
export function createLoopDetector({ dedupeLimit = 3, maxCycleLen = 6 } = {}) {
  let lastSig = ''
  let sameSigCount = 0

  const maxHistory = Math.max(24, maxCycleLen * 2)
  const exactSigs = []
  const progressSigs = []
  const skeletonSigs = []
  const textNorms = []
  const stepTools = []

  let warned = false
  let warnedStep = -1
  let consecutiveHits = 0
  let stepCount = 0

  function checkCall(name, args) {
    const sig = name + '|' + stableStringify(args || {})
    if (sig === lastSig) {
      sameSigCount++
      if (Number.isFinite(dedupeLimit) && dedupeLimit > 0 && sameSigCount >= dedupeLimit) {
        return { hit: true, count: sameSigCount + 1, sig }
      }
    } else {
      lastSig = sig
      sameSigCount = 0
    }
    return { hit: false, count: sameSigCount + 1, sig }
  }

  function observeStep({ calls = [], results = [], assistantText = '' } = {}) {
    if (!calls.length) return { action: 'ok' }
    stepCount++

    const exactSig = calls.map((c) => `${c.name}|${stableStringify(c.arguments || {})}`).join(' ; ')
    const skeletonSig = calls.map((c) => `${c.name}|${extractTargetKey(c.arguments)}`).join(' ; ')
    const orderedResults = calls.map((c, idx) => results.find((r) => r.of === c.id) ?? results[idx])
    const outcomeSig = orderedResults.map((r) => {
      if (!r) return 'missing'
      return `${r.status || ''}|${r.code || ''}|${normalizeOutput(r.val)}`
    }).join(' ; ')
    const progressSig = `${skeletonSig} => ${outcomeSig}`
    const textNorm = String(assistantText || '').trim().slice(0, 180)
    const tools = calls.map((c) => c.name)

    const pushCap = (arr, v) => { arr.push(v); if (arr.length > maxHistory) arr.shift() }
    pushCap(exactSigs, exactSig)
    pushCap(progressSigs, progressSig)
    pushCap(skeletonSigs, skeletonSig)
    pushCap(textNorms, textNorm)
    pushCap(stepTools, tools)

    let hitKind = null
    let cycleLen = 0
    let deferToDedupe = false

    const exactK = findTailCycle(exactSigs, maxCycleLen)
    if (exactK > 0) {
      hitKind = 'exact_cycle'
      cycleLen = exactK
      // 单调用连续完全同参（k=1, calls.length=1）交给 checkCall 按 dedupeLimit 触发硬熔断，避免提前在第 3 步截断破坏 dedupeLimit=3 语义
      if (exactK === 1 && calls.length === 1 && Number.isFinite(dedupeLimit) && dedupeLimit > 0) {
        deferToDedupe = true
      }
    } else {
      const progK = findTailCycle(progressSigs, maxCycleLen)
      if (progK > 0) {
        hitKind = 'zero_progress'
        cycleLen = progK
      } else if (
        textNorms.length >= 2 &&
        textNorm.length >= 24 &&
        textNorms[textNorms.length - 2] === textNorm &&
        skeletonSigs[skeletonSigs.length - 2] === skeletonSig
      ) {
        hitKind = 'text_repeat'
        cycleLen = 1
      }
    }

    if (!hitKind) {
      consecutiveHits = 0
      warned = false
      warnedStep = -1
      return { action: 'ok' }
    }

    consecutiveHits++
    const flatTools = stepTools.slice(-cycleLen).flat()
    const uniqTools = [...new Set(flatTools)]
    const reason = hitKind === 'zero_progress'
      ? `零进展周期 ${cycleLen} 步重复`
      : hitKind === 'text_repeat'
        ? '复读相同说明并重复同目标操作'
        : `周期 ${cycleLen} 步重复`

    if (!warned) {
      warned = true
      warnedStep = stepCount
      return { action: 'warn', kind: hitKind, cycleLen, tools: uniqTools, reason, step: stepCount }
    }

    if (deferToDedupe) {
      return { action: 'ok' }
    }

    return { action: 'break', kind: hitKind, cycleLen, tools: uniqTools, reason, step: stepCount, warnedStep }
  }

  return {
    checkCall,
    observeStep,
    get lastSig() { return lastSig },
    get state() { return { warned, warnedStep, consecutiveHits, stepCount } },
  }
}

export default { nextStopReason, isLastStep, makeAnnotators, sessionStartChecks, endTurnAnnotations, turnEndRecord, createLoopDetector }
