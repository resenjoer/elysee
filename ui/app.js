// app.js —— Elysee C5 桌面工作台前端逻辑（零第三方依赖，原生 ES Module）
//
// 三条硬约定：
//   1. 账本是唯一真源：所有写入通过 API 追加到账本后重新投影
//   2. 请求失败必显形：所有错误弹出可见提示，绝不静默
//   3. 严格纯 DOM 构建：所有节点仅通过 createElement 与 textContent 组装，杜绝原始 HTML 注入

import { renderMarkdown, copyText } from '/md.js'
import { streamPost } from '/sse.js'

const $ = (id) => document.getElementById(id)
const DESKTOP = window.elyseeDesktop || window.ELYSEE_DESKTOP || null

if (DESKTOP?.isDesktop) {
  document.body.classList.add('is-desktop')
}

function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== undefined && text !== null) n.textContent = String(text)
  return n
}

const STORAGE_KEYS = {
  rail: 'elysee.ui.v2.rail',
  drawer: 'elysee.ui.v2.drawer',
  drawerTab: 'elysee.ui.v2.drawerTab',
}

const THINK_TAGS = [
  { open: '<think>', close: '</think>' },
  { open: '<thinking>', close: '</thinking>' },
  { open: '<thought>', close: '</thought>' },
]

/**
 * 纯字符串无正则回溯状态机：剥离 <think> / <thinking> / <thought> 思考块（兼容未闭合流式）。
 */
function splitThinking(raw) {
  const src = String(raw ?? '')
  if (!src) return { thinking: '', answer: '', inThinking: false }
  const lower = src.toLowerCase()
  const thinkingParts = []
  const answerParts = []
  let pos = 0
  let inThinking = false

  while (pos < src.length) {
    let bestIdx = -1
    let bestTag = null
    for (const tag of THINK_TAGS) {
      const idx = lower.indexOf(tag.open, pos)
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx
        bestTag = tag
      }
    }
    if (bestIdx === -1) {
      answerParts.push(src.slice(pos))
      break
    }
    if (bestIdx > pos) answerParts.push(src.slice(pos, bestIdx))
    const contentStart = bestIdx + bestTag.open.length
    const closeIdx = lower.indexOf(bestTag.close, contentStart)
    if (closeIdx === -1) {
      thinkingParts.push(src.slice(contentStart))
      inThinking = true
      break
    }
    thinkingParts.push(src.slice(contentStart, closeIdx))
    pos = closeIdx + bestTag.close.length
  }

  const thinking = thinkingParts.join('\n\n').trim()
  let answer = answerParts.join('')
  if (thinkingParts.length > 0) {
    while (answer.startsWith('\r') || answer.startsWith('\n')) answer = answer.slice(1)
  }
  return { thinking, answer, inThinking }
}

function attachAutoScroll(box, { threshold = 44, onPinChange = null } = {}) {
  let pinned = true
  let interacting = false
  let programmaticUntil = 0

  const setPinned = (next) => {
    if (pinned === next) return
    pinned = next
    if (onPinChange) onPinChange(pinned)
  }

  const scrollBottom = (smooth) => {
    if (smooth) {
      programmaticUntil = Date.now() + 500
      box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' })
    } else {
      programmaticUntil = 0
      box.scrollTop = box.scrollHeight
    }
  }

  const onScroll = () => {
    const dist = box.scrollHeight - box.scrollTop - box.clientHeight
    if (dist <= threshold) {
      programmaticUntil = 0
      setPinned(true)
    } else if (Date.now() >= programmaticUntil) {
      setPinned(false)
    }
  }

  const onWheel = (e) => {
    if (e.deltaY < 0 && box.scrollHeight > box.clientHeight + 2) {
      programmaticUntil = 0
      setPinned(false)
    }
  }

  const endInteract = () => {
    interacting = false
  }

  const onTouchStart = () => {
    if (box.scrollHeight <= box.clientHeight + 2) return
    programmaticUntil = 0
    interacting = true
  }

  const onPointerDown = (e) => {
    if (box.scrollHeight <= box.clientHeight + 2) return
    const rect = box.getBoundingClientRect()
    if (e.clientX >= rect.left + box.clientWidth - 2) {
      programmaticUntil = 0
      setPinned(false)
      interacting = true
      window.addEventListener('pointerup', endInteract, { once: true, passive: true })
      window.addEventListener('pointercancel', endInteract, { once: true, passive: true })
    }
  }

  box.addEventListener('scroll', onScroll, { passive: true })
  box.addEventListener('wheel', onWheel, { passive: true })
  box.addEventListener('touchstart', onTouchStart, { passive: true })
  box.addEventListener('touchend', endInteract, { passive: true })
  box.addEventListener('touchcancel', endInteract, { passive: true })
  box.addEventListener('pointerdown', onPointerDown, { passive: true })

  return {
    follow(smooth = false) {
      if (!pinned || interacting) return
      scrollBottom(smooth)
    },
    pinAndScroll(smooth = false) {
      interacting = false
      setPinned(true)
      scrollBottom(smooth)
    },
    isPinned() {
      return pinned
    },
    destroy() {
      box.removeEventListener('scroll', onScroll)
      box.removeEventListener('wheel', onWheel)
      box.removeEventListener('touchstart', onTouchStart)
      box.removeEventListener('touchend', endInteract)
      box.removeEventListener('touchcancel', endInteract)
      box.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', endInteract)
      window.removeEventListener('pointercancel', endInteract)
    },
  }
}

function createThinkingStrip(initialText = '', labelText = '已思考') {
  const wrap = el('details', 'thinking-strip')
  wrap.open = false
  const sum = document.createElement('summary')
  const dot = el('span', 'thinking-dot')
  const label = el('span', 'thinking-label', labelText)
  sum.append(dot, label)
  const body = el('div', 'thinking-body', initialText)
  wrap.append(sum, body)
  return { wrap, sum, label, body }
}

function createLiveThinkingController() {
  const { wrap, sum, label, body } = createThinkingStrip('', '')
  wrap.classList.add('hidden')
  wrap.open = false

  const jumpBtn = el('button', 'thinking-jump hidden', '↓ 最新')
  jumpBtn.type = 'button'
  jumpBtn.title = '跳到最新思考内容'
  sum.append(jumpBtn)

  let startedAt = 0
  let elapsedText = ''
  let timer = null
  let finished = false
  let streamingActive = false
  let lastBodyText = ''

  const syncJumpBtn = () => {
    const canScroll = body.scrollHeight > body.clientHeight + 2
    const show = wrap.open && streamingActive && !finished && !bodyScroller.isPinned() && canScroll
    jumpBtn.classList.toggle('hidden', !show)
  }

  const bodyScroller = attachAutoScroll(body, {
    threshold: 32,
    onPinChange: () => syncJumpBtn(),
  })

  jumpBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (!wrap.open) wrap.open = true
    bodyScroller.pinAndScroll(true)
    syncJumpBtn()
  })

  wrap.addEventListener('toggle', () => {
    if (wrap.open) {
      bodyScroller.pinAndScroll(false)
    }
    syncJumpBtn()
  })

  const stopTimer = () => {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  const finish = () => {
    stopTimer()
    if (!finished && startedAt) {
      elapsedText = ((Date.now() - startedAt) / 1000).toFixed(1)
    }
    finished = true
    streamingActive = false
    wrap.classList.remove('is-active')
    syncJumpBtn()
    if (lastBodyText) {
      label.textContent = elapsedText ? `已思考 · ${elapsedText}s` : '已思考'
    } else {
      wrap.classList.add('hidden')
    }
  }

  const update = ({ thinkingText = '', isActive = false, hasAnswer = false } = {}) => {
    if (!thinkingText && !isActive) return
    wrap.classList.remove('hidden')
    if (thinkingText !== lastBodyText) {
      lastBodyText = thinkingText
      body.textContent = thinkingText
    }
    streamingActive = Boolean(isActive && !hasAnswer)
    if (wrap.open && bodyScroller.isPinned()) {
      bodyScroller.follow(false)
    }
    if (streamingActive) {
      if (!startedAt) startedAt = Date.now()
      finished = false
      wrap.classList.add('is-active')
      label.textContent = `思考中… ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
      if (!timer) {
        timer = setInterval(() => {
          if (!startedAt || finished) return
          label.textContent = `思考中… ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
        }, 200)
      }
      syncJumpBtn()
    } else if (thinkingText) {
      finish()
    } else {
      syncJumpBtn()
    }
  }

  const getSnapshot = () => ({ text: lastBodyText, label: label.textContent || '已思考' })

  return { wrap, update, finish, getSnapshot }
}

const WHY_LABEL = { E: '实体 E', R: '关系 R', T: '近时 T', X: '文本 X' }
const WHY_CLASS = { E: 'accent', R: 'sem', T: 'ok', X: 'warn' }
const LEVEL_META = [
  { val: 0, short: '0 仅记录' },
  { val: 1, short: '1 可参考' },
  { val: 2, short: '2 必遵循' },
]

const SANDBOX_LABEL = {
  none: '已关闭 (none)',
  workspace: '工作区 (workspace)',
  docker: 'Docker 容器',
  bwrap: 'Linux bwrap',
  seatbelt: 'macOS Seatbelt',
}

const PROVIDER_PRESETS = [
  { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
  { name: 'DeepSeek R1', baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner' },
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
  { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4' },
  { name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b' },
]

const state = {
  meta: {
    version: '',
    file: '',
    exists: true,
    workspace: '',
    currentLedger: '',
    currentBranch: 'main',
    pendingConsolidation: 0,
    model: '',
    baseUrl: '',
    hasKey: false,
    approvalMode: 'ask_exec',
    sandboxBackend: 'workspace',
    sandboxProbe: { none: true, workspace: true },
    consolidateEvery: 0,
    lifecycle: null,
    running: false,
  },
  desktopVersion: '',
  lastTurnMetrics: null,
  config: null,
  recentWorkspaces: [],
  summary: {},
  ledgers: [],
  branches: { current: 'main', mainCount: 0, branches: [] },
  rules: [],
  profile: [],
  semantic: { pending: 0, semantics: [], entities: [], relations: [] },
  git: { isGit: false, branch: '', files: [], activeFile: null, activeDiff: '' },
  turns: [],
  activeTurnId: null,
  view: 'chat',
  booted: false,
  drawerTab: 'diff',
  filter: '',
  streaming: false,
  abortCtrl: null,
  sideChat: { open: false, branch: null, streaming: false, abortCtrl: null },
  activeApproval: null,
  reasoningCache: new Map(),
  expandedThinking: new Set(),
  expandedTools: new Set(),
  ledgerViewMode: 'raw',
  rawLedger: {
    q: '',
    startLine: null,
    tail: true,
    limit: 250,
    wrap: false,
    lastData: null,
  },
}

/* ==================== 网络与提示 ==================== */

function toast(message, kind = 'ok', ms = 3200) {
  const stack = $('toasts')
  const item = el('div', `toast ${kind}`, message)
  stack.append(item)
  setTimeout(() => item.remove(), ms)
}

async function apiGet(path) {
  const r = await fetch(path, { cache: 'no-store' })
  const text = await r.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* 非 JSON */ }
  if (!r.ok) throw new Error(data?.error || `${path} → HTTP ${r.status}`)
  return data
}

async function apiPost(path, body = {}) {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await r.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* 非 JSON */ }
  if (!r.ok) throw new Error(data?.error || `${path} → HTTP ${r.status}`)
  return data
}

function readyStatusText() {
  return state.meta.hasKey ? '就绪' : '未配置 API Key（点右上角模型设置）'
}

function setStatus(msg, isErr = false) {
  const node = $('cstatus')
  node.textContent = msg
  node.classList.toggle('err', isErr)
}

function shortStop(stopStr) {
  if (!stopStr) return ''
  const m = String(stopStr).match(/stop=([^\s]+)/)
  return m ? m[1] : String(stopStr).slice(0, 24)
}

function baseName(p) {
  if (!p) return 'workspace'
  const clean = String(p).replace(/[\\/]+$/, '')
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || clean
}

function formatBytes(n) {
  if (typeof n !== 'number' || Number.isNaN(n)) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

/* ==================== 模态框与审批弹窗 ==================== */

function openModal({ title, sub = '', actions = [], wide = false, buildBody }) {
  $('modal-card').classList.toggle('wide', wide)
  $('modal-title').textContent = title
  $('modal-sub').textContent = sub
  const actBox = $('modal-actions')
  actBox.textContent = ''
  for (const a of actions) actBox.append(a)
  const body = $('modal-body')
  body.textContent = ''
  if (buildBody) buildBody(body)
  $('modal-backdrop').classList.remove('hidden')
}

function closeModal() {
  $('modal-backdrop').classList.add('hidden')
}

function showApprovalDialog(req) {
  state.activeApproval = req
  $('approval-title').textContent = `工具 ${req.tool} 请求执行`
  $('approval-sub').textContent = `callId: ${req.callId || '—'} · 审批编号: ${req.id}`
  const meta = $('approval-meta')
  meta.textContent = ''
  meta.append(el('span', 'badge cyan', `工作区: ${baseName(state.meta.workspace)}`))
  meta.append(el('span', 'badge accent', `沙箱: ${state.meta.sandboxBackend}`))
  meta.append(el('span', 'badge warn', req.tool === 'exec' ? 'Shell 命令执行' : '工作区文件写入'))

  const argsPre = $('approval-args')
  if (req.tool === 'exec' && req.args?.cmd) {
    argsPre.textContent = `$ ${req.args.cmd}${req.args.cwd ? `\n(cwd: ${req.args.cwd})` : ''}`
  } else {
    argsPre.textContent = JSON.stringify(req.args || {}, null, 2)
  }
  $('approval-backdrop').classList.remove('hidden')
}

function hideApprovalDialog() {
  state.activeApproval = null
  $('approval-backdrop').classList.add('hidden')
}

async function resolveApproval(approved) {
  const req = state.activeApproval
  if (!req) return
  hideApprovalDialog()
  try {
    await apiPost('/api/approval', { id: req.id, approved })
    toast(approved ? `已放行 ${req.tool}` : `已拒绝 ${req.tool}`, approved ? 'ok' : 'warn', 2200)
  } catch (e) {
    toast('提交审批结果失败：' + e.message, 'err')
  }
}

/* ==================== 布局抽屉与视图切换 ==================== */

const VALID_TABS = ['files', 'diff', 'rules', 'profile', 'memory', 'branches', 'ledger']

function applyPanelStates() {
  const ws = $('workspace')
  const savedRail = localStorage.getItem(STORAGE_KEYS.rail)
  const savedDrawer = localStorage.getItem(STORAGE_KEYS.drawer)
  const savedTab = localStorage.getItem(STORAGE_KEYS.drawerTab)

  const railClosed = savedRail !== null ? savedRail !== '1' : true
  const drawerClosed = savedDrawer !== null ? savedDrawer !== '1' : true

  ws.classList.toggle('rail-closed', railClosed)
  ws.classList.toggle('drawer-closed', drawerClosed)
  $('btn-rail')?.classList.toggle('active', !railClosed)
  $('btn-drawer')?.classList.toggle('active', !drawerClosed)

  const targetTab = (savedTab && VALID_TABS.includes(savedTab)) ? savedTab : 'diff'
  switchDrawerTab(targetTab, false)
}

function toggleRail() {
  const ws = $('workspace')
  const closed = ws.classList.toggle('rail-closed')
  $('btn-rail').classList.toggle('active', !closed)
  localStorage.setItem(STORAGE_KEYS.rail, closed ? '0' : '1')
}

function toggleDrawer(forceOpen) {
  const ws = $('workspace')
  const closed = forceOpen === true ? false : ws.classList.toggle('drawer-closed')
  if (forceOpen === true) ws.classList.remove('drawer-closed')
  $('btn-drawer').classList.toggle('active', !closed)
  localStorage.setItem(STORAGE_KEYS.drawer, closed ? '0' : '1')
  if (!closed) refreshActiveDrawerData()
}

function switchView(view) {
  state.view = view
  $('stage')?.classList.toggle('is-home', view === 'home')
  for (const btn of document.querySelectorAll('.view-tabs .tab')) {
    const active = btn.dataset.view === view
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', String(active))
  }
  for (const sec of document.querySelectorAll('.stage-view')) {
    sec.classList.toggle('active', sec.id === `view-${view}`)
  }
  if (view === 'audit') renderAuditPane()
  if (view === 'home') renderHomeView()
  updateStageMeta()
}

function switchDrawerTab(tab, persist = true) {
  state.drawerTab = tab
  for (const btn of document.querySelectorAll('.drawer-tabs .dtab')) {
    btn.classList.toggle('active', btn.dataset.tab === tab)
  }
  for (const p of document.querySelectorAll('.drawer-panel')) {
    p.classList.toggle('active', p.id === `panel-${tab}`)
  }
  if (persist) localStorage.setItem(STORAGE_KEYS.drawerTab, tab)
  if (!$('workspace').classList.contains('drawer-closed')) {
    refreshActiveDrawerData()
  }
}

function updateStageMeta() {
  const m = $('stage-meta')
  if (!m) return
  if (state.view === 'home') {
    m.textContent = ''
  } else if (state.view === 'chat') {
    m.textContent = `${state.meta.currentLedger || '—'} · ${state.meta.currentBranch} · ${state.turns.length} 轮`
  } else if (state.view === 'audit') {
    const t = state.turns.find((x) => x.id === state.activeTurnId)
    m.textContent = t ? `审计 ${t.id} (#${t.seq})` : '未选中回合'
  } else {
    m.textContent = `四线召回 · 分支 ${state.meta.currentBranch}`
  }
}

/* ==================== 数据同步 ==================== */

async function refreshAll({ keepScroll = false } = {}) {
  const [st, ledg, br, turnsRes, wsRes] = await Promise.all([
    apiGet('/api/state'),
    apiGet('/api/ledgers'),
    apiGet('/api/branches'),
    apiGet('/api/turns?limit=120'),
    apiGet('/api/workspace'),
  ])

  state.summary = st.summary || {}
  state.rules = st.rules || []
  state.profile = st.profile || []
  state.recentWorkspaces = wsRes.recentWorkspaces || []
  state.meta = {
    version: st.meta?.version || st.version || '',
    file: st.file || '',
    exists: st.exists !== false,
    workspace: st.workspace || wsRes.workspace || '',
    currentLedger: st.currentLedger || ledg.current || '',
    currentBranch: st.currentBranch || br.current || 'main',
    pendingConsolidation: st.pendingConsolidation ?? 0,
    model: st.model || 'deepseek-chat',
    baseUrl: st.baseUrl || '',
    hasKey: Boolean(st.hasKey),
    approvalMode: st.approvalMode || 'ask_exec',
    sandboxBackend: st.sandboxBackend || 'workspace',
    sandboxProbe: st.sandboxProbe || { none: true, workspace: true },
    consolidateEvery: Number(st.consolidateEvery ?? 0),
    lifecycle: st.lifecycle || null,
    running: Boolean(st.running),
  }
  state.ledgers = ledg.ledgers || []
  state.branches = {
    current: br.current || 'main',
    mainCount: br.mainCount ?? 0,
    branches: br.branches || [],
  }
  state.turns = turnsRes.turns || []
  if (state.activeTurnId && !state.turns.some((t) => t.id === state.activeTurnId)) {
    state.activeTurnId = null
  }
  if (!state.activeTurnId && state.turns.length) {
    state.activeTurnId = state.turns[0].id
  }

  // 首次打开空账本时自动展示凯尔特圣印主页；已有历史回合则落入对话流
  if (!state.booted) {
    state.booted = true
    if (!state.turns.length) switchView('home')
  }

  renderTopbar()
  renderRailSummary()
  renderHomeView()
  renderTurnList()
  renderChatFeed({ keepScroll })
  if (state.view === 'audit') renderAuditPane()
  renderRulesPanel()
  renderProfilePanel()
  renderBranchesPanel()
  renderLifecycleStrip()
  renderStatusBar()
  updateStageMeta()

  refreshGitBadge()
  if (!$('workspace').classList.contains('drawer-closed')) {
    await refreshActiveDrawerData()
  }
}

async function refreshGitBadge() {
  try {
    const g = await apiGet('/api/git/status')
    state.git.isGit = Boolean(g.isGit)
    state.git.branch = g.branch || ''
    state.git.files = g.files || []
    $('c-diff').textContent = String(state.git.files.length)
    if (state.drawerTab === 'diff') renderDiffPanel()
  } catch {
    $('c-diff').textContent = '0'
  }
}

async function refreshActiveDrawerData() {
  try {
    if (state.drawerTab === 'files') {
      await loadFileTree()
    } else if (state.drawerTab === 'diff') {
      await refreshGitBadge()
      renderDiffPanel()
    } else if (state.drawerTab === 'memory') {
      state.semantic = await apiGet('/api/semantic')
      renderMemoryPanel()
    } else if (state.drawerTab === 'ledger') {
      await loadLedgerPanel()
    }
  } catch (e) {
    toast('刷新检视面板失败：' + e.message, 'err')
  }
}

/* ==================== 顶栏、圣印主页与底栏渲染 ==================== */

function renderTopbar() {
  $('workspace-name').textContent = baseName(state.meta.workspace)
  $('btn-workspace').title = `工作区：${state.meta.workspace || '—'}\n点击切换项目目录 (Ctrl+O)`

  // 沙箱快捷胶囊
  const sb = state.meta.sandboxBackend || 'workspace'
  const sbPill = $('sandbox-pill')
  sbPill.className = 'sandbox-pill' + (sb === 'none' ? ' off' : (sb !== 'workspace' ? ' hard' : ''))
  $('sandbox-label').textContent = sb === 'none' ? '沙箱: 关' : `沙箱: ${sb}`
  sbPill.title = `当前沙箱后端：${SANDBOX_LABEL[sb] || sb}\n点击快速切换或打开安全设置`

  const lsel = $('ledger-select')
  lsel.textContent = ''
  for (const item of state.ledgers) {
    const opt = el('option', null, item.name)
    opt.value = item.name
    if (item.name === state.meta.currentLedger) opt.selected = true
    lsel.append(opt)
  }

  const bsel = $('branch-select')
  bsel.textContent = ''
  const mainOpt = el('option', null, 'main')
  mainOpt.value = 'main'
  if (state.meta.currentBranch === 'main') mainOpt.selected = true
  bsel.append(mainOpt)
  for (const b of state.branches.branches) {
    const opt = el('option', null, `${b.name} (@${b.fromSeq})`)
    opt.value = b.name
    if (b.name === state.meta.currentBranch) opt.selected = true
    bsel.append(opt)
  }

  $('model-name').textContent = state.meta.model || '—'
  const dot = $('key-dot')
  const busy = state.streaming || state.sideChat.streaming
  dot.className = 'status-dot ' + (busy ? 'running' : state.meta.hasKey ? 'ok' : 'warn')
  $('model-pill').title = [
    `模型：${state.meta.model || '—'}`,
    `地址：${state.meta.baseUrl || '—'}`,
    `沙箱：${SANDBOX_LABEL[sb] || sb}`,
    `审批策略：${state.meta.approvalMode}`,
    `自动巩固周期：${state.meta.consolidateEvery > 0 ? `每 ${state.meta.consolidateEvery} 轮` : '手动'}`,
    `凭据：${state.meta.hasKey ? '已就绪' : '未配置（点击打开设置）'}`,
  ].join('\n')

  $('c-rules').textContent = String(state.rules.length)
  $('c-profile').textContent = String(state.profile.length)
  $('c-memory').textContent = String(state.summary.semantic ?? 0)
  $('c-branches').textContent = String(state.branches.branches.length + 1)
}

function setTextSafe(id, value) {
  const node = $(id)
  if (node) node.textContent = value
}

function renderHomeView() {
  const s = state.summary || {}
  const sb = state.meta.sandboxBackend || 'workspace'
  setTextSafe('home-workspace-name', baseName(state.meta.workspace))
  setTextSafe('home-ledger-name', state.meta.currentLedger || 'main.elys')
  setTextSafe('home-turns-count', `${s.turns ?? 0} 轮`)
  const sbBadge = $('home-sandbox-badge')
  if (sbBadge) {
    sbBadge.textContent = sb === 'none' ? '沙箱: 关' : `沙箱: ${sb}`
  }
  $('home-key-guide')?.classList.toggle('hidden', Boolean(state.meta.hasKey))
}

function renderLifecycleStrip() {
  const box = $('lifecycle-strip')
  const lc = state.meta.lifecycle
  if (!lc) {
    box.textContent = '副循环：在线待命'
    return
  }
  const parts = [
    `自动巩固: ${lc.consolidateEvery > 0 ? `每 ${lc.consolidateEvery} 轮` : '手动'}`,
    lc.consolidating ? '状态: 巩固运行中' : '状态: 待命',
    lc.lastRecovery ? `上次巡检修复: ${lc.lastRecovery.fixed ?? 0} 条` : '巡检: 0 孤儿',
  ]
  box.textContent = '副循环 · ' + parts.join(' · ')
}

function renderRailSummary() {
  const s = state.summary
  $('m-seq').textContent = String(s.lastSeq ?? 0)
  $('m-turns').textContent = String(s.turns ?? 0)
  $('m-calls').textContent = String(s.calls ?? 0)
  $('m-sem').textContent = String(s.semantic ?? 0)
}

function formatTurnMetrics(m) {
  if (!m) return { text: '', detail: '' }
  const parts = []
  if (typeof m.elapsedMs === 'number' && Number.isFinite(m.elapsedMs)) {
    parts.push(`${(m.elapsedMs / 1000).toFixed(1)}s`)
  }
  const hasHit = typeof m.cacheHit === 'number' && Number.isFinite(m.cacheHit)
  const hasMiss = typeof m.cacheMiss === 'number' && Number.isFinite(m.cacheMiss)
  const hasPrompt = typeof m.promptTokens === 'number' && Number.isFinite(m.promptTokens)
  if (hasHit && hasMiss && (m.cacheHit + m.cacheMiss) > 0) {
    const pct = Math.round((m.cacheHit / (m.cacheHit + m.cacheMiss)) * 100)
    parts.push(`命中 ${pct}%`)
  } else if (hasHit && hasPrompt && m.promptTokens > 0) {
    const pct = Math.round((m.cacheHit / m.promptTokens) * 100)
    parts.push(`命中 ${pct}%`)
  } else if (hasHit && m.cacheHit > 0) {
    parts.push(`命中 ${m.cacheHit} tok`)
  }
  if (!parts.length && typeof m.tokens === 'number' && m.tokens > 0) {
    parts.push(`${m.tokens} tok`)
  }
  const detailParts = []
  if (typeof m.elapsedMs === 'number') detailParts.push(`耗时 ${m.elapsedMs} ms`)
  if (hasPrompt) detailParts.push(`输入 ${m.promptTokens} tok`)
  if (typeof m.completionTokens === 'number') detailParts.push(`输出 ${m.completionTokens} tok`)
  if (hasHit) detailParts.push(`缓存命中 ${m.cacheHit}`)
  if (hasMiss) detailParts.push(`未命中 ${m.cacheMiss}`)
  return { text: parts.join(' · '), detail: detailParts.join(' · ') }
}

function renderStatusBar() {
  const s = state.summary || {}
  const rawVer = state.desktopVersion || state.meta.version || '1.0.0'
  const verStr = 'Elysee v' + String(rawVer).replace(/^v/i, '')
  setTextSafe('sb-version', verStr)

  const sb = state.meta.sandboxBackend || 'workspace'
  const sbText = sb === 'none' ? '沙箱: 关' : `沙箱: ${sb}`
  const ledgerEl = $('sb-ledger')
  if (ledgerEl) {
    ledgerEl.textContent = `${state.meta.currentLedger || 'main.elys'} · ${sbText} · ${baseName(state.meta.workspace)}`
    ledgerEl.title = [
      `账本：${state.meta.file || '—'}`,
      `工作区：${state.meta.workspace || '—'}`,
      `记录 ${s.records ?? 0} · 工件 ${s.artifacts ?? 0} · 实体 ${s.entities ?? 0} · 待巩固 ${state.meta.pendingConsolidation ?? 0}`,
    ].join('\n')
  }

  const metricsEl = $('sb-metrics')
  const metricsSep = $('sb-metrics-sep')
  if (metricsEl && metricsSep) {
    const formatted = formatTurnMetrics(state.lastTurnMetrics)
    metricsEl.textContent = formatted.text
    metricsEl.title = formatted.detail || ''
    metricsEl.classList.toggle('hidden', !formatted.text)
    metricsSep.classList.toggle('hidden', !formatted.text)
  }
}

/* ==================== 工作区切换与设置弹窗（含沙箱开关与副循环） ==================== */

async function pickWorkspace() {
  if (DESKTOP?.pickFolder) {
    const picked = await DESKTOP.pickFolder(state.meta.workspace)
    if (!picked) return
    try {
      await apiPost('/api/workspace', { path: picked })
      toast(`工作区已切换至 ${baseName(picked)}`)
      await refreshAll({ keepScroll: true })
    } catch (e) {
      toast('切换工作区失败：' + e.message, 'err')
    }
    return
  }

  openModal({
    title: '切换工作区目录',
    sub: `当前：${state.meta.workspace || '—'}`,
    buildBody: (body) => {
      const form = el('form', 'modal-form')
      const field = el('div', 'modal-field')
      field.append(el('label', null, '目标目录绝对路径'))
      const inp = el('input')
      inp.type = 'text'
      inp.value = state.meta.workspace || ''
      inp.required = true
      field.append(inp)
      form.append(field)

      if (state.recentWorkspaces.length) {
        const recField = el('div', 'modal-field')
        recField.append(el('label', null, '最近使用'))
        const chips = el('div', 'preset-row')
        for (const wp of state.recentWorkspaces) {
          const btn = el('button', 'ghost-btn', baseName(wp))
          btn.type = 'button'
          btn.title = wp
          btn.addEventListener('click', () => { inp.value = wp })
          chips.append(btn)
        }
        recField.append(chips)
        form.append(recField)
      }

      const foot = el('div', 'modal-foot')
      const cancel = el('button', 'ghost-btn', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', closeModal)
      const save = el('button', 'primary-btn', '切换工作区')
      save.type = 'submit'
      foot.append(cancel, save)
      form.append(foot)

      form.addEventListener('submit', async (e) => {
        e.preventDefault()
        const target = inp.value.trim()
        if (!target) return
        save.disabled = true
        try {
          await apiPost('/api/workspace', { path: target })
          closeModal()
          toast(`工作区已切换至 ${baseName(target)}`)
          await refreshAll({ keepScroll: true })
        } catch (err) {
          toast('切换失败：' + err.message, 'err')
        } finally {
          save.disabled = false
        }
      })

      body.append(form)
      setTimeout(() => inp.focus(), 20)
    },
  })
}

async function openSettingsModal() {
  let cfg
  try {
    cfg = await apiGet('/api/config')
    state.config = cfg
  } catch (e) {
    toast('读取配置失败：' + e.message, 'err')
    return
  }

  const probe = cfg.sandboxProbe || state.meta.sandboxProbe || { none: true, workspace: true }

  openModal({
    title: '模型、沙箱与副循环设置',
    sub: cfg.persisted ? '保存至本机独立配置文件，凭据绝不写入账本' : '当前为临时会话配置模式',
    buildBody: (body) => {
      const form = el('form', 'modal-form')

      // 快捷预设
      const presetWrap = el('div', 'modal-field')
      presetWrap.append(el('label', null, '快捷接口预设'))
      const presetRow = el('div', 'preset-row')
      presetWrap.append(presetRow)
      form.append(presetWrap)

      // Base URL + Model
      const row1 = el('div', 'modal-row-2')
      const fUrl = el('div', 'modal-field')
      fUrl.append(el('label', null, 'OpenAI 兼容 Base URL'))
      const inpUrl = el('input')
      inpUrl.type = 'text'
      inpUrl.value = cfg.baseUrl || ''
      inpUrl.placeholder = 'https://api.deepseek.com'
      fUrl.append(inpUrl)

      const fModel = el('div', 'modal-field')
      fModel.append(el('label', null, '模型名称'))
      const inpModel = el('input')
      inpModel.type = 'text'
      inpModel.value = cfg.model || ''
      inpModel.placeholder = 'deepseek-chat'
      fModel.append(inpModel)
      row1.append(fUrl, fModel)
      form.append(row1)

      const modelChips = el('div', 'preset-row')
      form.append(modelChips)

      // API Key
      const fKey = el('div', 'modal-field')
      fKey.append(el('label', null, `API Key（当前：${cfg.hasKey ? `${cfg.keyMask} · 来源 ${cfg.keySource}` : '未配置'}）`))
      const keyRow = el('div', 'input-with-btn')
      const inpKey = el('input')
      inpKey.type = 'password'
      inpKey.autocomplete = 'off'
      inpKey.placeholder = cfg.hasKey ? '留空保持当前密钥不变，输入新值即覆盖' : '粘贴 sk-... 密钥'
      const toggleKeyBtn = el('button', 'ghost-btn', '显示')
      toggleKeyBtn.type = 'button'
      toggleKeyBtn.setAttribute('aria-pressed', 'false')
      toggleKeyBtn.addEventListener('click', () => {
        const show = inpKey.type === 'password'
        inpKey.type = show ? 'text' : 'password'
        toggleKeyBtn.textContent = show ? '隐藏' : '显示'
        toggleKeyBtn.classList.toggle('active', show)
        toggleKeyBtn.setAttribute('aria-pressed', String(show))
      })
      keyRow.append(inpKey, toggleKeyBtn)
      fKey.append(keyRow)
      const clearRow = el('label', 'check-wrap')
      const chkClear = el('input')
      chkClear.type = 'checkbox'
      clearRow.append(chkClear, el('span', null, '清除已保存的本机 API Key'))
      fKey.append(clearRow)
      form.append(fKey)

      // 沙箱开关 + 审批策略
      const row2 = el('div', 'modal-row-2')
      const fSandbox = el('div', 'modal-field')
      fSandbox.append(el('label', null, '沙箱开关（可插拔后端，fail-closed）'))
      const selSandbox = el('select')
      const sandboxOpts = [
        ['workspace', 'workspace — 工作区软沙箱（默认，锁定当前目录）', true],
        ['none', 'none — 关闭沙箱（放开本机读写与命令边界）', true],
        ['docker', `docker — 断网容器隔离（${probe.docker ? '本机已就绪' : '未检测到 Docker'}）`, Boolean(probe.docker)],
      ]
      if (probe.bwrap) sandboxOpts.push(['bwrap', 'bwrap — Linux bubblewrap 隔离（可用）', true])
      if (probe.seatbelt) sandboxOpts.push(['seatbelt', 'seatbelt — macOS sandbox-exec（可用）', true])
      for (const [val, label, avail] of sandboxOpts) {
        const o = el('option', null, label)
        o.value = val
        if (!avail) o.disabled = true
        if ((cfg.sandboxBackend || 'workspace') === val) o.selected = true
        selSandbox.append(o)
      }
      fSandbox.append(selSandbox)

      const fAppr = el('div', 'modal-field')
      fAppr.append(el('label', null, '工具执行审批策略'))
      const selAppr = el('select')
      for (const opt of [
        ['ask_exec', 'ask_exec — 命令与写文件均弹窗审批（推荐）'],
        ['ask_destructive', 'ask_destructive — 仅写文件与高危命令审批'],
        ['auto', 'auto — 自动放行（保留危险命令硬拦截）'],
      ]) {
        const o = el('option', null, opt[1])
        o.value = opt[0]
        if (cfg.approvalMode === opt[0]) o.selected = true
        selAppr.append(o)
      }
      fAppr.append(selAppr)
      row2.append(fSandbox, fAppr)
      form.append(row2)

      // 副循环自动巩固周期
      const fConso = el('div', 'modal-field')
      fConso.append(el('label', null, '副循环自动巩固周期（每 N 轮后台异步巩固，0 = 仅手动）'))
      const inpConso = el('input')
      inpConso.type = 'number'
      inpConso.min = '0'
      inpConso.max = '200'
      inpConso.value = String(cfg.consolidateEvery ?? 0)
      fConso.append(inpConso)
      form.append(fConso)

      // 单回合预算上限
      const rowBudget = el('div', 'modal-row-2')
      const fMaxSteps = el('div', 'modal-field')
      fMaxSteps.append(el('label', null, '单回合最大步数（0 = 不限）'))
      const inpMaxSteps = el('input')
      inpMaxSteps.type = 'number'
      inpMaxSteps.min = '0'
      inpMaxSteps.max = '999'
      inpMaxSteps.value = String(cfg.maxSteps ?? 0)
      fMaxSteps.append(inpMaxSteps)

      const fMaxTools = el('div', 'modal-field')
      fMaxTools.append(el('label', null, '单回合最大工具调用数（0 = 不限）'))
      const inpMaxTools = el('input')
      inpMaxTools.type = 'number'
      inpMaxTools.min = '0'
      inpMaxTools.max = '999'
      inpMaxTools.value = String(cfg.maxToolCalls ?? 0)
      fMaxTools.append(inpMaxTools)
      rowBudget.append(fMaxSteps, fMaxTools)
      form.append(rowBudget)

      const prefsApi = window.ELYSEE_DESKTOP?.getPrefs ? window.ELYSEE_DESKTOP : (DESKTOP?.getPrefs ? DESKTOP : null)
      if (prefsApi) {
        const fDesktop = el('div', 'modal-field')
        fDesktop.append(el('label', null, '桌面端窗口行为'))
        const trayRow = el('label', 'check-wrap')
        const chkTray = el('input')
        chkTray.type = 'checkbox'
        chkTray.disabled = true
        trayRow.append(chkTray, el('span', null, '关闭窗口时最小化到系统托盘'))
        fDesktop.append(trayRow)
        form.append(fDesktop)

        prefsApi.getPrefs()
          .then((prefs) => {
            chkTray.checked = Boolean(prefs?.closeToTray)
            chkTray.disabled = false
          })
          .catch(() => {
            chkTray.disabled = false
          })

        chkTray.addEventListener('change', async () => {
          const next = Boolean(chkTray.checked)
          chkTray.disabled = true
          try {
            const updated = await prefsApi.setPrefs({ closeToTray: next })
            chkTray.checked = Boolean(updated?.closeToTray ?? next)
            toast(chkTray.checked ? '已开启：关闭窗口时最小化到系统托盘' : '已关闭：关闭窗口时直接退出', 'ok', 2200)
          } catch (err) {
            chkTray.checked = !next
            toast('更新托盘偏好失败：' + err.message, 'err')
          } finally {
            chkTray.disabled = false
          }
        })
      }

      const testNote = el('div', 'modal-hint', '')
      form.append(testNote)

      const presetEntries = []
      const syncPresetActive = () => {
        const curUrl = inpUrl.value.trim().replace(/\/+$/, '')
        const curModel = inpModel.value.trim()
        for (const item of presetEntries) {
          item.btn.classList.toggle('active', curUrl === item.preset.baseUrl && curModel === item.preset.model)
        }
        for (const chip of modelChips.querySelectorAll('.badge.clickable')) {
          chip.classList.toggle('active', chip.textContent === curModel)
        }
      }

      for (const p of PROVIDER_PRESETS) {
        const btn = el('button', 'ghost-btn', p.name)
        btn.type = 'button'
        btn.addEventListener('click', () => {
          inpUrl.value = p.baseUrl
          inpModel.value = p.model
          syncPresetActive()
        })
        presetEntries.push({ preset: p, btn })
        presetRow.append(btn)
      }
      inpUrl.addEventListener('input', syncPresetActive)
      inpModel.addEventListener('input', syncPresetActive)
      syncPresetActive()

      const foot = el('div', 'modal-foot')
      const testBtn = el('button', 'ghost-btn', '测试连接并拉取模型')
      testBtn.type = 'button'
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true
        testNote.className = 'modal-hint'
        testNote.textContent = '正在请求 /models 测试连通性…'
        modelChips.textContent = ''
        const t0 = performance.now()
        try {
          const payload = { baseUrl: inpUrl.value.trim(), model: inpModel.value.trim() }
          if (inpKey.value.trim()) payload.apiKey = inpKey.value.trim()
          const r = await apiPost('/api/config/test', payload)
          const elapsed = Math.round(performance.now() - t0)
          const list = (r.models || []).slice(0, 14)
          testNote.className = 'modal-hint ok'
          testNote.textContent = `连接成功 (${elapsed} ms)，拉取到 ${r.models?.length ?? 0} 个可用模型 · 测试通过，点击保存后生效` + (list.length ? '（可在上方模型列表中点击快选）' : '')
          for (const m of list) {
            const chip = el('button', 'badge accent clickable', m)
            chip.type = 'button'
            chip.addEventListener('click', () => {
              inpModel.value = m
              syncPresetActive()
            })
            modelChips.append(chip)
          }
          syncPresetActive()
        } catch (err) {
          const elapsed = Math.round(performance.now() - t0)
          testNote.className = 'modal-hint err'
          testNote.textContent = `测试失败 (${elapsed} ms)：${err.message}`
        } finally {
          testBtn.disabled = false
        }
      })

      const cancel = el('button', 'ghost-btn', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', closeModal)
      const save = el('button', 'primary-btn', '保存配置')
      save.type = 'submit'
      foot.append(testBtn, cancel, save)
      form.append(foot)

      let saving = false
      const doSave = async () => {
        if (saving) return
        saving = true
        save.disabled = true
        const payload = {
          baseUrl: inpUrl.value.trim(),
          model: inpModel.value.trim(),
          approvalMode: selAppr.value,
          sandboxBackend: selSandbox.value,
          consolidateEvery: Math.max(0, Math.floor(Number(inpConso.value || 0))),
          maxSteps: Math.max(0, Math.floor(Number(inpMaxSteps.value || 0))),
          maxToolCalls: Math.max(0, Math.floor(Number(inpMaxTools.value || 0))),
        }
        if (chkClear.checked) payload.clearApiKey = true
        else if (inpKey.value.trim()) payload.apiKey = inpKey.value.trim()
        try {
          await apiPost('/api/config', payload)
          closeModal()
          toast(`设置已保存（沙箱：${payload.sandboxBackend}）`)
          await refreshAll({ keepScroll: true })
          setStatus(readyStatusText())
        } catch (err) {
          toast('保存设置失败：' + err.message, 'err')
        } finally {
          saving = false
          save.disabled = false
        }
      }
      save.addEventListener('click', (e) => {
        e.preventDefault()
        doSave()
      })
      form.addEventListener('submit', (e) => {
        e.preventDefault()
        doSave()
      })

      body.append(form)
    },
  })
}

/* ==================== 工作区文件树与预览 ==================== */

async function loadFileTree() {
  const box = $('file-tree')
  $('files-root').textContent = state.meta.workspace || '—'
  $('files-root').title = state.meta.workspace || ''
  box.textContent = ''
  box.append(el('div', 'empty-note', '载入工作区文件…'))
  try {
    const res = await apiGet('/api/fs/tree?depth=2')
    box.textContent = ''
    const entries = res.items || res.entries || []
    if (!entries.length) {
      box.append(el('div', 'empty-note', '当前工作区为空目录。'))
      return
    }
    box.append(buildTreeNodes(entries))
  } catch (e) {
    box.textContent = ''
    box.append(el('div', 'empty-note', '读取目录失败：' + e.message))
  }
}

function buildTreeNodes(entries) {
  const frag = document.createDocumentFragment()
  for (const item of entries) {
    if (item.type === 'dir') {
      const wrap = el('div', 'tree-branch')
      const row = el('div', 'tree-row is-dir')
      row.tabIndex = 0
      const icon = el('span', 'tree-icon', '▸')
      row.append(icon, el('span', 'tree-name', item.name))
      wrap.append(row)

      const childBox = el('div', 'tree-children hidden')
      let loaded = Array.isArray(item.children)
      if (loaded && item.children.length) childBox.append(buildTreeNodes(item.children))
      wrap.append(childBox)

      const toggleDir = async () => {
        const opening = childBox.classList.toggle('hidden') === false
        icon.textContent = opening ? '▾' : '▸'
        if (opening && !loaded) {
          childBox.textContent = ''
          childBox.append(el('div', 'empty-note', '展开中…'))
          try {
            const sub = await apiGet(`/api/fs/tree?dir=${encodeURIComponent(item.rel)}&depth=2`)
            childBox.textContent = ''
            const subItems = sub.items || sub.entries || []
            if (subItems.length) childBox.append(buildTreeNodes(subItems))
            else childBox.append(el('div', 'empty-note', '(空)'))
            loaded = true
          } catch (err) {
            childBox.textContent = ''
            childBox.append(el('div', 'empty-note', err.message))
          }
        }
      }
      row.addEventListener('click', toggleDir)
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleDir() }
      })
      frag.append(wrap)
    } else {
      const row = el('div', 'tree-row')
      row.tabIndex = 0
      row.append(el('span', 'tree-icon', '·'))
      row.append(el('span', 'tree-name', item.name))
      if (typeof item.bytes === 'number') row.append(el('span', 'tree-size', formatBytes(item.bytes)))
      row.addEventListener('click', () => openFilePreviewModal(item.rel))
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openFilePreviewModal(item.rel) }
      })
      frag.append(row)
    }
  }
  return frag
}

async function openFilePreviewModal(relPath) {
  openModal({
    title: relPath,
    sub: '载入中…',
    wide: true,
    buildBody: (body) => body.append(el('div', 'empty-note', '正在读取文件…')),
  })
  try {
    const f = await apiGet(`/api/fs/file?path=${encodeURIComponent(relPath)}`)
    const citeBtn = el('button', 'primary-btn sm', '引用到提问')
    citeBtn.type = 'button'
    citeBtn.addEventListener('click', () => {
      const say = $('say')
      const prefix = say.value && !/\s$/.test(say.value) ? ' ' : ''
      say.value += `${prefix}\`${f.rel}\` `
      closeModal()
      say.focus()
      toast(`已引用 ${f.rel}`, 'ok', 1600)
    })
    const actions = [citeBtn]
    if (!f.binary) actions.unshift(makeCopyBtn(f.content || ''))

    openModal({
      title: f.rel,
      sub: `${formatBytes(f.bytes)}${f.binary ? ' · 二进制文件' : f.truncated ? ' · 已截断前 64KB' : ''}`,
      wide: true,
      actions,
      buildBody: (body) => {
        if (f.binary) body.append(el('div', 'empty-note', '检测到二进制文件，暂不以文本展开预览。'))
        else body.append(el('pre', 'modal-pre', f.content || '(空文件)'))
      },
    })
  } catch (e) {
    openModal({
      title: relPath,
      sub: '读取失败',
      buildBody: (body) => body.append(el('div', 'empty-note', e.message)),
    })
  }
}

/* ==================== Git Diff 检视 ==================== */

function renderDiffLines(container, diffText) {
  container.textContent = ''
  if (!diffText) {
    container.append(el('div', 'empty-note', '无文本差异内容。'))
    return
  }
  const frag = document.createDocumentFragment()
  for (const line of String(diffText).split('\n')) {
    let cls = 'diff-line'
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) cls += ' meta'
    else if (line.startsWith('@@')) cls += ' hunk'
    else if (line.startsWith('+')) cls += ' add'
    else if (line.startsWith('-')) cls += ' del'
    frag.append(el('div', cls, line || ' '))
  }
  container.append(frag)
}

function renderDiffPanel() {
  const list = $('diff-files')
  const viewer = $('diff-viewer')
  list.textContent = ''

  if (!state.git.isGit) {
    $('git-meta').textContent = '当前工作区不是 Git 仓库'
    viewer.classList.add('hidden')
    list.append(el('div', 'empty-note', '切换到一个 Git 项目文件夹即可实时检视文件改动与行级 Diff。'))
    return
  }

  const files = state.git.files || []
  $('git-meta').textContent = `分支 ${state.git.branch || 'HEAD'} · ${files.length} 个变更文件`

  if (!files.length) {
    viewer.classList.add('hidden')
    list.append(el('div', 'empty-note', '工作区干净，暂无未提交改动。'))
    return
  }

  for (const f of files) {
    const row = el('div', 'diff-file-row' + (state.git.activeFile === f.path ? ' active' : ''))
    row.tabIndex = 0
    const stText = f.untracked ? '?' : (f.status || 'M').trim()
    const stCls = stText === '?' || stText.includes('A') ? 'ok' : stText.includes('D') ? 'err' : 'warn'
    row.append(el('span', `badge ${stCls}`, stText))
    row.append(el('span', 'diff-file-path', f.path))
    if (f.added) row.append(el('span', 'diff-stat-add', `+${f.added}`))
    if (f.removed) row.append(el('span', 'diff-stat-del', `-${f.removed}`))
    row.addEventListener('click', () => loadFileDiff(f.path))
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); loadFileDiff(f.path) }
    })
    list.append(row)
  }
}

async function loadFileDiff(filePath) {
  state.git.activeFile = filePath
  renderDiffPanel()
  const viewer = $('diff-viewer')
  const linesBox = $('diff-lines')
  viewer.classList.remove('hidden')
  $('diff-file-title').textContent = filePath
  linesBox.textContent = ''
  linesBox.append(el('div', 'empty-note', '加载 Diff…'))
  try {
    const res = await apiGet(`/api/git/diff?file=${encodeURIComponent(filePath)}`)
    state.git.activeDiff = res.diff || ''
    renderDiffLines(linesBox, state.git.activeDiff)
  } catch (e) {
    linesBox.textContent = ''
    linesBox.append(el('div', 'empty-note', '读取 Diff 失败：' + e.message))
  }
}

/* ==================== 左侧回合时间线 ==================== */

function renderTurnList() {
  const box = $('turns')
  box.textContent = ''
  const kw = state.filter.trim().toLowerCase()
  const list = kw
    ? state.turns.filter((t) => [t.id, '#' + t.seq, t.user, t.assistant, ...t.calls.map((c) => c.tool)].join(' ').toLowerCase().includes(kw))
    : state.turns

  if (!list.length) {
    box.append(el('div', 'empty-note', kw ? '没有匹配的回合' : '当前分支还没有回合'))
    return
  }

  for (const t of list) {
    const row = el('div', 'turn-item' + (t.id === state.activeTurnId ? ' active' : ''))
    row.tabIndex = 0
    row.dataset.id = t.id

    const head = el('div', 'turn-item-head')
    head.append(el('span', 'turn-id', t.id))
    head.append(el('span', null, `#${t.seq}`))
    if (t.branch && t.branch !== 'main') head.append(el('span', 'badge warn', t.branch))
    row.append(head)

    row.append(el('div', 'turn-item-text', t.user || t.assistant || '(空回合)'))

    const meta = el('div', 'turn-item-meta')
    if (t.calls.length) meta.append(el('span', 'badge', `${t.calls.length} 调用`))
    const errCount = t.calls.filter((c) => c.status === 'err').length
    if (errCount) meta.append(el('span', 'badge err', `${errCount} 错`))
    const st = shortStop(t.stop)
    if (st) {
      const cls = st === 'completed' ? 'ok' : (st === 'aborted' || st === 'model_error' ? 'err' : 'warn')
      meta.append(el('span', `badge ${cls}`, st))
    }
    row.append(meta)

    row.addEventListener('click', () => selectTurn(t.id, { scrollChat: true }))
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectTurn(t.id, { scrollChat: true }) }
    })
    box.append(row)
  }
}

function selectTurn(id, { scrollChat = false, openAudit = false } = {}) {
  state.activeTurnId = id
  for (const n of document.querySelectorAll('.turn-item')) {
    n.classList.toggle('active', n.dataset.id === id)
  }
  if (openAudit) { switchView('audit'); return }
  if (state.view === 'home') switchView('chat')
  if (state.view === 'audit') {
    renderAuditPane()
  } else if (state.view === 'chat' && scrollChat) {
    const card = document.querySelector(`.chat-turn[data-turn-id="${CSS.escape(id)}"]`)
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'start' })
      card.classList.remove('flash')
      void card.offsetWidth
      card.classList.add('flash')
    }
  }
  updateStageMeta()
}

/* ==================== 工具调用卡片 ==================== */

function buildCallCard(c) {
  const card = el('div', 'call-card')
  const head = el('div', 'call-head')
  head.append(el('span', 'call-tool', c.tool))

  const stCls = c.status === 'ok' ? 'ok' : (c.status === 'err' ? 'err' : (c.status === 'pending' ? 'accent' : 'warn'))
  head.append(el('span', `badge ${stCls}`, c.status || 'pending'))
  if (c.seq) head.append(el('span', 'badge', `#${c.seq}`))
  if (c.ref) {
    const refBtn = el('button', 'badge accent clickable', `→ ${c.ref}`)
    refBtn.type = 'button'
    refBtn.title = '打开外置工件全文'
    refBtn.addEventListener('click', (e) => { e.stopPropagation(); openArtifactModal(c.ref) })
    head.append(refBtn)
  }
  card.append(head)

  const argsObj = c.args || {}
  if (Object.keys(argsObj).length) card.append(el('div', 'call-args', JSON.stringify(argsObj, null, 2)))
  if (c.result) card.append(el('div', 'call-result', c.result))
  return card
}

/* ==================== 视图 1：对话流 ==================== */

function isNearBottom(box, threshold = 90) {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= threshold
}

let feedScroller = null
function getFeedScroller() {
  const feed = $('chat-feed')
  if (!feedScroller && feed) {
    feedScroller = attachAutoScroll(feed, { threshold: 64 })
  }
  return feedScroller
}

function scrollChatToBottom(smooth = false) {
  const scroller = getFeedScroller()
  if (scroller) scroller.pinAndScroll(smooth)
}

function editTurnPrompt(userText) {
  const say = $('say')
  if (!say) return
  if (state.view !== 'chat') switchView('chat')
  say.value = String(userText || '')
  say.style.height = 'auto'
  say.style.height = Math.min(say.scrollHeight, 180) + 'px'
  say.focus()
  const len = say.value.length
  try { say.setSelectionRange(len, len) } catch { /* ignore */ }
}

async function retryTurnPrompt(userText) {
  if (state.streaming || state.sideChat.streaming) {
    toast('当前有生成任务进行中，请先停止', 'warn', 2400)
    return
  }
  const say = $('say')
  if (!say) return
  say.value = String(userText || '')
  say.style.height = 'auto'
  say.style.height = Math.min(say.scrollHeight, 180) + 'px'
  await sendTurn()
}

function flashCopiedButton(btn, origLabel = '复制') {
  btn.textContent = '已复制'
  const prevTimer = Number(btn.dataset.copyTimer || 0)
  if (prevTimer) clearTimeout(prevTimer)
  const tid = setTimeout(() => {
    btn.textContent = origLabel
    delete btn.dataset.copyTimer
  }, 1400)
  btn.dataset.copyTimer = String(tid)
}

function captureFeedFoldState() {
  const feed = $('chat-feed')
  if (!feed) return
  for (const card of feed.querySelectorAll('.chat-turn[data-turn-seq]')) {
    const seqKey = card.dataset.turnSeq
    if (!seqKey) continue
    const toolStrip = card.querySelector('.tool-strip')
    if (toolStrip) {
      if (toolStrip.open) state.expandedTools.add(seqKey)
      else state.expandedTools.delete(seqKey)
    }
    const thinkStrip = card.querySelector('.thinking-strip')
    if (thinkStrip) {
      if (thinkStrip.open) state.expandedThinking.add(seqKey)
      else state.expandedThinking.delete(seqKey)
    }
  }
}

function buildChatTurnNode(t) {
  const seqKey = String(t.seq ?? t.id)
  const card = el('article', 'chat-turn highlighted')
  card.dataset.turnId = t.id
  card.dataset.turnSeq = seqKey

  const bar = el('div', 'chat-turn-bar')
  bar.append(el('span', 'turn-meta-txt', `${t.id} · #${t.seq}`))
  if (t.branch && t.branch !== 'main') bar.append(el('span', 'badge warn', t.branch))
  const st = shortStop(t.stop)
  if (st && st !== 'completed') {
    const cls = (st === 'aborted' || st === 'model_error') ? 'err' : 'warn'
    bar.append(el('span', `badge ${cls}`, st))
  }
  bar.append(el('span', 'grow'))

  const actions = el('div', 'chat-turn-actions')
  const auditBtn = el('button', 'text-btn', '审计')
  auditBtn.type = 'button'
  auditBtn.addEventListener('click', () => selectTurn(t.id, { openAudit: true }))

  const forkBtn = el('button', 'text-btn', '分叉')
  forkBtn.type = 'button'
  forkBtn.addEventListener('click', () => openForkModal(t.lastSeq || t.seq))

  actions.append(auditBtn, forkBtn)

  if (t.user) {
    const retryBtn = el('button', 'text-btn', '重试')
    retryBtn.type = 'button'
    retryBtn.title = '重新发送本轮用户消息'
    retryBtn.addEventListener('click', () => retryTurnPrompt(t.user))

    const editBtn = el('button', 'text-btn', '编辑')
    editBtn.type = 'button'
    editBtn.title = '回填至输入框编辑后重发'
    editBtn.addEventListener('click', () => editTurnPrompt(t.user))

    actions.append(retryBtn, editBtn)
  }

  const parsedAssistant = t.assistant ? splitThinking(t.assistant) : { thinking: '', answer: '' }

  const copyBtn = el('button', 'text-btn', '复制')
  copyBtn.type = 'button'
  copyBtn.addEventListener('click', async () => {
    const ok = await copyText(parsedAssistant.answer || t.assistant || t.user || '')
    if (ok) flashCopiedButton(copyBtn, '复制')
    toast(ok ? '已复制到剪贴板' : '复制失败', ok ? 'ok' : 'err', 1800)
  })
  actions.append(copyBtn)
  bar.append(actions)
  card.append(bar)

  if (t.user) {
    const userWrap = el('div', 'msg-user-wrap')
    userWrap.append(el('div', 'msg-user', t.user))
    const userCopyBtn = el('button', 'text-btn msg-user-copy', '复制')
    userCopyBtn.type = 'button'
    userCopyBtn.title = '复制用户消息'
    userCopyBtn.addEventListener('click', async () => {
      const ok = await copyText(t.user)
      if (ok) flashCopiedButton(userCopyBtn, '复制')
      toast(ok ? '已复制用户消息' : '复制失败', ok ? 'ok' : 'err', 1800)
    })
    userWrap.append(userCopyBtn)
    card.append(userWrap)
  }

  if (t.calls && t.calls.length) {
    const det = el('details', 'tool-strip')
    det.open = state.expandedTools.has(seqKey)
    det.addEventListener('toggle', () => {
      if (det.open) state.expandedTools.add(seqKey)
      else state.expandedTools.delete(seqKey)
    })
    const sum = el('summary')
    const errN = t.calls.filter((c) => c.status === 'err').length
    const names = [...new Set(t.calls.map((c) => c.tool))].join(', ')
    sum.append(el('span', null, `执行工具 · ${names} (${t.calls.length})`))
    if (errN) sum.append(el('span', 'badge err', `${errN} 失败`))
    det.append(sum)
    const body = el('div', 'tool-strip-body')
    for (const c of t.calls) body.append(buildCallCard(c))
    det.append(body)
    card.append(det)
  }

  const cachedReason = state.reasoningCache.get(t.id)
  const mergedThinking = [cachedReason?.text || '', parsedAssistant.thinking || '']
    .filter(Boolean)
    .filter((v, i, a) => a.indexOf(v) === i)
    .join('\n\n')
  if (mergedThinking) {
    const { wrap } = createThinkingStrip(mergedThinking, cachedReason?.label || '已思考')
    wrap.open = state.expandedThinking.has(seqKey)
    wrap.addEventListener('toggle', () => {
      if (wrap.open) state.expandedThinking.add(seqKey)
      else state.expandedThinking.delete(seqKey)
    })
    card.append(wrap)
  }

  if (parsedAssistant.answer) {
    const ans = el('div', 'msg-assistant')
    ans.append(renderMarkdown(parsedAssistant.answer))
    card.append(ans)
  }

  if (t.events && t.events.length) {
    const evBox = el('div', 'turn-events')
    for (const ev of t.events) {
      evBox.append(el('div', 'event-line', `[${ev.kind}] ${ev.src || ''} ${ev.detail || ''}`.trim()))
    }
    card.append(evBox)
  }
  return card
}

function renderChatFeed({ keepScroll = false } = {}) {
  const feed = $('chat-feed')
  captureFeedFoldState()
  const scroller = getFeedScroller()
  const prevTop = feed.scrollTop
  const wasAtBottom = isNearBottom(feed, 64)
  feed.textContent = ''

  if (!state.turns.length) {
    const wrap = el('div', 'sanctuary')
    wrap.id = 'chat-empty'
    wrap.style.marginTop = '10vh'
    const img = el('img', 'triquetra-emblem')
    img.src = '/elysee-crest.png'
    img.alt = 'Elysee 凯尔特三角'
    img.width = 82
    img.height = 82
    const sig = el('img', 'home-signature')
    sig.src = '/elysee-wordmark.png'
    sig.alt = 'Elysee'
    sig.height = 42
    const sub = el('p', 'home-status-line', '当前分支尚未有对话回合，在下方输入即可开启首轮记录。')
    sub.style.marginBottom = '14px'
    const backBtn = el('button', 'ghost-btn', '进入主页')
    backBtn.type = 'button'
    backBtn.addEventListener('click', () => switchView('home'))
    wrap.append(img, sig, sub, backBtn)
    feed.append(wrap)
    return
  }

  const ordered = [...state.turns].reverse()
  const frag = document.createDocumentFragment()
  for (const t of ordered) frag.append(buildChatTurnNode(t))
  feed.append(frag)

  if (keepScroll && !wasAtBottom) feed.scrollTop = prevTop
  else if (scroller) scroller.pinAndScroll(false)
}

/* ==================== 视图 2：回合审计 ==================== */

function renderAuditPane() {
  const pane = $('audit-pane')
  pane.textContent = ''
  const t = state.turns.find((x) => x.id === state.activeTurnId)
  if (!t) {
    pane.append(el('div', 'empty-note', '在左侧选择一个回合，查看完整工具入参、工件指针与事件轨迹。'))
    return
  }

  const wrap = el('div', 'audit-inner')
  const head = el('div', 'audit-head-row')
  head.append(el('span', 'badge accent', `回合 ${t.id}`))
  head.append(el('span', 'badge', `seq ${t.seq} → ${t.lastSeq || t.seq}`))
  head.append(el('span', 'badge warn', `分支 ${t.branch || 'main'}`))
  if (t.stop) head.append(el('span', 'badge', t.stop))
  head.append(el('span', 'grow'))

  const forkBtn = el('button', 'ghost-btn', '从此轮分叉')
  forkBtn.type = 'button'
  forkBtn.addEventListener('click', () => openForkModal(t.lastSeq || t.seq))
  head.append(forkBtn)
  wrap.append(head)

  if (t.user) {
    const b = el('div', 'audit-block')
    b.append(el('h2', null, '用户输入'))
    b.append(el('div', 'msg-user', t.user))
    wrap.append(b)
  }

  if (t.calls && t.calls.length) {
    const b = el('div', 'audit-block')
    b.append(el('h2', null, `工具调用链路 (${t.calls.length})`))
    const list = el('div', 'tool-strip-body')
    for (const c of t.calls) list.append(buildCallCard(c))
    b.append(list)
    wrap.append(b)
  }

  if (t.assistant) {
    const b = el('div', 'audit-block')
    b.append(el('h2', null, '助手回复'))
    const parsed = splitThinking(t.assistant)
    if (parsed.thinking) {
      const { wrap: thinkWrap } = createThinkingStrip(parsed.thinking, '已思考')
      b.append(thinkWrap)
    }
    if (parsed.answer) {
      const ans = el('div', 'msg-assistant')
      ans.append(renderMarkdown(parsed.answer))
      b.append(ans)
    }
    wrap.append(b)
  }

  if (t.events && t.events.length) {
    const b = el('div', 'audit-block')
    b.append(el('h2', null, `系统与归因事件 (${t.events.length})`))
    for (const ev of t.events) {
      b.append(el('div', 'event-line', `[${ev.kind}] ${ev.src || ''} ${ev.detail || ''}`.trim()))
    }
    wrap.append(b)
  }
  pane.append(wrap)
}

/* ==================== 视图 3：四线记忆召回 ==================== */

async function runRecall(queryStr) {
  const q = String(queryStr ?? $('recall-q').value).trim()
  $('recall-q').value = q
  $('q').value = q
  switchView('recall')

  const box = $('recall-results')
  box.textContent = ''
  if (!q) {
    box.append(el('div', 'empty-note', '请输入要检索的关键词或问题。'))
    return
  }

  box.append(el('div', 'empty-note', '检索中…'))
  const budget = Number($('recall-budget').value || 400)

  try {
    const res = await apiGet(`/api/recall?q=${encodeURIComponent(q)}&budget=${budget}`)
    box.textContent = ''
    const items = res.items || []
    if (!items.length) {
      box.append(el('div', 'empty-note', `未命中「${q}」（可能该记忆尚未巩固，或关键词不在当前分支内）`))
      return
    }

    const userHits = items.filter((it) => it.layer === 'user' || it.role === 'user')
    const aiHits = items.filter((it) => !(it.layer === 'user' || it.role === 'user'))

    const renderGroup = (title, list, isAi) => {
      if (!list.length) return
      box.append(el('div', 'recall-group-title', `${title} (${list.length})`))
      for (const it of list) {
        const card = el('div', 'recall-card' + (isAi ? ' ai-layer' : ''))
        const head = el('div', 'recall-card-head')
        head.append(el('span', 'badge', it.id))
        head.append(el('span', `badge ${WHY_CLASS[it.why] || ''}`, WHY_LABEL[it.why] || it.why))
        if (typeof it.score === 'number') head.append(el('span', 'badge', `score ${it.score.toFixed(2)}`))
        head.append(el('span', 'badge', `#${it.seq}`))
        head.append(el('span', 'grow'))

        const expBtn = el('button', 'text-btn', '展开依据')
        expBtn.type = 'button'
        let expandedNode = null
        expBtn.addEventListener('click', async () => {
          if (expandedNode) {
            expandedNode.remove()
            expandedNode = null
            expBtn.textContent = '展开依据'
            return
          }
          expBtn.disabled = true
          expBtn.textContent = '载入中…'
          try {
            const exp = await apiGet(`/api/expand?seq=${it.seq}`)
            expandedNode = el('div', 'recall-expanded', exp.text || '(无内容)')
            card.append(expandedNode)
            expBtn.textContent = '收起依据'
          } catch (err) {
            toast('展开失败：' + err.message, 'err')
            expBtn.textContent = '展开依据'
          } finally {
            expBtn.disabled = false
          }
        })
        head.append(expBtn)
        card.append(head)
        card.append(el('div', 'recall-preview', it.preview || ''))
        if (it.path) card.append(el('div', 'recall-path', it.path))
        box.append(card)
      }
    }

    renderGroup('用户原话层', userHits, false)
    renderGroup('AI 摘要 / 语义结论层', aiHits, true)
  } catch (e) {
    box.textContent = ''
    box.append(el('div', 'empty-note', '检索失败：' + e.message))
    toast('召回失败：' + e.message, 'err')
  }
}

/* ==================== 规则 / 画像 / 记忆 / 分支 / 原始账本 ==================== */

function renderRulesPanel() {
  const box = $('rules-list')
  box.textContent = ''
  if (!state.rules.length) {
    box.append(el('div', 'empty-note', '当前账本尚未写入人写层规则。'))
    return
  }
  for (const r of state.rules) {
    const card = el('div', 'item-card')
    const head = el('div', 'item-card-head')
    head.append(el('span', 'badge accent', r.scope || 'global'))
    head.append(el('span', 'badge', `P${r.priority ?? 5}`))
    head.append(el('span', null, r.id))
    head.append(el('span', 'grow'))

    const editBtn = el('button', 'text-btn', '覆盖修改')
    editBtn.type = 'button'
    editBtn.addEventListener('click', () => startEditRule(r))
    head.append(editBtn)
    card.append(head)
    card.append(el('div', 'item-card-body', r.val))
    box.append(card)
  }
}

function startEditRule(r) {
  $('rule-edit-id').value = r.id
  $('rule-val').value = r.val
  $('rule-scope').value = r.scope || 'global'
  $('rule-priority').value = String(r.priority ?? 5)
  $('rule-edit-label').textContent = `supersedes → ${r.id}`
  $('rule-edit-banner').classList.remove('hidden')
  $('rule-submit').textContent = '追加覆盖'
  $('rule-val').focus()
}

function cancelEditRule() {
  $('rule-edit-id').value = ''
  $('rule-val').value = ''
  $('rule-edit-banner').classList.add('hidden')
  $('rule-submit').textContent = '写入规则'
}

function renderProfilePanel() {
  const box = $('profile-list')
  box.textContent = ''
  if (!state.profile.length) {
    box.append(el('div', 'empty-note', '当前账本尚未记录用户画像。'))
    return
  }
  for (const p of state.profile) {
    const card = el('div', 'item-card')
    const head = el('div', 'item-card-head')
    head.append(el('span', 'badge', p.topic || 'general'))
    head.append(el('span', null, p.id))
    head.append(el('span', 'grow'))

    const editBtn = el('button', 'text-btn', '覆盖修改')
    editBtn.type = 'button'
    editBtn.addEventListener('click', () => startEditProfile(p))
    head.append(editBtn)
    card.append(head)
    card.append(el('div', 'item-card-body', p.val))

    const foot = el('div', 'item-card-foot')
    const pills = el('div', 'level-pills')
    const curLv = Number(p.level ?? 1)
    for (const lv of LEVEL_META) {
      const btn = el('button', 'level-pill' + (curLv === lv.val ? ` on-${lv.val}` : ''), lv.short)
      btn.type = 'button'
      btn.addEventListener('click', () => changeProfileLevel(p.id, lv.val))
      pills.append(btn)
    }
    foot.append(pills)
    card.append(foot)
    box.append(card)
  }
}

function startEditProfile(p) {
  $('prof-edit-id').value = p.id
  $('prof-val').value = p.val
  $('prof-topic').value = p.topic || 'general'
  $('prof-level').value = String(p.level ?? 1)
  $('prof-edit-label').textContent = `supersedes → ${p.id}`
  $('prof-edit-banner').classList.remove('hidden')
  $('prof-submit').textContent = '追加覆盖'
  $('prof-val').focus()
}

function cancelEditProfile() {
  $('prof-edit-id').value = ''
  $('prof-val').value = ''
  $('prof-edit-banner').classList.add('hidden')
  $('prof-submit').textContent = '写入画像'
}

async function changeProfileLevel(id, level) {
  try {
    await apiPost('/api/profile/level', { id, level })
    toast(`已将画像 ${id} 调整为权重 ${level}`)
    await refreshAll({ keepScroll: true })
  } catch (e) {
    toast('调整权重失败：' + e.message, 'err')
  }
}

function renderMemoryPanel() {
  const sem = state.semantic || { pending: 0, semantics: [], entities: [], relations: [] }
  $('mem-pending').textContent = String(sem.pending ?? 0)
  $('mem-ents').textContent = String((sem.entities || []).length)
  $('mem-rels').textContent = String((sem.relations || []).length)
  renderLifecycleStrip()

  const list = $('sem-list')
  list.textContent = ''
  if (!sem.semantics?.length) {
    list.append(el('div', 'empty-note', '暂无巩固生成的语义节点。'))
  } else {
    for (const s of sem.semantics) {
      const card = el('div', 'item-card')
      const head = el('div', 'item-card-head')
      head.append(el('span', 'badge sem', s.id))
      head.append(el('span', 'badge', `#${s.seq}`))
      if (s.from?.length) head.append(el('span', null, `依据 ${s.from.length} 条`))
      head.append(el('span', 'grow'))

      const viewBtn = el('button', 'text-btn', '查看依据')
      viewBtn.type = 'button'
      viewBtn.addEventListener('click', () => openExpandModal(s.seq, s.id))
      head.append(viewBtn)
      card.append(head)
      card.append(el('div', 'item-card-body', s.val))
      list.append(card)
    }
  }

  const cloud = $('ent-list')
  cloud.textContent = ''
  if (!sem.entities?.length && !sem.relations?.length) {
    cloud.append(el('div', 'empty-note', '暂无实体与关系边。'))
  } else {
    const entName = new Map()
    for (const e of sem.entities || []) {
      entName.set(e.id, e.name || e.id)
      cloud.append(el('span', 'badge accent', `${e.name} (${e.id})`))
    }
    for (const r of sem.relations || []) {
      const from = entName.get(r.from) || r.from
      const to = entName.get(r.to) || r.to
      cloud.append(el('span', 'badge sem', `${from} —${r.kind}→ ${to}`))
    }
  }
}

async function runConsolidation() {
  const btn = $('btn-consolidate')
  btn.disabled = true
  btn.textContent = '巩固中…'
  try {
    const r = await apiPost('/api/consolidate', {})
    if (r.skipped) {
      toast(`跳过巩固：待巩固记录不足（当前 ${r.pending ?? 0} 条，至少需 3 条）`, 'warn', 3600)
    } else {
      toast(`巩固完成：#${r.from}–#${r.to}，新增实体 ${r.entities ?? 0} / 关系 ${r.relations ?? 0}`)
      await refreshAll({ keepScroll: true })
    }
  } catch (err) {
    toast('巩固失败：' + err.message, 'err', 4500)
  } finally {
    btn.disabled = false
    btn.textContent = '执行巩固'
  }
}

async function runOrphanRecovery() {
  const btn = $('btn-recover')
  btn.disabled = true
  try {
    const r = await apiPost('/api/lifecycle/recover', {})
    if (r.fixed > 0) {
      toast(`副循环已修复 ${r.fixed} 条崩溃孤儿调用`, 'ok', 3400)
      await refreshAll({ keepScroll: true })
    } else {
      toast('账本巡检通过：无未闭合孤儿调用', 'ok', 3200)
      await refreshAll({ keepScroll: true })
    }
  } catch (err) {
    toast('孤儿巡检失败：' + err.message, 'err')
  } finally {
    btn.disabled = false
  }
}

function renderBranchesPanel() {
  const box = $('branches-list')
  box.textContent = ''
  const cur = state.branches.current || 'main'

  const makeRow = ({ name, fromSeq, count, isMain }) => {
    const active = cur === name
    const card = el('div', 'item-card' + (active ? ' active-branch' : ''))
    const head = el('div', 'item-card-head')
    head.append(el('span', `badge ${active ? 'accent' : 'warn'}`, name))
    if (isMain) head.append(el('span', 'badge', '主线'))
    else head.append(el('span', 'badge', `from #${fromSeq}`))
    head.append(el('span', null, `${count} 条私有记录`))
    head.append(el('span', 'grow'))

    if (active) head.append(el('span', 'badge ok', '当前'))
    else {
      const sw = el('button', 'text-btn', '切换')
      sw.type = 'button'
      sw.addEventListener('click', () => switchBranch(name))
      head.append(sw)
    }
    card.append(head)
    return card
  }

  box.append(makeRow({ name: 'main', fromSeq: 0, count: state.branches.mainCount ?? 0, isMain: true }))
  for (const b of state.branches.branches || []) {
    box.append(makeRow({ name: b.name, fromSeq: b.fromSeq, count: b.ownCount ?? 0, isMain: false }))
  }
}

function appendHighlightedText(parent, text, query) {
  const str = String(text ?? '')
  const q = String(query || '').trim()
  if (!q) {
    parent.append(document.createTextNode(str))
    return
  }
  const lowerStr = str.toLowerCase()
  const lowerQ = q.toLowerCase()
  let pos = 0
  while (pos < str.length) {
    const idx = lowerStr.indexOf(lowerQ, pos)
    if (idx === -1) {
      parent.append(document.createTextNode(str.slice(pos)))
      break
    }
    if (idx > pos) parent.append(document.createTextNode(str.slice(pos, idx)))
    parent.append(el('mark', 'raw-hit', str.slice(idx, idx + q.length)))
    pos = idx + q.length
  }
}

function renderRawCodeLines(box, lines, { query = '', wrap = false, emptyText = '暂无原始账本内容。' } = {}) {
  box.classList.toggle('wrap', Boolean(wrap))
  box.textContent = ''
  if (!lines || !lines.length) {
    box.append(el('div', 'empty-note', emptyText))
    return
  }
  const frag = document.createDocumentFragment()
  for (const item of lines) {
    const row = el('div', 'raw-line')
    row.append(el('span', 'raw-lineno', String(item.lineNo)))
    const txt = el('span', 'raw-text')
    appendHighlightedText(txt, item.text, query)
    row.append(txt)
    frag.append(row)
  }
  box.append(frag)
}

function formatRawLedgerMeta(data) {
  if (!data) return '—'
  const sizeText = formatBytes(data.bytes ?? 0)
  if (!data.totalLines) return `${data.name || 'ledger.elys'} · 0 行 · ${sizeText}`
  const parts = [
    data.name || 'ledger.elys',
    data.q ? `命中 ${data.matchedLines} / ${data.totalLines} 行` : `${data.totalLines} 行`,
    sizeText,
  ]
  if (data.lines?.length) {
    parts.push(data.q ? `第 ${data.startLine}–${data.endLine} 条` : `第 ${data.startLine}–${data.endLine} 行`)
  }
  if (data.truncated) parts.push('已截断')
  return parts.join(' · ')
}

async function fetchRawLedgerPage({ startLine = null, tail = false, q = '', limit = 250, seq = null } = {}) {
  const params = new URLSearchParams({ limit: String(limit) })
  if (seq) params.set('seq', String(seq))
  if (q) params.set('q', q)
  if (tail || startLine === null) {
    params.set('tail', '1')
  } else {
    params.set('startLine', String(Math.max(1, startLine)))
  }
  return apiGet(`/api/ledger/raw?${params.toString()}`)
}

function rawPageAsText(data) {
  if (!data?.lines?.length) return ''
  return data.lines.map((item) => item.text).join('\n')
}

async function loadRawElys(opts = {}) {
  const rl = state.rawLedger
  if (Object.prototype.hasOwnProperty.call(opts, 'q')) rl.q = String(opts.q || '').trim()
  if (Object.prototype.hasOwnProperty.call(opts, 'tail')) rl.tail = Boolean(opts.tail)
  if (Object.prototype.hasOwnProperty.call(opts, 'startLine')) rl.startLine = opts.startLine

  const box = $('raw-code-box')
  const meta = $('raw-ledger-meta')
  if (!box || !meta) return

  if (!rl.lastData) {
    box.textContent = ''
    box.append(el('div', 'empty-note', '载入 .elys 原文中…'))
  }

  try {
    const data = await fetchRawLedgerPage({
      startLine: rl.tail ? null : rl.startLine,
      tail: rl.tail,
      q: rl.q,
      limit: rl.limit,
    })
    rl.lastData = data
    if (!rl.tail) rl.startLine = data.startLine
    meta.textContent = formatRawLedgerMeta(data)
    const emptyText = rl.q ? `无匹配「${rl.q}」的原始行。` : '当前账本暂无 .elys 内容。'
    renderRawCodeLines(box, data.lines, { query: data.q, wrap: rl.wrap, emptyText })
    $('btn-raw-first').disabled = !data.hasPrev
    $('btn-raw-prev').disabled = !data.hasPrev
    $('btn-raw-next').disabled = !data.hasNext
    $('btn-raw-tail').disabled = !data.hasNext
    $('btn-raw-wrap').classList.toggle('active', rl.wrap)
    $('btn-raw-wrap').setAttribute('aria-pressed', String(rl.wrap))
  } catch (e) {
    meta.textContent = '加载失败'
    box.textContent = ''
    box.append(el('div', 'empty-note', '加载 .elys 原文失败：' + e.message))
    toast('加载 .elys 原文失败：' + e.message, 'err')
  }
}

function openRawLedgerModal() {
  const modalState = {
    q: state.rawLedger.q || '',
    startLine: state.rawLedger.tail ? null : state.rawLedger.startLine,
    tail: state.rawLedger.tail,
    limit: state.rawLedger.limit || 250,
    wrap: state.rawLedger.wrap,
    data: state.rawLedger.lastData,
  }

  const dlLink = el('a', 'ghost-btn raw-dl-link', '下载 .elys')
  dlLink.href = '/api/export?format=elys'
  dlLink.setAttribute('download', '')

  openModal({
    title: '真实 .elys 原始账本查看器',
    sub: formatRawLedgerMeta(modalState.data),
    wide: true,
    actions: [makeCopyBtn(() => rawPageAsText(modalState.data)), dlLink],
    buildBody: (body) => {
      const toolbar = el('div', 'raw-modal-toolbar')
      const qInput = el('input', 'text-input')
      qInput.type = 'search'
      qInput.placeholder = '筛选关键字…'
      qInput.value = modalState.q

      const filterBtn = el('button', 'ghost-btn', '筛选')
      filterBtn.type = 'button'
      const firstBtn = el('button', 'ghost-btn', '开头')
      firstBtn.type = 'button'
      const prevBtn = el('button', 'ghost-btn', '上一页')
      prevBtn.type = 'button'
      const nextBtn = el('button', 'ghost-btn', '下一页')
      nextBtn.type = 'button'
      const tailBtn = el('button', 'ghost-btn', '末尾')
      tailBtn.type = 'button'
      const wrapBtn = el('button', 'ghost-btn' + (modalState.wrap ? ' active' : ''), '自动换行')
      wrapBtn.type = 'button'
      wrapBtn.setAttribute('aria-pressed', String(modalState.wrap))

      toolbar.append(qInput, filterBtn, firstBtn, prevBtn, nextBtn, tailBtn, wrapBtn)
      const codeBox = el('div', 'raw-code-box wide')
      body.append(toolbar, codeBox)

      const paint = (data) => {
        modalState.data = data
        if (!modalState.tail) modalState.startLine = data.startLine
        $('modal-sub').textContent = formatRawLedgerMeta(data)
        const emptyText = modalState.q ? `无匹配「${modalState.q}」的原始行。` : '当前账本暂无 .elys 内容。'
        renderRawCodeLines(codeBox, data.lines, { query: data.q, wrap: modalState.wrap, emptyText })
        firstBtn.disabled = !data.hasPrev
        prevBtn.disabled = !data.hasPrev
        nextBtn.disabled = !data.hasNext
        tailBtn.disabled = !data.hasNext
      }

      const fetchAndPaint = async () => {
        try {
          const data = await fetchRawLedgerPage({
            startLine: modalState.tail ? null : modalState.startLine,
            tail: modalState.tail,
            q: modalState.q,
            limit: modalState.limit,
          })
          paint(data)
        } catch (e) {
          codeBox.textContent = ''
          codeBox.append(el('div', 'empty-note', '加载失败：' + e.message))
          toast('加载 .elys 原文失败：' + e.message, 'err')
        }
      }

      const runFilter = () => {
        modalState.q = qInput.value.trim()
        modalState.tail = true
        modalState.startLine = null
        fetchAndPaint()
      }
      filterBtn.addEventListener('click', runFilter)
      qInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runFilter() } })
      firstBtn.addEventListener('click', () => { modalState.tail = false; modalState.startLine = 1; fetchAndPaint() })
      prevBtn.addEventListener('click', () => {
        const curStart = modalState.data?.startLine || 1
        modalState.tail = false
        modalState.startLine = Math.max(1, curStart - modalState.limit)
        fetchAndPaint()
      })
      nextBtn.addEventListener('click', () => {
        const curEnd = modalState.data?.endLine || 0
        modalState.tail = false
        modalState.startLine = curEnd + 1
        fetchAndPaint()
      })
      tailBtn.addEventListener('click', () => { modalState.tail = true; modalState.startLine = null; fetchAndPaint() })
      wrapBtn.addEventListener('click', () => {
        modalState.wrap = !modalState.wrap
        wrapBtn.classList.toggle('active', modalState.wrap)
        wrapBtn.setAttribute('aria-pressed', String(modalState.wrap))
        codeBox.classList.toggle('wrap', modalState.wrap)
      })

      if (modalState.data) paint(modalState.data)
      fetchAndPaint()
    },
  })
}

function switchLedgerMode(mode) {
  state.ledgerViewMode = mode === 'structured' ? 'structured' : 'raw'
  for (const btn of document.querySelectorAll('#ledger-mode-tabs .seg-btn')) {
    const active = btn.dataset.mode === state.ledgerViewMode
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', String(active))
  }
  $('ledger-raw-pane')?.classList.toggle('hidden', state.ledgerViewMode !== 'raw')
  $('ledger-structured-pane')?.classList.toggle('hidden', state.ledgerViewMode !== 'structured')
  loadLedgerPanel()
}

async function loadLedgerPanel() {
  if (state.ledgerViewMode === 'structured') await loadRawRecords()
  else await loadRawElys()
}

function openRecordDetailModal(r) {
  const jsonText = JSON.stringify(r, null, 2)
  let rawText = ''
  let viewMode = 'both'

  const copyRawBtn = makeCopyBtn(() => rawText || jsonText)
  copyRawBtn.textContent = '复制 .elys'
  const copyJsonBtn = makeCopyBtn(jsonText)
  copyJsonBtn.textContent = '复制 JSON'

  openModal({
    title: `ELYS 记录 #${r.seq}`,
    sub: `cls=${r.cls}${r.id ? ' · id=' + r.id : ''}`,
    wide: true,
    actions: [copyRawBtn, copyJsonBtn],
    buildBody: async (body) => {
      const seg = el('div', 'segmented-tabs')
      seg.style.marginBottom = '10px'
      const modes = [
        { id: 'both', label: '上下对照' },
        { id: 'raw', label: '.elys 原始行' },
        { id: 'json', label: '解析 JSON' },
      ]
      const rawBlock = el('div', 'raw-record-block')
      rawBlock.append(el('div', 'raw-block-label', '真实 .elys 原始行'))
      const rawBox = el('div', 'raw-code-box compact wrap')
      rawBox.append(el('div', 'empty-note', '正在读取 .elys 原始行…'))
      rawBlock.append(rawBox)

      const jsonBlock = el('div', 'raw-record-block')
      jsonBlock.append(el('div', 'raw-block-label', '解析后 JSON'))
      jsonBlock.append(el('pre', 'modal-pre', jsonText))

      const syncMode = () => {
        for (const b of seg.querySelectorAll('.seg-btn')) {
          b.classList.toggle('active', b.dataset.view === viewMode)
        }
        rawBlock.classList.toggle('hidden', viewMode === 'json')
        jsonBlock.classList.toggle('hidden', viewMode === 'raw')
      }

      for (const m of modes) {
        const b = el('button', 'seg-btn' + (m.id === viewMode ? ' active' : ''), m.label)
        b.type = 'button'
        b.dataset.view = m.id
        b.addEventListener('click', () => { viewMode = m.id; syncMode() })
        seg.append(b)
      }

      const blocks = el('div', 'raw-record-blocks')
      blocks.append(rawBlock, jsonBlock)
      body.append(seg, blocks)

      try {
        const data = await fetchRawLedgerPage({ seq: r.seq, limit: 5, tail: false, startLine: 1 })
        rawText = rawPageAsText(data)
        renderRawCodeLines(rawBox, data.lines, { wrap: true, emptyText: `未在 .elys 文件中找到 seq=${r.seq} 对应的原始行。` })
      } catch (e) {
        rawBox.textContent = ''
        rawBox.append(el('div', 'empty-note', '读取 .elys 原始行失败：' + e.message))
      }
    },
  })
}

async function loadRawRecords() {
  const box = $('records-list')
  box.textContent = ''
  box.append(el('div', 'empty-note', '载入记录中…'))

  const cls = $('rec-cls').value
  const since = $('rec-since').value.trim()
  const params = new URLSearchParams({ limit: '150' })
  if (cls) params.set('cls', cls)
  if (since) params.set('since', since)

  try {
    const res = await apiGet(`/api/records?${params.toString()}`)
    box.textContent = ''
    const recs = res.records || []
    if (!recs.length) {
      box.append(el('div', 'empty-note', '无匹配记录。'))
      return
    }
    const list = [...recs].reverse()
    const frag = document.createDocumentFragment()
    for (const r of list) {
      const row = el('div', 'rec-row')
      const head = el('div', 'rec-row-head')
      head.append(el('span', 'badge', `#${r.seq}`))
      const clsStyle = r.cls === 'rule' || r.cls === 'prof' ? 'accent'
        : r.cls === 'call' || r.cls === 'ret' ? 'warn'
        : r.cls === 'ent' || r.cls === 'rel' ? 'sem' : ''
      head.append(el('span', `badge ${clsStyle}`, r.cls))
      if (r.id) head.append(el('span', null, r.id))
      if (r.br) head.append(el('span', 'badge warn', r.br))
      head.append(el('span', 'grow'))

      const viewBtn = el('button', 'text-btn', '原文')
      viewBtn.type = 'button'
      viewBtn.addEventListener('click', () => openRecordDetailModal(r))
      head.append(viewBtn)
      row.append(head)

      const preview = r.val ?? r.detail ?? r.name ?? (r.tool ? `${r.tool}(${JSON.stringify(r.args || {})})` : JSON.stringify(r))
      row.append(el('div', 'rec-row-val', String(preview).slice(0, 260)))
      frag.append(row)
    }
    box.append(frag)
  } catch (e) {
    box.textContent = ''
    box.append(el('div', 'empty-note', '加载失败：' + e.message))
    toast('加载原始记录失败：' + e.message, 'err')
  }
}

/* ==================== 辅助模态框（工件 / 依据 / 新账本 / 分叉） ==================== */

function makeCopyBtn(text) {
  const btn = el('button', 'ghost-btn', '复制')
  btn.type = 'button'
  btn.addEventListener('click', async () => {
    const label = btn.dataset.origLabel || btn.textContent
    btn.dataset.origLabel = label
    const val = typeof text === 'function' ? text() : text
    const ok = await copyText(val)
    btn.textContent = ok ? '已复制' : '失败'
    setTimeout(() => { btn.textContent = label }, 1400)
  })
  return btn
}

async function openArtifactModal(artId, offset = 0) {
  openModal({
    title: `工件 ${artId}`,
    sub: '载入中…',
    wide: true,
    buildBody: (body) => body.append(el('div', 'empty-note', '正在读取外置工件…')),
  })
  try {
    const data = await apiGet(`/api/artifact?id=${encodeURIComponent(artId)}&offset=${offset}&limit=24000`)
    const subParts = [data.mime, data.bytes != null ? formatBytes(data.bytes) : '', `${data.offset}–${data.offset + data.returned} / ${data.total} 字符`, data.path].filter(Boolean)
    const actions = [makeCopyBtn(data.content || '')]
    if (data.offset + data.returned < data.total) {
      const nextBtn = el('button', 'ghost-btn', '下一页')
      nextBtn.type = 'button'
      nextBtn.addEventListener('click', () => openArtifactModal(artId, data.offset + data.returned))
      actions.unshift(nextBtn)
    }
    if (data.offset > 0) {
      const prevBtn = el('button', 'ghost-btn', '上一页')
      prevBtn.type = 'button'
      prevBtn.addEventListener('click', () => openArtifactModal(artId, Math.max(0, data.offset - 24000)))
      actions.unshift(prevBtn)
    }
    openModal({
      title: `工件 ${data.id}`,
      sub: subParts.join(' · '),
      wide: true,
      actions,
      buildBody: (body) => body.append(el('pre', 'modal-pre', data.content || '(空工件)')),
    })
  } catch (e) {
    openModal({
      title: `工件 ${artId}`,
      sub: '读取失败',
      buildBody: (body) => body.append(el('div', 'empty-note', e.message)),
    })
  }
}

async function openExpandModal(seq, label = '') {
  openModal({
    title: `记忆依据 ${label || '#' + seq}`,
    sub: `seq #${seq}`,
    buildBody: (body) => body.append(el('div', 'empty-note', '正在展开来源记录…')),
  })
  try {
    const data = await apiGet(`/api/expand?seq=${seq}`)
    openModal({
      title: `记忆依据 ${label || '#' + seq}`,
      sub: data.path || `seq #${seq}`,
      actions: [makeCopyBtn(data.text || '')],
      buildBody: (body) => body.append(el('pre', 'modal-pre', data.text || '(无内容)')),
    })
  } catch (e) {
    openModal({
      title: `记忆依据 #${seq}`,
      sub: '展开失败',
      buildBody: (body) => body.append(el('div', 'empty-note', e.message)),
    })
  }
}

function openNewLedgerModal() {
  openModal({
    title: '新建账本',
    sub: '在同一账本目录创建独立的 .elys 文件并切换',
    buildBody: (body) => {
      const form = el('form', 'modal-form')
      const field = el('div', 'modal-field')
      const lbl = el('label', null, '账本文件名（仅字母、数字、._-，自动补 .elys）')
      lbl.htmlFor = 'new-ledger-input'
      const inp = el('input')
      inp.id = 'new-ledger-input'
      inp.type = 'text'
      inp.placeholder = '例如：study.elys 或 project-a'
      inp.required = true
      field.append(lbl, inp)
      form.append(field)

      const foot = el('div', 'modal-foot')
      const cancel = el('button', 'ghost-btn', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', closeModal)
      const submit = el('button', 'primary-btn', '创建并切换')
      submit.type = 'submit'
      foot.append(cancel, submit)
      form.append(foot)

      form.addEventListener('submit', async (e) => {
        e.preventDefault()
        let name = inp.value.trim()
        if (!name) return
        if (!name.endsWith('.elys')) name += '.elys'
        submit.disabled = true
        try {
          await apiPost('/api/ledgers', { name })
          await apiPost('/api/ledgers/switch', { name })
          closeModal()
          resetSideChat()
          toast(`已创建并切换至账本 ${name}`)
          await refreshAll()
          switchView('home')
          setStatus(readyStatusText())
        } catch (err) {
          toast('新建账本失败：' + err.message, 'err')
        } finally {
          submit.disabled = false
        }
      })

      body.append(form)
      setTimeout(() => inp.focus(), 20)
    },
  })
}

function openForkModal(defaultSeq = null) {
  openModal({
    title: '从账本创建分叉',
    sub: defaultSeq != null ? `分叉点：seq #${defaultSeq}` : `分叉点：当前最新 (seq #${state.summary.lastSeq ?? 0})`,
    buildBody: (body) => {
      const form = el('form', 'modal-form')
      const f1 = el('div', 'modal-field')
      f1.append(el('label', null, '分支名称'))
      const i1 = el('input')
      i1.type = 'text'
      i1.placeholder = '例如：exp-plan-b'
      i1.required = true
      f1.append(i1)

      const f2 = el('div', 'modal-field')
      f2.append(el('label', null, '分叉位置 seq（留空默认最新）'))
      const i2 = el('input')
      i2.type = 'number'
      i2.min = '0'
      if (defaultSeq != null) i2.value = String(defaultSeq)
      f2.append(i2)

      const chk = el('label', 'check-wrap')
      const cb = el('input')
      cb.type = 'checkbox'
      cb.checked = true
      chk.append(cb, el('span', null, '创建后立即切换到该分支'))

      const foot = el('div', 'modal-foot')
      const cancel = el('button', 'ghost-btn', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', closeModal)
      const submit = el('button', 'primary-btn', '创建分叉')
      submit.type = 'submit'
      foot.append(cancel, submit)

      form.append(f1, f2, chk, foot)
      form.addEventListener('submit', async (e) => {
        e.preventDefault()
        const name = i1.value.trim()
        if (!name) return
        const payload = { name, switchTo: cb.checked }
        if (i2.value.trim() !== '') payload.fromSeq = Number(i2.value.trim())
        submit.disabled = true
        try {
          const r = await apiPost('/api/branches/fork', payload)
          closeModal()
          toast(`已创建分支 ${r.name} (@#${r.fromSeq})`)
          await refreshAll()
          setStatus(readyStatusText())
        } catch (err) {
          toast('创建分支失败：' + err.message, 'err')
        } finally {
          submit.disabled = false
        }
      })

      body.append(form)
      setTimeout(() => i1.focus(), 20)
    },
  })
}

/* ==================== 账本与分支切换 ==================== */

async function switchLedger(name) {
  if (!name || name === state.meta.currentLedger) return
  try {
    await apiPost('/api/ledgers/switch', { name })
    state.activeTurnId = null
    state.expandedThinking.clear()
    state.expandedTools.clear()
    state.rawLedger.q = ''
    state.rawLedger.startLine = null
    state.rawLedger.tail = true
    state.rawLedger.lastData = null
    if ($('raw-q')) $('raw-q').value = ''
    $('q').value = ''
    $('recall-q').value = ''
    resetSideChat()
    toast(`已切换至账本 ${name}`)
    await refreshAll()
    setStatus(readyStatusText())
  } catch (e) {
    toast('切换账本失败：' + e.message, 'err')
    renderTopbar()
  }
}

async function switchBranch(name) {
  if (!name || name === state.meta.currentBranch) return
  try {
    await apiPost('/api/branches/switch', { name })
    state.activeTurnId = null
    state.expandedThinking.clear()
    state.expandedTools.clear()
    toast(`已切换至分支 ${name}`)
    await refreshAll()
    setStatus(readyStatusText())
  } catch (e) {
    toast('切换分支失败：' + e.message, 'err')
    renderTopbar()
  }
}

/* ==================== 侧边支线问答（Ctrl+; Side Chat） ==================== */

function resetSideChat() {
  state.sideChat.branch = null
  $('sidechat-branch').textContent = '未分叉'
  $('btn-sidechat-promote').classList.add('hidden')
  const feed = $('sidechat-feed')
  feed.textContent = ''
  feed.append(el('div', 'empty-note', '输入临时问题（例如“解释某个函数”或“换种方案推演”），发送时自动分叉并流式作答。'))
}

function toggleSideChat(force) {
  const open = typeof force === 'boolean' ? force : !state.sideChat.open
  state.sideChat.open = open
  $('sidechat').classList.toggle('hidden', !open)
  $('btn-sidechat').classList.toggle('active', open)
  if (open) setTimeout(() => $('sidechat-input').focus(), 20)
}

async function sendSideChat() {
  const inp = $('sidechat-input')
  const text = inp.value.trim()
  if (!text || state.sideChat.streaming || state.streaming) return
  if (!state.meta.hasKey) {
    toast('请先配置模型 API Key 后再进行支线问答', 'warn', 3500)
    openSettingsModal()
    return
  }

  const status = $('sidechat-status')
  const feed = $('sidechat-feed')
  if (!state.sideChat.branch) {
    const slug = `side-${Date.now().toString(36).slice(-4)}`
    try {
      const r = await apiPost('/api/branches/fork', { name: slug, fromSeq: state.summary.lastSeq ?? 0, switchTo: false })
      state.sideChat.branch = r.name
      $('sidechat-branch').textContent = `${r.name} (@#${r.fromSeq})`
      $('btn-sidechat-promote').classList.remove('hidden')
      feed.textContent = ''
    } catch (e) {
      toast('创建支线失败：' + e.message, 'err')
      return
    }
  }

  inp.value = ''
  state.sideChat.streaming = true
  $('sidechat-send').disabled = true
  $('sidechat-abort').classList.remove('hidden')
  status.textContent = '支线流式思考中…'
  renderTopbar()

  const card = el('div', 'sidechat-turn')
  card.append(el('div', 'msg-user', text))
  const thinkCtrl = createLiveThinkingController()
  card.append(thinkCtrl.wrap)
  const ansBox = el('div', 'msg-assistant streaming')
  card.append(ansBox)
  feed.append(card)
  feed.scrollTop = feed.scrollHeight

  const ctrl = new AbortController()
  state.sideChat.abortCtrl = ctrl
  let reasoningBuf = ''
  let answerBuf = ''
  let flushTimer = null
  let lastFlushAt = 0
  let errText = null

  const flush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    lastFlushAt = Date.now()
    const pin = isNearBottom(feed, 64)
    const parsed = splitThinking(answerBuf)
    const thinkingText = [reasoningBuf.trim(), parsed.thinking].filter(Boolean).join('\n\n')
    const hasAnswer = Boolean(parsed.answer.trim())
    const isActive = parsed.inThinking || (Boolean(reasoningBuf) && !hasAnswer)
    thinkCtrl.update({ thinkingText, isActive, hasAnswer })
    ansBox.textContent = ''
    if (parsed.answer) ansBox.append(renderMarkdown(parsed.answer))
    if (pin) feed.scrollTop = feed.scrollHeight
  }

  const scheduleFlush = () => {
    if (flushTimer) return
    const wait = Math.max(0, 55 - (Date.now() - lastFlushAt))
    flushTimer = setTimeout(flush, wait)
  }

  try {
    await streamPost('/api/turn/stream', { text, branch: state.sideChat.branch }, {
      signal: ctrl.signal,
      onEvent: (ev, data) => {
        if (ev === 'reasoning') {
          const chunk = String(data?.text ?? data?.reasoning ?? '')
          if (chunk) {
            reasoningBuf += chunk
            scheduleFlush()
          }
        } else if (ev === 'delta') {
          answerBuf += String(data?.text || '')
          scheduleFlush()
        } else if (ev === 'approval_request') {
          showApprovalDialog(data)
        } else if (ev === 'done') {
          if (data?.answer && !answerBuf) answerBuf = data.answer
          flush()
          thinkCtrl.finish()
          status.textContent = `${data.steps} 步 · ${data.stop}`
        } else if (ev === 'error') {
          errText = data?.error || '支线调用失败'
        }
      },
    })
    if (flushTimer) flush()
    thinkCtrl.finish()
    ansBox.classList.remove('streaming')
    if (errText) { status.textContent = '失败：' + errText; toast(errText, 'err') }
    else await refreshAll({ keepScroll: true })
  } catch (e) {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
    thinkCtrl.finish()
    ansBox.classList.remove('streaming')
    status.textContent = e.name === 'AbortError' ? '已停止' : '失败：' + e.message
  } finally {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
    thinkCtrl.finish()
    hideApprovalDialog()
    state.sideChat.abortCtrl = null
    state.sideChat.streaming = false
    $('sidechat-send').disabled = false
    $('sidechat-abort').classList.add('hidden')
    renderTopbar()
  }
}

/* ==================== 主对话 SSE 流式回合 ==================== */

function setStreamingUI(active) {
  state.streaming = active
  $('send').disabled = active
  $('btn-abort').classList.toggle('hidden', !active)
  $('ledger-select').disabled = active
  $('branch-select').disabled = active
  $('btn-new-ledger').disabled = active
  $('btn-workspace').disabled = active
  renderTopbar()
}

async function sendTurn() {
  const say = $('say')
  const rawDraft = say.value
  const text = rawDraft.trim()
  if (!text || state.streaming || state.sideChat.streaming) return

  if (!state.meta.hasKey) {
    toast('请先配置模型 API Key 后再发送消息', 'warn', 3500)
    setStatus('未配置 API Key，请先完成设置', true)
    openSettingsModal()
    return
  }

  const draft = text
  if (state.view !== 'chat') switchView('chat')

  const feed = $('chat-feed')
  const emptyHero = $('chat-empty')
  if (emptyHero) emptyHero.remove()

  const liveCard = el('article', 'chat-turn')
  if (state.meta.currentBranch && state.meta.currentBranch !== 'main') {
    const bar = el('div', 'chat-turn-bar')
    bar.append(el('span', 'badge warn', state.meta.currentBranch))
    liveCard.append(bar)
  }
  liveCard.append(el('div', 'msg-user', draft))

  const stepPill = el('div', 'live-step', '正在连接模型…')
  liveCard.append(stepPill)

  const toolWrap = el('details', 'tool-strip hidden')
  toolWrap.open = false
  const toolSum = el('summary', null, '执行工具 (0)')
  const toolBody = el('div', 'tool-strip-body')
  toolWrap.append(toolSum, toolBody)
  liveCard.append(toolWrap)

  const thinkCtrl = createLiveThinkingController()
  liveCard.append(thinkCtrl.wrap)

  const ansBox = el('div', 'msg-assistant streaming')
  liveCard.append(ansBox)

  const scroller = getFeedScroller()
  feed.append(liveCard)
  scroller.pinAndScroll(true)

  let inputCommitted = false
  const commitInputClear = () => {
    if (inputCommitted) return
    inputCommitted = true
    if (say.value === rawDraft || say.value.trim() === draft) {
      say.value = ''
      say.style.height = 'auto'
    }
  }
  const restoreDraftIfNeeded = () => {
    if (!say.value.trim()) {
      say.value = rawDraft
      say.style.height = 'auto'
      say.style.height = Math.min(say.scrollHeight, 180) + 'px'
    }
  }

  setStreamingUI(true)
  setStatus('流式连接中…')

  const ctrl = new AbortController()
  state.abortCtrl = ctrl

  let reasoningBuf = ''
  let answerBuf = ''
  let renderTimer = null
  let lastRenderAt = 0
  let donePayload = null
  let streamErr = null
  const liveCalls = new Map()

  const flushAnswer = () => {
    if (renderTimer) {
      clearTimeout(renderTimer)
      renderTimer = null
    }
    lastRenderAt = Date.now()
    const parsed = splitThinking(answerBuf)
    const thinkingText = [reasoningBuf.trim(), parsed.thinking].filter(Boolean).join('\n\n')
    const hasAnswer = Boolean(parsed.answer.trim())
    const isActive = parsed.inThinking || (Boolean(reasoningBuf) && !hasAnswer)
    thinkCtrl.update({ thinkingText, isActive, hasAnswer })
    ansBox.textContent = ''
    if (parsed.answer) ansBox.append(renderMarkdown(parsed.answer))
    scroller.follow(false)
  }

  const scheduleRender = () => {
    if (renderTimer) return
    const wait = Math.max(0, 55 - (Date.now() - lastRenderAt))
    renderTimer = setTimeout(flushAnswer, wait)
  }

  try {
    await streamPost('/api/turn/stream', { text: draft, branch: state.meta.currentBranch }, {
      signal: ctrl.signal,
      onEvent: (evName, data) => {
        if (evName === 'step') {
          stepPill.textContent = `第 ${data.step} 步 · 推理中…`
          setStatus(`第 ${data.step} 步…`)
        } else if (evName === 'reasoning') {
          commitInputClear()
          const chunk = String(data?.text ?? data?.reasoning ?? '')
          if (chunk) {
            reasoningBuf += chunk
            scheduleRender()
          }
        } else if (evName === 'delta') {
          commitInputClear()
          answerBuf += String(data?.text || '')
          scheduleRender()
        } else if (evName === 'approval_request') {
          commitInputClear()
          stepPill.textContent = `等待人工审批：${data.tool}…`
          setStatus(`等待审批 ${data.tool}…`)
          showApprovalDialog(data)
        } else if (evName === 'tool_call') {
          commitInputClear()
          toolWrap.classList.remove('hidden')
          const rec = { id: data.id, tool: data.name || 'tool', args: data.arguments || {}, status: 'pending', result: '' }
          const card = buildCallCard(rec)
          liveCalls.set(data.id, { rec, card })
          toolBody.append(card)
          const names = [...new Set([...liveCalls.values()].map((x) => x.rec.tool))].join(', ')
          toolSum.textContent = `执行工具 · ${names} (${liveCalls.size})`
          stepPill.textContent = `正在执行工具：${rec.tool}…`
          setStatus(`执行工具 ${rec.tool}…`)
          scroller.follow(false)
        } else if (evName === 'tool_ret') {
          const entry = liveCalls.get(data.id)
          if (entry) {
            entry.rec.status = data.status || 'ok'
            if (data.code) entry.rec.result = `code=${data.code}`
            const updated = buildCallCard(entry.rec)
            entry.card.replaceWith(updated)
            entry.card = updated
          }
        } else if (evName === 'turn_end') {
          commitInputClear()
          stepPill.textContent = `结束 · ${data.stopReason || 'completed'} (${data.steps ?? 0} 步)`
        } else if (evName === 'done') {
          commitInputClear()
          donePayload = data
          if (data?.answer && !answerBuf) answerBuf = data.answer
          flushAnswer()
          thinkCtrl.finish()
        } else if (evName === 'error') {
          streamErr = data?.error || '模型调用失败'
        }
      },
    })

    if (renderTimer) flushAnswer()
    thinkCtrl.finish()
    ansBox.classList.remove('streaming')
    if (streamErr) {
      stepPill.classList.add('is-err')
      stepPill.textContent = '执行失败：' + streamErr
      setStatus('失败：' + streamErr, true)
      toast(streamErr, 'err', 4500)
      if (!answerBuf && !reasoningBuf && !liveCalls.size && !donePayload) {
        restoreDraftIfNeeded()
      }
    } else if (donePayload) {
      commitInputClear()
      const snap = thinkCtrl.getSnapshot()
      if (donePayload.turnId && snap?.text) {
        state.reasoningCache.set(donePayload.turnId, snap)
      }
      state.lastTurnMetrics = {
        elapsedMs: typeof donePayload.elapsedMs === 'number' ? donePayload.elapsedMs : null,
        cacheHit: typeof donePayload.cacheHit === 'number' ? donePayload.cacheHit : null,
        cacheMiss: typeof donePayload.cacheMiss === 'number' ? donePayload.cacheMiss : null,
        promptTokens: typeof donePayload.promptTokens === 'number' ? donePayload.promptTokens : null,
        completionTokens: typeof donePayload.completionTokens === 'number' ? donePayload.completionTokens : null,
        tokens: typeof donePayload.tokens === 'number' ? donePayload.tokens : null,
      }
      const tokPart = donePayload.tokens ? ` · ${donePayload.tokens} tok` : ''
      setStatus(`${donePayload.steps} 步 · ${donePayload.stop}${tokPart}`)
      const keepPinned = scroller.isPinned()
      await refreshAll({ keepScroll: !keepPinned })
      if (donePayload.turnId) state.activeTurnId = donePayload.turnId
      renderTurnList()
      renderStatusBar()
      if (keepPinned) scroller.pinAndScroll(false)
    } else {
      const keepPinned = scroller.isPinned()
      await refreshAll({ keepScroll: !keepPinned })
      setStatus('已结束')
      if (keepPinned) scroller.pinAndScroll(false)
    }
  } catch (e) {
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null }
    thinkCtrl.finish()
    ansBox.classList.remove('streaming')
    if (e.name === 'AbortError') {
      commitInputClear()
      setStatus('已手动停止')
      toast('已停止当前回合', 'warn', 2400)
      await refreshAll({ keepScroll: true })
    } else {
      stepPill.classList.add('is-err')
      stepPill.textContent = '请求失败：' + e.message
      setStatus('失败：' + e.message, true)
      toast('发送失败：' + e.message, 'err', 4500)
      if (!answerBuf && !reasoningBuf && !liveCalls.size && !donePayload) {
        restoreDraftIfNeeded()
      }
    }
  } finally {
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null }
    thinkCtrl.finish()
    hideApprovalDialog()
    state.abortCtrl = null
    setStreamingUI(false)
    say.focus()
  }
}

async function abortActiveRun() {
  if (!state.streaming && !state.sideChat.streaming) return
  try { await apiPost('/api/turn/abort', {}) } catch { /* 忽略 */ }
  state.abortCtrl?.abort()
  state.sideChat.abortCtrl?.abort()
}

/* ==================== 系统诊断与快捷键速查弹窗 ==================== */

function makeDiagCard(label, valueText, badge = null) {
  const card = el('div', 'diag-card')
  const head = el('div', 'diag-label')
  head.append(el('span', null, label))
  if (badge) head.append(badge)
  card.append(head, el('div', 'diag-val', valueText))
  return card
}

async function openDiagnosticsModal() {
  openModal({
    title: '系统诊断与账本体检',
    sub: '正在并发拉取运行环境与账本完整性状态…',
    wide: true,
    buildBody: (body) => body.append(el('div', 'empty-note', '正在执行诊断与体检…')),
  })

  const [diagRes, valRes] = await Promise.allSettled([
    apiGet('/api/diagnostics'),
    apiGet('/api/ledger/validate'),
  ])

  const diag = diagRes.status === 'fulfilled' ? (diagRes.value || {}) : null
  const val = valRes.status === 'fulfilled' ? (valRes.value || {}) : null

  const rawVer = diag?.version || state.desktopVersion || state.meta.version || '1.0.0'
  const verStr = 'v' + String(rawVer).replace(/^v/i, '')
  const nodeStr = diag?.node || diag?.nodeVersion || diag?.runtime?.node || '未提供'
  const platStr = [diag?.platform, diag?.arch].filter(Boolean).join(' / ')
  const nodeFull = platStr ? `${nodeStr} (${platStr})` : nodeStr

  const ledgerPath = diag?.ledger?.file || diag?.ledger?.path || diag?.file || val?.file || state.meta.file || '—'
  const ledgerBytes = diag?.ledger?.bytes ?? diag?.ledger?.size ?? val?.stats?.bytes ?? diag?.bytes ?? null
  const ledgerRecords = diag?.ledger?.records ?? val?.stats?.records ?? val?.stats?.count ?? val?.records ?? diag?.summary?.records ?? state.summary?.records ?? 0
  const ledgerLines = val?.stats?.lines ?? val?.lines ?? val?.totalLines ?? diag?.ledger?.lines ?? null
  const sandboxMode = diag?.sandbox?.mode || diag?.sandboxBackend || (typeof diag?.sandbox === 'string' ? diag.sandbox : '') || state.meta.sandboxBackend || 'workspace'
  const workspacePath = diag?.workspace || state.meta.workspace || '—'

  const recheckBtn = el('button', 'ghost-btn', '重新体检')
  recheckBtn.type = 'button'
  recheckBtn.addEventListener('click', openDiagnosticsModal)

  openModal({
    title: '系统诊断与账本体检',
    sub: `${verStr} · ${state.meta.currentLedger || 'main.elys'}`,
    wide: true,
    actions: [recheckBtn],
    buildBody: (body) => {
      const grid = el('div', 'diag-grid')

      grid.append(makeDiagCard('软件版本', `Elysee ${verStr}`, el('span', 'badge accent', DESKTOP?.isDesktop ? 'Desktop' : 'Web')))
      grid.append(makeDiagCard('Node 运行环境', nodeFull))

      const ledgerMetaParts = [
        ledgerBytes != null ? formatBytes(ledgerBytes) : null,
        `${ledgerRecords} 条记录`,
        ledgerLines != null ? `${ledgerLines} 行` : null,
      ].filter(Boolean)
      grid.append(makeDiagCard('当前账本路径', ledgerPath, ledgerMetaParts.length ? el('span', 'badge', ledgerMetaParts.join(' · ')) : null))

      let valBadge
      let valText
      let issueLines = []
      if (valRes.status === 'rejected') {
        valBadge = el('span', 'badge warn', '接口未就绪')
        valText = valRes.reason?.message || '无法请求 /api/ledger/validate'
      } else {
        const errors = Array.isArray(val?.errors) ? val.errors : (Array.isArray(val?.issues) ? val.issues : [])
        const warnings = Array.isArray(val?.warnings) ? val.warnings : []
        const isValid = val && val.ok !== false && val.valid !== false && errors.length === 0
        valBadge = el('span', `badge ${isValid ? 'ok' : 'err'}`, isValid ? '体检通过' : '发现异常')
        const lastSeq = val?.stats?.lastSeq ?? val?.lastSeq
        if (isValid) {
          valText = [
            lastSeq != null ? `最新 seq #${lastSeq}` : null,
            val?.orphans != null ? `孤儿调用 ${val.orphans}` : null,
            warnings.length ? `${warnings.length} 条提示` : '全部行校验正常，结构完整',
          ].filter(Boolean).join(' · ')
        } else {
          valText = val?.error || val?.message || `检测到 ${errors.length || 1} 处完整性问题`
          issueLines = errors.map((it) => (typeof it === 'string' ? it : JSON.stringify(it)))
        }
      }
      grid.append(makeDiagCard('账本完整性体检', valText, valBadge))

      const sbBadgeCls = sandboxMode === 'none' ? 'warn' : (sandboxMode === 'workspace' ? 'cyan' : 'accent')
      grid.append(makeDiagCard('沙箱隔离模式', SANDBOX_LABEL[sandboxMode] || sandboxMode, el('span', `badge ${sbBadgeCls}`, sandboxMode)))
      grid.append(makeDiagCard('当前工作区', workspacePath))

      body.append(grid)

      if (diagRes.status === 'rejected') {
        body.append(el('div', 'diag-issues', `诊断接口不可用（已降级本地状态）：${diagRes.reason?.message || '请求失败'}`))
      }
      if (issueLines.length) {
        body.append(el('div', 'diag-issues', issueLines.slice(0, 20).join('\n')))
      }

      const backupBox = el('div', 'diag-backup-msg hidden')
      body.append(backupBox)

      const foot = el('div', 'modal-foot')
      const openDirApi = DESKTOP?.openPath ? DESKTOP : (window.ELYSEE_DESKTOP?.openPath ? window.ELYSEE_DESKTOP : null)
      if (openDirApi && (diag?.ledgerDir || (ledgerPath && ledgerPath !== '—'))) {
        const ledgerDir = diag?.ledgerDir || String(ledgerPath).replace(/[\\/][^\\/]+$/, '')
        if (ledgerDir) {
          const openDirBtn = el('button', 'ghost-btn', '打开账本目录')
          openDirBtn.type = 'button'
          openDirBtn.addEventListener('click', async () => {
            try {
              const err = await openDirApi.openPath(ledgerDir)
              if (err) toast('打开目录失败：' + err, 'err')
            } catch (e) {
              toast('打开目录失败：' + e.message, 'err')
            }
          })
          foot.append(openDirBtn)
        }
      }

      const backupBtn = el('button', 'primary-btn sm', '立即备份账本')
      backupBtn.type = 'button'
      backupBtn.addEventListener('click', async () => {
        backupBtn.disabled = true
        backupBtn.textContent = '备份中…'
        try {
          const r = await apiPost('/api/ledger/backup', {})
          const name = r?.file || r?.name || r?.backupName || baseName(r?.path || '') || '已生成备份'
          backupBox.textContent = `备份成功：${name}${r?.bytes != null ? ` (${formatBytes(r.bytes)})` : ''}`
          backupBox.classList.remove('hidden')
          toast(`已备份账本：${name}`, 'ok', 3600)
        } catch (err) {
          toast('备份失败：' + err.message, 'err', 4000)
        } finally {
          backupBtn.disabled = false
          backupBtn.textContent = '立即备份账本'
        }
      })

      const closeBtn = el('button', 'ghost-btn', '关闭')
      closeBtn.type = 'button'
      closeBtn.addEventListener('click', closeModal)
      foot.append(backupBtn, closeBtn)
      body.append(foot)
    },
  })
}

function openShortcutsModal() {
  const groups = [
    {
      title: '全局导航与面板',
      items: [
        ['Ctrl + B', '切换左侧回合时间线栏'],
        ['Ctrl + Shift + B', '切换右侧工作台检视抽屉'],
        ['Ctrl + K', '聚焦顶部记忆召回搜索框'],
        ['Ctrl + O', '选择 / 切换项目工作区'],
        ['Ctrl + ,', '打开模型、沙箱与桌面设置'],
        ['Ctrl + / 或 ?', '打开快捷键速查弹窗'],
      ],
    },
    {
      title: '对话与分支',
      items: [
        ['Enter', '发送消息（输入框内）'],
        ['Shift + Enter', '输入换行'],
        ['Ctrl + ;', '开关侧边支线问答浮窗'],
        ['Ctrl + N', '从当前位置新建对话分支'],
      ],
    },
    {
      title: '中断与弹窗控制',
      items: [
        ['Esc', '优先中止正在进行的流式生成，或关闭当前浮窗 / 弹窗'],
      ],
    },
  ]

  openModal({
    title: '快捷键速查',
    sub: 'Windows / Linux 使用 Ctrl，macOS 可用 Cmd',
    buildBody: (body) => {
      const wrap = el('div', 'shortcut-groups')
      for (const g of groups) {
        const sec = el('div')
        sec.append(el('div', 'shortcut-group-title', g.title))
        const list = el('div', 'shortcut-list')
        for (const [key, desc] of g.items) {
          const row = el('div', 'shortcut-row')
          row.append(el('span', null, desc), el('kbd', 'kbd', key))
          list.append(row)
        }
        sec.append(list)
        wrap.append(sec)
      }
      body.append(wrap)
      const foot = el('div', 'modal-foot')
      const ok = el('button', 'ghost-btn', '关闭')
      ok.type = 'button'
      ok.addEventListener('click', closeModal)
      foot.append(ok)
      body.append(foot)
    },
  })
}

function isEditableTarget(target) {
  if (!target) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable)
}

/* ==================== 事件绑定 ==================== */

function bindEvents() {
  $('btn-rail').addEventListener('click', toggleRail)
  $('btn-drawer').addEventListener('click', () => toggleDrawer())
  $('btn-brand-home').addEventListener('click', () => switchView(state.view === 'home' ? 'chat' : 'home'))
  $('btn-workspace').addEventListener('click', pickWorkspace)
  $('sandbox-pill').addEventListener('click', openSettingsModal)
  $('btn-files-pick').addEventListener('click', pickWorkspace)
  $('btn-files-reload').addEventListener('click', loadFileTree)
  $('btn-diff-reload').addEventListener('click', async () => {
    await refreshGitBadge()
    renderDiffPanel()
    if (state.git.activeFile) await loadFileDiff(state.git.activeFile)
  })
  $('btn-diff-expand').addEventListener('click', () => {
    if (!state.git.activeFile) return
    openModal({
      title: `Git Diff · ${state.git.activeFile}`,
      sub: state.git.branch ? `分支 ${state.git.branch}` : '',
      wide: true,
      actions: [makeCopyBtn(state.git.activeDiff || '')],
      buildBody: (body) => {
        const box = el('div', 'diff-lines wide')
        renderDiffLines(box, state.git.activeDiff)
        body.append(box)
      },
    })
  })

  // 主页低噪状态微条与引导按钮
  $('home-btn-ledger')?.addEventListener('click', () => { toggleDrawer(true); switchDrawerTab('ledger') })
  $('home-btn-workspace')?.addEventListener('click', pickWorkspace)
  $('home-btn-sandbox')?.addEventListener('click', openSettingsModal)
  $('btn-home-setup')?.addEventListener('click', openSettingsModal)
  for (const chip of document.querySelectorAll('#home-prompts .prompt-chip')) {
    chip.addEventListener('click', () => {
      const say = $('say')
      say.value = chip.dataset.prompt || ''
      say.focus()
    })
  }

  // 状态底栏操作
  $('btn-diagnostics')?.addEventListener('click', openDiagnosticsModal)
  $('btn-shortcuts')?.addEventListener('click', openShortcutsModal)

  $('model-pill').addEventListener('click', openSettingsModal)
  $('ledger-select').addEventListener('change', (e) => switchLedger(e.target.value))
  $('branch-select').addEventListener('change', (e) => switchBranch(e.target.value))
  $('btn-new-ledger').addEventListener('click', openNewLedgerModal)
  $('btn-fork-head').addEventListener('click', () => openForkModal(null))

  // 支线问答
  $('btn-sidechat').addEventListener('click', () => toggleSideChat())
  $('btn-sidechat-close').addEventListener('click', () => toggleSideChat(false))
  $('btn-sidechat-new').addEventListener('click', () => { resetSideChat(); $('sidechat-input').focus() })
  $('btn-sidechat-promote').addEventListener('click', async () => {
    if (!state.sideChat.branch) return
    const br = state.sideChat.branch
    toggleSideChat(false)
    await switchBranch(br)
  })
  $('sidechat-form').addEventListener('submit', (e) => { e.preventDefault(); sendSideChat() })
  $('sidechat-abort').addEventListener('click', abortActiveRun)
  $('sidechat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendSideChat() }
  })

  // 顶部召回搜索框
  $('q').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); runRecall(e.target.value) }
  })

  // 左侧回合筛选
  $('turn-filter').addEventListener('input', (e) => { state.filter = e.target.value; renderTurnList() })
  $('btn-refresh').addEventListener('click', async () => {
    try { await refreshAll({ keepScroll: true }); toast('已同步账本与工作区', 'ok', 1600) }
    catch (e) { toast('同步失败：' + e.message, 'err') }
  })
  $('btn-jump-bottom').addEventListener('click', () => {
    if (state.view !== 'chat') switchView('chat')
    scrollChatToBottom(true)
  })

  // 主视图标签
  for (const btn of document.querySelectorAll('.view-tabs .tab')) {
    btn.addEventListener('click', () => switchView(btn.dataset.view))
  }

  // 召回页工具栏
  $('btn-recall-run').addEventListener('click', () => runRecall($('recall-q').value))
  $('recall-q').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); runRecall(e.target.value) }
  })

  // 输入区发送与停止
  const say = $('say')
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); sendTurn() })
  $('btn-abort').addEventListener('click', abortActiveRun)
  say.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendTurn() }
  })
  say.addEventListener('input', () => {
    say.style.height = 'auto'
    say.style.height = Math.min(say.scrollHeight, 180) + 'px'
  })

  // 右侧抽屉标签
  for (const btn of document.querySelectorAll('.drawer-tabs .dtab')) {
    btn.addEventListener('click', () => switchDrawerTab(btn.dataset.tab))
  }

  // 规则表单
  $('rule-edit-cancel').addEventListener('click', cancelEditRule)
  $('form-rule').addEventListener('submit', async (e) => {
    e.preventDefault()
    const val = $('rule-val').value.trim()
    if (!val) return
    const editId = $('rule-edit-id').value.trim()
    const payload = { val, scope: $('rule-scope').value, priority: Number($('rule-priority').value || 5) }
    if (editId) payload.id = editId
    try {
      const r = await apiPost('/api/rules', payload)
      cancelEditRule()
      toast(editId ? `已追加覆盖规则 (${r.id || '#' + r.seq})` : `已写入规则 #${r.seq}`)
      await refreshAll({ keepScroll: true })
    } catch (err) { toast('写入规则失败：' + err.message, 'err') }
  })

  // 画像表单
  $('prof-edit-cancel').addEventListener('click', cancelEditProfile)
  $('form-profile').addEventListener('submit', async (e) => {
    e.preventDefault()
    const val = $('prof-val').value.trim()
    if (!val) return
    const editId = $('prof-edit-id').value.trim()
    const payload = { val, topic: $('prof-topic').value.trim() || 'general', level: Number($('prof-level').value) }
    if (editId) payload.id = editId
    try {
      const r = await apiPost('/api/profile', payload)
      cancelEditProfile()
      toast(editId ? `已追加覆盖画像 (${r.id || '#' + r.seq})` : `已写入画像 #${r.seq}`)
      await refreshAll({ keepScroll: true })
    } catch (err) { toast('写入画像失败：' + err.message, 'err') }
  })

  // 副循环按钮
  $('btn-consolidate').addEventListener('click', runConsolidation)
  $('btn-recover').addEventListener('click', runOrphanRecovery)

  // 分支面板创建分叉
  $('form-fork').addEventListener('submit', async (e) => {
    e.preventDefault()
    const name = $('fork-name').value.trim()
    if (!name) return
    const seqStr = $('fork-seq').value.trim()
    const payload = { name, switchTo: $('fork-switch').checked }
    if (seqStr !== '') payload.fromSeq = Number(seqStr)
    try {
      const r = await apiPost('/api/branches/fork', payload)
      $('fork-name').value = ''
      $('fork-seq').value = ''
      toast(`已创建分支 ${r.name} (@#${r.fromSeq})`)
      await refreshAll()
      setStatus(readyStatusText())
    } catch (err) { toast('创建分支失败：' + err.message, 'err') }
  })

  // 原始账本模式切换与工具栏
  for (const btn of document.querySelectorAll('#ledger-mode-tabs .seg-btn')) {
    btn.addEventListener('click', () => switchLedgerMode(btn.dataset.mode))
  }
  $('btn-raw-filter').addEventListener('click', () => {
    loadRawElys({ q: $('raw-q').value, tail: true, startLine: null })
  })
  $('raw-q').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      loadRawElys({ q: $('raw-q').value, tail: true, startLine: null })
    }
  })
  $('btn-raw-first').addEventListener('click', () => {
    loadRawElys({ tail: false, startLine: 1 })
  })
  $('btn-raw-prev').addEventListener('click', () => {
    const curStart = state.rawLedger.lastData?.startLine || 1
    loadRawElys({ tail: false, startLine: Math.max(1, curStart - state.rawLedger.limit) })
  })
  $('btn-raw-next').addEventListener('click', () => {
    const curEnd = state.rawLedger.lastData?.endLine || 0
    loadRawElys({ tail: false, startLine: curEnd + 1 })
  })
  $('btn-raw-tail').addEventListener('click', () => {
    loadRawElys({ tail: true, startLine: null })
  })
  $('btn-raw-wrap').addEventListener('click', () => {
    state.rawLedger.wrap = !state.rawLedger.wrap
    $('raw-code-box')?.classList.toggle('wrap', state.rawLedger.wrap)
    $('btn-raw-wrap').classList.toggle('active', state.rawLedger.wrap)
    $('btn-raw-wrap').setAttribute('aria-pressed', String(state.rawLedger.wrap))
  })
  $('btn-raw-wide').addEventListener('click', openRawLedgerModal)
  $('btn-raw-copy').addEventListener('click', async () => {
    const text = rawPageAsText(state.rawLedger.lastData)
    if (!text) return toast('当前页暂无内容可复制', 'warn', 1800)
    const ok = await copyText(text)
    toast(ok ? '已复制当前页 .elys 原文' : '复制失败', ok ? 'ok' : 'err', 1800)
  })

  // 结构化记录筛选
  $('btn-rec-load').addEventListener('click', loadRawRecords)
  $('rec-cls').addEventListener('change', loadRawRecords)
  $('rec-since').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadRawRecords() })

  // 审批弹窗按钮
  $('btn-approve-allow').addEventListener('click', () => resolveApproval(true))
  $('btn-approve-deny').addEventListener('click', () => resolveApproval(false))

  // 通用模态框关闭
  $('modal-close').addEventListener('click', closeModal)
  $('modal-backdrop').addEventListener('click', (e) => { if (e.target === $('modal-backdrop')) closeModal() })

  // 全局快捷键
  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey
    const k = String(e.key || '').toLowerCase()
    if (mod && k === 'k') {
      e.preventDefault(); $('q').focus(); $('q').select()
    } else if (mod && e.key === ';') {
      e.preventDefault(); toggleSideChat()
    } else if (mod && !e.shiftKey && k === 'o') {
      e.preventDefault(); pickWorkspace()
    } else if (mod && !e.shiftKey && e.key === ',') {
      e.preventDefault(); openSettingsModal()
    } else if (mod && k === 'b') {
      e.preventDefault()
      if (e.shiftKey) toggleDrawer()
      else toggleRail()
    } else if (mod && !e.shiftKey && k === 'n') {
      e.preventDefault(); openForkModal(null)
    } else if ((mod && e.key === '/') || (!mod && !e.altKey && e.key === '?' && !isEditableTarget(e.target))) {
      e.preventDefault(); openShortcutsModal()
    } else if (e.key === 'Escape') {
      if (!$('approval-backdrop').classList.contains('hidden')) {
        e.preventDefault(); resolveApproval(false)
      } else if (!$('modal-backdrop').classList.contains('hidden')) {
        e.preventDefault(); closeModal()
      } else if (state.sideChat.streaming) {
        e.preventDefault(); abortActiveRun()
      } else if (state.streaming) {
        e.preventDefault(); abortActiveRun()
      } else if (state.sideChat.open) {
        e.preventDefault(); toggleSideChat(false)
      }
    }
  })
}

/* ==================== 启动 ==================== */

applyPanelStates()
bindEvents()

;(async () => {
  if (DESKTOP?.getVersion) {
    DESKTOP.getVersion()
      .then((v) => {
        if (v) {
          state.desktopVersion = String(v)
          renderStatusBar()
        }
      })
      .catch(() => {})
  }
  try {
    await refreshAll()
    setStatus(readyStatusText())
  } catch (e) {
    setStatus('载入失败：' + e.message, true)
    toast('初始化失败：' + e.message, 'err', 5000)
  }
})()
