#!/usr/bin/env node
// elys-mcp.mjs -- Elysee streaming memory library over MCP stdio.
// Zero third-party dependencies; stdout is reserved for JSON-RPC.

import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { ElysStore } from '../store.mjs';

const TOOL_NAME = 'elys_memory';
const NS_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const MAX_READ_CHARS = 6000;
const MAX_STATE_CONTENT = 8000;
const MAX_SLICE_CHARS = 6000;
const DEFAULT_SLICE_CHARS = 4000;
const DEFAULT_RADIUS = 3;
const MAX_BACKUPS = 20;
const NOTE_PREFIX_RE = /^\[(fact|note)\|ts=(\d+)\|tags=([^\]]*)\] ?([\s\S]*)$/;

const BASE_DIR = process.env.ELYS_MCP_DIR
  ? path.resolve(process.env.ELYS_MCP_DIR)
  : path.join(import.meta.dirname, 'ledgers');
const HISTORY_DIR = path.join(BASE_DIR, 'state-history');
const SESSION_INDEX_FILE = path.join(BASE_DIR, 'sessions-index.json');
const SESSION_ROOT = process.env.ELYS_SESSION_ROOT
  ? path.resolve(process.env.ELYS_SESSION_ROOT)
  : 'C:\\Users\\18020\\.gemini\\antigravity\\brain';
const CONV_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const DEFAULT_SESSION_RADIUS = 2;
const SESSION_TURN_MAX_CHARS = 800;
const DEFAULT_SESSION_LIMIT = 20;
const MAX_SESSION_LIMIT = 50;
const MAX_SESSION_LIST_CHARS = 3000;
const MAX_SESSION_SLICE_SESSIONS = 3;

const recordsCache = new Map();
let tmpCounter = 0;

const TOOL_DEF = {
  name: TOOL_NAME,
  description:
    'Elysee 流式记忆库。action=read_state 读取连贯状态与未消化事件；append 追加 fact/note；commit_state 备份并原子更新 state.md；slice 按关键词取前后文、按时间序返回；rollback 回滚到最新状态备份；session_list 列出 Antigravity 历史会话；session_slice 在历史会话中按关键词检索。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'read_state',
          'append',
          'commit_state',
          'slice',
          'rollback',
          'session_list',
          'session_slice',
        ],
        description: '要执行的动作',
      },
      namespace: {
        type: 'string',
        pattern: '^[a-zA-Z0-9_-]{1,32}$',
        description: '记忆命名空间（read_state/append/commit_state/slice/rollback 必填；session_* 不需要）',
      },
      text: { type: 'string', description: 'append：要追加的文本' },
      kind: {
        type: 'string',
        enum: ['fact', 'note'],
        description: 'append：fact 或 note，默认 fact',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'append：标签列表',
      },
      content: {
        type: 'string',
        maxLength: MAX_STATE_CONTENT,
        description: 'commit_state：新的 state 正文（≤8000 字符）',
      },
      cursor_seq: {
        type: 'number',
        minimum: 0,
        description: 'commit_state：已消化的最新 seq',
      },
      keywords: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: 5,
        description: 'slice / session_slice：1~5 个关键词（不区分大小写子串匹配）',
      },
      radius: {
        type: 'number',
        minimum: 0,
        description: 'slice（默认 3）/ session_slice（默认 2）：命中前后各带几条',
      },
      max_chars: {
        type: 'number',
        minimum: 1,
        maximum: MAX_SLICE_CHARS,
        description: 'slice / session_slice：输出字符上限，默认 4000，最大 6000',
      },
      only_fact: {
        type: 'boolean',
        description: 'slice：是否只返回 fact',
      },
      limit: {
        type: 'number',
        minimum: 1,
        maximum: MAX_SESSION_LIMIT,
        description: 'session_list：最多返回多少场有效会话，默认 20，上限 50',
      },
      conv_id: {
        type: 'string',
        pattern: '^[a-zA-Z0-9_-]{4,64}$',
        description: 'session_slice：可选，限定只查某一场会话',
      },
      newest_first: {
        type: 'boolean',
        description: 'session_slice：优先保留最新命中（默认 true）',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

function ledgerPath(ns) {
  return path.join(BASE_DIR, `${ns}.elys`);
}

function statePath(ns) {
  return path.join(BASE_DIR, `${ns}.state.md`);
}

function ensureBaseDir() {
  fs.mkdirSync(BASE_DIR, { recursive: true });
}

function send(obj) {
  try {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  } catch {
    // The client may already have closed; nothing useful to do here.
  }
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

function loadRecords(ns) {
  const file = ledgerPath(ns);
  if (!fs.existsSync(file)) {
    recordsCache.delete(ns);
    return [];
  }
  const stat = fs.statSync(file);
  const cached = recordsCache.get(ns);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.records;

  const store = ElysStore.open(file);
  let records;
  try {
    records = store.readAll();
  } finally {
    store.close();
  }
  recordsCache.set(ns, { mtimeMs: stat.mtimeMs, records });
  return records;
}

function parseCursor(text) {
  if (!text) return 0;
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const m = firstLine.match(/cursor_seq:\s*(\d+)/);
  return m ? Number(m[1]) : 0;
}

function recordText(rec) {
  if (rec.cls === 'note' && typeof rec.val === 'string') return rec.val;
  return JSON.stringify(rec);
}

function parseNoteRecord(rec) {
  if (typeof rec.val !== 'string') return null;
  const m = rec.val.match(NOTE_PREFIX_RE);
  if (m) {
    return {
      kind: m[1],
      ts: Number(m[2]),
      tags: m[3] ? m[3].split(',').filter(Boolean) : [],
      text: m[4],
    };
  }
  return {
    kind: rec.role === 'assistant' ? 'note' : 'fact',
    ts: null,
    tags: [],
    text: rec.val,
  };
}

function normalizeTags(tags) {
  if (tags === undefined) return [];
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string')) {
    throw new Error('tags 必须是字符串数组');
  }
  return tags.filter((t) => t.length > 0);
}

function readStateAction(ns) {
  const records = loadRecords(ns);
  const file = statePath(ns);
  const state = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const cursor = parseCursor(state);
  const latest = records.reduce(
    (max, rec) => (Number.isInteger(rec.seq) && rec.seq > max ? rec.seq : max),
    0,
  );
  const fresh = records.filter((rec) => Number.isInteger(rec.seq) && rec.seq > cursor);
  const pending = fresh.length;

  const parts = [state.trimEnd() || '（尚无 state.md）', '', `## 未消化事件 (${pending})`];
  if (pending === 0) parts.push('（无）');
  else {
    for (const rec of fresh) parts.push(`#${rec.seq} ${recordText(rec)}`);
  }

  const meta = `\n---\ncursor_seq: ${cursor}\nlatest_seq: ${latest}\npending: ${pending}`;
  const room = MAX_READ_CHARS - meta.length;
  let body = parts.join('\n');
  if (body.length > room) {
    const marker = '\n…（内容过长，已截断）';
    if (room > marker.length) body = body.slice(0, room - marker.length) + marker;
    else body = body.slice(0, Math.max(0, room));
  }
  return body + meta;
}

function appendAction(ns, args) {
  if (typeof args.text !== 'string') throw new Error('text 必须是字符串');
  const kind = args.kind === undefined ? 'fact' : args.kind;
  if (kind !== 'fact' && kind !== 'note') throw new Error('kind 只能是 fact 或 note');
  const tags = normalizeTags(args.tags);
  const ts = Date.now();
  const val = `[${kind}|ts=${ts}|tags=${tags.join(',')}] ${args.text}`;
  const rec = {
    cls: 'note',
    role: kind === 'fact' ? 'user' : 'assistant',
    val,
  };

  ensureBaseDir();
  const file = ledgerPath(ns);
  const store = fs.existsSync(file) ? ElysStore.open(file) : ElysStore.create(file);
  let seq;
  try {
    seq = store.append(rec, { validate: true });
  } finally {
    store.close();
  }
  recordsCache.delete(ns);
  return `${ns}#${seq}`;
}

function sliceAction(ns, args) {
  const rawKeywords = args.keywords;
  if (
    !Array.isArray(rawKeywords) ||
    rawKeywords.length < 1 ||
    rawKeywords.length > 5 ||
    rawKeywords.some((k) => typeof k !== 'string' || k.length === 0)
  ) {
    throw new Error('keywords 必须是 1~5 个非空字符串');
  }
  const keywords = rawKeywords.map((k) => k.toLowerCase());

  let radius = args.radius === undefined ? DEFAULT_RADIUS : args.radius;
  if (typeof radius !== 'number' || !Number.isInteger(radius) || radius < 0) {
    throw new Error('radius 必须是非负整数');
  }

  let maxChars = args.max_chars === undefined ? DEFAULT_SLICE_CHARS : args.max_chars;
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars) || maxChars <= 0) {
    throw new Error('max_chars 必须是正数');
  }
  maxChars = Math.floor(maxChars);
  if (maxChars > MAX_SLICE_CHARS) maxChars = MAX_SLICE_CHARS;

  const onlyFact = args.only_fact === undefined ? false : args.only_fact;
  if (typeof onlyFact !== 'boolean') throw new Error('only_fact 必须是布尔值');

  const records = loadRecords(ns).filter((rec) => rec.cls === 'note' && typeof rec.val === 'string');
  const entries = records
    .map((rec) => ({ rec, parsed: parseNoteRecord(rec) }))
    .filter((e) => e.parsed && (!onlyFact || e.parsed.kind === 'fact'))
    .sort((a, b) => a.rec.seq - b.rec.seq);

  if (entries.length === 0) return '未找到匹配的记录。'.slice(0, maxChars);

  const hits = [];
  entries.forEach((entry, index) => {
    const haystack = `${entry.parsed.text} ${entry.parsed.tags.join(' ')}`.toLowerCase();
    if (keywords.some((keyword) => haystack.includes(keyword))) hits.push(index);
  });
  if (hits.length === 0) return '未找到匹配的记录。'.slice(0, maxChars);

  const intervals = [];
  for (const hit of hits) {
    const start = Math.max(0, hit - radius);
    const end = Math.min(entries.length - 1, hit + radius);
    const last = intervals[intervals.length - 1];
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else intervals.push({ start, end });
  }

  let out = '';
  for (let i = 0; i < intervals.length; i++) {
    if (i > 0) {
      const separator = '\n---\n';
      if (out.length + separator.length > maxChars) break;
      out += separator;
    }
    for (let j = intervals[i].start; j <= intervals[i].end; j++) {
      const line = `#${entries[j].rec.seq} ${entries[j].rec.val}`;
      const prefix = out.length > 0 && !out.endsWith('\n') ? '\n' : '';
      if (out.length + prefix.length + line.length <= maxChars) {
        out += prefix + line;
      } else {
        const remaining = maxChars - out.length - prefix.length;
        if (remaining > 0) out += prefix + line.slice(0, remaining);
        return out;
      }
    }
  }
  return out;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function backupPattern(ns) {
  return new RegExp(
    `^${escapeRegExp(ns)}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z\\.md$`,
  );
}

function listBackups(ns) {
  if (!fs.existsSync(HISTORY_DIR)) return [];
  const re = backupPattern(ns);
  return fs.readdirSync(HISTORY_DIR).filter((name) => re.test(name)).sort();
}

function atomicWrite(file, data) {
  ensureBaseDir();
  tmpCounter += 1;
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${tmpCounter}`;
  fs.writeFileSync(tmp, data, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure; report the original error.
    }
    throw err;
  }
}

function makeBackup(ns) {
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  let ts = Date.now();
  let name;
  do {
    const stamp = new Date(ts).toISOString().replace(/[:.]/g, '-');
    name = `${ns}-${stamp}.md`;
    ts += 1;
  } while (fs.existsSync(path.join(HISTORY_DIR, name)));

  fs.copyFileSync(statePath(ns), path.join(HISTORY_DIR, name));
  const backups = listBackups(ns);
  while (backups.length > MAX_BACKUPS) {
    const old = backups.shift();
    if (!old) break;
    try {
      fs.unlinkSync(path.join(HISTORY_DIR, old));
    } catch {
      // A backup cleanup failure should not fail the commit.
    }
  }
  return name;
}

function commitStateAction(ns, args) {
  if (typeof args.content !== 'string') throw new Error('content 必须是字符串');
  if (args.content.length > MAX_STATE_CONTENT) {
    throw new Error(`content 超过 ${MAX_STATE_CONTENT} 字符上限`);
  }
  if (
    typeof args.cursor_seq !== 'number' ||
    !Number.isInteger(args.cursor_seq) ||
    args.cursor_seq < 0
  ) {
    throw new Error('cursor_seq 必须是非负整数');
  }

  ensureBaseDir();
  let backupName = null;
  if (fs.existsSync(statePath(ns))) backupName = makeBackup(ns);

  const data = `<!-- cursor_seq: ${args.cursor_seq} -->\n${args.content}\n`;
  atomicWrite(statePath(ns), data);
  return `committed: ${ns}.state.md\ncursor_seq: ${args.cursor_seq}${
    backupName ? `\nbackup: ${backupName}` : ''
  }`;
}

function rollbackAction(ns) {
  const backups = listBackups(ns);
  if (backups.length === 0) throw new Error('没有可回滚的备份');
  const latest = backups[backups.length - 1];
  const data = fs.readFileSync(path.join(HISTORY_DIR, latest), 'utf8');
  atomicWrite(statePath(ns), data);
  return `restored: ${ns}.state.md\nbackup: ${latest}\ncursor_seq: ${parseCursor(data)}`;
}

function cleanUserContent(content) {
  return content
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<\/?USER_REQUEST>/g, '')
    .trim();
}

function extractSessionTurn(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (
    obj.type === 'USER_INPUT' &&
    obj.source === 'USER_EXPLICIT' &&
    typeof obj.content === 'string'
  ) {
    const text = cleanUserContent(obj.content);
    if (!text) return null;
    return { role: 'user', text };
  }
  if (
    obj.type === 'PLANNER_RESPONSE' &&
    obj.source === 'MODEL' &&
    typeof obj.content === 'string' &&
    obj.content.trim().length > 0
  ) {
    return { role: 'assistant', text: obj.content.trim() };
  }
  return null;
}

function loadSessionIndex() {
  if (!fs.existsSync(SESSION_INDEX_FILE)) {
    return { index: { version: 1, sessions: {} }, changed: false };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(SESSION_INDEX_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('bad sessions index');
    }
    if (!raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions)) {
      raw.sessions = {};
      raw.version = 1;
      return { index: raw, changed: true };
    }
    if (raw.version !== 1) {
      raw.version = 1;
      return { index: raw, changed: true };
    }
    return { index: raw, changed: false };
  } catch {
    return { index: { version: 1, sessions: {} }, changed: true };
  }
}

function listSessionFiles() {
  const found = [];
  let names;
  try {
    names = fs.readdirSync(SESSION_ROOT);
  } catch {
    return found;
  }
  for (const convId of names) {
    const convDir = path.join(SESSION_ROOT, convId);
    let dirStat;
    try {
      dirStat = fs.statSync(convDir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) continue;
    const file = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    found.push({ convId, file, stat });
  }
  return found;
}

function syncOneSession(index, convId, file, listedStat) {
  const old = index.sessions[convId];
  if (
    old &&
    old.file === file &&
    old.size === listedStat.size &&
    old.mtimeMs === listedStat.mtimeMs
  ) {
    return false;
  }

  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (old && old.file === file && old.size === stat.size && old.mtimeMs === stat.mtimeMs) {
      return false;
    }

    const oldNext = old ? old.nextOffset : undefined;
    let entry;
    if (
      !old ||
      old.file !== file ||
      typeof oldNext !== 'number' ||
      !Number.isFinite(oldNext) ||
      stat.size < oldNext
    ) {
      entry = {
        file,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        nextOffset: 0,
        title: '',
        updated_at: '',
        turns: [],
      };
    } else {
      entry = {
        file,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        nextOffset: oldNext,
        title: typeof old.title === 'string' ? old.title : '',
        updated_at: typeof old.updated_at === 'string' ? old.updated_at : '',
        turns: Array.isArray(old.turns) ? old.turns.slice() : [],
      };
    }

    const start = entry.nextOffset;
    if (stat.size > start) {
      const length = stat.size - start;
      const buf = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const n = fs.readSync(fd, buf, read, length - read, start + read);
        if (n <= 0) break;
        read += n;
      }
      const data = buf.subarray(0, read);
      let pos = 0;
      let lastGood = start;
      while (true) {
        const nl = data.indexOf(0x0a, pos);
        if (nl === -1) break;
        const lineLen = nl - pos;
        const lineStart = start + pos;
        if (lineLen === 0) {
          pos = nl + 1;
          lastGood = start + pos;
          continue;
        }
        const lineText = data.subarray(pos, nl).toString('utf8');
        if (!lineText.trim()) {
          pos = nl + 1;
          lastGood = start + pos;
          continue;
        }
        let obj;
        try {
          obj = JSON.parse(lineText);
        } catch {
          break;
        }

        const extracted = extractSessionTurn(obj);
        if (extracted) {
          const ts = typeof obj.created_at === 'string' ? obj.created_at : '';
          const step = typeof obj.step_index === 'number' ? obj.step_index : null;
          entry.turns.push({
            step,
            offset: lineStart,
            len: lineLen,
            role: extracted.role,
            ts,
          });
          if (extracted.role === 'user' && !entry.title) {
            entry.title = extracted.text.slice(0, 50);
          }
          if (typeof obj.created_at === 'string') entry.updated_at = obj.created_at;
        }
        pos = nl + 1;
        lastGood = start + pos;
      }
      entry.nextOffset = lastGood;
    }

    entry.size = stat.size;
    entry.mtimeMs = stat.mtimeMs;
    index.sessions[convId] = entry;
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

function syncSessionIndex() {
  const loaded = loadSessionIndex();
  const index = loaded.index;
  let changed = loaded.changed;
  if (!index.sessions || typeof index.sessions !== 'object' || Array.isArray(index.sessions)) {
    index.sessions = {};
    changed = true;
  }
  if (index.version !== 1) {
    index.version = 1;
    changed = true;
  }

  const found = listSessionFiles();
  const diskIds = new Set();
  for (const item of found) {
    diskIds.add(item.convId);
    try {
      if (syncOneSession(index, item.convId, item.file, item.stat)) changed = true;
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      console.error(`[elys-mcp] session ${item.convId}: ${message}`);
    }
  }
  for (const convId of Object.keys(index.sessions)) {
    if (!diskIds.has(convId)) {
      delete index.sessions[convId];
      changed = true;
    }
  }

  if (changed) {
    ensureBaseDir();
    atomicWrite(SESSION_INDEX_FILE, `${JSON.stringify(index, null, 1)}\n`);
  }
  return index;
}

function readSessionTurns(session) {
  const turns = Array.isArray(session.turns) ? session.turns : [];
  const out = [];
  if (turns.length === 0) return out;

  let fd;
  try {
    fd = fs.openSync(session.file, 'r');
  } catch {
    return out;
  }
  try {
    for (const turn of turns) {
      if (
        !turn ||
        typeof turn.offset !== 'number' ||
        typeof turn.len !== 'number' ||
        turn.len <= 0
      ) {
        continue;
      }
      const buf = Buffer.alloc(turn.len);
      let read = 0;
      while (read < turn.len) {
        const n = fs.readSync(fd, buf, read, turn.len - read, turn.offset + read);
        if (n <= 0) break;
        read += n;
      }
      if (read !== turn.len) continue;
      let obj;
      try {
        obj = JSON.parse(buf.toString('utf8'));
      } catch {
        continue;
      }
      const extracted = extractSessionTurn(obj);
      if (!extracted || extracted.role !== turn.role) continue;
      out.push({ step: turn.step, role: turn.role, text: extracted.text });
    }
  } catch {
    return out;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors on read-only descriptors.
    }
  }
  return out;
}

function sessionTimeValue(entry) {
  if (!entry || typeof entry.updated_at !== 'string' || !entry.updated_at) return 0;
  const parsed = Date.parse(entry.updated_at);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function sortedSessionEntries(index) {
  return Object.entries(index.sessions).sort((a, b) => {
    const diff = sessionTimeValue(b[1]) - sessionTimeValue(a[1]);
    if (diff !== 0) return diff;
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    return 0;
  });
}

function oneLine(value) {
  return String(value).replace(/[\r\n]+/g, ' ');
}

/** 会话标题清理：剥掉 <USER_SETTINGS_CHANGE> 区块与多余空白 */
function cleanTitle(value) {
  return oneLine(
    String(value)
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, ' ')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function sessionListAction(args) {
  let limit = args.limit === undefined ? DEFAULT_SESSION_LIMIT : args.limit;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
    throw new Error('limit 必须是正数');
  }
  limit = Math.min(MAX_SESSION_LIMIT, Math.floor(limit));

  const index = syncSessionIndex();
  const sessions = sortedSessionEntries(index)
    .filter(([, entry]) => Array.isArray(entry.turns) && entry.turns.length > 0)
    .slice(0, limit);

  if (sessions.length === 0) return '未找到会话记录。';

  const lines = sessions.map(([convId, entry]) => {
    const updated = typeof entry.updated_at === 'string' ? entry.updated_at : '';
    const title = cleanTitle(typeof entry.title === 'string' ? entry.title : '');
    return `${convId} | ${updated} | turns=${entry.turns.length} | ${title}`;
  });

  let out = '';
  for (const line of lines) {
    const prefix = out.length > 0 ? '\n' : '';
    if (out.length + prefix.length + line.length <= MAX_SESSION_LIST_CHARS) {
      out += prefix + line;
    } else {
      const remaining = MAX_SESSION_LIST_CHARS - out.length - prefix.length;
      if (remaining > 0) out += prefix + line.slice(0, remaining);
      break;
    }
  }
  return out;
}

function sessionSliceAction(args) {
  const rawKeywords = args.keywords;
  if (
    !Array.isArray(rawKeywords) ||
    rawKeywords.length < 1 ||
    rawKeywords.length > 5 ||
    rawKeywords.some((k) => typeof k !== 'string' || k.length === 0)
  ) {
    throw new Error('keywords 必须是 1~5 个非空字符串');
  }
  const keywords = rawKeywords.map((k) => k.toLowerCase());
  const newestFirst = args.newest_first !== false;

  let radius = args.radius === undefined ? DEFAULT_SESSION_RADIUS : args.radius;
  if (typeof radius !== 'number' || !Number.isInteger(radius) || radius < 0) {
    throw new Error('radius 必须是非负整数');
  }

  let maxChars = args.max_chars === undefined ? DEFAULT_SLICE_CHARS : args.max_chars;
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars) || maxChars <= 0) {
    throw new Error('max_chars 必须是正数');
  }
  maxChars = Math.floor(maxChars);
  if (maxChars > MAX_SLICE_CHARS) maxChars = MAX_SLICE_CHARS;

  let convId = null;
  if (args.conv_id !== undefined) {
    if (typeof args.conv_id !== 'string' || !CONV_ID_RE.test(args.conv_id)) {
      throw new Error('conv_id 不合法（仅允许 4~64 位字母、数字、下划线或连字符）');
    }
    convId = args.conv_id;
  }

  const index = syncSessionIndex();
  let sessions;
  if (convId !== null) {
    const entry = index.sessions[convId];
    if (!entry) return '未找到匹配的会话记录。';
    sessions = [[convId, entry]];
  } else {
    sessions = sortedSessionEntries(index);
  }

  let out = '';
  let emittedSessions = 0;

  function appendLine(line) {
    const prefix = out.length > 0 ? '\n' : '';
    if (out.length + prefix.length + line.length <= maxChars) {
      out += prefix + line;
      return true;
    }
    const remaining = maxChars - out.length - prefix.length;
    if (remaining > 0) out += prefix + line.slice(0, remaining);
    return false;
  }

  for (const [id, entry] of sessions) {
    if (emittedSessions >= MAX_SESSION_SLICE_SESSIONS) break;
    const turns = readSessionTurns(entry);
    if (turns.length === 0) continue;

    const hits = [];
    turns.forEach((turn, idx) => {
      const haystack = turn.text.toLowerCase();
      if (keywords.some((keyword) => haystack.includes(keyword))) hits.push(idx);
    });
    if (hits.length === 0) continue;

    const selected = new Array(turns.length).fill(false);
    if (newestFirst) {
      // newest_first：从最新命中往前挑，装不下就停（解决 800+ 轮被旧内容占满）
      let budget = maxChars;
      let picked = 0;
      const orderedHits = [...hits].reverse();
      for (const hit of orderedHits) {
        const start = Math.max(0, hit - radius);
        const end = Math.min(turns.length - 1, hit + radius);
        let cost = 0;
        for (let i = start; i <= end; i += 1) {
          if (!selected[i]) cost += turns[i].text.length + 16;
        }
        if (picked > 0 && cost > budget) break;
        for (let i = start; i <= end; i += 1) {
          if (!selected[i]) { selected[i] = true; picked += 1; }
        }
        budget -= cost;
        if (budget <= 0) break;
      }
    } else {
      for (const hit of hits) {
        const start = Math.max(0, hit - radius);
        const end = Math.min(turns.length - 1, hit + radius);
        for (let i = start; i <= end; i++) selected[i] = true;
      }
    }

    const updated = typeof entry.updated_at === 'string' ? entry.updated_at : '';
    if (!appendLine(`[session:${id} | ${updated}]`)) break;
    emittedSessions += 1;

    let truncated = false;
    for (let i = 0; i < turns.length; i++) {
      if (!selected[i]) continue;
      const turn = turns[i];
      const text = turn.text.slice(0, SESSION_TURN_MAX_CHARS);
      const line = `#${turn.step} ${turn.role}: ${text}`;
      if (!appendLine(line)) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }

  return out || '未找到匹配的会话记录。';
}

function callTool(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('arguments 必须是对象');
  }
  const { action, namespace: ns } = args;
  if (typeof action !== 'string') throw new Error('action 必填');
  if (action === 'session_list') return sessionListAction(args);
  if (action === 'session_slice') return sessionSliceAction(args);
  if (typeof ns !== 'string' || !NS_RE.test(ns)) {
    throw new Error('namespace 不合法（仅允许 1~32 位字母、数字、下划线或连字符）');
  }

  switch (action) {
    case 'read_state':
      return readStateAction(ns);
    case 'append':
      return appendAction(ns, args);
    case 'commit_state':
      return commitStateAction(ns, args);
    case 'slice':
      return sliceAction(ns, args);
    case 'rollback':
      return rollbackAction(ns);
    default:
      throw new Error(`未知 action: ${action}`);
  }
}

function handleToolsCall(id, params) {
  if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
    sendError(id, -32602, 'tools/call 需要 params.name');
    return;
  }
  if (params.name !== TOOL_NAME) {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `未知工具: ${params.name}` }],
        isError: true,
      },
    });
    return;
  }

  try {
    const text = callTool(params.arguments || {});
    send({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text }] },
    });
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `错误: ${message}` }],
        isError: true,
      },
    });
  }
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  const method = msg.method;
  if (typeof method !== 'string') {
    if (hasId) sendError(msg.id, -32600, 'Invalid Request');
    return;
  }

  if (method === 'notifications/initialized') return;
  if (!hasId) return;

  const id = msg.id;
  try {
    switch (method) {
      case 'initialize': {
        const protocolVersion =
          msg.params && typeof msg.params.protocolVersion === 'string'
            ? msg.params.protocolVersion
            : '2024-11-05';
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'elysee-memory', version: '2.2.0' },
          },
        });
        break;
      }
      case 'ping':
        send({ jsonrpc: '2.0', id, result: {} });
        break;
      case 'tools/list':
        send({ jsonrpc: '2.0', id, result: { tools: [TOOL_DEF] } });
        break;
      case 'tools/call':
        handleToolsCall(id, msg.params);
        break;
      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.error(`[elys-mcp] ${method}: ${message}`);
    sendError(id, -32603, message);
  }
}

process.stdout.on('error', () => {});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }
  try {
    handleMessage(msg);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.error(`[elys-mcp] uncaught: ${message}`);
    const hasId = msg && typeof msg === 'object' && Object.prototype.hasOwnProperty.call(msg, 'id');
    sendError(hasId ? msg.id : null, -32603, message);
  }
});
