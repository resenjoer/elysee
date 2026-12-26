#!/usr/bin/env node
// test-rag.mjs —— v3.0 混合检索离线测试（本地 Mock HTTP Embedder、临时目录、5000ms 硬超时）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { openRagIndex, scoreFactors, rrfScore } from './rag-index.mjs';
import { tokenizeTokens, tokenizeQueryTokens, buildFtsQuery } from './rag-tokenize.mjs';
import { embedText, embedTexts, getEmbedConfig } from './rag-embed.mjs';

const HERE = import.meta.dirname;
const SERVER = path.join(HERE, 'elys-mcp.mjs');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-rag-test-'));
const TEST_MODEL = 'test-model';
const TEST_MODEL_B = 'test-model-b';
const DAY_MS = 86_400_000;

const hardTimeout = setTimeout(() => {
  console.error('TEST FAIL: exceeded 5000ms hard timeout');
  process.exit(1);
}, 5000);

let workspaceCounter = 0;
let mockServer = null;
let baseUrl = '';
const pendingTimers = new Set();

function freshWorkspace(label) {
  workspaceCounter += 1;
  const dir = path.join(ROOT, `${String(workspaceCounter).padStart(2, '0')}-${label}`);
  const ws = {
    dir,
    baseDir: path.join(dir, 'ledgers'),
    sessionRoot: path.join(dir, 'sessions'),
  };
  fs.mkdirSync(ws.baseDir, { recursive: true });
  fs.mkdirSync(ws.sessionRoot, { recursive: true });
  return ws;
}

const BASE_VECTORS = {
  水杯: [3, 4, 0, 0],
  杯子: [3, 4, 0, 0],
  电脑: [2, 0, 0, 0],
  计算机: [2, 0, 0, 0],
  alpha: [4, 0, 0, 0],
  synonym: [4, 0, 0, 0],
  'alpha noise': [0, 4, 0, 0],
};

function dimensionForModel(model) {
  return String(model).includes('-b') ? 8 : 4;
}

function vectorFor(text, model) {
  const dim = dimensionForModel(model);
  const base = BASE_VECTORS[text] || [0, 0, 0, 1];
  const vector = new Array(dim).fill(0);
  for (let i = 0; i < Math.min(dim, base.length); i += 1) vector[i] = base[i];
  return vector;
}

function useMock(model = TEST_MODEL, route = '/api/embed') {
  process.env.ELYS_EMBED_MODE = 'auto';
  process.env.ELYS_EMBED_URL = `${baseUrl}${route}`;
  process.env.ELYS_EMBED_MODEL = model;
}

function disableEmbed() {
  process.env.ELYS_EMBED_MODE = 'off';
  process.env.ELYS_EMBED_MODEL = TEST_MODEL;
}

function startMockServer() {
  return new Promise((resolve, reject) => {
    mockServer = http.createServer((req, res) => {
      res.on('error', () => {});
      req.on('error', () => {});
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        let payload;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          res.statusCode = 400;
          res.end('bad json');
          return;
        }
        const inputs = Array.isArray(payload.input) ? payload.input : [payload.input];
        const model = typeof payload.model === 'string' ? payload.model : TEST_MODEL;
        const vectors = inputs.map((text) => vectorFor(String(text), model));
        const respond = () => {
          if (res.destroyed || res.writableEnded) return;
          try {
            res.setHeader('content-type', 'application/json');
            if (String(req.url).includes('/v1/embeddings')) {
              res.end(
                JSON.stringify({
                  data: vectors.map((embedding, index) => ({ index, embedding })),
                }),
              );
            } else {
              res.end(JSON.stringify({ embeddings: vectors }));
            }
          } catch {
            // 客户端可能已因超时断开。
          }
        };
        const route = String(req.url);
        const delay = route.startsWith('/slow/') ? 1200 : route.startsWith('/delayed/') ? 900 : 0;
        if (delay > 0) {
          const timer = setTimeout(() => {
            pendingTimers.delete(timer);
            respond();
          }, delay);
          pendingTimers.add(timer);
        } else {
          respond();
        }
      });
    });
    mockServer.on('error', reject);
    mockServer.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${mockServer.address().port}`;
      resolve();
    });
  });
}

function getClosedPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function ledgerLine(seq, text, tags = ['general'], kind = 'fact') {
  const prefix = `[${kind}|ts=${1700000000000 + seq}|tags=${tags.join(',')}] `;
  const val = `${prefix}${text}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `${seq}  cls=note/1 role:s=${kind === 'note' ? 'assistant' : 'user'} val:s="${val}" end`;
}

function writeLedger(ws, ns, lines) {
  const file = path.join(ws.baseDir, `${ns}.elys`);
  fs.writeFileSync(file, `elys/1\n${lines.join('\n')}\n`, 'utf8');
  return file;
}

function writeTranscript(ws, convId, lines) {
  const file = path.join(
    ws.sessionRoot,
    convId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
  return file;
}

function sessionUser(text, step, createdAt = '2026-12-23T10:00:00Z') {
  return {
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    content: text,
    step_index: step,
    created_at: createdAt,
  };
}

function sessionAssistant(text, step, createdAt = '2026-12-23T10:01:00Z') {
  return {
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    content: text,
    step_index: step,
    created_at: createdAt,
  };
}

async function withRag(ws, fn) {
  const rag = openRagIndex({ baseDir: ws.baseDir, sessionRoot: ws.sessionRoot });
  try {
    return await fn(rag);
  } finally {
    rag.close();
  }
}

function indexQuery(ws, fn) {
  const db = new DatabaseSync(path.join(ws.baseDir, 'index.sqlite'), { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function chunkCount(ws, sourceType) {
  return Number(
    indexQuery(ws, (db) =>
      db.prepare('SELECT COUNT(*) AS count FROM chunks WHERE source_type = ?').get(sourceType),
    ).count,
  );
}

function runNodeScript(script, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: HERE,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function startMcp(ws) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: HERE,
    env: {
      ...process.env,
      ELYS_MCP_DIR: ws.baseDir,
      ELYS_SESSION_ROOT: ws.sessionRoot,
      ELYS_EMBED_MODE: 'auto',
      ELYS_EMBED_URL: `${baseUrl}/api/embed`,
      ELYS_EMBED_MODEL: TEST_MODEL,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdoutBuffer = '';
  let stderr = '';
  let nextId = 1;
  const pending = new Map();
  const closed = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      for (const waiter of pending.values()) {
        waiter.reject(new Error(`MCP child exited early code=${code} signal=${signal}: ${stderr}`));
      }
      pending.clear();
      resolve({ code, signal });
    });
  });
  child.on('error', (err) => {
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk.toString('utf8');
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        message &&
        Object.prototype.hasOwnProperty.call(message, 'id') &&
        pending.has(message.id)
      ) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error(`${message.error.code}: ${message.error.message}`));
        else waiter.resolve(message.result);
      }
    }
  });

  return {
    request(method, params) {
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        const payload = { jsonrpc: '2.0', id, method };
        if (params !== undefined) payload.params = params;
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      });
    },
    notify(method, params) {
      const payload = { jsonrpc: '2.0', method };
      if (params !== undefined) payload.params = params;
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    async stop() {
      child.stdin.end();
      await closed;
    },
    get stderr() {
      return stderr;
    },
  };
}

async function main() {
  await startMockServer();
  disableEmbed();

  // ---------- 1: 中文切词 + FTS5 特殊字符安全查询 ----------
  {
    const tokens = tokenizeTokens('水杯 2026 C++ AND/OR');
    for (const token of ['水', '水杯', '杯', '2026', 'c', 'and', 'or']) {
      assert.ok(tokens.includes(token), `token missing: ${token}`);
    }
    const queryTokens = tokenizeQueryTokens('水杯');
    assert.deepEqual(queryTokens, ['水杯']);
    assert.equal(buildFtsQuery('水杯'), '"水杯"');
    assert.equal(buildFtsQuery('锚'), '"锚"');
    assert.equal(
      buildFtsQuery('水杯里的水'),
      '"水杯" OR "杯里" OR "里的" OR "的水"',
    );
    const ftsQuery = buildFtsQuery('C++ "quoted" - AND/OR NEAR');
    for (const piece of ['"c"', '"quoted"', '"and"', '"or"', '"near"']) {
      assert.ok(ftsQuery.includes(piece), `fts query missing: ${piece}`);
    }
    assert.ok(!ftsQuery.includes(' OR  OR '), 'FTS 查询不应出现空项');

    const ws = freshWorkspace('token');
    writeLedger(ws, 'ns', [ledgerLine(1, 'C++ AND/OR "quoted" - 1')]);
    disableEmbed();
    await withRag(ws, async (rag) => {
      await rag.syncLedgers();
      const hits = await rag.searchChunks({
        sourceType: 'ledger',
        sourceKey: 'ns',
        query: 'C++ AND/OR "quoted" - 1',
        limit: 5,
      });
      assert.equal(hits.length, 1);
      assert.equal(hits[0].item_seq, 1);
    });
    console.error('PASS 1: 中文 unigram+bigram + FTS5 特殊字符安全查询');
  }

  // ---------- 2: Ollama /api/embed + OpenAI /v1/embeddings 兼容 ----------
  {
    useMock(TEST_MODEL);
    const one = await embedText('水杯');
    assert.ok(one instanceof Float32Array);
    assert.equal(one.length, 4);
    assert.ok(Math.abs(one[0] - 0.6) < 1e-6);
    assert.ok(Math.abs(one[1] - 0.8) < 1e-6);

    process.env.ELYS_EMBED_URL = `${baseUrl}/v1/embeddings`;
    assert.equal(getEmbedConfig().format, 'openai');
    const many = await embedTexts(['水杯', '电脑']);
    assert.ok(Array.isArray(many) && many.length === 2);
    assert.ok(many.every((vector) => vector instanceof Float32Array));
    assert.ok(Math.abs(many[1][0] - 1) < 1e-6);

    const savedUrl = process.env.ELYS_EMBED_URL;
    const savedHost = process.env.OLLAMA_HOST;
    try {
      delete process.env.ELYS_EMBED_URL;
      process.env.OLLAMA_HOST = '0.0.0.0:11438';
      assert.equal(getEmbedConfig().url, 'http://127.0.0.1:11438/api/embed');
      delete process.env.OLLAMA_HOST;
      assert.equal(getEmbedConfig().url, 'http://127.0.0.1:11434/api/embed');
    } finally {
      if (savedUrl === undefined) delete process.env.ELYS_EMBED_URL;
      else process.env.ELYS_EMBED_URL = savedUrl;
      if (savedHost === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = savedHost;
    }
    useMock(TEST_MODEL);
    console.error('PASS 2: Embedding HTTP 双格式 + L2 归一化');
  }

  // ---------- 3: 同义词向量召回（字面无共同词元） ----------
  const vectorWs = freshWorkspace('vector');
  writeLedger(vectorWs, 'ns', [ledgerLine(1, '计算机')]);
  {
    useMock(TEST_MODEL);
    await withRag(vectorWs, async (rag) => {
      await rag.syncLedgers({ backfill: true });
      assert.equal(rag.countMissingVectors(), 0);
      const hits = await rag.searchChunks({
        sourceType: 'ledger',
        sourceKey: 'ns',
        query: '电脑',
        limit: 5,
      });
      assert.equal(hits.length, 1);
      assert.equal(hits[0].fts_rank, null);
      assert.equal(hits[0].vec_rank, 1);
      assert.equal(hits[0].vec_model, TEST_MODEL);

      disableEmbed();
      const lexicalOnly = await rag.searchChunks({
        sourceType: 'ledger',
        sourceKey: 'ns',
        query: '电脑',
        limit: 5,
      });
      assert.equal(lexicalOnly.length, 0, '字面路径不应命中同义词');
      useMock(TEST_MODEL);
    });
    console.error('PASS 3: 同义词向量召回（电脑 ↔ 计算机）');
  }

  // ---------- 4: Embedder 连接失败自动降级 BM25 ----------
  {
    const port = await getClosedPort();
    process.env.ELYS_EMBED_MODE = 'auto';
    process.env.ELYS_EMBED_URL = `http://127.0.0.1:${port}/api/embed`;
    process.env.ELYS_EMBED_MODEL = TEST_MODEL;
    await withRag(vectorWs, async (rag) => {
      const hits = await rag.searchChunks({
        sourceType: 'ledger',
        sourceKey: 'ns',
        query: '计算机',
        limit: 5,
      });
      assert.equal(hits.length, 1);
      assert.ok(hits[0].fts_rank > 0);
      assert.equal(hits[0].vec_rank, null);
    });
    console.error('PASS 4: Embedder 连接失败自动降级 BM25');
  }

  // ---------- 5: Embedder 超时（800ms）自动降级 BM25 ----------
  {
    useMock(TEST_MODEL, '/slow/api/embed');
    const started = Date.now();
    await withRag(vectorWs, async (rag) => {
      const hits = await rag.searchChunks({
        sourceType: 'ledger',
        sourceKey: 'ns',
        query: '计算机',
        limit: 5,
      });
      assert.equal(hits.length, 1);
      assert.ok(hits[0].fts_rank > 0);
      assert.equal(hits[0].vec_rank, null);
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 700, `embed timeout 未生效，耗时 ${elapsed}ms`);
    useMock(TEST_MODEL);
    console.error('PASS 5: Embedder 800ms 超时自动降级 BM25');
  }

  // ---------- 6: RRF 双路命中排在单路命中之前 ----------
  {
    useMock(TEST_MODEL);
    const ws = freshWorkspace('rrf');
    writeLedger(ws, 'ns', [
      ledgerLine(1, 'alpha'),
      ledgerLine(2, 'synonym'),
      ledgerLine(3, 'alpha noise'),
    ]);
    await withRag(ws, async (rag) => {
      await rag.syncLedgers({ backfill: true });
      const hits = await rag.searchChunks({
        sourceType: 'ledger',
        sourceKey: 'ns',
        query: 'alpha',
        limit: 10,
      });
      assert.equal(hits.length, 3);
      const alpha = hits.find((hit) => hit.item_seq === 1);
      const synonym = hits.find((hit) => hit.item_seq === 2);
      const noise = hits.find((hit) => hit.item_seq === 3);
      assert.ok(alpha && alpha.fts_rank > 0 && alpha.vec_rank > 0);
      assert.ok(synonym && synonym.fts_rank === null && synonym.vec_rank > 0);
      assert.ok(noise && noise.fts_rank > 0 && noise.vec_rank === null);
      assert.equal(hits[0].item_seq, 1, '双路命中应排第一');
      assert.ok(alpha.score > synonym.score);
      assert.ok(alpha.score > noise.score);

      await rag.touchChunks([alpha.id]);
      const again = await rag.searchChunks({
        sourceType: 'ledger',
        sourceKey: 'ns',
        query: 'alpha',
        limit: 10,
      });
      const touched = again.find((hit) => hit.id === alpha.id);
      assert.equal(touched.access_count, 1, '访问计数应写回');
    });
    console.error('PASS 6: RRF 双路命中排序 + 访问计数写回');
  }

  // ---------- 7: 惰性多因子排序 ----------
  {
    const now = Date.now();
    const old = now - 200 * DAY_MS;
    const recent = now - 1 * DAY_MS;
    const factOld = scoreFactors({ role: 'fact', ts_ms: old, access_count: 0, nowMs: now });
    const noteOld = scoreFactors({ role: 'note', ts_ms: old, access_count: 0, nowMs: now });
    assert.ok(factOld.recency > noteOld.recency, 'fact 应比 note 衰减慢');
    assert.ok(factOld.importance > noteOld.importance, 'fact 重要度应更高');
    const noteRecent = scoreFactors({ role: 'note', ts_ms: recent, access_count: 0, nowMs: now });
    assert.ok(noteRecent.recency > noteOld.recency, '近期条目应优于远期');
    const access2 = scoreFactors({ role: 'note', ts_ms: old, access_count: 2, nowMs: now });
    const access3 = scoreFactors({ role: 'note', ts_ms: old, access_count: 3, nowMs: now });
    assert.ok(access3.recency > access2.recency, 'access_count>=3 应触发高频锚点保护');
    const import10 = scoreFactors({ role: 'note', ts_ms: old, access_count: 10, nowMs: now });
    const import100 = scoreFactors({ role: 'note', ts_ms: old, access_count: 100, nowMs: now });
    assert.equal(import10.importance, import100.importance, 'access_count 强化应有上限');
    assert.ok(rrfScore(1, 1) > rrfScore(1, null));
    console.error('PASS 7: 惰性多因子（fact 衰减、近期、access_count 上限）');
  }

  // ---------- 8: 跨 namespace 搜索 + radius 上下文 ----------
  {
    disableEmbed();
    const ws = freshWorkspace('cross');
    writeLedger(ws, 'ns_a', [
      ledgerLine(1, '前文一'),
      ledgerLine(2, '共同关键词 跨库'),
      ledgerLine(3, '后文一'),
    ]);
    writeLedger(ws, 'ns_b', [
      ledgerLine(1, '共同关键词 另一库'),
      ledgerLine(2, '另一库后文'),
    ]);
    await withRag(ws, async (rag) => {
      await rag.syncLedgers();
      const hits = await rag.searchChunks({
        sourceType: 'ledger',
        sourceKey: null,
        keywords: ['共同关键词'],
        limit: 10,
      });
      assert.deepEqual(
        [...new Set(hits.map((hit) => hit.source_key))].sort(),
        ['ns_a', 'ns_b'],
      );
      const groups = rag.expandWithRadius({ hits, radius: 1 });
      assert.equal(groups.length, 2);
      const rows = groups.flatMap((group) =>
        group.intervals.flatMap((interval) => interval.rows.map((row) => row.text)),
      );
      assert.ok(rows.some((text) => text.includes('前文一')));
      assert.ok(rows.some((text) => text.includes('后文一')));
      assert.ok(rows.some((text) => text.includes('另一库后文')));
    });
    console.error('PASS 8: 跨 namespace 搜索 + radius 上下文');
  }

  // ---------- 9: 换模型不混算旧维度向量 ----------
  {
    useMock(TEST_MODEL);
    const ws = freshWorkspace('switch');
    writeLedger(ws, 'ns', [ledgerLine(1, '计算机')]);
    await withRag(ws, async (rag) => {
      await rag.syncLedgers({ backfill: true });
      const a = await rag.searchChunks({
        sourceType: 'ledger',
        sourceKey: 'ns',
        query: '电脑',
        limit: 5,
      });
      assert.equal(a.length, 1);
      assert.equal(a[0].vec_model, TEST_MODEL);

      process.env.ELYS_EMBED_MODEL = TEST_MODEL_B;
      const b = await rag.searchChunks({
        sourceType: 'ledger',
        sourceKey: 'ns',
        query: '电脑',
        limit: 5,
      });
      assert.equal(b.length, 0, '旧模型向量不应混入新模型检索');
      await rag.backfillVectors({ batch: 10 });
      assert.equal(rag.getMeta('embed_model'), TEST_MODEL_B);
      const c = await rag.searchChunks({
        sourceType: 'ledger',
        sourceKey: 'ns',
        query: '电脑',
        limit: 5,
      });
      assert.equal(c.length, 1);
      assert.equal(c[0].vec_model, TEST_MODEL_B);
    });
    useMock(TEST_MODEL);
    console.error('PASS 9: 换模型后旧维度向量不混算，重算后可用');
  }

  // ---------- 10: 增量同步幂等性（账本 + 会话） ----------
  {
    disableEmbed();
    const ws = freshWorkspace('incremental');
    writeLedger(ws, 'sync_ns', [ledgerLine(1, 'ledger one'), ledgerLine(2, 'ledger two')]);
    writeTranscript(ws, 'conv_sync', [
      sessionUser('session one', 0),
      sessionAssistant('answer one', 1),
    ]);

    await withRag(ws, async (rag) => {
      await rag.syncLedgers();
      await rag.syncSessions();
    });
    assert.equal(chunkCount(ws, 'ledger'), 2);
    assert.equal(chunkCount(ws, 'session'), 2);

    await withRag(ws, async (rag) => {
      await rag.syncLedgers();
      await rag.syncSessions();
    });
    assert.equal(chunkCount(ws, 'ledger'), 2, '重复同步不应重复插入账本条');
    assert.equal(chunkCount(ws, 'session'), 2, '重复同步不应重复插入会话轮');

    fs.appendFileSync(
      path.join(ws.baseDir, 'sync_ns.elys'),
      `${ledgerLine(3, 'ledger three')}\n`,
      'utf8',
    );
    fs.appendFileSync(
      path.join(
        ws.sessionRoot,
        'conv_sync',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
      `${JSON.stringify(sessionUser('session two', 2, '2026-12-23T10:02:00Z'))}\n`,
      'utf8',
    );

    await withRag(ws, async (rag) => {
      await rag.syncLedgers();
      await rag.syncSessions();
    });
    assert.equal(chunkCount(ws, 'ledger'), 3, '新增账本条应增量补齐');
    assert.equal(chunkCount(ws, 'session'), 3, '新增会话轮应增量补齐');
    const sessionRow = indexQuery(ws, (db) =>
      db.prepare('SELECT * FROM sessions WHERE conv_id = ?').get('conv_sync'),
    );
    assert.equal(sessionRow.turn_count, 3);
    console.error('PASS 10: 增量同步幂等（账本 + 会话）');
  }

  // ---------- 11: 单次同步顺带补算最多 24 条向量 ----------
  {
    useMock(TEST_MODEL);
    const ws = freshWorkspace('auto-backfill');
    const lines = [];
    for (let i = 1; i <= 30; i += 1) lines.push(ledgerLine(i, `批量内容 ${i}`));
    writeLedger(ws, 'ns', lines);
    await withRag(ws, async (rag) => {
      await rag.syncLedgers({ backfill: true });
      assert.equal(rag.countMissingVectors(), 6, '单次同步最多补算 24 条');
      const rest = await rag.backfillVectors({ batch: 12 });
      assert.equal(rest.remaining, 0);
      assert.equal(rag.countMissingVectors(), 0);
    });
    console.error('PASS 11: 单次自动补算最多 24 条向量');
  }

  // ---------- 12: MCP slice 的 query 向量路径 + 跨 namespace 输出 ----------
  {
    const ws = freshWorkspace('mcp');
    writeLedger(ws, 'ns', [
      ledgerLine(1, '计算机'),
      ledgerLine(2, '共同关键词 跨库'),
    ]);
    writeLedger(ws, 'other', [
      ledgerLine(1, '共同关键词 另一库'),
      ledgerLine(2, '别的内容'),
    ]);
    const mcp = startMcp(ws);
    try {
      const initialized = await mcp.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-rag', version: '1.0.0' },
      });
      assert.equal(initialized.serverInfo.version, '3.1.0');
      mcp.notify('notifications/initialized');

      async function callTool(args) {
        const result = await mcp.request('tools/call', {
          name: 'elys_memory',
          arguments: args,
        });
        assert.ok(
          result && Array.isArray(result.content) && result.content[0]?.type === 'text',
          'tools/call 返回值格式错误',
        );
        if (result.isError) throw new Error(result.content[0].text);
        return result.content[0].text;
      }

      const semantic = await callTool({
        action: 'slice',
        namespace: 'ns',
        query: '电脑',
        radius: 0,
      });
      assert.ok(semantic.includes('计算机'), `query 路径应命中同义词: ${semantic}`);
      assert.ok(!semantic.includes('共同关键词'), `query 不应命中无关条目: ${semantic}`);
      assert.ok(!semantic.includes('[other]'), '单 namespace 不应出现分组头');

      const cross = await callTool({
        action: 'slice',
        keywords: ['共同关键词'],
        radius: 0,
      });
      assert.ok(cross.includes('[ns]'), `应含 ns 分组头: ${cross}`);
      assert.ok(cross.includes('[other]'), `应含 other 分组头: ${cross}`);
      assert.ok(cross.includes('共同关键词 跨库'));
      assert.ok(cross.includes('共同关键词 另一库'));
    } finally {
      await mcp.stop();
    }
    console.error('PASS 12: MCP slice 的 query 向量路径 + 跨 namespace 输出');
  }

  // ---------- 13: backfill 来源过滤 + 账本优先 ----------
  {
    useMock(TEST_MODEL);
    const scoped = freshWorkspace('backfill-scope');
    writeLedger(scoped, 'ns', [ledgerLine(1, 'scope ledger note')]);
    writeTranscript(scoped, 'conv_scope', [sessionUser('scope session turn', 0)]);
    await withRag(scoped, async (rag) => {
      await rag.syncSessions();
      await rag.syncLedgers();
      assert.equal(rag.countMissingVectors(), 2);
      await rag.syncLedgers({ backfill: true });
      assert.equal(rag.countMissingVectors(), 1, '账本同步不应补算会话向量');
    });
    const scopedRows = indexQuery(scoped, (db) =>
      db.prepare('SELECT source_type, vec_model FROM chunks ORDER BY id').all(),
    );
    assert.ok(scopedRows.find((row) => row.source_type === 'ledger')?.vec_model);
    assert.equal(scopedRows.find((row) => row.source_type === 'session')?.vec_model, null);

    const ordered = freshWorkspace('backfill-order');
    writeLedger(ordered, 'ns', [ledgerLine(1, 'order ledger note')]);
    writeTranscript(ordered, 'conv_order', [sessionUser('order session turn', 0)]);
    await withRag(ordered, async (rag) => {
      await rag.syncSessions();
      await rag.syncLedgers();
      assert.equal(rag.countMissingVectors(), 2);
      const result = await rag.backfillVectors({ limit: 1 });
      assert.equal(result.ok, true);
      assert.equal(rag.countMissingVectors(), 1, '全局补算应优先账本');
    });
    const orderedRows = indexQuery(ordered, (db) =>
      db.prepare('SELECT source_type, vec_model FROM chunks ORDER BY id').all(),
    );
    assert.ok(orderedRows.find((row) => row.source_type === 'ledger')?.vec_model);
    assert.equal(orderedRows.find((row) => row.source_type === 'session')?.vec_model, null);
    console.error('PASS 13: backfill 来源过滤与账本优先');
  }

  // ---------- 14: rag-backfill 离线 30s 超时（默认 800ms 会失败） ----------
  {
    const ws = freshWorkspace('backfill-cli');
    writeLedger(ws, 'ns', [ledgerLine(1, 'slow offline backfill')]);
    const result = await runNodeScript(
      path.join(HERE, 'rag-backfill.mjs'),
      ['--batch', '1'],
      {
        ELYS_MCP_DIR: ws.baseDir,
        ELYS_SESSION_ROOT: ws.sessionRoot,
        ELYS_EMBED_MODE: 'auto',
        ELYS_EMBED_URL: `${baseUrl}/delayed/api/embed`,
        ELYS_EMBED_MODEL: TEST_MODEL,
      },
    );
    assert.equal(
      result.code,
      0,
      `rag-backfill 应在慢模型下成功，stderr=${result.stderr.slice(0, 500)}`,
    );
    assert.ok(
      result.stdout.includes('embedded=1/1'),
      `CLI 输出缺少进度: ${result.stdout.slice(0, 300)}`,
    );
    const rows = indexQuery(ws, (db) => db.prepare('SELECT vec_model FROM chunks').all());
    assert.equal(rows[0]?.vec_model, TEST_MODEL);
    console.error('PASS 14: rag-backfill 离线 30s 超时可跑通');
  }

  // ---------- 15: session_slice query 模式按相关度挑命中（不被最新泛词抢占） ----------
  {
    disableEmbed();
    const ws = freshWorkspace('session-query-rank');
    const filler = '无关闲聊内容重复填充'.repeat(30);
    writeTranscript(ws, 'conv_rank', [
      sessionUser('四维点阵压测结果 bench 21秒', 0, '2026-12-24T09:50:00Z'),
      sessionAssistant('四维点阵压测结果已完成，核心记录在 bench.json', 1, '2026-12-24T09:51:00Z'),
      sessionAssistant(`全部跑通了，汇报一下最终结果。${filler}`, 2, '2026-12-24T10:00:00Z'),
    ]);
    const mcp = startMcp(ws);
    try {
      await mcp.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-rag', version: '1.0.0' },
      });
      mcp.notify('notifications/initialized');
      const result = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: {
          action: 'session_slice',
          query: '四维点阵压测结果',
          radius: 0,
          max_chars: 300,
        },
      });
      assert.ok(!result.isError, result.content?.[0]?.text);
      const text = result.content[0].text;
      assert.ok(text.includes('四维点阵压测结果'), `应优先命中高相关旧轮次: ${text}`);
      assert.ok(!text.includes('无关闲聊内容'), `不应被最新泛词轮次抢占预算: ${text}`);
    } finally {
      await mcp.stop();
    }
    console.error('PASS 15: session_slice query 模式按 score 优先挑命中');
  }

  console.error('ALL PASS');
}

let exitCode = 0;
try {
  await main();
  clearTimeout(hardTimeout);
} catch (err) {
  exitCode = 1;
  clearTimeout(hardTimeout);
  console.error('TEST FAIL:', err && err.stack ? err.stack : err);
  console.error(`TEMP=${ROOT}`);
} finally {
  for (const timer of pendingTimers) clearTimeout(timer);
  pendingTimers.clear();
  if (mockServer) {
    mockServer.closeAllConnections?.();
    await new Promise((resolve) => mockServer.close(() => resolve()));
  }
  if (exitCode === 0) fs.rmSync(ROOT, { recursive: true, force: true });
}
process.exitCode = exitCode;
