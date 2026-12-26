#!/usr/bin/env node
// elys-mcp.mjs -- Elysee streaming memory library over MCP stdio.
// Zero third-party dependencies; stdout is reserved for JSON-RPC.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { ElysStore } from '../store.mjs';
import { openRagIndex } from './rag-index.mjs';
import { COLLECTION_RE } from './rag-corpus.mjs';

const TOOL_NAME = 'elys_memory';
const NS_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const MAX_READ_CHARS = 6000;
const MAX_STATE_CONTENT = 8000;
const MAX_SLICE_CHARS = 6000;
const DEFAULT_SLICE_CHARS = 4000;
const DEFAULT_RADIUS = 3;
const MAX_BACKUPS = 20;
const RAG_SEARCH_LIMIT = 60;

const BASE_DIR = process.env.ELYS_MCP_DIR
  ? path.resolve(process.env.ELYS_MCP_DIR)
  : path.join(import.meta.dirname, 'ledgers');
const HISTORY_DIR = path.join(BASE_DIR, 'state-history');
const SESSION_ROOT = process.env.ELYS_SESSION_ROOT
  ? path.resolve(process.env.ELYS_SESSION_ROOT)
  : path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const CONV_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const DEFAULT_SESSION_RADIUS = 2;
const SESSION_TURN_MAX_CHARS = 800;
const DEFAULT_SESSION_LIMIT = 20;
const MAX_SESSION_LIMIT = 50;
const MAX_SESSION_LIST_CHARS = 3000;
const MAX_SESSION_SLICE_SESSIONS = 3;
const DEFAULT_CORPUS_RADIUS = 1;
const DEFAULT_CORPUS_MAX_DOCS = 5;
const MAX_CORPUS_MAX_DOCS = 10;
const CORPUS_CONFIG = process.env.ELYS_CORPUS_CONFIG
  ? path.resolve(process.env.ELYS_CORPUS_CONFIG)
  : undefined;

const recordsCache = new Map();
let tmpCounter = 0;

const TOOL_DEF = {
  name: TOOL_NAME,
  description:
    'Elysee 流式记忆与本地知识库 RAG。action=read_state 读取连贯状态与未消化事件；append 追加 fact/note；commit_state 备份并原子更新 state.md；slice 按 query 做 BM25+向量混合检索，或用 keywords 字面检索，并取前后文；namespace 可省略或传 * 跨全部账本；rollback 回滚到最新状态备份；session_list 列出 Antigravity 历史会话；session_slice 在历史会话中检索；corpus_list 查看已接入知识库状态；corpus_slice 在外部知识库（如 occult/logic/logic-raw/study）按 query 或 keywords 混合检索并附来源路径；corpus_sync 增量同步知识库文件变更。',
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
          'corpus_list',
          'corpus_slice',
          'corpus_sync',
        ],
        description: '要执行的动作',
      },
      namespace: {
        type: 'string',
        pattern: '^(\\*|[a-zA-Z0-9_-]{1,32})$',
        description: '记忆命名空间（read_state/append/commit_state/rollback 必填；slice 可省略或传 * 跨全部账本；session_* 不需要）',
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
        description: 'slice / session_slice / corpus_slice：1~5 个字面关键词（不区分大小写；可与 query 并用）',
      },
      query: {
        type: 'string',
        description: 'slice / session_slice / corpus_slice：自然语言查询（与 keywords 至少提供一个；走 BM25+向量混合召回）',
      },
      radius: {
        type: 'number',
        minimum: 0,
        description: 'slice（默认 3）/ session_slice（默认 2）/ corpus_slice（默认 1）：命中前后各带几条或几块',
      },
      max_chars: {
        type: 'number',
        minimum: 1,
        maximum: MAX_SLICE_CHARS,
        description: 'slice / session_slice / corpus_slice：输出字符上限，默认 4000，最大 6000',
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
      collection: {
        type: 'string',
        pattern: '^(\\*|[a-zA-Z0-9_-]{1,32})$',
        description: 'corpus_slice / corpus_sync：知识库集合名（省略或传 * 表示全部集合）',
      },
      source_key: {
        type: 'string',
        description: 'corpus_slice：可选，限定只查某一份文档的 source_key（可由检索结果或 hop-hints 获得）',
      },
      max_docs: {
        type: 'number',
        minimum: 1,
        maximum: MAX_CORPUS_MAX_DOCS,
        description: 'corpus_slice：最多返回多少份文档的命中片段，默认 5，上限 10',
      },
      backfill: {
        type: 'boolean',
        description: 'corpus_sync：同步后是否顺带补算小批量向量（默认 false，全量请运行离线 rag-backfill.mjs）',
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

async function appendAction(ns, args) {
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

  try {
    const rag = openRag();
    try {
      await rag.syncLedgers({ only: ns, backfill: true });
    } finally {
      rag.close();
    }
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.error(`[elys-mcp] index append ${ns}: ${message}`);
  }
  return `${ns}#${seq}`;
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

/* ---------- v3：SQLite 混合检索动作 ---------- */

function openRag() {
  return openRagIndex({
    baseDir: BASE_DIR,
    sessionRoot: SESSION_ROOT,
    corpusConfigPath: CORPUS_CONFIG,
  });
}

function normalizeKeywords(value) {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 5 ||
    value.some((keyword) => typeof keyword !== 'string' || keyword.length === 0)
  ) {
    throw new Error('keywords 必须是 1~5 个非空字符串');
  }
  return value.map((keyword) => keyword.toLowerCase());
}

function normalizeQuery(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('query 必须是非空字符串');
  }
  return value.trim();
}

function requireSearchInput(query, keywords) {
  if (!query && !keywords) {
    throw new Error('query 或 keywords 至少提供一个');
  }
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

function sessionTimeValue(entry) {
  if (!entry || typeof entry.updated_at !== 'string' || !entry.updated_at) return 0;
  const parsed = Date.parse(entry.updated_at);
  return Number.isNaN(parsed) ? 0 : parsed;
}

async function sliceAction(ns, args) {
  const keywords = normalizeKeywords(args.keywords);
  const query = normalizeQuery(args.query);
  requireSearchInput(query, keywords);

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

  const rag = openRag();
  try {
    await rag.syncLedgers({ only: ns, backfill: Boolean(query) });
    const hits = await rag.searchChunks({
      sourceType: 'ledger',
      sourceKey: ns,
      query,
      keywords,
      onlyFact,
      newestFirst: true,
      limit: RAG_SEARCH_LIMIT,
    });
    if (hits.length === 0) return '未找到匹配的记录。'.slice(0, maxChars);

    const crossNamespace = ns === null;
    const expanded = rag.expandWithRadius({ hits, radius, onlyFact });
    const expandedByKey = new Map(expanded.map((group) => [group.source_key, group]));
    const grouped = new Map();
    for (const hit of hits) {
      let group = grouped.get(hit.source_key);
      if (!group) {
        group = { source_key: hit.source_key, bestScore: Number.NEGATIVE_INFINITY, hits: [] };
        grouped.set(hit.source_key, group);
      }
      group.hits.push(hit);
      if (hit.score > group.bestScore) group.bestScore = hit.score;
    }
    const groups = Array.from(grouped.values()).sort((a, b) => {
      if (a.bestScore !== b.bestScore) return b.bestScore - a.bestScore;
      return a.source_key.localeCompare(b.source_key);
    });

    let out = '';
    let truncated = false;

    function appendLine(line) {
      const prefix = out.length > 0 && !out.endsWith('\n') ? '\n' : '';
      if (out.length + prefix.length + line.length <= maxChars) {
        out += prefix + line;
        return true;
      }
      const remaining = maxChars - out.length - prefix.length;
      if (remaining > 0) out += prefix + line.slice(0, remaining);
      return false;
    }

    function appendSeparator() {
      const separator = '\n---\n';
      if (out.length + separator.length > maxChars) return false;
      out += separator;
      return true;
    }

    for (const group of groups) {
      if (truncated) break;
      const expandedGroup = expandedByKey.get(group.source_key);
      if (!expandedGroup) continue;
      if (crossNamespace) {
        if (!appendLine(`[${group.source_key}]`)) break;
      }
      let emittedInterval = false;
      for (const interval of expandedGroup.intervals) {
        if (interval.rows.length === 0) continue;
        if (emittedInterval && !appendSeparator()) {
          truncated = true;
          break;
        }
        emittedInterval = true;
        for (const row of interval.rows) {
          if (!appendLine(`#${row.item_seq} ${row.text}`)) {
            truncated = true;
            break;
          }
        }
        if (truncated) break;
      }
    }

    try {
      await rag.touchChunks(hits.map((hit) => hit.id));
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      console.error(`[elys-mcp] touch ledger hits: ${message}`);
    }
    return out || '未找到匹配的记录。'.slice(0, maxChars);
  } finally {
    rag.close();
  }
}

async function sessionListAction(args) {
  let limit = args.limit === undefined ? DEFAULT_SESSION_LIMIT : args.limit;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
    throw new Error('limit 必须是正数');
  }
  limit = Math.min(MAX_SESSION_LIMIT, Math.floor(limit));

  const rag = openRag();
  try {
    await rag.syncSessions({ backfill: false });
    const sessions = rag.listSessions({ limit });
    if (sessions.length === 0) return '未找到会话记录。';

    const lines = sessions.map((entry) => {
      const updated = typeof entry.updated_at === 'string' ? entry.updated_at : '';
      const title = cleanTitle(typeof entry.title === 'string' ? entry.title : '');
      return `${entry.conv_id} | ${updated} | turns=${entry.turn_count} | ${title}`;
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
  } finally {
    rag.close();
  }
}

async function sessionSliceAction(args) {
  const keywords = normalizeKeywords(args.keywords);
  const query = normalizeQuery(args.query);
  requireSearchInput(query, keywords);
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

  const rag = openRag();
  try {
    await rag.syncSessions({ backfill: Boolean(query) });
    const hits = await rag.searchChunks({
      sourceType: 'session',
      sourceKey: convId,
      query,
      keywords,
      onlyFact: false,
      newestFirst,
      limit: RAG_SEARCH_LIMIT,
    });
    if (hits.length === 0) return '未找到匹配的会话记录。';

    const grouped = new Map();
    for (const hit of hits) {
      let list = grouped.get(hit.source_key);
      if (!list) {
        list = [];
        grouped.set(hit.source_key, list);
      }
      list.push(hit);
    }

    const ranked = [];
    for (const [id, sessionHits] of grouped) {
      const meta = rag.getSession(id);
      if (!meta || !meta.turn_count) continue;
      let maxScore = Number.NEGATIVE_INFINITY;
      for (const hit of sessionHits) {
        if (hit.score > maxScore) maxScore = hit.score;
      }
      ranked.push({ id, hits: sessionHits, meta, maxScore });
    }
    ranked.sort((a, b) => {
      if (a.maxScore !== b.maxScore) return b.maxScore - a.maxScore;
      const timeDiff = sessionTimeValue(b.meta) - sessionTimeValue(a.meta);
      if (timeDiff !== 0) return timeDiff;
      return a.id.localeCompare(b.id);
    });
    const sessions = ranked.slice(0, MAX_SESSION_SLICE_SESSIONS);
    if (sessions.length === 0) return '未找到匹配的会话记录。';

    let out = '';
    const touched = [];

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

    for (const session of sessions) {
      const turns = rag.getSessionTurns(session.id);
      if (turns.length === 0) continue;
      const positionBySeq = new Map(turns.map((turn, index) => [turn.item_seq, index]));
      const hitPositions = [];
      for (const hit of session.hits) {
        const position = positionBySeq.get(hit.item_seq);
        if (position !== undefined) {
          hitPositions.push({ position, seq: hit.item_seq, score: hit.score, id: hit.id });
        }
      }
      if (hitPositions.length === 0) continue;

      const updated = typeof session.meta.updated_at === 'string' ? session.meta.updated_at : '';
      const header = `[session:${session.id} | ${updated}]`;
      const selected = new Array(turns.length).fill(false);
      const byScore = Boolean(query);

      if (byScore || newestFirst) {
        let budget = Math.max(
          0,
          maxChars - out.length - (out.length > 0 ? 1 : 0) - header.length - 1,
        );
        let picked = 0;
        const ordered = hitPositions.slice().sort((a, b) => {
          if (byScore && a.score !== b.score) return b.score - a.score;
          return newestFirst ? b.seq - a.seq : a.seq - b.seq;
        });
        for (const hit of ordered) {
          const start = Math.max(0, hit.position - radius);
          const end = Math.min(turns.length - 1, hit.position + radius);
          let cost = 0;
          for (let i = start; i <= end; i += 1) {
            if (!selected[i]) cost += Math.min(turns[i].text.length, SESSION_TURN_MAX_CHARS) + 16;
          }
          if (picked > 0 && cost > budget) break;
          for (let i = start; i <= end; i += 1) {
            if (!selected[i]) {
              selected[i] = true;
              picked += 1;
            }
          }
          budget -= cost;
          if (budget <= 0) break;
        }
      } else {
        for (const hit of hitPositions) {
          const start = Math.max(0, hit.position - radius);
          const end = Math.min(turns.length - 1, hit.position + radius);
          for (let i = start; i <= end; i += 1) selected[i] = true;
        }
      }

      if (!appendLine(header)) break;
      for (const hp of hitPositions) {
        if (selected[hp.position]) touched.push(hp.id);
      }

      let truncated = false;
      for (let i = 0; i < turns.length; i += 1) {
        if (!selected[i]) continue;
        const turn = turns[i];
        const text = turn.text.slice(0, SESSION_TURN_MAX_CHARS);
        const line = `#${turn.step_index} ${turn.role}: ${text}`;
        if (!appendLine(line)) {
          truncated = true;
          break;
        }
      }
      if (truncated) break;
    }

    if (touched.length > 0) {
      try {
        await rag.touchChunks(touched);
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        console.error(`[elys-mcp] touch session hits: ${message}`);
      }
    }
    return out || '未找到匹配的会话记录。';
  } finally {
    rag.close();
  }
}

function normalizeCollection(value) {
  if (value === undefined || value === '*') return null;
  if (typeof value !== 'string' || !COLLECTION_RE.test(value)) {
    throw new Error('collection 不合法（仅允许 * 或 1~32 位字母、数字、下划线或连字符）');
  }
  return value;
}

function corpusListAction() {
  const rag = openRag();
  try {
    const info = rag.listCorpusCollections();
    const lines = [
      `config: ${info.configPath || '（未配置）'}`,
      `embed_model: ${info.embedModel}`,
    ];
    if (info.collections.length === 0) {
      lines.push('（尚无已配置或已入库的知识库集合）');
      return lines.join('\n');
    }
    for (const col of info.collections) {
      const updated = col.last_updated_at ? new Date(col.last_updated_at).toISOString() : '-';
      const embedMode = col.embed_default ? 'on' : 'off';
      lines.push(
        `${col.collection} (${col.label}) | files=${col.file_count} | chunks=${col.chunk_count} | vectors=${col.embedded_count}/${col.chunk_count} (embed=${embedMode}) | updated=${updated}`,
      );
    }
    return lines.join('\n');
  } finally {
    rag.close();
  }
}

async function corpusSyncAction(args) {
  const collection = normalizeCollection(args.collection);
  const backfill = args.backfill === undefined ? false : args.backfill;
  if (typeof backfill !== 'boolean') throw new Error('backfill 必须是布尔值');

  const rag = openRag();
  try {
    const res = await rag.syncCorpus({ onlyCollection: collection, backfill });
    if (!res.configured) {
      return '未找到语料配置文件（corpus.config.json），请设置 ELYS_CORPUS_CONFIG 或在 ledgers 目录放置 corpus.config.json。';
    }
    const lines = [
      `config: ${res.configPath}`,
      `scope: ${collection || '*'}`,
      `files: ${res.files} (added=${res.added}, updated=${res.updated}, meta=${res.metaUpdated}, unchanged=${res.unchanged}, pruned=${res.pruned})`,
      `chunks: ${res.totalChunks}`,
    ];
    if (res.backfill) {
      lines.push(
        `backfill: embedded=${res.backfill.embedded}, remaining=${res.backfill.remaining ?? 0}, ok=${res.backfill.ok}${res.backfill.reason ? ` (${res.backfill.reason})` : ''}`,
      );
    }
    if (res.warnings.length > 0) {
      lines.push(`warnings (${res.warnings.length}):`);
      for (const w of res.warnings.slice(0, 5)) lines.push(`- ${w}`);
      if (res.warnings.length > 5) lines.push(`- …其余 ${res.warnings.length - 5} 条已省略`);
    }
    return lines.join('\n');
  } finally {
    rag.close();
  }
}

function normalizeSourceKey(value) {
  if (value === undefined) return null;
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 512 ||
    value.includes('\0') ||
    value.includes('..')
  ) {
    throw new Error('source_key 不合法');
  }
  return value.trim();
}

function buildCardHopHints(rag, topGroups) {
  const cardEntries = [];
  for (const group of topGroups) {
    const meta = rag.getCorpusFile(group.source_key);
    if (meta && meta.parser === 'concept-cards') cardEntries.push({ group, meta });
    if (cardEntries.length >= 2) break;
  }
  if (cardEntries.length === 0) return [];

  const rawFiles = rag.listCorpusFiles({ collection: 'logic-raw' });
  const cardMetaMap = new Map();
  for (const cf of rag.listCorpusFiles({ collection: cardEntries[0].meta.collection })) {
    if (cf.parser !== 'concept-cards') continue;
    const base = path.basename(cf.source_key);
    let aliases = [base];
    try {
      const parsed = JSON.parse(fs.readFileSync(cf.abs_path, 'utf8'));
      const title = String(parsed.title || '').replace(/[（(][^）)]*[）)]/g, '').trim();
      const author = String(parsed.author || '').split(/[（(/、,，]/)[0].trim();
      if (title.length >= 2) aliases.push(title);
      if (author.length >= 2) aliases.push(author);
    } catch { /* ignore unreadable peer card */ }
    cardMetaMap.set(cf.source_key, aliases);
  }

  const lines = [];
  const seen = new Set();
  const pushUnique = (line) => {
    if (!seen.has(line)) { seen.add(line); lines.push(line); }
  };

  for (const { group, meta } of cardEntries) {
    let card;
    try {
      card = JSON.parse(fs.readFileSync(meta.abs_path, 'utf8'));
    } catch { continue; }

    // 1. 匹配对应 logic-raw 原典
    const baseName = path.basename(meta.source_key);
    const numId = String(card.work_id || (baseName.match(/^(\d{2})_/) || [])[1] || '').padStart(2, '0');
    const fileMatch = String(card.file || '').match(/[\w\u4e00-\u9fff.-]+\.txt/i);
    let rawHit = fileMatch ? rawFiles.find((rf) => rf.source_key.endsWith(`/${fileMatch[0]}`)) : null;
    if (!rawHit && /^\d{2}$/.test(numId)) {
      const candidates = rawFiles.filter((rf) => {
        const b = path.basename(rf.source_key);
        return b.startsWith(`${numId}__`) || b.startsWith(`L${numId}__`);
      });
      rawHit = candidates.find((rf) => rf.source_key.includes('__OCR_')) || candidates[0] || null;
    }
    if (rawHit) pushUnique(`- raw: ${rawHit.source_key}`);

    // 2. 按命中块相关度精选 cross_refs 并解析目标卡片 source_key
    const refs = Array.isArray(card.cross_refs) ? card.cross_refs : [];
    const hitTerms = group.hits
      .flatMap((h) => String(h.tags || '').split(/[,:：\s/／()（）]+/))
      .filter((t) => t.length >= 2 && t !== meta.collection);
    const scoredRefs = refs
      .map((r, idx) => {
        const here = typeof r === 'string' ? r : String(r?.concept_here || '');
        const elsewhere = typeof r === 'string' ? '' : String(r?.likely_elsewhere || '');
        const combined = `${here} ${elsewhere}`;
        const score = hitTerms.reduce((acc, term) => acc + (combined.includes(term) ? 1 : 0), 0);
        return { here, elsewhere, score, idx };
      })
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
      .slice(0, 3);

    for (const ref of scoredRefs) {
      let targetKey = null;
      const jsonMention = ref.elsewhere.match(/\b(\d{2}_[a-z0-9_]+\.json)\b/i);
      if (jsonMention) {
        for (const [k] of cardMetaMap) {
          if (k.endsWith(`/${jsonMention[1]}`)) { targetKey = k; break; }
        }
      }
      if (!targetKey) {
        for (const [k, aliases] of cardMetaMap) {
          if (k === meta.source_key) continue;
          if (aliases.some((a) => ref.elsewhere.includes(a))) { targetKey = k; break; }
        }
      }
      const shortHere = oneLine(ref.here).slice(0, 32);
      const shortTarget = oneLine(ref.elsewhere).slice(0, 56);
      pushUnique(`- ref: ${shortHere} -> ${shortTarget}${targetKey ? ` [${targetKey}]` : ''}`);
    }
  }
  return lines.length > 0 ? ['[hop-hints]', ...lines.slice(0, 8)] : [];
}

async function corpusSliceAction(args) {
  const keywords = normalizeKeywords(args.keywords);
  const query = normalizeQuery(args.query);
  requireSearchInput(query, keywords);
  const collection = normalizeCollection(args.collection);
  const sourceKey = normalizeSourceKey(args.source_key);

  let radius = args.radius === undefined ? DEFAULT_CORPUS_RADIUS : args.radius;
  if (typeof radius !== 'number' || !Number.isInteger(radius) || radius < 0) {
    throw new Error('radius 必须是非负整数');
  }

  let maxChars = args.max_chars === undefined ? DEFAULT_SLICE_CHARS : args.max_chars;
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars) || maxChars <= 0) {
    throw new Error('max_chars 必须是正数');
  }
  maxChars = Math.floor(maxChars);
  if (maxChars > MAX_SLICE_CHARS) maxChars = MAX_SLICE_CHARS;

  let maxDocs = args.max_docs === undefined ? DEFAULT_CORPUS_MAX_DOCS : args.max_docs;
  if (typeof maxDocs !== 'number' || !Number.isFinite(maxDocs) || maxDocs < 1) {
    throw new Error('max_docs 必须是正数');
  }
  maxDocs = Math.min(MAX_CORPUS_MAX_DOCS, Math.floor(maxDocs));

  const rag = openRag();
  try {
    const hits = await rag.searchChunks({
      sourceType: 'corpus',
      sourceKey,
      collection,
      query,
      keywords,
      onlyFact: false,
      newestFirst: false,
      limit: RAG_SEARCH_LIMIT,
    });
    if (hits.length === 0) {
      const info = rag.listCorpusCollections();
      const totalChunks = info.collections
        .filter((c) => !collection || c.collection === collection)
        .reduce((sum, c) => sum + c.chunk_count, 0);
      if (totalChunks === 0) {
        return '知识库尚未建立索引，请先运行 corpus_sync 或离线 rag-backfill.mjs --source corpus。'.slice(
          0,
          maxChars,
        );
      }
      return '未找到匹配的知识库片段。'.slice(0, maxChars);
    }

    const grouped = new Map();
    for (const hit of hits) {
      let group = grouped.get(hit.source_key);
      if (!group) {
        group = { source_key: hit.source_key, bestScore: Number.NEGATIVE_INFINITY, hits: [] };
        grouped.set(hit.source_key, group);
      }
      group.hits.push(hit);
      if (hit.score > group.bestScore) group.bestScore = hit.score;
    }
    const topGroups = Array.from(grouped.values())
      .sort((a, b) => {
        if (a.bestScore !== b.bestScore) return b.bestScore - a.bestScore;
        return a.source_key.localeCompare(b.source_key);
      })
      .slice(0, maxDocs);

    const selectedHits = topGroups.flatMap((g) =>
      g.hits
        .slice()
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.item_seq - b.item_seq))
        .slice(0, 3),
    );
    const expanded = rag.expandWithRadius({ hits: selectedHits, radius, onlyFact: false });
    const expandedByKey = new Map(expanded.map((group) => [group.source_key, group]));
    const hopLines = buildCardHopHints(rag, topGroups);
    const hopFooter = hopLines.length > 0 ? `\n\n${hopLines.join('\n')}` : '';
    const bodyLimit =
      hopFooter && maxChars > hopFooter.length + 200 ? maxChars - hopFooter.length : maxChars;

    let out = '';
    let truncated = false;

    function appendLine(line) {
      const prefix = out.length > 0 && !out.endsWith('\n') ? '\n' : '';
      if (out.length + prefix.length + line.length <= bodyLimit) {
        out += prefix + line;
        return true;
      }
      const remaining = bodyLimit - out.length - prefix.length;
      if (remaining > 0) out += prefix + line.slice(0, remaining);
      return false;
    }

    function appendSeparator() {
      const separator = '\n---\n';
      if (out.length + separator.length > bodyLimit) return false;
      out += separator;
      return true;
    }

    for (let gIdx = 0; gIdx < topGroups.length; gIdx += 1) {
      if (truncated) break;
      const group = topGroups[gIdx];
      const expandedGroup = expandedByKey.get(group.source_key);
      if (!expandedGroup) continue;
      if (gIdx > 0 && !appendSeparator()) {
        truncated = true;
        break;
      }
      const fileMeta = rag.getCorpusFile(group.source_key);
      const docHeader = fileMeta
        ? `[doc:${group.source_key} | path=${fileMeta.abs_path}]`
        : `[doc:${group.source_key}]`;
      if (!appendLine(docHeader)) {
        truncated = true;
        break;
      }
      let emittedInterval = false;
      for (const interval of expandedGroup.intervals) {
        if (interval.rows.length === 0) continue;
        if (emittedInterval && !appendLine('…')) {
          truncated = true;
          break;
        }
        emittedInterval = true;
        for (const row of interval.rows) {
          if (!appendLine(`#${row.item_seq} ${row.text}`)) {
            truncated = true;
            break;
          }
        }
        if (truncated) break;
      }
    }
    if (out && hopFooter && out.length + hopFooter.length <= maxChars) {
      out += hopFooter;
    }
    return out || '未找到匹配的知识库片段。'.slice(0, maxChars);
  } finally {
    rag.close();
  }
}

async function callTool(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('arguments 必须是对象');
  }
  const { action, namespace: ns } = args;
  if (typeof action !== 'string') throw new Error('action 必填');
  if (action === 'session_list') return await sessionListAction(args);
  if (action === 'session_slice') return await sessionSliceAction(args);
  if (action === 'corpus_list') return corpusListAction();
  if (action === 'corpus_sync') return await corpusSyncAction(args);
  if (action === 'corpus_slice') return await corpusSliceAction(args);

  if (action === 'slice') {
    let sliceNs = null;
    if (ns !== undefined && ns !== '*') {
      if (typeof ns !== 'string' || !NS_RE.test(ns)) {
        throw new Error('namespace 不合法（仅允许 1~32 位字母、数字、下划线或连字符）');
      }
      sliceNs = ns;
    }
    return await sliceAction(sliceNs, args);
  }

  if (typeof ns !== 'string' || !NS_RE.test(ns)) {
    throw new Error('namespace 不合法（仅允许 1~32 位字母、数字、下划线或连字符）');
  }

  switch (action) {
    case 'read_state':
      return readStateAction(ns);
    case 'append':
      return await appendAction(ns, args);
    case 'commit_state':
      return commitStateAction(ns, args);
    case 'rollback':
      return rollbackAction(ns);
    default:
      throw new Error(`未知 action: ${action}`);
  }
}

async function handleToolsCall(id, params) {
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
    const text = await callTool(params.arguments || {});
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

async function handleMessage(msg) {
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
            serverInfo: { name: 'elysee-memory', version: '3.1.0' },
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
        await handleToolsCall(id, msg.params);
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
let queue = Promise.resolve();

async function processLine(line) {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }
  try {
    await handleMessage(msg);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.error(`[elys-mcp] uncaught: ${message}`);
    const hasId = msg && typeof msg === 'object' && Object.prototype.hasOwnProperty.call(msg, 'id');
    sendError(hasId ? msg.id : null, -32603, message);
  }
}

rl.on('line', (line) => {
  queue = queue.then(() => processLine(line)).catch((err) => {
    const message = err && err.message ? err.message : String(err);
    console.error(`[elys-mcp] queue: ${message}`);
  });
});
