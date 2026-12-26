// reminders.mjs —— 事件附言（照 Claude Code 的 system-reminder 设计）
//
// 关键区别（用户 2026-11-27 指出）：
//   ❌ 旧设计：按"状态"猜（步数≥6 → 收敛）——通用状态机，容易说没用的
//   ✅ CC 的做法：**每个具体事件配一条提示**，紧跟在事件之后
//
// CC 的 267 条 reminder 全是这种形状（实例：dangerous-removal-blocked）
//   事实：The command was NOT run; do not claim it succeeded.
//   禁止：Do not work around the check by splitting, scripting, or re-issuing.
//   替代：If the text below suggests a safe rewrite, run that instead.
//   兜底：Otherwise finish the rest of the task, tell the user, leave it to them.
//
// 落到我们这里：
//   事件发生在工具执行时 → 附言写成一条 note(role=system)，紧跟在 ret 之后
//   —— 与事件相邻（注意力最高），且落进账本（可审计、可统计"哪类事件最常发生"）

/** 事件类型（与工具执行结果一一对应） */
export const EVENTS = {
  TIMEOUT: 'timeout',
  NOT_FOUND: 'not_found',
  BLOCKED: 'blocked',
  ARTIFACT: 'artifact',
  TRUNCATED: 'truncated',
  EMPTY: 'empty',
  UNKNOWN_TOOL: 'unknown_tool',
}

/**
 * 事件 → 附言。每条都是四段式：事实 / 禁止 / 替代 / 兜底。
 * 返回空串表示不需要附言。
 */
export function annotationFor(event, data = {}) {
  switch (event) {
    case EVENTS.TIMEOUT:
      return [
        `这次调用超时了（${data.tool || '工具'}，${data.timeoutMs || '?'}ms），没有拿到结果——不要当成成功。`,
        '不要原样重试：缩小范围、减少数据量，或调大超时。',
        '换一种取法也失败的话，直接说明"这一步没做成"并给出已知部分。',
      ].join(' ')

    case EVENTS.NOT_FOUND:
      return [
        `目标不存在：${data.what || data.tool}。`,
        '不要猜一个相近的名字重试。',
        '先列目录/搜索确认实际叫什么，再决定下一步。',
      ].join(' ')

    case EVENTS.BLOCKED:
      return [
        `这个操作被拦下了（${data.reason || '策略'}），它没有执行。`,
        '不要绕过检查（换参数、换工具、拆成多步都不行）。',
        '改用被允许的等价做法；没有的话就把这件事交回用户，说明你想做什么、为什么。',
      ].join(' ')

    case EVENTS.ARTIFACT:
      return [
        `结果太大，已外置为工件 ${data.ref}；ret.val 里只有形状和取样，不是全部内容。`,
        '不要依据摘要下结论说"内容被截断了"。',
        `需要具体值就按指针取：read_artifact ptr="${data.ref}#/行号/字段"；需要全量再看分页。`,
      ].join(' ')

    case EVENTS.TRUNCATED:
      return [
        `输出被截断了：共 ${data.total || '?'} 字符，只返回前 ${data.returned || '?'}。`,
        '不要假装看到了全部。',
        '分段读取或缩小范围；给出结论时要说明"只读了一部分"。',
      ].join(' ')

    case EVENTS.EMPTY:
      return [
        '这次调用成功但返回空。',
        '不要把"空"当成"没有"。',
        '先确认查询条件对不对（路径、过滤词、范围），再决定是否换方法。',
      ].join(' ')

    case EVENTS.UNKNOWN_TOOL:
      return [
        `没有这个工具：${data.tool}。`,
        '不要换个相似名字连续试。',
        '看工具清单里真正有的名字，或直接说明做不到。',
      ].join(' ')

    default:
      return ''
  }
}

/** 从一次工具执行的结果推断事件（供 loop 调用） */
export function classifyResult({ tool, status, error, code, result, artifactRef, truncated, bytes }) {
  if (status === 'err') {
    // 优先看错误码（稳定）；没有码才退回正则（脆弱，改文案就失效）
    switch (code) {
      case 'TIMEOUT': return { event: EVENTS.TIMEOUT, data: { tool } }
      case 'UNKNOWN_TOOL': return { event: EVENTS.UNKNOWN_TOOL, data: { tool } }
      case 'BLOCKED': return { event: EVENTS.BLOCKED, data: { tool, reason: String(error || '').slice(0, 80) } }
      case 'ENOENT': return { event: EVENTS.NOT_FOUND, data: { tool, what: String(error || '').slice(0, 60) } }
      default: break
    }
    const msg = String(error || '')
    if (/timeout|超时/i.test(msg)) return { event: EVENTS.TIMEOUT, data: { tool } }
    if (/unknown tool|没有这个工具/i.test(msg)) return { event: EVENTS.UNKNOWN_TOOL, data: { tool } }
    if (/blocked|拦截|工作区限制|危险/i.test(msg)) return { event: EVENTS.BLOCKED, data: { tool, reason: msg.slice(0, 80) } }
    if (/ENOENT|not found|不存在/i.test(msg)) return { event: EVENTS.NOT_FOUND, data: { tool, what: msg.slice(0, 60) } }
    return null
  }
  if (artifactRef) return { event: EVENTS.ARTIFACT, data: { ref: artifactRef } }
  if (truncated) return { event: EVENTS.TRUNCATED, data: { total: bytes, returned: result } }
  if (result === '' || result === null || result === undefined) return { event: EVENTS.EMPTY, data: { tool } }
  return null
}


/** 会话级事件（对应 CC 的 session-reminder 那一类） */
export const SESSION_EVENTS = {
  RESUMED: 'resumed',
  WINDOW_TRUNCATED: 'window_truncated',
  BUDGET_EXHAUSTED: 'budget_exhausted',
  LOOP_WARNING: 'loop_warning',
  LOOP_DETECTED: 'loop_detected',
  MODEL_ERROR: 'model_error',
  ARTIFACT_MISSING: 'artifact_missing',
}

/** 会话级事件 → 附言（同样是四段式：事实 / 禁止 / 替代 / 兜底） */
export function sessionAnnotationFor(event, data = {}) {
  switch (event) {
    case SESSION_EVENTS.RESUMED:
      return [
        `上一轮有 ${data.orphans} 个调用没有结果就中断了（进程被杀或崩溃），它们的状态已被标为 interrupted。`,
        '不要把"没有结果"当成"做失败了"，也不要直接重做——先确认那些操作有没有实际生效。',
        '需要时按 seq 查那几条记录再决定。',
      ].join(' ')
    case SESSION_EVENTS.WINDOW_TRUNCATED:
      return [
        `更早的 ${data.dropped} 条记录不在你当前的视野里（窗口只保留最近部分）。`,
        '不要断言"之前没发生过"——你没看到不等于不存在。',
        `需要时用召回（按实体/关键词）或直接按 seq 取回。`,
      ].join(' ')
    case SESSION_EVENTS.BUDGET_EXHAUSTED:
      return [
        `这一轮是被预算截断的（${data.reason}），不是任务做完了。`,
        '不要说"已完成"。',
        '说明做到哪一步、还差什么，让下一轮接着做。',
      ].join(' ')
    case SESSION_EVENTS.LOOP_WARNING: {
      const tools = Array.isArray(data.tools) ? data.tools.join(' → ') : (data.tools || data.tool || '未知工具')
      const detail = data.reason || (data.cycleLen ? `周期 ${data.cycleLen} 步重复` : '连续重复')
      return [
        `检测到你最近反复执行相同工具序列（${tools}，${detail}），但输出或进展几乎未变。`,
        '禁止继续原样重复或仅微调同一脚本/命令重跑。',
        '请立刻切换到不同的排查路径，或直接基于已拿到的证据向用户汇总结论与阻塞点；如果下一轮仍重复相同模式，系统将自动熔断中止。',
      ].join(' ')
    }
    case SESSION_EVENTS.LOOP_DETECTED:
      return [
        `检测到你重复了同一个调用（${data.tool}），已强制中断。`,
        '继续原样重试不会有不同结果。',
        '换参数、换工具，或直接报告这个调用解决不了问题。',
      ].join(' ')
    case SESSION_EVENTS.MODEL_ERROR:
      return [
        `模型调用失败（${data.error}），这一轮没走完。`,
        '不要假装有结论。',
        '说明中断位置，等重试或换个方式。',
      ].join(' ')
    case SESSION_EVENTS.ARTIFACT_MISSING:
      return [
        `工件 ${data.ref} 的文件不在原位置了（可能已被归档）。`,
        '不要据此认为"结果没了"。',
        `先 elys restore ${data.ref} 还原，再按指针取值。`,
      ].join(' ')
    default:
      return ''
  }
}
export default { EVENTS, SESSION_EVENTS, annotationFor, sessionAnnotationFor, classifyResult }
