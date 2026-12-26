#!/usr/bin/env node
// pre-invocation-pulse.mjs —— Antigravity Lifecycle Hook：跨窗口双游标脉冲
//
// 两个事件：
//   PreInvocation（invocationNum === 0）：分发"别人动了"的差分（账本新增 + 隔壁会话活动）
//   Stop：回合结束自锁游标（把本轮自己写的账本序号记下来，下一轮不回喂自己）
//
// 输出严格 protojson：一行 JSON，只有两种形状
//   {}                                       —— 不注入
//   {"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}
//
// 任何异常 → fail-open 输出 {} 并以 0 退出（绝不打断宿主）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE_DIR = process.env.ELYS_MCP_DIR || path.join(HERE, 'ledgers');
const SESSION_ROOT = process.env.ELYS_SESSION_ROOT || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const CURSOR_FILE = path.join(BASE_DIR, 'window-cursors.json');
const SESSION_INDEX_FILE = path.join(BASE_DIR, 'sessions-index.json');
const INDEX_FILE = path.join(BASE_DIR, 'index.sqlite');
const require = createRequire(import.meta.url);

const MAX_NEW_RECORDS_INLINE = 3;
const MAX_INLINE_CHARS = 600;
const MAX_PULSE_CHARS = 900;
const PEER_CHUNK_BYTES = 16384;
const PEER_MAX_BYTES = 262144;
const MAX_PEERS = 3;
const SUMMARY_CHARS = 30;

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function readStdin() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    return null;
  }
  if (!raw || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/* ---------- 游标 ---------- */

function loadCursors() {
  try {
    if (!fs.existsSync(CURSOR_FILE)) return {};
    const j = JSON.parse(fs.readFileSync(CURSOR_FILE, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {}; // 损坏 → fail-open
  }
}

function saveCursors(obj) {
  try {
    fs.mkdirSync(BASE_DIR, { recursive: true });
    const tmp = `${CURSOR_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, CURSOR_FILE);
  } catch {
    // 写失败不影响主流程（fail-open）
  }
}

/* ---------- 账本快照 ---------- */

function listLedgerFiles() {
  try {
    return fs.readdirSync(BASE_DIR).filter((f) => f.endsWith('.elys')).map((f) => ({
      ns: f.slice(0, -'.elys'.length),
      file: path.join(BASE_DIR, f),
    }));
  } catch {
    return [];
  }
}

/** 解析一行 ELYS 记录（只取脉冲需要的字段） */
function parseLedgerLine(line) {
  const m = line.match(/^(\d+)\s+cls=(\S+)\s+([\s\S]*)$/);
  if (!m) return null;
  const seq = Number(m[1]);
  const cls = m[2].split('/')[0];
  const rest = m[3];
  const vm = rest.match(/val:s="([\s\S]*)"\s*(?:end\s*)?$/);
  let text = vm ? vm[1].replace(/\\r\\n|\\n|\\r/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\') : '';
  let tags = [];
  const tm = text.match(/^\[(?:fact|note)\|ts=\d+\|tags=([^\]]*)\]\s?([\s\S]*)$/);
  if (tm) {
    tags = tm[1].split(',').map((s) => s.trim()).filter(Boolean);
    text = tm[2];
  }
  return { seq, cls, text, tags };
}

function readLedger(ns, file) {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { lastSeq: 0, records: [] };
  }
  const records = [];
  let lastSeq = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith('elys/')) continue;
    const rec = parseLedgerLine(line);
    if (!rec) continue;
    records.push(rec);
    if (rec.seq > lastSeq) lastSeq = rec.seq;
  }
  return { lastSeq, records };
}

function snapshotLedgers() {
  const snap = {};
  for (const { ns, file } of listLedgerFiles()) {
    const { lastSeq } = readLedger(ns, file);
    snap[ns] = lastSeq;
  }
  return snap;
}

/* ---------- 会话快照（只 stat，不读内容） ---------- */

function transcriptPath(convId) {
  return path.join(SESSION_ROOT, convId, '.system_generated', 'logs', 'transcript.jsonl');
}

function snapshotSessions() {
  const snap = {};
  let dirs = [];
  try {
    dirs = fs.readdirSync(SESSION_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return snap;
  }
  for (const convId of dirs) {
    try {
      const st = fs.statSync(transcriptPath(convId));
      snap[convId] = { size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      // 该会话没有 transcript → 跳过
    }
  }
  return snap;
}

/* ---------- 隔壁会话摘要 ---------- */

function stripWrappers(content) {
  let t = String(content || '');
  t = t.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, ' ');
  t = t.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, ' ');
  const m = t.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (m) t = m[1];
  t = t.replace(/<USER_SETTINGS_CHANGE[\s\S]*$/g, ' ');
  t = t.replace(/<ADDITIONAL_METADATA[\s\S]*$/g, ' ');
  t = t.replace(/<[^>]+>/g, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

function lastUserExplicit(file) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return null;
  }
  if (size <= 0) return null;

  let fd;
  try {
    fd = fs.openSync(file, 'r');
    let window = Math.min(PEER_CHUNK_BYTES, size);
    while (window > 0) {
      const start = size - window;
      const buf = Buffer.alloc(window);
      let read = 0;
      while (read < window) {
        const n = fs.readSync(fd, buf, read, window - read, start + read);
        if (n <= 0) break;
        read += n;
      }
      const data = buf.subarray(0, read);
      const lines = data.toString('utf8').split('\n');
      let firstComplete = start === 0;
      if (!firstComplete) {
        try {
          const probe = Buffer.alloc(1);
          const n = fs.readSync(fd, probe, 0, 1, start - 1);
          firstComplete = n === 1 && probe[0] === 0x0a;
        } catch {
          firstComplete = false;
        }
      }
      if (!firstComplete) lines.shift();
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const j = JSON.parse(line);
          if (j && j.type === 'USER_INPUT' && j.source === 'USER_EXPLICIT' && typeof j.content === 'string') {
            return j.content;
          }
        } catch {
          // 被截断的行或非 JSON
        }
      }
      if (start === 0 || window >= PEER_MAX_BYTES) break;
      window = Math.min(size, PEER_MAX_BYTES, window + PEER_CHUNK_BYTES);
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  return null;
}

function sqliteIndexTitle(convId) {
  if (!fs.existsSync(INDEX_FILE)) return '';
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(INDEX_FILE, { readOnly: true });
    try {
      const row = db.prepare('SELECT title FROM sessions WHERE conv_id = ?').get(convId);
      return row && typeof row.title === 'string' ? row.title : '';
    } finally {
      try { db.close(); } catch { /* ignore close errors */ }
    }
  } catch {
    return '';
  }
}

function indexTitle(convId) {
  const sqliteTitle = sqliteIndexTitle(convId);
  if (sqliteTitle) return sqliteTitle;
  try {
    const j = JSON.parse(fs.readFileSync(SESSION_INDEX_FILE, 'utf8'));
    const t = j?.sessions?.[convId]?.title;
    return typeof t === 'string' ? t : '';
  } catch {
    return '';
  }
}

function peerSummary(convId) {
  const file = transcriptPath(convId);
  const content = lastUserExplicit(file);
  if (content) {
    const s = stripWrappers(content);
    if (s) return s.slice(0, SUMMARY_CHARS);
  }
  const t = stripWrappers(indexTitle(convId));
  return t ? t.slice(0, SUMMARY_CHARS) : '';
}

/* ---------- 主逻辑 ---------- */

function computeLedgerDiff(cursors) {
  const ledgers = snapshotLedgers();
  const prev = cursors?.ledgers || {};
  const added = [];
  for (const { ns, file } of listLedgerFiles()) {
    const after = Number(prev[ns] || 0);
    const last = ledgers[ns] || 0;
    if (last <= after) continue;
    const { records } = readLedger(ns, file);
    for (const rec of records) {
      if (rec.seq > after) added.push({ ns, ...rec });
    }
  }
  return { ledgers, added };
}

function renderLedgerDiff(added) {
  if (!added.length) return '';
  const totalChars = added.reduce((n, r) => n + `[MEM ${r.ns}#${r.seq}] ${r.text}`.length + 1, 0);
  if (added.length <= MAX_NEW_RECORDS_INLINE && totalChars <= MAX_INLINE_CHARS) {
    return added.map((r) => `[MEM ${r.ns}#${r.seq}] ${String(r.text).slice(0, 300)}`).join('\n');
  }
  // 太多 → 目录戳
  const byNs = new Map();
  for (const r of added) {
    const cur = byNs.get(r.ns) || { count: 0, from: r.seq, to: r.seq, tags: new Map() };
    cur.count += 1;
    cur.to = Math.max(cur.to, r.seq);
    cur.from = Math.min(cur.from, r.seq);
    for (const t of r.tags) cur.tags.set(t, (cur.tags.get(t) || 0) + 1);
    byNs.set(r.ns, cur);
  }
  const lines = [];
  for (const [ns, v] of byNs) {
    const top = [...v.tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => t).join(',');
    lines.push(`[MEM ${ns} +${v.count} (seq ${v.from}..${v.to}) tags=${top || '-'}]`);
  }
  return lines.join('\n');
}

function computePeerDiff(cursors, conversationId) {
  const snap = snapshotSessions();
  const prev = cursors?.peers || {};
  const grown = [];
  for (const [convId, info] of Object.entries(snap)) {
    if (convId === conversationId) continue;
    const before = prev[convId];
    const beforeSize = typeof before === 'number' ? before : (before && before.size) || 0;
    if (info.size > beforeSize) grown.push({ convId, size: info.size, delta: info.size - beforeSize, mtimeMs: info.mtimeMs });
  }
  grown.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { snap, grown };
}

function renderPeerDiff(grown) {
  const lines = [];
  for (const g of grown) {
    const summary = peerSummary(g.convId);
    if (!summary) continue; // 无 USER_EXPLICIT（子代理噪声）→ 跳过
    const kb = (g.delta / 1024).toFixed(1);
    lines.push(`[PEER conv=${g.convId.slice(0, 8)} +${kb}KB latest="${summary}"]`);
    if (lines.length >= MAX_PEERS) break;
  }
  return lines.join('\n');
}

function peersBaseline(snap) {
  const out = {};
  for (const [convId, info] of Object.entries(snap)) out[convId] = info.size;
  return out;
}

function main() {
  const input = readStdin();
  if (!input || typeof input !== 'object') return out({});

  const conversationId = typeof input.conversationId === 'string' ? input.conversationId : '';
  const event = typeof input.hookEventName === 'string' ? input.hookEventName : '';
  if (!conversationId) return out({});

  // 快速门控：工具循环里的后续 model call 一律不看盘
  if (event === 'PreInvocation' && Number(input.invocationNum || 0) !== 0) return out({});

  const cursors = loadCursors();
  const cur = cursors[conversationId];

  if (event === 'Stop') {
    const ledgers = snapshotLedgers();
    const peers = (cur && cur.peers) ? cur.peers : peersBaseline(snapshotSessions());
    cursors[conversationId] = {
      ledgers,
      peers,
    };
    saveCursors(cursors);
    return out({});
  }

  if (event !== 'PreInvocation') return out({});

  // 第一次出现的新窗口：只建基线，绝不灌旧历史
  if (!cur) {
    const snap = snapshotSessions();
    cursors[conversationId] = { ledgers: snapshotLedgers(), peers: peersBaseline(snap) };
    saveCursors(cursors);
    return out({});
  }

  const { ledgers, added } = computeLedgerDiff(cur);
  const ledgerText = renderLedgerDiff(added);
  const { snap, grown } = computePeerDiff(cur, conversationId);
  const peerText = renderPeerDiff(grown);

  if (!ledgerText && !peerText) {
    cursors[conversationId] = { ledgers, peers: peersBaseline(snap) };
    saveCursors(cursors);
    return out({});
  }

  let text = `[ELYS-PULSE]\n${[ledgerText, peerText].filter(Boolean).join('\n')}`;
  if (text.length > MAX_PULSE_CHARS) text = text.slice(0, MAX_PULSE_CHARS);

  cursors[conversationId] = { ledgers, peers: peersBaseline(snap) };
  saveCursors(cursors);

  return out({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
}

try {
  main();
} catch {
  out({}); // fail-open
}
process.exitCode = 0;
