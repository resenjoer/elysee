// app.js —— 原生 JS，无框架
//
// 三条约定：
//   1. 只读优先：先看清发生了什么
//   2. 每个请求失败都在界面上显形，不静默
//   3. 所有文本用 textContent，不用 innerHTML（防注入、也防自己的数据里有 HTML）

const $ = (id) => document.getElementById(id)
const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== undefined) n.textContent = text
  return n
}

const state = { turns: [], active: null }

async function api(path) {
  const r = await fetch(path)
  if (!r.ok) throw new Error(`${path} → ${r.status}`)
  return r.json()
}

/* ---------- 顶栏统计 ---------- */

async function loadState() {
  const s = await api('/api/state')
  const x = s.summary
  const stats = $('stats')
  stats.textContent = ''
  const add = (label, value) => {
    const b = el('b', null, String(value))
    stats.append(label + ' ', b, '   ')
  }
  add('seq', x.lastSeq)
  add('回合', x.turns)
  add('调用', x.calls)
  add('语义', x.semantic)
  add('规则', x.rules)
  $('file').textContent = s.file + (s.exists ? '' : '（不存在）')

  if (s.rules?.length) {
    stats.title = '规则：\n' + s.rules.map((r) => `· ${r.val}`).join('\n')
  }
  return s
}

/* ---------- 回合列表 ---------- */

async function loadTurns() {
  const { turns } = await api('/api/turns?limit=80')
  state.turns = turns
  const box = $('turns')
  box.textContent = ''
  if (!turns.length) {
    box.append(el('div', 'list-empty', '账本里还没有回合'))
    return
  }
  for (const t of turns) {
    const row = el('div', 'turn')
    row.dataset.id = t.id

    const head = el('div', 'turn-head')
    head.append(el('span', 'turn-seq', '#' + t.seq))
    row.append(head)

    row.append(el('div', 'turn-text', t.user || t.assistant || '(空)'))

    const meta = el('div', 'turn-meta')
    if (t.calls.length) meta.append(el('span', 'badge', `${t.calls.length} 调用`))
    const bad = t.calls.filter((c) => c.status === 'err').length
    if (bad) meta.append(el('span', 'badge err', `${bad} 失败`))
    if (t.stop) meta.append(el('span', null, t.stop.split(' ')[0].replace('stop=', '')))
    row.append(meta)

    row.addEventListener('click', () => selectTurn(t.id))
    box.append(row)
  }
  if (!state.active && turns.length) selectTurn(turns[0].id)
}

/* ---------- 详情 ---------- */

function selectTurn(id) {
  state.active = id
  for (const n of document.querySelectorAll('.turn')) {
    n.classList.toggle('active', n.dataset.id === id)
  }
  const t = state.turns.find((x) => x.id === id)
  renderDetail(t)
}

function renderDetail(t) {
  const box = $('detail')
  box.textContent = ''
  if (!t) return

  const head = el('div', 'block')
  head.append(el('h2', null, `回合 ${t.id} · seq ${t.seq}`))
  if (t.stop) head.append(el('div', 'prose', t.stop))
  box.append(head)

  if (t.user) {
    const b = el('div', 'block')
    b.append(el('h2', null, '用户'))
    b.append(el('div', 'prose user', t.user))
    box.append(b)
  }

  if (t.calls.length) {
    const b = el('div', 'block')
    b.append(el('h2', null, `工具调用 ${t.calls.length}`))
    for (const c of t.calls) {
      const card = el('div', 'call')
      const h = el('div', 'call-head')
      h.append(el('span', 'call-tool', c.tool))
      h.append(el('span', `badge ${c.status === 'ok' ? 'ok' : c.status === 'err' ? 'err' : ''}`, c.status))
      if (c.ref) h.append(el('span', 'badge', '→ ' + c.ref))
      card.append(h)
      const args = JSON.stringify(c.args || {})
      if (args && args !== '{}') card.append(el('div', 'call-args', args))
      if (c.result) card.append(el('div', 'call-result', c.result))
      b.append(card)
    }
    box.append(b)
  }

  if (t.assistant) {
    const b = el('div', 'block')
    b.append(el('h2', null, '助手'))
    b.append(el('div', 'prose assistant', t.assistant))
    box.append(b)
  }

  if (t.events?.length) {
    const b = el('div', 'block')
    b.append(el('h2', null, `事件 ${t.events.length}`))
    for (const e of t.events) {
      b.append(el('div', 'call-result', `[${e.kind}] ${e.src || ''} ${e.detail || ''}`))
    }
    box.append(b)
  }
}

/* ---------- 召回 ---------- */

async function doSearch(q) {
  if (!q.trim()) return
  const box = $('detail')
  box.textContent = ''
  const b = el('div', 'block')
  b.append(el('h2', null, `召回：${q}`))
  try {
    const { items } = await api('/api/recall?q=' + encodeURIComponent(q))
    if (!items.length) {
      b.append(el('div', 'prose', '没有命中（说明这段记忆还没被巩固，或词没对上）'))
    } else {
      for (const it of items) {
        const row = el('div', 'recall-item')
        row.append(el('span', null, it.id + '  '))
        row.append(el('span', null, it.preview))
        row.append(el('span', 'why', `  [${it.why}] `))
        row.append(el('span', 'path', it.path))
        b.append(row)
      }
    }
  } catch (e) {
    b.append(el('div', 'prose', '检索失败：' + e.message))
  }
  box.append(b)
}

/* ---------- 启动 ---------- */

$('q').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doSearch(e.target.value)
})

;(async () => {
  try {
    await loadState()
    await loadTurns()
  } catch (e) {
    $('stats').textContent = '载入失败：' + e.message
  }
})()

/* ---------- 发送 ---------- */

const say = $('say')
const sendBtn = $('send')
const cstatus = $('cstatus')

async function send() {
  const text = say.value.trim()
  if (!text) return
  sendBtn.disabled = true
  cstatus.textContent = '发送中…'
  try {
    const r = await fetch('/api/turn', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    })
    const j = await r.json()
    if (!j.ok) throw new Error(j.error || ('HTTP ' + r.status))
    cstatus.textContent = `${j.steps} 步 · ${j.stop}`
    say.value = ''
    await loadState()
    await loadTurns()
    if (j.turnId) selectTurn(j.turnId)
  } catch (e) {
    cstatus.textContent = '失败：' + e.message
  } finally {
    sendBtn.disabled = false
  }
}

$('composer').addEventListener('submit', (e) => { e.preventDefault(); send() })
say.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
})
say.addEventListener('input', () => {
  say.style.height = 'auto'
  say.style.height = Math.min(say.scrollHeight, 160) + 'px'
})
