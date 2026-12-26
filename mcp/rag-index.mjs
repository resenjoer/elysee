// rag-index.mjs —— SQLite + FTS5 + 向量混合检索（node:sqlite，零 npm 依赖）
// .elys / transcript.jsonl 是唯一真源；index.sqlite 只是可随时重建的派生索引。
// 本模块负责：增量同步、FTS5 路、向量路、RRF 融合、惰性时效/重要度调权、
// radius 上下文展开、访问计数写回、缺失向量补算。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ElysStore } from '../store.mjs';
import { tokenizeForFts, buildFtsQuery } from './rag-tokenize.mjs';
import {
  embedText,
  embedTexts,
  encodeVec,
  decodeVec,
  dotProduct,
  getEmbedConfig,
} from './rag-embed.mjs';
import {
  resolveCorpusConfigPath,
  loadCorpusConfig,
  discoverCorpusFiles,
  parseAndChunkFile,
} from './rag-corpus.mjs';

const NOTE_PREFIX_RE = /^\[(fact|note)\|ts=(\d+)\|tags=([^\]]*)\] ?([\s\S]*)$/;
const DAY_MS = 86_400_000;
const RRF_K = 60;
const ROUTE_LIMIT = 60;
const DEFAULT_SEARCH_LIMIT = 60;
const SIMILARITY_THRESHOLD = 0.25;
const SESSION_TEXT_LIMIT = 1200;
const SYNC_BACKFILL_LIMIT = 24;
const SYNC_BACKFILL_TIMEOUT_MS = 2500;
const DEFAULT_BACKFILL_BATCH = 32;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  conv_id TEXT PRIMARY KEY,
  file TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  mtime_ms REAL NOT NULL DEFAULT 0,
  next_offset INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT '',
  turn_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS corpus_files (
  source_key TEXT PRIMARY KEY,
  collection TEXT NOT NULL,
  collection_label TEXT NOT NULL DEFAULT '',
  abs_path TEXT NOT NULL,
  display_path TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  mtime_ms REAL NOT NULL DEFAULT 0,
  sha1 TEXT NOT NULL DEFAULT '',
  parser TEXT NOT NULL DEFAULT 'text',
  embed_enabled INTEGER NOT NULL DEFAULT 1,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_corpus_files_collection ON corpus_files (collection);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_type TEXT NOT NULL,
  source_key TEXT NOT NULL,
  item_seq INTEGER NOT NULL,
  step_index INTEGER,
  role TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '',
  ts_ms INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL,
  file_offset INTEGER,
  file_len INTEGER,
  vec BLOB,
  vec_model TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_access INTEGER NOT NULL DEFAULT 0,
  UNIQUE (source_type, source_key, item_seq)
);
CREATE INDEX IF NOT EXISTS idx_chunks_source ON chunks (source_type, source_key, item_seq);
CREATE INDEX IF NOT EXISTS idx_chunks_source_role ON chunks (source_type, role);
CREATE INDEX IF NOT EXISTS idx_chunks_time ON chunks (source_type, ts_ms);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  tokens,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);
`;

function resolveDirectory(value, fallback) {
  const selected = typeof value === 'string' && value.trim() ? value : fallback;
  return path.resolve(selected);
}

function parseNoteRecord(rec) {
  if (!rec || typeof rec.val !== 'string') return null;
  const match = rec.val.match(NOTE_PREFIX_RE);
  if (match) {
    return {
      kind: match[1],
      ts: Number(match[2]),
      tags: match[3] ? match[3].split(',').filter(Boolean) : [],
      text: match[4],
    };
  }
  return {
    kind: rec.role === 'assistant' ? 'note' : 'fact',
    ts: null,
    tags: [],
    text: rec.val,
  };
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

export function rrfScore(ftsRank, vecRank) {
  const fts = Number.isInteger(ftsRank) && ftsRank > 0 ? 1 / (RRF_K + ftsRank) : 0;
  const vec = Number.isInteger(vecRank) && vecRank > 0 ? 1 / (RRF_K + vecRank) : 0;
  return fts + vec;
}

export function scoreFactors({ source_type, role, ts_ms, access_count, nowMs = Date.now() } = {}) {
  if (source_type === 'corpus') {
    return { recency: 1.0, importance: 1.0 };
  }
  const access = Math.max(0, Number(access_count) || 0);
  const protectedAnchor = role === 'fact' || access >= 3;
  const halfLife = protectedAnchor ? 90 : 30;
  const floor = protectedAnchor ? 0.75 : 0.45;
  const ts = Number(ts_ms);
  const days =
    Number.isFinite(ts) && ts > 0
      ? Math.max(0, (Number(nowMs) - ts) / DAY_MS)
      : Number.POSITIVE_INFINITY;
  const recency = floor + (1 - floor) * Math.pow(0.5, days / halfLife);
  const importance = (role === 'fact' ? 1.25 : 1.0) * (1 + Math.min(access, 10) * 0.03);
  return { recency, importance };
}

export function openRagIndex(options = {}) {
  const baseDir = resolveDirectory(
    options.baseDir ?? process.env.ELYS_MCP_DIR,
    path.join(import.meta.dirname, 'ledgers'),
  );
  const sessionRoot = resolveDirectory(
    options.sessionRoot ?? process.env.ELYS_SESSION_ROOT,
    path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
  );
  const corpusConfigOption = options.corpusConfigPath;
  const resolvedCorpusConfig = resolveCorpusConfigPath({
    corpusConfigPath: corpusConfigOption,
    baseDir,
  });

  fs.mkdirSync(baseDir, { recursive: true });
  const dbFile = path.join(baseDir, 'index.sqlite');
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout = 5000;');
  try {
    db.exec('PRAGMA journal_mode = WAL;');
  } catch {
    // 另一进程可能正在写；WAL 已是持久设置，继续即可。
  }
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA);

  const getMeta = (key) => {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : undefined;
  };
  const setMeta = (key, value) => {
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      key,
      String(value),
    );
  };

  const schemaVersion = getMeta('schema_version');
  if (!schemaVersion) setMeta('schema_version', '1');
  else if (schemaVersion !== '1') {
    db.close();
    throw new Error(`index.sqlite schema_version=${schemaVersion}，当前代码只支持 1`);
  }

  const stmtInsertChunk = db.prepare(`
    INSERT INTO chunks (
      source_type, source_key, item_seq, step_index, role, tags, ts_ms, text,
      file_offset, file_len, vec, vec_model, access_count, last_access
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtInsertFts = db.prepare('INSERT INTO chunks_fts(rowid, tokens) VALUES (?, ?)');
  const stmtDeleteFts = db.prepare('DELETE FROM chunks_fts WHERE rowid = ?');
  const stmtDeleteChunk = db.prepare('DELETE FROM chunks WHERE id = ?');
  const stmtUpdateLedgerChunk = db.prepare(`
    UPDATE chunks
    SET role = ?, tags = ?, ts_ms = ?, text = ?, vec = NULL, vec_model = NULL
    WHERE id = ?
  `);
  const stmtUpsertSession = db.prepare(`
    INSERT INTO sessions (conv_id, file, size, mtime_ms, next_offset, title, updated_at, turn_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(conv_id) DO UPDATE SET
      file = excluded.file,
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      next_offset = excluded.next_offset,
      title = excluded.title,
      updated_at = excluded.updated_at,
      turn_count = excluded.turn_count
  `);
  const stmtUpsertCorpusFile = db.prepare(`
    INSERT INTO corpus_files (
      source_key, collection, collection_label, abs_path, display_path,
      size, mtime_ms, sha1, parser, embed_enabled, chunk_count, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_key) DO UPDATE SET
      collection = excluded.collection,
      collection_label = excluded.collection_label,
      abs_path = excluded.abs_path,
      display_path = excluded.display_path,
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      sha1 = excluded.sha1,
      parser = excluded.parser,
      embed_enabled = excluded.embed_enabled,
      chunk_count = excluded.chunk_count,
      updated_at = excluded.updated_at
  `);

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 保留原始错误。
      }
      throw err;
    }
  }

  function insertChunk(row, tokens) {
    const accessCount = Number.isFinite(row.access_count) ? row.access_count : 0;
    const lastAccess = Number.isFinite(row.last_access) ? row.last_access : 0;
    const info = stmtInsertChunk.run(
      row.source_type,
      row.source_key,
      row.item_seq,
      row.step_index ?? null,
      row.role,
      row.tags ?? '',
      row.ts_ms ?? 0,
      row.text,
      row.file_offset ?? null,
      row.file_len ?? null,
      null,
      null,
      accessCount,
      lastAccess,
    );
    const id = Number(info.lastInsertRowid);
    if (tokens) stmtInsertFts.run(id, tokens);
    return id;
  }

  function deleteChunkRow(id) {
    stmtDeleteFts.run(id);
    stmtDeleteChunk.run(id);
  }

  function replaceFts(id, tokens) {
    stmtDeleteFts.run(id);
    if (tokens) stmtInsertFts.run(id, tokens);
  }

  function deleteChunksForSource(sourceType, sourceKey) {
    const ids = db
      .prepare('SELECT id FROM chunks WHERE source_type = ? AND source_key = ?')
      .all(sourceType, sourceKey);
    for (const row of ids) deleteChunkRow(row.id);
  }

  function listLedgerFiles() {
    let entries;
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.elys'))
      .map((entry) => ({
        ns: path.basename(entry.name, '.elys'),
        file: path.join(baseDir, entry.name),
      }))
      .sort((a, b) => a.ns.localeCompare(b.ns));
  }

  function readLedgerState(ns) {
    const raw = getMeta(`ledger_state:${ns}`);
    if (!raw) return null;
    try {
      const state = JSON.parse(raw);
      if (
        state &&
        typeof state.mtimeMs === 'number' &&
        typeof state.size === 'number'
      ) {
        return state;
      }
    } catch {
      // 损坏的派生状态按未同步处理。
    }
    return null;
  }

  function ledgerNotes(ns, file) {
    const store = ElysStore.open(file);
    let records;
    try {
      records = store.readAll();
    } finally {
      store.close();
    }
    const bySeq = new Map();
    let maxSeq = 0;
    for (const rec of records) {
      if (!rec || rec.cls !== 'note' || !Number.isInteger(rec.seq)) continue;
      const parsed = parseNoteRecord(rec);
      if (!parsed) continue;
      const tags = parsed.tags.join(',');
      const ftsText = tokenizeForFts(`${parsed.text} ${parsed.tags.join(' ')}`);
      bySeq.set(rec.seq, {
        source_type: 'ledger',
        source_key: ns,
        item_seq: rec.seq,
        step_index: null,
        role: parsed.kind,
        tags,
        ts_ms: parsed.ts ?? 0,
        text: rec.val,
        file_offset: null,
        file_len: null,
        fts: ftsText,
      });
      if (rec.seq > maxSeq) maxSeq = rec.seq;
    }
    return { rows: Array.from(bySeq.values()).sort((a, b) => a.item_seq - b.item_seq), maxSeq };
  }

  function reconcileLedger(ns, stat) {
    const { rows: notes, maxSeq } = ledgerNotes(ns, path.join(baseDir, `${ns}.elys`));
    const existingRows = db
      .prepare(
        `SELECT id, item_seq, role, tags, ts_ms, text
         FROM chunks WHERE source_type = 'ledger' AND source_key = ?`,
      )
      .all(ns);
    const existingBySeq = new Map(existingRows.map((row) => [row.item_seq, row]));
    const newBySeq = new Map(notes.map((row) => [row.item_seq, row]));
    let changed = false;

    transaction(() => {
      for (const oldRow of existingRows) {
        if (!newBySeq.has(oldRow.item_seq)) {
          deleteChunkRow(oldRow.id);
          changed = true;
        }
      }
      for (const note of notes) {
        const oldRow = existingBySeq.get(note.item_seq);
        if (!oldRow) {
          insertChunk(note, note.fts);
          changed = true;
          continue;
        }
        if (
          oldRow.role !== note.role ||
          oldRow.tags !== note.tags ||
          oldRow.ts_ms !== note.ts_ms ||
          oldRow.text !== note.text
        ) {
          stmtUpdateLedgerChunk.run(note.role, note.tags, note.ts_ms, note.text, oldRow.id);
          replaceFts(oldRow.id, note.fts);
          changed = true;
        }
      }
      setMeta(
        `ledger_state:${ns}`,
        JSON.stringify({ mtimeMs: stat.mtimeMs, size: stat.size, maxSeq }),
      );
    });
    return changed;
  }

  function pruneLedgerSources(diskIds) {
    const known = new Set();
    const chunkKeys = db
      .prepare("SELECT DISTINCT source_key FROM chunks WHERE source_type = 'ledger'")
      .all();
    for (const row of chunkKeys) known.add(row.source_key);
    const stateKeys = db
      .prepare("SELECT key FROM meta WHERE key LIKE 'ledger_state:%'")
      .all();
    for (const row of stateKeys) {
      const ns = row.key.slice('ledger_state:'.length);
      known.add(ns);
    }
    const removed = Array.from(known).filter((ns) => !diskIds.has(ns));
    if (removed.length === 0) return 0;
    transaction(() => {
      for (const ns of removed) {
        deleteChunksForSource('ledger', ns);
        db.prepare('DELETE FROM meta WHERE key = ?').run(`ledger_state:${ns}`);
      }
    });
    return removed.length;
  }

  function listTranscriptFiles() {
    const found = [];
    let names;
    try {
      names = fs.readdirSync(sessionRoot, { withFileTypes: true });
    } catch {
      return found;
    }
    for (const entry of names) {
      if (!entry.isDirectory()) continue;
      const convId = entry.name;
      const file = path.join(
        sessionRoot,
        convId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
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

  function syncOneSession(convId, file, listedStat) {
    const oldRow = db.prepare('SELECT * FROM sessions WHERE conv_id = ?').get(convId);
    if (
      oldRow &&
      oldRow.file === file &&
      oldRow.size === listedStat.size &&
      oldRow.mtime_ms === listedStat.mtimeMs
    ) {
      return false;
    }

    const fd = fs.openSync(file, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (
        oldRow &&
        oldRow.file === file &&
        oldRow.size === stat.size &&
        oldRow.mtime_ms === stat.mtimeMs
      ) {
        return false;
      }

      const reset =
        !oldRow ||
        oldRow.file !== file ||
        !Number.isFinite(oldRow.next_offset) ||
        stat.size < oldRow.next_offset;
      let nextOffset = reset ? 0 : oldRow.next_offset;
      let turnCount = reset ? 0 : oldRow.turn_count;
      let title = reset ? '' : oldRow.title;
      let updatedAt = reset ? '' : oldRow.updated_at;
      const newTurns = [];

      if (stat.size > nextOffset) {
        const length = stat.size - nextOffset;
        const buf = Buffer.alloc(length);
        let read = 0;
        while (read < length) {
          const n = fs.readSync(fd, buf, read, length - read, nextOffset + read);
          if (n <= 0) break;
          read += n;
        }
        const data = buf.subarray(0, read);
        let pos = 0;
        let lastGood = nextOffset;
        while (true) {
          const nl = data.indexOf(0x0a, pos);
          if (nl === -1) break;
          const lineLen = nl - pos;
          const lineStart = nextOffset + pos;
          if (lineLen === 0) {
            pos = nl + 1;
            lastGood = nextOffset + pos;
            continue;
          }
          const lineText = data.subarray(pos, nl).toString('utf8');
          if (!lineText.trim()) {
            pos = nl + 1;
            lastGood = nextOffset + pos;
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
            const itemSeq = turnCount;
            turnCount += 1;
            const text = extracted.text.slice(0, SESSION_TEXT_LIMIT);
            const createdAt = typeof obj.created_at === 'string' ? obj.created_at : '';
            const parsedTs = createdAt ? Date.parse(createdAt) : Number.NaN;
            newTurns.push({
              source_type: 'session',
              source_key: convId,
              item_seq: itemSeq,
              step_index: typeof obj.step_index === 'number' ? obj.step_index : null,
              role: extracted.role,
              tags: '',
              ts_ms: Number.isFinite(parsedTs) ? parsedTs : 0,
              text,
              file_offset: lineStart,
              file_len: lineLen,
              fts: tokenizeForFts(text),
            });
            if (extracted.role === 'user' && !title) title = extracted.text.slice(0, 50);
            if (createdAt) updatedAt = createdAt;
          }
          pos = nl + 1;
          lastGood = nextOffset + pos;
        }
        nextOffset = lastGood;
      }

      transaction(() => {
        if (reset) deleteChunksForSource('session', convId);
        for (const turn of newTurns) insertChunk(turn, turn.fts);
        stmtUpsertSession.run(
          convId,
          file,
          stat.size,
          stat.mtimeMs,
          nextOffset,
          title,
          updatedAt,
          turnCount,
        );
      });
      return true;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭只读句柄的错误。
      }
    }
  }

  function pruneSessions(diskIds) {
    const known = new Set();
    const sessionRows = db.prepare('SELECT conv_id FROM sessions').all();
    for (const row of sessionRows) known.add(row.conv_id);
    const chunkRows = db
      .prepare("SELECT DISTINCT source_key FROM chunks WHERE source_type = 'session'")
      .all();
    for (const row of chunkRows) known.add(row.source_key);
    const removed = Array.from(known).filter((convId) => !diskIds.has(convId));
    if (removed.length === 0) return 0;
    transaction(() => {
      for (const convId of removed) {
        deleteChunksForSource('session', convId);
        db.prepare('DELETE FROM sessions WHERE conv_id = ?').run(convId);
      }
    });
    return removed.length;
  }

  function syncOneCorpusFile(fileEntry) {
    const oldRow = db
      .prepare('SELECT * FROM corpus_files WHERE source_key = ?')
      .get(fileEntry.sourceKey);
    const embedFlag = fileEntry.embedEnabled ? 1 : 0;
    const now = Date.now();

    if (
      oldRow &&
      oldRow.abs_path === fileEntry.absPath &&
      oldRow.size === fileEntry.size &&
      oldRow.mtime_ms === fileEntry.mtimeMs &&
      oldRow.parser === fileEntry.parser &&
      oldRow.collection === fileEntry.collection &&
      oldRow.collection_label === fileEntry.collectionLabel &&
      oldRow.display_path === fileEntry.displayPath
    ) {
      if (oldRow.embed_enabled !== embedFlag) {
        transaction(() => {
          stmtUpsertCorpusFile.run(
            fileEntry.sourceKey,
            fileEntry.collection,
            fileEntry.collectionLabel,
            fileEntry.absPath,
            fileEntry.displayPath,
            fileEntry.size,
            fileEntry.mtimeMs,
            oldRow.sha1,
            fileEntry.parser,
            embedFlag,
            oldRow.chunk_count,
            now,
          );
        });
        return { status: 'meta_updated', chunks: oldRow.chunk_count };
      }
      return { status: 'unchanged', chunks: oldRow.chunk_count };
    }

    const { sha1, chunks } = parseAndChunkFile(fileEntry);
    if (
      oldRow &&
      oldRow.sha1 === sha1 &&
      oldRow.parser === fileEntry.parser &&
      oldRow.collection === fileEntry.collection &&
      oldRow.chunk_count === chunks.length
    ) {
      transaction(() => {
        stmtUpsertCorpusFile.run(
          fileEntry.sourceKey,
          fileEntry.collection,
          fileEntry.collectionLabel,
          fileEntry.absPath,
          fileEntry.displayPath,
          fileEntry.size,
          fileEntry.mtimeMs,
          sha1,
          fileEntry.parser,
          embedFlag,
          chunks.length,
          now,
        );
      });
      return { status: 'meta_updated', chunks: chunks.length };
    }

    const tsMs = Number.isFinite(fileEntry.mtimeMs) ? Math.floor(fileEntry.mtimeMs) : 0;
    transaction(() => {
      deleteChunksForSource('corpus', fileEntry.sourceKey);
      for (const chunk of chunks) {
        insertChunk(
          {
            source_type: 'corpus',
            source_key: fileEntry.sourceKey,
            item_seq: chunk.itemSeq,
            step_index: null,
            role: fileEntry.collection,
            tags: chunk.tags || fileEntry.collection,
            ts_ms: tsMs,
            text: chunk.text,
            file_offset: null,
            file_len: null,
          },
          tokenizeForFts(chunk.ftsSource || chunk.text),
        );
      }
      stmtUpsertCorpusFile.run(
        fileEntry.sourceKey,
        fileEntry.collection,
        fileEntry.collectionLabel,
        fileEntry.absPath,
        fileEntry.displayPath,
        fileEntry.size,
        fileEntry.mtimeMs,
        sha1,
        fileEntry.parser,
        embedFlag,
        chunks.length,
        now,
      );
    });
    return { status: oldRow ? 'updated' : 'added', chunks: chunks.length };
  }

  function pruneCorpusFiles(diskSourceKeys, onlyCollection = null) {
    const known = new Set();
    const fileRows = onlyCollection
      ? db
          .prepare('SELECT source_key FROM corpus_files WHERE collection = ?')
          .all(onlyCollection)
      : db.prepare('SELECT source_key FROM corpus_files').all();
    for (const row of fileRows) known.add(row.source_key);

    const chunkRows = onlyCollection
      ? db
          .prepare(
            "SELECT DISTINCT source_key FROM chunks WHERE source_type = 'corpus' AND role = ?",
          )
          .all(onlyCollection)
      : db
          .prepare("SELECT DISTINCT source_key FROM chunks WHERE source_type = 'corpus'")
          .all();
    for (const row of chunkRows) known.add(row.source_key);

    const removed = Array.from(known).filter((key) => !diskSourceKeys.has(key));
    if (removed.length === 0) return 0;
    transaction(() => {
      for (const sourceKey of removed) {
        deleteChunksForSource('corpus', sourceKey);
        db.prepare('DELETE FROM corpus_files WHERE source_key = ?').run(sourceKey);
      }
    });
    return removed.length;
  }

  function missingVectorWhere(sourceType = null, { collection = null, forceEmbed = false } = {}) {
    const config = getEmbedConfig();
    const metaModel = getMeta('embed_model');
    const metaDim = Number(getMeta('embed_dim') ?? 0);
    const expectedBytes =
      metaModel === config.model && Number.isFinite(metaDim) && metaDim > 0
        ? metaDim * 4
        : null;
    let where = '((c.vec IS NULL OR c.vec_model IS NULL OR c.vec_model != ?)';
    const params = [config.model];
    if (expectedBytes !== null) {
      where += ' OR (c.vec_model = ? AND length(c.vec) != ?)';
      params.push(config.model, expectedBytes);
    }
    where += ')';
    const effectiveSourceType = sourceType || (collection ? 'corpus' : null);
    if (effectiveSourceType) {
      where += ' AND c.source_type = ?';
      params.push(effectiveSourceType);
    }
    if (collection) {
      where += ' AND c.role = ?';
      params.push(collection);
    }
    if (!forceEmbed) {
      where += " AND (c.source_type != 'corpus' OR COALESCE(cf.embed_enabled, 1) = 1)";
    }
    return { where, params, config };
  }

  function countMissingVectors({ sourceType = null, collection = null, forceEmbed = false } = {}) {
    const { where, params } = missingVectorWhere(sourceType, { collection, forceEmbed });
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM chunks c
         LEFT JOIN corpus_files cf ON c.source_type = 'corpus' AND c.source_key = cf.source_key
         WHERE ${where}`,
      )
      .get(...params);
    return Number(row.count);
  }

  function embeddingInput(row) {
    if (row.source_type === 'ledger') {
      const parsed = parseNoteRecord({ val: row.text });
      if (parsed && parsed.text.trim()) return parsed.text;
      if (parsed && parsed.tags.length > 0) return parsed.tags.join(' ');
      if (row.text && row.text.trim()) return row.text;
      return '(empty)';
    }
    return row.text && row.text.trim() ? row.text : '(empty)';
  }

  async function backfillVectors({
    batch = DEFAULT_BACKFILL_BATCH,
    limit = Number.POSITIVE_INFINITY,
    deadlineMs = 0,
    timeoutMs,
    sourceType = null,
    collection = null,
    forceEmbed = false,
    onProgress,
  } = {}) {
    const { where, params, config } = missingVectorWhere(sourceType, { collection, forceEmbed });
    const totalMissing = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM chunks c
           LEFT JOIN corpus_files cf ON c.source_type = 'corpus' AND c.source_key = cf.source_key
           WHERE ${where}`,
        )
        .get(...params).count,
    );
    if (!config.enabled) {
      return { ok: false, reason: 'disabled', embedded: 0, attempted: 0, totalMissing, model: config.model };
    }

    const batchSize =
      Number.isFinite(batch) && batch > 0 ? Math.max(1, Math.floor(batch)) : DEFAULT_BACKFILL_BATCH;
    const maxCount =
      limit === Number.POSITIVE_INFINITY || limit === undefined || limit === null
        ? Number.POSITIVE_INFINITY
        : Math.max(0, Math.floor(Number(limit) || 0));
    if (maxCount === 0) {
      return { ok: true, embedded: 0, attempted: 0, totalMissing, model: config.model };
    }

    const startedAt = Date.now();
    const stmtSetVec = db.prepare('UPDATE chunks SET vec = ?, vec_model = ? WHERE id = ?');
    let embedded = 0;
    let attempted = 0;
    let ok = true;
    let reason = null;

    while (embedded < maxCount) {
      if (deadlineMs > 0 && Date.now() - startedAt >= deadlineMs) break;
      const take = Math.min(batchSize, maxCount - embedded);
      const rows = db
        .prepare(
          `SELECT c.id, c.source_type, c.text
           FROM chunks c
           LEFT JOIN corpus_files cf ON c.source_type = 'corpus' AND c.source_key = cf.source_key
           WHERE ${where}
           ORDER BY CASE c.source_type WHEN 'ledger' THEN 0 WHEN 'session' THEN 1 ELSE 2 END ASC, c.id DESC
           LIMIT ?`,
        )
        .all(...params, take);
      if (rows.length === 0) break;
      attempted += rows.length;
      const vectors = await embedTexts(rows.map(embeddingInput), { timeoutMs });
      if (!vectors || vectors.length !== rows.length) {
        ok = false;
        reason = 'embed_failed';
        break;
      }
      const dim = vectors[0] ? vectors[0].length : 0;
      if (!dim || vectors.some((vector) => !vector || vector.length !== dim)) {
        ok = false;
        reason = 'invalid_vector';
        break;
      }
      transaction(() => {
        for (let i = 0; i < rows.length; i += 1) {
          stmtSetVec.run(encodeVec(vectors[i]), config.model, rows[i].id);
        }
        setMeta('embed_model', config.model);
        setMeta('embed_dim', String(dim));
      });
      embedded += rows.length;
      if (typeof onProgress === 'function') {
        onProgress({ embedded, attempted, totalMissing, model: config.model });
      }
    }

    const remaining = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM chunks c
           LEFT JOIN corpus_files cf ON c.source_type = 'corpus' AND c.source_key = cf.source_key
           WHERE ${where}`,
        )
        .get(...params).count,
    );
    return {
      ok,
      reason,
      embedded,
      attempted,
      totalMissing,
      remaining,
      model: config.model,
    };
  }

  async function syncCorpus({
    onlyCollection = null,
    configPath,
    backfill = false,
    backfillLimit = SYNC_BACKFILL_LIMIT,
    backfillTimeoutMs = SYNC_BACKFILL_TIMEOUT_MS,
    forceEmbed = false,
  } = {}) {
    const activeConfigPath =
      configPath !== undefined
        ? resolveCorpusConfigPath({ corpusConfigPath: configPath, baseDir })
        : resolveCorpusConfigPath({ corpusConfigPath: corpusConfigOption, baseDir });
    if (!activeConfigPath) {
      return {
        configured: false,
        configPath: null,
        collections: 0,
        files: 0,
        added: 0,
        updated: 0,
        metaUpdated: 0,
        unchanged: 0,
        pruned: 0,
        totalChunks: 0,
        warnings: [],
        backfill: null,
      };
    }

    const config = loadCorpusConfig(activeConfigPath);
    const discovered = discoverCorpusFiles(config, { onlyCollection });
    const warnings = [...discovered.warnings];
    const diskSourceKeys = new Set();
    let added = 0;
    let updated = 0;
    let metaUpdated = 0;
    let unchanged = 0;
    let totalChunks = 0;

    for (const fileEntry of discovered.files) {
      diskSourceKeys.add(fileEntry.sourceKey);
      try {
        const res = syncOneCorpusFile(fileEntry);
        totalChunks += res.chunks;
        if (res.status === 'added') added += 1;
        else if (res.status === 'updated') updated += 1;
        else if (res.status === 'meta_updated') metaUpdated += 1;
        else unchanged += 1;
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        warnings.push(`解析失败已跳过 (${fileEntry.sourceKey}): ${message}`);
      }
    }

    const pruned = pruneCorpusFiles(diskSourceKeys, onlyCollection);
    let backfillResult = null;
    if (backfill) {
      backfillResult = await backfillVectors({
        batch: backfillLimit,
        limit: backfillLimit,
        deadlineMs: backfillTimeoutMs,
        sourceType: 'corpus',
        collection: onlyCollection,
        forceEmbed,
      });
    }

    const matchedCollections = onlyCollection
      ? 1
      : config.collections.length;

    return {
      configured: true,
      configPath: activeConfigPath,
      collections: matchedCollections,
      files: discovered.files.length,
      added,
      updated,
      metaUpdated,
      unchanged,
      pruned,
      totalChunks,
      warnings,
      backfill: backfillResult,
    };
  }

  function listCorpusCollections({ configPath } = {}) {
    const config = getEmbedConfig();
    const activeConfigPath =
      configPath !== undefined
        ? resolveCorpusConfigPath({ corpusConfigPath: configPath, baseDir })
        : resolveCorpusConfigPath({ corpusConfigPath: corpusConfigOption, baseDir });

    const fileStats = db
      .prepare(
        `SELECT
           collection,
           MAX(collection_label) AS label,
           COUNT(*) AS file_count,
           SUM(chunk_count) AS file_chunk_sum,
           SUM(CASE WHEN embed_enabled = 1 THEN 1 ELSE 0 END) AS embed_enabled_files,
           SUM(CASE WHEN embed_enabled = 1 THEN chunk_count ELSE 0 END) AS embed_enabled_chunks,
           MAX(updated_at) AS last_updated_at
         FROM corpus_files
         GROUP BY collection
         ORDER BY collection ASC`,
      )
      .all();

    const chunkStats = db
      .prepare(
        `SELECT
           role AS collection,
           COUNT(*) AS chunk_count,
           SUM(CASE WHEN vec IS NOT NULL AND vec_model = ? THEN 1 ELSE 0 END) AS embedded_count
         FROM chunks
         WHERE source_type = 'corpus'
         GROUP BY role`,
      )
      .all(config.model);

    const chunkMap = new Map(chunkStats.map((row) => [row.collection, row]));
    const byName = new Map();

    if (activeConfigPath) {
      try {
        const parsed = loadCorpusConfig(activeConfigPath);
        for (const col of parsed.collections) {
          byName.set(col.name, {
            collection: col.name,
            label: col.label || col.name,
            configured: true,
            embed_default: col.embed !== false,
            file_count: 0,
            chunk_count: 0,
            embedded_count: 0,
            embed_enabled_files: 0,
            embed_enabled_chunks: 0,
            last_updated_at: 0,
          });
        }
      } catch {
        // 配置文件不可读时仍展示已入库统计。
      }
    }

    for (const row of fileStats) {
      const existing = byName.get(row.collection) || {
        collection: row.collection,
        label: row.label || row.collection,
        configured: false,
        embed_default: Number(row.embed_enabled_files || 0) > 0,
        file_count: 0,
        chunk_count: 0,
        embedded_count: 0,
        embed_enabled_files: 0,
        embed_enabled_chunks: 0,
        last_updated_at: 0,
      };
      const cs = chunkMap.get(row.collection);
      existing.label = existing.label || row.label || row.collection;
      existing.file_count = Number(row.file_count || 0);
      existing.chunk_count = Number(cs ? cs.chunk_count : row.file_chunk_sum || 0);
      existing.embedded_count = Number(cs ? cs.embedded_count : 0);
      existing.embed_enabled_files = Number(row.embed_enabled_files || 0);
      existing.embed_enabled_chunks = Number(row.embed_enabled_chunks || 0);
      existing.last_updated_at = Number(row.last_updated_at || 0);
      byName.set(row.collection, existing);
    }

    for (const cs of chunkStats) {
      if (!byName.has(cs.collection)) {
        byName.set(cs.collection, {
          collection: cs.collection,
          label: cs.collection,
          configured: false,
          embed_default: false,
          file_count: 0,
          chunk_count: Number(cs.chunk_count || 0),
          embedded_count: Number(cs.embedded_count || 0),
          embed_enabled_files: 0,
          embed_enabled_chunks: 0,
          last_updated_at: 0,
        });
      }
    }

    return {
      configPath: activeConfigPath,
      embedModel: config.model,
      collections: Array.from(byName.values()),
    };
  }

  function getCorpusFile(sourceKey) {
    return db.prepare('SELECT * FROM corpus_files WHERE source_key = ?').get(sourceKey) || null;
  }

  function listCorpusFiles({ collection = null } = {}) {
    if (collection) {
      return db
        .prepare(
          'SELECT source_key, collection, display_path, abs_path, parser FROM corpus_files WHERE collection = ? ORDER BY source_key ASC',
        )
        .all(collection);
    }
    return db
      .prepare(
        'SELECT source_key, collection, display_path, abs_path, parser FROM corpus_files ORDER BY source_key ASC',
      )
      .all();
  }

  async function syncLedgers({
    only = null,
    backfill = false,
    backfillLimit = SYNC_BACKFILL_LIMIT,
    backfillTimeoutMs = SYNC_BACKFILL_TIMEOUT_MS,
    backfillSourceType = 'ledger',
  } = {}) {
    const files = listLedgerFiles();
    const diskIds = new Set(files.map((item) => item.ns));
    const selected = only === null ? files : files.filter((item) => item.ns === only);
    let processed = 0;
    let changed = 0;
    for (const item of selected) {
      let stat;
      try {
        stat = fs.statSync(item.file);
      } catch {
        continue;
      }
      const state = readLedgerState(item.ns);
      if (state && state.mtimeMs === stat.mtimeMs && state.size === stat.size) continue;
      processed += 1;
      try {
        if (reconcileLedger(item.ns, stat)) changed += 1;
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        console.error(`[elys-rag] ledger ${item.ns}: ${message}`);
      }
    }
    const pruned = pruneLedgerSources(diskIds);
    let backfillResult = null;
    if (backfill) {
      backfillResult = await backfillVectors({
        batch: backfillLimit,
        limit: backfillLimit,
        deadlineMs: backfillTimeoutMs,
        sourceType: backfillSourceType,
      });
    }
    return { processed, changed, pruned, backfill: backfillResult };
  }

  async function syncSessions({
    backfill = false,
    backfillLimit = SYNC_BACKFILL_LIMIT,
    backfillTimeoutMs = SYNC_BACKFILL_TIMEOUT_MS,
    backfillSourceType = 'session',
  } = {}) {
    const found = listTranscriptFiles();
    const diskIds = new Set(found.map((item) => item.convId));
    let changed = 0;
    for (const item of found) {
      try {
        if (syncOneSession(item.convId, item.file, item.stat)) changed += 1;
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        console.error(`[elys-rag] session ${item.convId}: ${message}`);
      }
    }
    const pruned = pruneSessions(diskIds);
    let backfillResult = null;
    if (backfill) {
      backfillResult = await backfillVectors({
        batch: backfillLimit,
        limit: backfillLimit,
        deadlineMs: backfillTimeoutMs,
        sourceType: backfillSourceType,
      });
    }
    return { processed: found.length, changed, pruned, backfill: backfillResult };
  }

  function listSessions({ limit = Number.POSITIVE_INFINITY } = {}) {
    const rows = db
      .prepare('SELECT * FROM sessions WHERE turn_count > 0')
      .all();
    rows.sort((a, b) => {
      const ta = Date.parse(a.updated_at || '');
      const tb = Date.parse(b.updated_at || '');
      const diff = (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
      if (diff !== 0) return diff;
      if (a.conv_id < b.conv_id) return -1;
      if (a.conv_id > b.conv_id) return 1;
      return 0;
    });
    if (!Number.isFinite(limit)) return rows;
    return rows.slice(0, Math.max(0, Math.floor(limit)));
  }

  function getSession(convId) {
    return db.prepare('SELECT * FROM sessions WHERE conv_id = ?').get(convId) || null;
  }

  function getSessionTurns(convId) {
    return db
      .prepare(
        `SELECT id, source_type, source_key, item_seq, step_index, role, tags, ts_ms,
                text, access_count, last_access
         FROM chunks
         WHERE source_type = 'session' AND source_key = ?
         ORDER BY item_seq ASC`,
      )
      .all(convId);
  }

  function touchChunks(ids) {
    const unique = Array.from(
      new Set(
        (Array.isArray(ids) ? ids : [])
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    );
    if (unique.length === 0) return 0;
    const now = Date.now();
    const stmt = db.prepare(
      'UPDATE chunks SET access_count = access_count + 1, last_access = ? WHERE id = ?',
    );
    let updated = 0;
    transaction(() => {
      for (const id of unique) {
        const info = stmt.run(now, id);
        updated += Number(info.changes || 0);
      }
    });
    return updated;
  }

  function sourceFilter(alias, sourceType, sourceKey, onlyFact, collection = null) {
    const clauses = [`${alias}.source_type = ?`];
    const params = [sourceType];
    if (sourceKey !== null && sourceKey !== undefined) {
      clauses.push(`${alias}.source_key = ?`);
      params.push(sourceKey);
    }
    if (sourceType === 'corpus' && collection !== null && collection !== undefined && collection !== '*') {
      clauses.push(`${alias}.role = ?`);
      params.push(collection);
    }
    if (onlyFact) clauses.push(`${alias}.role = 'fact'`);
    return { where: clauses.join(' AND '), params };
  }

  function chunkMatchText(row) {
    if (row.source_type === 'ledger') {
      const parsed = parseNoteRecord({ val: row.text });
      const body = parsed ? parsed.text : row.text;
      const tags = String(row.tags || '').replace(/,/g, ' ');
      return `${body} ${tags}`.toLowerCase();
    }
    return `${row.text || ''} ${row.tags || ''}`.toLowerCase();
  }

  async function searchChunks(params = {}) {
    const sourceType = params.sourceType;
    if (sourceType !== 'ledger' && sourceType !== 'session' && sourceType !== 'corpus') {
      throw new Error('sourceType 必须是 ledger、session 或 corpus');
    }
    const sourceKey = params.sourceKey ?? null;
    const collection = params.collection ?? null;
    const onlyFact = params.onlyFact === true;
    const newestFirst = params.newestFirst !== false;
    const rawQuery = typeof params.query === 'string' ? params.query.trim() : '';
    const keywords = Array.isArray(params.keywords)
      ? params.keywords
          .filter((keyword) => typeof keyword === 'string' && keyword.length > 0)
          .map((keyword) => keyword.toLowerCase())
      : [];
    if (!rawQuery && keywords.length === 0) {
      throw new Error('query 或 keywords 至少提供一个');
    }
    let limit = Number.isFinite(params.limit) ? Math.floor(params.limit) : DEFAULT_SEARCH_LIMIT;
    if (limit <= 0) limit = DEFAULT_SEARCH_LIMIT;

    const ftsText = [rawQuery, ...keywords].filter(Boolean).join(' ');
    const ftsQuery = buildFtsQuery(ftsText);
    const keywordFilter = keywords.length > 0 ? keywords : null;
    const filter = sourceFilter('c', sourceType, sourceKey, onlyFact, collection);
    const candidateMap = new Map();

    let ftsRank = 0;
    if (ftsQuery) {
      const rows = db
        .prepare(
          `SELECT c.*, bm25(chunks_fts) AS bm
           FROM chunks_fts
           JOIN chunks c ON c.id = chunks_fts.rowid
           WHERE chunks_fts MATCH ? AND ${filter.where}
           ORDER BY bm ASC
           LIMIT ?`,
        )
        .all(ftsQuery, ...filter.params, ROUTE_LIMIT);
      for (const row of rows) {
        if (keywordFilter && !keywordFilter.some((keyword) => chunkMatchText(row).includes(keyword))) {
          continue;
        }
        ftsRank += 1;
        const candidate = candidateMap.get(row.id) || { ...row };
        candidate.fts_rank = ftsRank;
        candidateMap.set(row.id, candidate);
      }
    }

    if (rawQuery) {
      const config = getEmbedConfig();
      if (config.enabled) {
        const vectorExists = db
          .prepare(
            `SELECT 1 AS present FROM chunks c
             WHERE ${filter.where} AND c.vec IS NOT NULL AND c.vec_model = ?
             LIMIT 1`,
          )
          .get(...filter.params, config.model);
        if (vectorExists) {
          const queryVector = await embedText(rawQuery);
          if (queryVector && queryVector.length > 0) {
            const vectorRows = db
              .prepare(
                `SELECT c.* FROM chunks c
                 WHERE ${filter.where} AND c.vec IS NOT NULL AND c.vec_model = ?`,
              )
              .all(...filter.params, config.model);
            const scored = [];
            for (const row of vectorRows) {
              if (
                keywordFilter &&
                !keywordFilter.some((keyword) => chunkMatchText(row).includes(keyword))
              ) {
                continue;
              }
              const vec = decodeVec(row.vec);
              if (!vec || vec.length !== queryVector.length) continue;
              const similarity = dotProduct(queryVector, vec);
              if (similarity === null || similarity < SIMILARITY_THRESHOLD) continue;
              scored.push({ row, similarity });
            }
            scored.sort((a, b) => {
              if (b.similarity !== a.similarity) return b.similarity - a.similarity;
              return a.row.id - b.row.id;
            });
            let vecRank = 0;
            for (const item of scored.slice(0, ROUTE_LIMIT)) {
              vecRank += 1;
              const existing = candidateMap.get(item.row.id);
              const candidate = existing || { ...item.row };
              candidate.vec_rank = vecRank;
              candidate.similarity = item.similarity;
              candidateMap.set(item.row.id, candidate);
            }
          }
        }
      }
    }

    const now = Date.now();
    const results = Array.from(candidateMap.values()).map((row) => {
      const rrf = rrfScore(row.fts_rank, row.vec_rank);
      const { recency, importance } = scoreFactors({
        source_type: row.source_type,
        role: row.role,
        ts_ms: row.ts_ms,
        access_count: row.access_count,
        nowMs: now,
      });
      return {
        id: row.id,
        source_type: row.source_type,
        source_key: row.source_key,
        item_seq: row.item_seq,
        step_index: row.step_index,
        role: row.role,
        tags: row.tags,
        ts_ms: row.ts_ms,
        text: row.text,
        file_offset: row.file_offset,
        file_len: row.file_len,
        vec_model: row.vec_model,
        access_count: row.access_count,
        last_access: row.last_access,
        fts_rank: row.fts_rank ?? null,
        vec_rank: row.vec_rank ?? null,
        similarity: row.similarity ?? null,
        rrf,
        recency,
        importance,
        score: rrf * recency * importance,
      };
    });

    results.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      if (newestFirst) {
        if (a.ts_ms !== b.ts_ms) return b.ts_ms - a.ts_ms;
        return b.item_seq - a.item_seq;
      }
      if (a.ts_ms !== b.ts_ms) return a.ts_ms - b.ts_ms;
      return a.id - b.id;
    });

    return results.slice(0, limit);
  }

  function expandWithRadius({ hits = [], radius = 0, onlyFact = false } = {}) {
    const safeRadius =
      Number.isFinite(radius) && radius >= 0 ? Math.floor(radius) : 0;
    const groups = new Map();
    for (const hit of hits) {
      const key = `${hit.source_type}\u0000${hit.source_key}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          source_type: hit.source_type,
          source_key: hit.source_key,
          hits: [],
          bestScore: Number.isFinite(hit.score) ? hit.score : 0,
        };
        groups.set(key, group);
      }
      group.hits.push(hit);
      if (Number.isFinite(hit.score) && hit.score > group.bestScore) group.bestScore = hit.score;
    }

    const output = [];
    for (const group of groups.values()) {
      const sortedHits = group.hits.slice().sort((a, b) => a.item_seq - b.item_seq);
      const ranges = [];
      for (const hit of sortedHits) {
        const start = Math.max(0, hit.item_seq - safeRadius);
        const end = hit.item_seq + safeRadius;
        if (ranges.length > 0 && start <= ranges[ranges.length - 1].end + 1) {
          ranges[ranges.length - 1].end = Math.max(ranges[ranges.length - 1].end, end);
        } else {
          ranges.push({ start, end });
        }
      }
      const intervals = [];
      for (const range of ranges) {
        const clauses = ['source_type = ?', 'source_key = ?', 'item_seq BETWEEN ? AND ?'];
        const params = [group.source_type, group.source_key, range.start, range.end];
        if (onlyFact) clauses.push("role = 'fact'");
        const rows = db
          .prepare(
            `SELECT id, source_type, source_key, item_seq, step_index, role, tags, ts_ms,
                    text, access_count, last_access
             FROM chunks WHERE ${clauses.join(' AND ')}
             ORDER BY item_seq ASC`,
          )
          .all(...params);
        intervals.push({ start: range.start, end: range.end, rows });
      }
      output.push({
        source_type: group.source_type,
        source_key: group.source_key,
        bestScore: group.bestScore,
        intervals,
      });
    }
    return output;
  }

  function close() {
    try {
      db.close();
    } catch {
      // 允许重复关闭。
    }
  }

  return {
    baseDir,
    sessionRoot,
    corpusConfigPath: resolvedCorpusConfig,
    dbFile,
    close,
    getMeta,
    setMeta,
    syncLedgers,
    syncSessions,
    syncCorpus,
    listCorpusCollections,
    listCorpusFiles,
    getCorpusFile,
    backfillVectors,
    countMissingVectors,
    searchChunks,
    expandWithRadius,
    touchChunks,
    listSessions,
    getSession,
    getSessionTurns,
  };
}

export default { openRagIndex, scoreFactors, rrfScore };
