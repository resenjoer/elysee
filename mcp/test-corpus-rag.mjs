#!/usr/bin/env node
// test-corpus-rag.mjs —— 外部知识库 RAG 端到端集成测试（本地 Mock HTTP Embedder、临时目录、8000ms 硬超时）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { openRagIndex, scoreFactors } from './rag-index.mjs';

const HERE = import.meta.dirname;
const SERVER = path.join(HERE, 'elys-mcp.mjs');
const BACKFILL_CLI = path.join(HERE, 'rag-backfill.mjs');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-corpus-rag-test-'));
const TEST_MODEL = 'test-corpus-model';
const DAY_MS = 86_400_000;

const hardTimeout = setTimeout(() => {
  console.error('TEST FAIL: exceeded 8000ms hard timeout');
  process.exit(1);
}, 8000);

let workspaceCounter = 0;
let mockServer = null;
let baseUrl = '';

function freshWorkspace(label) {
  workspaceCounter += 1;
  const dir = path.join(ROOT, `${String(workspaceCounter).padStart(2, '0')}-${label}`);
  const ws = {
    dir,
    baseDir: path.join(dir, 'ledgers'),
    sessionRoot: path.join(dir, 'sessions'),
    corpusRoot: path.join(dir, 'corpus'),
    configPath: path.join(dir, 'corpus.config.json'),
  };
  fs.mkdirSync(ws.baseDir, { recursive: true });
  fs.mkdirSync(ws.sessionRoot, { recursive: true });
  fs.mkdirSync(ws.corpusRoot, { recursive: true });
  return ws;
}

function vectorFor(text) {
  const s = String(text ?? '');
  if (s.includes('电脑') || s.includes('计算机')) return [3, 0, 0, 0];
  if (s.includes('双路核心锚点') || s.includes('高相关双路命中词')) return [0, 4, 0, 0];
  if (s.includes('跨库共同主题') || s.includes('隐学秘术')) return [0, 0, 4, 0];
  if (s.includes('专属锚点词')) return [2, 2, 0, 0];
  return [0, 0, 0, 1];
}

function useMock(model = TEST_MODEL) {
  process.env.ELYS_EMBED_MODE = 'auto';
  process.env.ELYS_EMBED_URL = `${baseUrl}/api/embed`;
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
        const vectors = inputs.map((text) => vectorFor(text));
        if (res.destroyed || res.writableEnded) return;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ embeddings: vectors }));
      });
    });
    mockServer.on('error', reject);
    mockServer.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${mockServer.address().port}`;
      resolve();
    });
  });
}

function writeCorpusFile(ws, relPath, content) {
  const absPath = path.join(ws.corpusRoot, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf8');
  return absPath;
}

function writeCorpusConfig(ws, collections, defaults = {}) {
  const config = {
    defaults: {
      maxChunkChars: 420,
      overlapChars: 60,
      ...defaults,
    },
    collections,
  };
  fs.writeFileSync(ws.configPath, JSON.stringify(config, null, 2), 'utf8');
  return ws.configPath;
}

function standardCollections(ws, extra = []) {
  return [
    {
      name: 'occult',
      label: '隐学资料',
      embed: true,
      sources: [{ root: path.join(ws.corpusRoot, 'occult'), extensions: ['.md'] }],
    },
    {
      name: 'logic',
      label: '逻辑概念卡',
      embed: true,
      sources: [{ root: path.join(ws.corpusRoot, 'logic'), extensions: ['.json'] }],
    },
    {
      name: 'logic-raw',
      label: '逻辑原典',
      embed: false,
      sources: [{ root: path.join(ws.corpusRoot, 'logic-raw'), extensions: ['.txt'] }],
    },
    ...extra,
  ];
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

async function withRag(ws, fn) {
  const rag = openRagIndex({
    baseDir: ws.baseDir,
    sessionRoot: ws.sessionRoot,
    corpusConfigPath: ws.configPath,
  });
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

function runNodeScript(script, args, env = {}) {
  return new Promise((resolve, reject) => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELYS_CORPUS_CONFIG;
    const child = spawn(process.execPath, [script, ...args], {
      cwd: HERE,
      env: { ...cleanEnv, ...env },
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

function startMcp(ws, extraEnv = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELYS_CORPUS_CONFIG;
  const child = spawn(process.execPath, [SERVER], {
    cwd: HERE,
    env: {
      ...cleanEnv,
      ELYS_MCP_DIR: ws.baseDir,
      ELYS_SESSION_ROOT: ws.sessionRoot,
      ELYS_CORPUS_CONFIG: ws.configPath,
      ELYS_EMBED_MODE: 'auto',
      ELYS_EMBED_URL: `${baseUrl}/api/embed`,
      ELYS_EMBED_MODEL: TEST_MODEL,
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdoutBuffer = '';
  let stderr = '';
  let nextId = 1;
  const pending = new Map();
  const stdoutViolations = [];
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
        stdoutViolations.push(`non-JSON stdout line: ${line}`);
        continue;
      }
      if (!message || message.jsonrpc !== '2.0') {
        stdoutViolations.push(`non-JSON-RPC stdout message: ${line}`);
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(message, 'id') && pending.has(message.id)) {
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
      if (stdoutBuffer.trim()) {
        stdoutViolations.push(`trailing non-newline stdout: ${stdoutBuffer}`);
      }
      assert.deepEqual(stdoutViolations, [], 'MCP stdout 只能包含合法 JSON-RPC 行');
    },
    get stderr() {
      return stderr;
    },
  };
}

function sampleConceptCard(title, extraConcept = null) {
  return JSON.stringify(
    {
      title,
      author: '弗雷格',
      one_line: '区分概念词项与对象的逻辑基础。',
      core_theses: ['涵义决定指称。', '真理值作为句子的指称。'],
      concepts: [
        {
          zh: '涵义',
          orig: 'Sinn',
          definition: '表达的呈现方式与认知路径。',
          role: '解释同一指称的不同认知价值。',
          anchor: '晨星与暮星之别',
        },
        ...(extraConcept ? [extraConcept] : []),
      ],
      quotable: ['句子的思想不是指称，而是它的涵义。'],
    },
    null,
    2,
  );
}

function longPlainText(marker = '专有原典孤本命题') {
  const paras = [];
  for (let i = 1; i <= 6; i += 1) {
    paras.push(
      `第${i}段：系统运算需要严格的基座与符号替换纪律，否则推导链条在多步展开后会发生语义漂移。${
        i === 4 ? `关键论断：${marker}必须保持完全一致的形式合法性。` : ''
      }`.padEnd(200, '。'),
    );
  }
  return paras.join('\n\n');
}

async function main() {
  delete process.env.ELYS_CORPUS_CONFIG;
  await startMockServer();
  disableEmbed();

  // ---------- 1: 增量同步与删改清理（syncCorpus） ----------
  {
    const ws = freshWorkspace('sync');
    const fileA = writeCorpusFile(ws, 'occult/a.md', '# 初章\n隐学仪式需要银月星盘与纯净几何。');
    const fileB = writeCorpusFile(ws, 'occult/b.md', '# 次章\n旧版独有词条用于后续替换校验。');
    writeCorpusFile(ws, 'logic/frege.json', sampleConceptCard('算术基础'));
    writeCorpusFile(ws, 'logic-raw/tractatus.txt', longPlainText());
    writeCorpusConfig(ws, standardCollections(ws));

    useMock(TEST_MODEL);
    await withRag(ws, async (rag) => {
      const first = await rag.syncCorpus({ backfill: false });
      assert.equal(first.configured, true);
      assert.equal(first.files, 4);
      assert.equal(first.added, 4);
      assert.equal(first.updated, 0);
      assert.equal(first.metaUpdated, 0);
      assert.equal(first.unchanged, 0);
      assert.equal(first.pruned, 0);
      assert.ok(first.totalChunks >= 6);

      const fileCount = indexQuery(ws, (db) =>
        db.prepare('SELECT COUNT(*) AS count FROM corpus_files').get().count,
      );
      const chunkCount = indexQuery(ws, (db) =>
        db.prepare("SELECT COUNT(*) AS count FROM chunks WHERE source_type = 'corpus'").get().count,
      );
      assert.equal(Number(fileCount), 4);
      assert.equal(Number(chunkCount), first.totalChunks);

      const idsBefore = indexQuery(ws, (db) =>
        db.prepare("SELECT id FROM chunks WHERE source_type = 'corpus' ORDER BY id").all().map((r) => r.id),
      );

      // 二次未改动 syncCorpus：全 unchanged 且 chunks id 不变
      const second = await rag.syncCorpus({ backfill: false });
      assert.equal(second.unchanged, 4);
      assert.equal(second.added, 0);
      assert.equal(second.updated, 0);
      assert.equal(second.metaUpdated, 0);
      assert.equal(second.pruned, 0);
      const idsAfter = indexQuery(ws, (db) =>
        db.prepare("SELECT id FROM chunks WHERE source_type = 'corpus' ORDER BY id").all().map((r) => r.id),
      );
      assert.deepEqual(idsAfter, idsBefore);

      // 先补算向量，再仅修改 fileA mtime（sha1 不变）：触发 metaUpdated 且保留原有 vec
      const bf = await rag.backfillVectors({ sourceType: 'corpus', batch: 32 });
      assert.equal(bf.ok, true);
      const aVecBefore = indexQuery(ws, (db) =>
        db
          .prepare("SELECT id, vec, vec_model FROM chunks WHERE source_type = 'corpus' AND source_key = 'occult/a.md'")
          .all(),
      );
      assert.ok(aVecBefore.length > 0 && aVecBefore.every((r) => r.vec !== null && r.vec_model === TEST_MODEL));

      const bumped = new Date(Date.now() + 10_000);
      fs.utimesSync(fileA, bumped, bumped);
      const metaSync = await rag.syncCorpus({ backfill: false });
      assert.equal(metaSync.metaUpdated, 1);
      assert.equal(metaSync.unchanged, 3);
      assert.equal(metaSync.updated, 0);
      const aVecAfter = indexQuery(ws, (db) =>
        db
          .prepare("SELECT id, vec, vec_model FROM chunks WHERE source_type = 'corpus' AND source_key = 'occult/a.md'")
          .all(),
      );
      assert.equal(aVecAfter.length, aVecBefore.length);
      assert.deepEqual(
        aVecAfter.map((r) => r.id),
        aVecBefore.map((r) => r.id),
      );
      assert.ok(aVecAfter.every((r) => r.vec !== null && r.vec_model === TEST_MODEL));

      // 修改 fileB 内容：触发 updated 并重建 chunks 与 FTS
      const bIdsBefore = indexQuery(ws, (db) =>
        db
          .prepare("SELECT id FROM chunks WHERE source_type = 'corpus' AND source_key = 'occult/b.md' ORDER BY id")
          .all()
          .map((r) => r.id),
      );
      fs.writeFileSync(
        fileB,
        '# 次章修订\n全新替换词条星象星盘已写入，彻底替代之前段落内容。\n\n## 补充节\n补充第二段内容用于验证多块重建。',
        'utf8',
      );
      const updatedSync = await rag.syncCorpus({ backfill: false });
      assert.equal(updatedSync.updated, 1);
      assert.equal(updatedSync.unchanged, 3);
      const bRowsAfter = indexQuery(ws, (db) =>
        db
          .prepare("SELECT id, vec, vec_model FROM chunks WHERE source_type = 'corpus' AND source_key = 'occult/b.md' ORDER BY id")
          .all(),
      );
      assert.equal(bRowsAfter.length, 2);
      assert.ok(bRowsAfter.every((r) => !bIdsBefore.includes(r.id) && r.vec === null && r.vec_model === null));
      const newHits = await rag.searchChunks({ sourceType: 'corpus', keywords: ['全新替换词条'], limit: 5 });
      assert.equal(newHits.length, 1);
      const oldHits = await rag.searchChunks({ sourceType: 'corpus', keywords: ['旧版独有词条'], limit: 5 });
      assert.equal(oldHits.length, 0);

      // 删除 fileB：校验 pruned === 1 且 SQLite + FTS 残留清零
      fs.unlinkSync(fileB);
      const prunedSync = await rag.syncCorpus({ backfill: false });
      assert.equal(prunedSync.pruned, 1);
      assert.equal(prunedSync.files, 3);
      const remainBFiles = indexQuery(ws, (db) =>
        db.prepare("SELECT COUNT(*) AS count FROM corpus_files WHERE source_key = 'occult/b.md'").get().count,
      );
      const remainBChunks = indexQuery(ws, (db) =>
        db.prepare("SELECT COUNT(*) AS count FROM chunks WHERE source_type = 'corpus' AND source_key = 'occult/b.md'").get().count,
      );
      assert.equal(Number(remainBFiles), 0);
      assert.equal(Number(remainBChunks), 0);
      const afterDeleteHits = await rag.searchChunks({ sourceType: 'corpus', keywords: ['全新替换词条'], limit: 5 });
      assert.equal(afterDeleteHits.length, 0);
    });
    console.error('PASS 1: 增量同步、mtime-only metaUpdated 保向量、改删重建与清理');
  }

  // ---------- 2: embed: false 隔离与 --force-embed ----------
  {
    const ws = freshWorkspace('embed-isolation');
    writeCorpusFile(ws, 'occult/note.md', '# 符文\n四象限星图记录。');
    writeCorpusFile(ws, 'logic/card.json', sampleConceptCard('概念文字'));
    writeCorpusFile(ws, 'logic-raw/raw.txt', longPlainText('原始命题'));
    writeCorpusConfig(ws, standardCollections(ws));

    useMock(TEST_MODEL);
    await withRag(ws, async (rag) => {
      await rag.syncCorpus({ backfill: false });
      const counts = indexQuery(ws, (db) =>
        db
          .prepare("SELECT role, COUNT(*) AS cnt FROM chunks WHERE source_type = 'corpus' GROUP BY role")
          .all(),
      );
      const byRole = Object.fromEntries(counts.map((r) => [r.role, Number(r.cnt)]));
      assert.ok(byRole.occult >= 1 && byRole.logic >= 2 && byRole['logic-raw'] >= 2);

      // countMissingVectors 默认跳过 embed: false 的 logic-raw
      assert.equal(rag.countMissingVectors({ sourceType: 'corpus' }), byRole.occult + byRole.logic);
      assert.equal(rag.countMissingVectors({ sourceType: 'corpus', collection: 'logic-raw' }), 0);
      assert.equal(
        rag.countMissingVectors({ sourceType: 'corpus', collection: 'logic-raw', forceEmbed: true }),
        byRole['logic-raw'],
      );

      // 默认 backfillVectors 只补 occult + logic
      const bfDefault = await rag.backfillVectors({ sourceType: 'corpus' });
      assert.equal(bfDefault.ok, true);
      assert.equal(bfDefault.embedded, byRole.occult + byRole.logic);
      assert.equal(bfDefault.remaining, 0);

      const statusAfterDefault = indexQuery(ws, (db) =>
        db
          .prepare(
            "SELECT role, SUM(CASE WHEN vec IS NOT NULL THEN 1 ELSE 0 END) AS vec_cnt, COUNT(*) AS total FROM chunks WHERE source_type = 'corpus' GROUP BY role",
          )
          .all(),
      );
      const mapDefault = Object.fromEntries(statusAfterDefault.map((r) => [r.role, r]));
      assert.equal(mapDefault.occult.vec_cnt, mapDefault.occult.total);
      assert.equal(mapDefault.logic.vec_cnt, mapDefault.logic.total);
      assert.equal(mapDefault['logic-raw'].vec_cnt, 0);

      // forceEmbed: true + collection: 'logic-raw' 才补算 logic-raw
      const bfForce = await rag.backfillVectors({
        sourceType: 'corpus',
        collection: 'logic-raw',
        forceEmbed: true,
      });
      assert.equal(bfForce.ok, true);
      assert.equal(bfForce.embedded, byRole['logic-raw']);
      const rawVecCnt = indexQuery(ws, (db) =>
        db
          .prepare("SELECT COUNT(*) AS cnt FROM chunks WHERE source_type = 'corpus' AND role = 'logic-raw' AND vec IS NOT NULL AND vec_model = ?")
          .get(TEST_MODEL).cnt,
      );
      assert.equal(Number(rawVecCnt), byRole['logic-raw']);
    });
    console.error('PASS 2: embed:false 隔离与 forceEmbed 强制补算');
  }

  // ---------- 3: 静态文档豁免时间衰减（scoreFactors） ----------
  {
    const now = Date.now();
    const tenYearsAgo = now - 3650 * DAY_MS;
    const corpusZero = scoreFactors({ source_type: 'corpus', role: 'occult', ts_ms: 0, access_count: 0, nowMs: now });
    const corpusTenY = scoreFactors({ source_type: 'corpus', role: 'occult', ts_ms: tenYearsAgo, access_count: 5, nowMs: now });
    assert.deepEqual(corpusZero, { recency: 1, importance: 1 });
    assert.deepEqual(corpusTenY, { recency: 1, importance: 1 });

    const ledgerRecent = scoreFactors({ source_type: 'ledger', role: 'note', ts_ms: now - DAY_MS, access_count: 0, nowMs: now });
    const ledgerTenY = scoreFactors({ source_type: 'ledger', role: 'note', ts_ms: tenYearsAgo, access_count: 0, nowMs: now });
    assert.ok(ledgerTenY.recency < ledgerRecent.recency);
    assert.ok(ledgerTenY.recency < 0.5);
    console.error('PASS 3: corpus 静态文档豁免时间衰减，ledger 正常衰减');
  }

  // ---------- 4: 跨库 & 单库混合检索 + 隔离 ----------
  {
    const ws = freshWorkspace('hybrid-isolation');
    writeCorpusFile(ws, 'occult/hw.md', '# 装置\n这里记录了一台古老计算机的构造。');
    writeCorpusFile(
      ws,
      'logic/cards.json',
      sampleConceptCard('图灵机模型', {
        zh: '计算机原型',
        orig: 'Turing Machine',
        definition: '用于形式化计算的抽象机器。',
        role: '定义可计算性。',
        anchor: '纸带与读写头',
      }),
    );
    writeCorpusFile(ws, 'study/notes.md', '# 复习\n计算机组成原理包含控制器与运算器。');
    writeCorpusFile(ws, 'logic-raw/orig.txt', longPlainText('专有原典孤本命题'));

    // 写入大量 corpus 干扰块（含“专属锚点词”）与各 1 条 ledger / session 对比
    const bulkParas = [];
    for (let i = 1; i <= 75; i += 1) {
      bulkParas.push(`干扰块 ${i}：包含专属锚点词的外部知识库背景噪音片段。`.padEnd(180, '。'));
    }
    writeCorpusFile(ws, 'study/bulk.md', `# 大规模知识库\n${bulkParas.join('\n\n')}`);
    writeLedger(ws, 'tech', [ledgerLine(1, '账本记忆：专属锚点词 在此生效')]);
    writeTranscript(ws, 'conv_iso', [
      {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '会话记忆：专属锚点词 的历史讨论',
        step_index: 0,
        created_at: '2026-12-23T10:00:00Z',
      },
    ]);

    const cols = standardCollections(ws, [
      {
        name: 'study',
        label: '学习笔记',
        embed: true,
        sources: [{ root: path.join(ws.corpusRoot, 'study'), extensions: ['.md'] }],
      },
    ]);
    writeCorpusConfig(ws, cols, { maxChunkChars: 220, overlapChars: 0 });

    useMock(TEST_MODEL);
    await withRag(ws, async (rag) => {
      await rag.syncLedgers({ backfill: true });
      await rag.syncSessions({ backfill: true });
      await rag.syncCorpus({ backfill: false });
      const bf = await rag.backfillVectors({ batch: 64 });
      assert.equal(bf.ok, true);

      const totalCorpusChunks = indexQuery(ws, (db) =>
        db.prepare("SELECT COUNT(*) AS cnt FROM chunks WHERE source_type = 'corpus'").get().cnt,
      );
      assert.ok(Number(totalCorpusChunks) >= 75);

      // 1) collection='occult' 查询 '电脑'：同义词向量召回含 '计算机' 的 occult 块，不泄露 logic/study
      const occultHits = await rag.searchChunks({
        sourceType: 'corpus',
        collection: 'occult',
        query: '电脑',
        limit: 10,
      });
      assert.equal(occultHits.length, 1);
      assert.equal(occultHits[0].role, 'occult');
      assert.equal(occultHits[0].source_key, 'occult/hw.md');
      assert.equal(occultHits[0].fts_rank, null);
      assert.ok(occultHits[0].vec_rank >= 1);
      assert.ok(occultHits[0].text.includes('计算机'));

      // 2) logic-raw 无向量时通过 FTS5/BM25 精准召回原典句段
      const rawHits = await rag.searchChunks({
        sourceType: 'corpus',
        collection: 'logic-raw',
        query: '专有原典孤本命题',
        limit: 5,
      });
      assert.equal(rawHits.length, 1);
      assert.equal(rawHits[0].role, 'logic-raw');
      assert.equal(rawHits[0].vec_rank, null);
      assert.ok(rawHits[0].fts_rank >= 1);
      assert.ok(rawHits[0].text.includes('专有原典孤本命题'));

      // 3) ledger 与 session 检索不被海量 corpus 块干扰
      const ledgerHits = await rag.searchChunks({
        sourceType: 'ledger',
        query: '专属锚点词',
        limit: 10,
      });
      assert.equal(ledgerHits.length, 1);
      assert.equal(ledgerHits[0].source_type, 'ledger');
      assert.equal(ledgerHits[0].source_key, 'tech');

      const sessionHits = await rag.searchChunks({
        sourceType: 'session',
        query: '专属锚点词',
        limit: 10,
      });
      assert.equal(sessionHits.length, 1);
      assert.equal(sessionHits[0].source_type, 'session');
      assert.equal(sessionHits[0].source_key, 'conv_iso');
    });
    console.error('PASS 4: 同义词语义召回 + FTS5原典召回 + collection/source_type 严格隔离');
  }

  // ---------- 5: 长文档高分保底（top-3 hits per doc） ----------
  {
    const ws = freshWorkspace('long-doc-top3');
    const sections = [];
    for (let i = 0; i < 9; i += 1) {
      const repeatHint = i < 2 ? '普通线索 普通线索' : '普通线索';
      sections.push(
        `## 片段 ${i}\n第${i}节内容仅含${repeatHint}以及常见描述文字，用于占满前部字符预算，避免全量一次性装下。`,
      );
    }
    sections.push(
      '## 片段 9\n第9节包含高相关双路命中词与双路核心锚点，同时提及普通线索，理应拿到最高分并被保底召回。',
    );
    writeCorpusFile(ws, 'occult/long.md', sections.join('\n\n'));
    writeCorpusConfig(ws, [
      {
        name: 'occult',
        label: '隐学长卷',
        embed: true,
        sources: [{ root: path.join(ws.corpusRoot, 'occult'), extensions: ['.md'] }],
      },
    ]);

    const mcp = startMcp(ws);
    try {
      await mcp.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-corpus-rag', version: '1.0.0' },
      });
      mcp.notify('notifications/initialized');

      const syncRes = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: { action: 'corpus_sync', backfill: true },
      });
      assert.ok(!syncRes.isError, syncRes.content?.[0]?.text);

      const sliceRes = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: {
          action: 'corpus_slice',
          collection: 'occult',
          query: '高相关双路命中词 普通线索',
          max_chars: 1200,
        },
      });
      assert.ok(!sliceRes.isError, sliceRes.content?.[0]?.text);
      const text = sliceRes.content[0].text;
      assert.ok(text.length <= 1200);
      assert.ok(text.includes('高相关双路命中词'), `后部最高分片段应被保底召回: ${text}`);
      assert.ok(text.includes('#9'), `应包含片段 #9: ${text}`);
    } finally {
      await mcp.stop();
    }
    console.error('PASS 5: 长文档 top-3 hits per doc 保底召回后部高分片段');
  }

  // ---------- 6: MCP stdio 全流程（elys-mcp.mjs v3.1.0） ----------
  {
    const ws = freshWorkspace('mcp-flow');
    writeCorpusFile(ws, 'occult/ritual.md', '# 仪式\n隐学秘术记载了星象几何。');
    writeCorpusFile(ws, 'logic/frege.json', sampleConceptCard('概念文字'));
    writeCorpusFile(ws, 'logic-raw/raw.txt', longPlainText('原典唯一关键字'));
    writeCorpusConfig(ws, standardCollections(ws));

    const mcp = startMcp(ws);
    try {
      const init = await mcp.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-corpus-rag', version: '1.0.0' },
      });
      assert.equal(init.serverInfo.version, '3.1.0');
      mcp.notify('notifications/initialized');

      async function callTool(args) {
        const res = await mcp.request('tools/call', { name: 'elys_memory', arguments: args });
        assert.ok(res && Array.isArray(res.content) && res.content[0]?.type === 'text');
        if (res.isError) throw new Error(res.content[0].text);
        return res.content[0].text;
      }

      // 同步前 corpus_list
      const listBefore = await callTool({ action: 'corpus_list' });
      assert.ok(listBefore.includes('occult') && listBefore.includes('files=0'));
      assert.ok(listBefore.includes('logic') && listBefore.includes('logic-raw'));

      // corpus_sync (backfill: true)
      const syncOut = await callTool({ action: 'corpus_sync', backfill: true });
      assert.ok(syncOut.includes('added=3'));
      assert.ok(syncOut.includes('backfill: embedded='));

      // 同步后 corpus_list 核对文件数/块数/向量数
      const counts = indexQuery(ws, (db) =>
        db
          .prepare(
            "SELECT role, COUNT(*) AS chunks, SUM(CASE WHEN vec IS NOT NULL THEN 1 ELSE 0 END) AS vecs FROM chunks WHERE source_type = 'corpus' GROUP BY role",
          )
          .all(),
      );
      const statsByCol = Object.fromEntries(counts.map((r) => [r.role, r]));
      const listAfter = await callTool({ action: 'corpus_list' });
      assert.ok(
        listAfter.includes(
          `occult (隐学资料) | files=1 | chunks=${statsByCol.occult.chunks} | vectors=${statsByCol.occult.vecs}/${statsByCol.occult.chunks} (embed=on)`,
        ),
        listAfter,
      );
      assert.ok(
        listAfter.includes(
          `logic (逻辑概念卡) | files=1 | chunks=${statsByCol.logic.chunks} | vectors=${statsByCol.logic.vecs}/${statsByCol.logic.chunks} (embed=on)`,
        ),
        listAfter,
      );
      assert.ok(
        listAfter.includes(
          `logic-raw (逻辑原典) | files=1 | chunks=${statsByCol['logic-raw'].chunks} | vectors=0/${statsByCol['logic-raw'].chunks} (embed=off)`,
        ),
        listAfter,
      );

      // 单库 corpus_slice (collection: 'logic')
      const singleSlice = await callTool({
        action: 'corpus_slice',
        collection: 'logic',
        query: '涵义与指称',
        radius: 0,
      });
      assert.match(singleSlice, /\[doc:logic\/frege\.json \| path=.*frege\.json\]/);
      assert.ok(!singleSlice.includes('[doc:occult/'));

      // 跨库 corpus_slice (collection: '*')
      const crossSlice = await callTool({
        action: 'corpus_slice',
        collection: '*',
        query: '隐学秘术 原典唯一关键字',
        radius: 0,
      });
      assert.match(crossSlice, /\[doc:occult\/ritual\.md \| path=.*ritual\.md\]/);
      assert.match(crossSlice, /\[doc:logic-raw\/raw\.txt \| path=.*raw\.txt\]/);

      // 只查 keywords
      const kwSlice = await callTool({
        action: 'corpus_slice',
        keywords: ['原典唯一关键字'],
        radius: 0,
      });
      assert.match(kwSlice, /\[doc:logic-raw\/raw\.txt \| path=.*raw\.txt\]/);
      assert.ok(kwSlice.includes('原典唯一关键字'));

      // 不修改 access_count
      const accessSum = indexQuery(ws, (db) =>
        db.prepare("SELECT SUM(access_count) AS s FROM chunks WHERE source_type = 'corpus'").get().s,
      );
      assert.equal(Number(accessSum), 0);
    } finally {
      await mcp.stop();
    }
    console.error('PASS 6: MCP stdio 全流程（v3.1.0 + corpus_list/sync/slice + access_count=0 + 严格JSON-RPC）');
  }

  // ---------- 7: CLI rag-backfill.mjs 新参数测试 ----------
  {
    const ws = freshWorkspace('cli-backfill');
    writeCorpusFile(ws, 'occult/a.md', '# 甲\n隐学符号索引测试。');
    writeCorpusFile(ws, 'logic/c.json', sampleConceptCard('命题演算'));
    writeCorpusFile(ws, 'logic-raw/r.txt', longPlainText('原典CLI测试句'));
    writeCorpusConfig(ws, standardCollections(ws));

    // 7a: --source corpus --no-embed 在 ELYS_EMBED_MODE=off 下退出码 0
    const noEmbedRes = await runNodeScript(
      BACKFILL_CLI,
      ['--source', 'corpus', '--no-embed', '--config', ws.configPath],
      {
        ELYS_MCP_DIR: ws.baseDir,
        ELYS_SESSION_ROOT: ws.sessionRoot,
        ELYS_EMBED_MODE: 'off',
      },
    );
    assert.equal(noEmbedRes.code, 0, `no-embed 应退出 0, stderr=${noEmbedRes.stderr}`);
    assert.ok(noEmbedRes.stdout.includes('corpus_sync files=3'), noEmbedRes.stdout);

    const afterNoEmbed = indexQuery(ws, (db) =>
      db
        .prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN vec IS NOT NULL THEN 1 ELSE 0 END) AS vecs FROM chunks WHERE source_type = 'corpus'")
        .get(),
    );
    assert.ok(Number(afterNoEmbed.total) >= 5);
    assert.equal(Number(afterNoEmbed.vecs), 0);

    await withRag(ws, async (rag) => {
      const ftsHits = await rag.searchChunks({ sourceType: 'corpus', keywords: ['原典CLI测试句'], limit: 5 });
      assert.equal(ftsHits.length, 1);
    });

    // 7b: --source corpus --collection occult 只补算 occult，不动 logic
    const occultRes = await runNodeScript(
      BACKFILL_CLI,
      ['--source', 'corpus', '--collection', 'occult', '--config', ws.configPath],
      {
        ELYS_MCP_DIR: ws.baseDir,
        ELYS_SESSION_ROOT: ws.sessionRoot,
        ELYS_EMBED_MODE: 'auto',
        ELYS_EMBED_URL: `${baseUrl}/api/embed`,
        ELYS_EMBED_MODEL: TEST_MODEL,
      },
    );
    assert.equal(occultRes.code, 0, `collection occult 失败: ${occultRes.stderr}`);

    const afterOccult = indexQuery(ws, (db) =>
      db
        .prepare("SELECT role, COUNT(*) AS total, SUM(CASE WHEN vec_model = ? THEN 1 ELSE 0 END) AS vecs FROM chunks WHERE source_type = 'corpus' GROUP BY role")
        .all(TEST_MODEL),
    );
    const colMap1 = Object.fromEntries(afterOccult.map((r) => [r.role, r]));
    assert.equal(colMap1.occult.vecs, colMap1.occult.total);
    assert.equal(colMap1.logic.vecs, 0);
    assert.equal(colMap1['logic-raw'].vecs, 0);

    // 7c: --source corpus --collection logic-raw --force-embed 强制给 embed:false 补向量
    const forceRes = await runNodeScript(
      BACKFILL_CLI,
      ['--source', 'corpus', '--collection', 'logic-raw', '--force-embed', '--config', ws.configPath],
      {
        ELYS_MCP_DIR: ws.baseDir,
        ELYS_SESSION_ROOT: ws.sessionRoot,
        ELYS_EMBED_MODE: 'auto',
        ELYS_EMBED_URL: `${baseUrl}/api/embed`,
        ELYS_EMBED_MODEL: TEST_MODEL,
      },
    );
    assert.equal(forceRes.code, 0, `force-embed 失败: ${forceRes.stderr}`);

    const afterForce = indexQuery(ws, (db) =>
      db
        .prepare("SELECT role, COUNT(*) AS total, SUM(CASE WHEN vec_model = ? THEN 1 ELSE 0 END) AS vecs FROM chunks WHERE source_type = 'corpus' GROUP BY role")
        .all(TEST_MODEL),
    );
    const colMap2 = Object.fromEntries(afterForce.map((r) => [r.role, r]));
    assert.equal(colMap2['logic-raw'].vecs, colMap2['logic-raw'].total);
    assert.equal(colMap2.logic.vecs, 0);
    console.error('PASS 7: CLI rag-backfill.mjs (--no-embed / --collection / --force-embed)');
  }

  // ---------- 8: 非法参数防御 ----------
  {
    const ws = freshWorkspace('invalid-args');
    writeCorpusFile(ws, 'occult/a.md', '# 占位\n测试内容。');
    writeCorpusConfig(ws, standardCollections(ws));

    const mcp = startMcp(ws);
    try {
      await mcp.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-corpus-rag', version: '1.0.0' },
      });
      mcp.notify('notifications/initialized');

      const badCollection = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: { action: 'corpus_slice', collection: '../etc', query: 'test' },
      });
      assert.equal(badCollection.isError, true);
      assert.ok(badCollection.content[0].text.includes('collection 不合法'));

      const missingInput = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: { action: 'corpus_slice', collection: 'occult' },
      });
      assert.equal(missingInput.isError, true);
      assert.ok(missingInput.content[0].text.includes('query 或 keywords 至少提供一个'));

      const unknownCollection = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: { action: 'corpus_sync', collection: 'nonexistent_col' },
      });
      assert.equal(unknownCollection.isError, true);
      assert.ok(unknownCollection.content[0].text.includes('未知知识库集合'));

      const badSourceKey = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: { action: 'corpus_slice', collection: 'occult', source_key: '../secret', query: 'test' },
      });
      assert.equal(badSourceKey.isError, true);
      assert.ok(badSourceKey.content[0].text.includes('source_key 不合法'));
    } finally {
      await mcp.stop();
    }
    console.error('PASS 8: 非法参数防御（越界 collection/source_key / 缺省 query&keywords / 未知集合）');
  }

  // ---------- 9: 概念卡顺藤摸瓜 [hop-hints] + source_key 定向第二跳 ----------
  {
    const ws = freshWorkspace('card-hop-hints');
    const kantCard = JSON.stringify({
      work_id: '09',
      title: '纯粹理性批判',
      author: '康德',
      one_line: '考察先天综合判断如何可能。',
      concepts: [
        {
          zh: '先天综合判断',
          orig: 'synthetic a priori',
          definition: '既扩展知识又具有普遍必然性的判断。',
          role: '形而上学核心问题',
          anchor: 'B19',
        },
      ],
      cross_refs: [
        {
          concept_here: '先天综合判断',
          likely_elsewhere: '黑格尔《小逻辑》§40 对先天综合判断的批判',
          why: '回应客观性问题',
        },
      ],
    });
    const hegelCard = JSON.stringify({
      work_id: '04',
      title: '小逻辑',
      author: '黑格尔',
      one_line: '讨论概念辩证法与思想对客观性的态度。',
      concepts: [
        {
          zh: '先天综合判断批判',
          orig: '§40',
          definition: '黑格尔在§40中指出康德仅把客观性停留在主观范畴统一。',
          role: '批判康德',
          anchor: '§40',
        },
      ],
    });
    writeCorpusFile(ws, 'logic/09_kant.json', kantCard);
    writeCorpusFile(ws, 'logic/04_hegel.json', hegelCard);
    writeCorpusFile(ws, 'logic-raw/09__OCR_纯粹理性批判.txt', '=== p00068 ===\n在理性的一切理论科学中都包含有先天综合判断作为原则。');
    writeCorpusFile(ws, 'logic-raw/04__小逻辑.txt', '§40 思想对客观性的态度也提到先天综合判断。');
    writeCorpusFile(ws, 'occult/plain.md', '# 笔记\n普通非概念卡文档，谈先天综合判断。');
    writeCorpusConfig(ws, standardCollections(ws));

    const mcp = startMcp(ws);
    try {
      await mcp.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-corpus-rag', version: '1.0.0' },
      });
      mcp.notify('notifications/initialized');

      const syncRes = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: { action: 'corpus_sync', backfill: false },
      });
      assert.ok(!syncRes.isError, syncRes.content?.[0]?.text);

      // Hop 1: 命中康德卡片 -> 自动附带 [hop-hints]，解析出 logic-raw 原典与黑格尔卡片 source_key
      const hop1 = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: { action: 'corpus_slice', collection: 'logic', keywords: ['先天综合判断'], radius: 0, max_docs: 1 },
      });
      assert.ok(!hop1.isError, hop1.content?.[0]?.text);
      const hop1Text = hop1.content[0].text;
      assert.ok(hop1Text.includes('[hop-hints]'), `应含 hop-hints: ${hop1Text}`);
      assert.ok(hop1Text.includes('- raw: logic-raw/09__OCR_纯粹理性批判.txt'), `应解析到原典: ${hop1Text}`);
      assert.ok(hop1Text.includes('[logic/04_hegel.json]'), `应解析到目标卡片: ${hop1Text}`);

      // Hop 2a: 用 source_key 定向直达黑格尔卡片
      const hop2Card = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: {
          action: 'corpus_slice',
          collection: 'logic',
          source_key: 'logic/04_hegel.json',
          keywords: ['先天综合判断'],
          radius: 0,
        },
      });
      assert.ok(!hop2Card.isError, hop2Card.content?.[0]?.text);
      const hop2CardText = hop2Card.content[0].text;
      assert.ok(hop2CardText.includes('[doc:logic/04_hegel.json'));
      assert.ok(!hop2CardText.includes('[doc:logic/09_kant.json'));

      // Hop 2b: 用 source_key 定向直达康德原典（不混入黑格尔原典）
      const hop2Raw = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: {
          action: 'corpus_slice',
          collection: 'logic-raw',
          source_key: 'logic-raw/09__OCR_纯粹理性批判.txt',
          keywords: ['先天综合判断'],
          radius: 0,
        },
      });
      assert.ok(!hop2Raw.isError, hop2Raw.content?.[0]?.text);
      const hop2RawText = hop2Raw.content[0].text;
      assert.ok(hop2RawText.includes('p00068'));
      assert.ok(!hop2RawText.includes('04__小逻辑.txt'));

      // 非概念卡不输出 [hop-hints]
      const nonCard = await mcp.request('tools/call', {
        name: 'elys_memory',
        arguments: { action: 'corpus_slice', collection: 'occult', keywords: ['先天综合判断'], radius: 0 },
      });
      assert.ok(!nonCard.isError);
      assert.ok(!nonCard.content[0].text.includes('[hop-hints]'));
    } finally {
      await mcp.stop();
    }
    console.error('PASS 9: 概念卡顺藤摸瓜 [hop-hints] + source_key 定向第二跳');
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
  if (mockServer) {
    mockServer.closeAllConnections?.();
    await new Promise((resolve) => mockServer.close(() => resolve()));
  }
  if (exitCode === 0) fs.rmSync(ROOT, { recursive: true, force: true });
}
process.exitCode = exitCode;
