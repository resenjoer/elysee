#!/usr/bin/env node
// test-mcp.mjs -- End-to-end black-box test for elys-mcp.mjs.
// One child process, one stdin pipe, 5000 ms hard timeout.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'elys-mcp.mjs');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-mcp-test-'));
const sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-mcp-sessions-'));

const child = spawn(process.execPath, [SERVER], {
  cwd: HERE,
  env: {
    ...process.env,
    ELYS_MCP_DIR: dataDir,
    ELYS_SESSION_ROOT: sessionRoot,
    ELYS_EMBED_MODE: 'off',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString('utf8');
});

const timeout = setTimeout(() => {
  console.error('TEST FAIL: exceeded 5000ms timeout');
  try {
    child.kill();
  } catch {
    // Ignore kill errors.
  }
  process.exit(1);
}, 5000);

const pending = new Map();
const noise = [];
const seenLines = [];
let nextId = 1;
let stdoutBuffer = '';

function onStdoutLine(line) {
  if (!line.trim()) return;
  seenLines.push(line);
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    noise.push(line);
    return;
  }
  if (
    msg &&
    typeof msg === 'object' &&
    Object.prototype.hasOwnProperty.call(msg, 'id') &&
    pending.has(msg.id)
  ) {
    const waiter = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) waiter.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
    else waiter.resolve(msg.result);
  } else {
    noise.push(line);
  }
}

child.stdout.on('data', (chunk) => {
  stdoutBuffer += chunk.toString('utf8');
  const lines = stdoutBuffer.split(/\r?\n/);
  stdoutBuffer = lines.pop() ?? '';
  for (const line of lines) onStdoutLine(line);
});

const closed = new Promise((resolve) => {
  child.once('close', (code, signal) => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`server exited early code=${code} signal=${signal}`));
    }
    pending.clear();
    resolve({ code, signal });
  });
});

function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  });
}

function notify(method, params) {
  const payload = { jsonrpc: '2.0', method };
  if (params !== undefined) payload.params = params;
  child.stdin.write(`${JSON.stringify(payload)}\n`);
}

async function callTool(args) {
  const result = await request('tools/call', { name: 'elys_memory', arguments: args });
  assert.ok(
    result && Array.isArray(result.content) && result.content[0]?.type === 'text',
    'tools/call 返回值格式错误',
  );
  return { text: result.content[0].text, raw: result };
}

async function callOk(args) {
  const result = await callTool(args);
  assert.notEqual(result.raw.isError, true, `工具报错: ${result.text}`);
  return result.text;
}

function transcriptFile(convId) {
  return path.join(sessionRoot, convId, '.system_generated', 'logs', 'transcript.jsonl');
}

function readIndex(fn) {
  const db = new DatabaseSync(path.join(dataDir, 'index.sqlite'), { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function writeTranscript(convId, content) {
  const file = transcriptFile(convId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function jsonLine(obj) {
  return `${JSON.stringify(obj)}\n`;
}

async function runTests() {
  const initialized = await request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test-mcp', version: '1.0.0' },
  });
  assert.equal(initialized.serverInfo.name, 'elysee-memory');
  assert.equal(initialized.serverInfo.version, '3.1.0');
  notify('notifications/initialized');

  const pong = await request('ping', {});
  assert.deepEqual(pong, {});

  const listed = await request('tools/list', {});
  assert.equal(listed.tools.length, 1);
  assert.equal(listed.tools[0].name, 'elys_memory');
  assert.deepEqual(listed.tools[0].inputSchema.required, ['action']);
  const actionEnum = listed.tools[0].inputSchema.properties.action.enum;
  assert.ok(actionEnum.includes('session_list'));
  assert.ok(actionEnum.includes('session_slice'));
  assert.ok(actionEnum.includes('corpus_list'));
  assert.ok(actionEnum.includes('corpus_slice'));
  assert.ok(actionEnum.includes('corpus_sync'));
  assert.ok(listed.tools[0].inputSchema.properties.limit);
  assert.ok(listed.tools[0].inputSchema.properties.conv_id);
  assert.ok(listed.tools[0].inputSchema.properties.query);
  assert.match(listed.tools[0].inputSchema.properties.namespace.pattern, /\*/);
  console.error('PASS 1/7 initialize + tools/list');

  for (let i = 1; i <= 10; i += 1) {
    const appended = await callOk({
      action: 'append',
      namespace: 'tech',
      text: `第${i}条`,
      kind: i % 2 === 1 ? 'fact' : 'note',
      tags: [`序号${i}`],
    });
    assert.equal(appended, `tech#${i}`);
  }
  const chatAppended = await callOk({
    action: 'append',
    namespace: 'chat',
    text: '聊天记录-不应进入tech',
    kind: 'note',
  });
  assert.equal(chatAppended, 'chat#1');
  console.error('PASS 2/7 append isolation');

  const sliceText = await callOk({
    action: 'slice',
    namespace: 'tech',
    keywords: ['第5条'],
    radius: 2,
  });
  const sliceSeqs = [...sliceText.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1]));
  assert.deepEqual(sliceSeqs, [3, 4, 5, 6, 7]);
  assert.ok(sliceText.includes('第3条'));
  assert.ok(sliceText.includes('第7条'));
  assert.ok(!sliceText.includes('第8条'));
  assert.ok(!sliceText.includes('聊天记录'));

  const tagSlice = await callOk({
    action: 'slice',
    namespace: 'tech',
    keywords: ['序号5'],
    radius: 0,
  });
  const tagSeqs = [...tagSlice.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1]));
  assert.deepEqual(tagSeqs, [5]);
  console.error('PASS 3/7 slice order + context + isolation');

  const factOnly = await callOk({
    action: 'slice',
    namespace: 'tech',
    keywords: ['第5条'],
    radius: 2,
    only_fact: true,
  });
  const factSeqs = [...factOnly.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1]));
  assert.deepEqual(factSeqs, [3, 5, 7]);
  console.error('PASS 3.5/7 slice only_fact context');

  await callOk({
    action: 'commit_state',
    namespace: 'tech',
    content: 'STATE-V1',
    cursor_seq: 5,
  });
  await callOk({
    action: 'commit_state',
    namespace: 'tech',
    content: 'STATE-V2',
    cursor_seq: 7,
  });

  const stateV2 = await callOk({ action: 'read_state', namespace: 'tech' });
  assert.ok(stateV2.includes('STATE-V2'));
  assert.ok(!stateV2.includes('STATE-V1'));
  assert.ok(stateV2.length <= 6000);
  assert.ok(stateV2.includes('cursor_seq: 7'));
  assert.ok(stateV2.includes('latest_seq: 10'));
  assert.ok(stateV2.includes('pending: 3'));
  const freshSeqs = [...stateV2.matchAll(/^#(\d+)\b/gm)].map((m) => Number(m[1]));
  assert.deepEqual(freshSeqs, [8, 9, 10]);

  const historyDir = path.join(dataDir, 'state-history');
  const backups = fs.readdirSync(historyDir).filter((name) => name.startsWith('tech-'));
  assert.equal(backups.length, 1);
  console.error('PASS 4/7 commit_state + read_state');

  const rollbackText = await callOk({ action: 'rollback', namespace: 'tech' });
  assert.ok(rollbackText.includes('cursor_seq: 5'));
  const stateV1 = await callOk({ action: 'read_state', namespace: 'tech' });
  assert.ok(stateV1.includes('STATE-V1'));
  assert.ok(!stateV1.includes('STATE-V2'));
  assert.ok(stateV1.includes('pending: 5'));
  const restoredSeqs = [...stateV1.matchAll(/^#(\d+)\b/gm)].map((m) => Number(m[1]));
  assert.deepEqual(restoredSeqs, [6, 7, 8, 9, 10]);
  console.error('PASS 5/7 rollback');

  assert.ok(fs.existsSync(path.join(dataDir, 'tech.elys')));
  assert.ok(fs.existsSync(path.join(dataDir, 'chat.elys')));
  const chatState = await callOk({ action: 'read_state', namespace: 'chat' });
  assert.ok(chatState.includes('聊天记录-不应进入tech'));

  await callOk({ action: 'append', namespace: 'chat', text: '跨库共同词', kind: 'fact' });
  await callOk({ action: 'append', namespace: 'tech', text: '跨库共同词', kind: 'fact' });
  const crossNsText = await callOk({
    action: 'slice',
    keywords: ['跨库共同词'],
    radius: 0,
  });
  assert.ok(crossNsText.includes('[tech]'), `应带 tech 分组头: ${crossNsText}`);
  assert.ok(crossNsText.includes('[chat]'), `应带 chat 分组头: ${crossNsText}`);
  assert.ok(crossNsText.includes('跨库共同词'));
  assert.ok(crossNsText.includes('#11'));
  assert.ok(crossNsText.includes('#2'));
  console.error('PASS 5.5/7 cross-namespace slice');

  // ---- 6/7: read-only session transcript index ----
  const alphaPartial = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    content: 'Alpha tail answer',
    step_index: 6,
    created_at: '2026-11-30T10:06:00Z',
  });
  const alphaSplit = Math.floor(alphaPartial.length / 2);
  const alphaInitial = [
    jsonLine({
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content: '系统噪音 蝴蝶 不应出现',
      step_index: 0,
      created_at: '2026-11-30T10:00:00Z',
    }),
    jsonLine({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content:
        '<ADDITIONAL_METADATA>忽略这段 蝴蝶</ADDITIONAL_METADATA><USER_REQUEST>Alpha first question</USER_REQUEST>',
      step_index: 1,
      created_at: '2026-11-30T10:01:00Z',
    }),
    jsonLine({
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      content: 'Alpha answer one',
      step_index: 2,
      created_at: '2026-11-30T10:02:00Z',
    }),
    jsonLine({
      type: 'GENERIC',
      source: 'GENERIC',
      content: '通用噪音 蝴蝶 不应出现',
      step_index: 3,
      created_at: '2026-11-30T10:03:00Z',
    }),
    jsonLine({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: 'Alpha keyword 蝴蝶 shared-token',
      step_index: 4,
      created_at: '2026-11-30T10:04:00Z',
    }),
    jsonLine({
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      content: 'Alpha second answer',
      step_index: 5,
      created_at: '2026-11-30T10:05:00Z',
    }),
  ].join('') + alphaPartial.slice(0, alphaSplit);
  const alphaFile = writeTranscript('conv_alpha', alphaInitial);
  writeTranscript(
    'conv_beta',
    [
      jsonLine({
        type: 'GENERIC',
        source: 'GENERIC',
        content: 'Beta generic noise',
        step_index: 0,
        created_at: '2026-12-01T10:00:00Z',
      }),
      jsonLine({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content:
          '<ADDITIONAL_METADATA>Beta meta</ADDITIONAL_METADATA><USER_REQUEST>Beta topic question</USER_REQUEST>',
        step_index: 1,
        created_at: '2026-12-01T10:01:00Z',
      }),
      jsonLine({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        content: 'Beta answer one',
        step_index: 2,
        created_at: '2026-12-01T10:02:00Z',
      }),
      jsonLine({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: 'Beta follow up shared-token',
        step_index: 3,
        created_at: '2026-12-01T10:03:00Z',
      }),
    ].join(''),
  );

  const initialList = await callOk({ action: 'session_list', limit: 10 });
  const initialLines = initialList.split('\n');
  assert.equal(initialLines.length, 2);
  assert.ok(initialList.length <= 3000);
  assert.ok(
    initialLines[0].startsWith(
      'conv_beta | 2026-12-01T10:03:00Z | turns=3 | Beta topic question',
    ),
  );
  assert.ok(
    initialLines[1].startsWith(
      'conv_alpha | 2026-11-30T10:05:00Z | turns=4 | Alpha first question',
    ),
  );

  const indexFile = path.join(dataDir, 'index.sqlite');
  const index1 = readIndex((db) =>
    db.prepare('SELECT * FROM sessions WHERE conv_id = ?').get('conv_alpha'),
  );
  assert.ok(index1);
  assert.equal(index1.title, 'Alpha first question');
  assert.equal(index1.turn_count, 4);
  assert.ok(index1.next_offset < fs.statSync(alphaFile).size);
  assert.equal(
    Number(
      readIndex((db) =>
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM chunks WHERE source_type = 'session' AND source_key = ?",
          )
          .get('conv_alpha').count,
      ),
    ),
    4,
  );
  const storedAlpha = readIndex((db) =>
    db
      .prepare(
        "SELECT text FROM chunks WHERE source_type = 'session' AND source_key = ? ORDER BY item_seq",
      )
      .all('conv_alpha'),
  );
  assert.ok(storedAlpha.some((row) => row.text === 'Alpha keyword 蝴蝶 shared-token'));
  assert.ok(!fs.existsSync(path.join(dataDir, 'sessions-index.json')));

  const alphaSlice = await callOk({
    action: 'session_slice',
    conv_id: 'conv_alpha',
    keywords: ['蝴蝶'],
    radius: 1,
  });
  assert.ok(alphaSlice.includes('[session:conv_alpha | 2026-11-30T10:05:00Z]'));
  assert.ok(alphaSlice.includes('#2 assistant: Alpha answer one'));
  assert.ok(alphaSlice.includes('#4 user: Alpha keyword 蝴蝶 shared-token'));
  assert.ok(alphaSlice.includes('#5 assistant: Alpha second answer'));
  assert.ok(!alphaSlice.includes('Alpha first question'));
  assert.ok(!alphaSlice.includes('系统噪音'));
  assert.ok(!alphaSlice.includes('通用噪音'));
  assert.ok(!alphaSlice.includes('忽略这段'));
  assert.ok(alphaSlice.length <= 4000);
  const firstPos = alphaSlice.indexOf('Alpha answer one');
  const hitPos = alphaSlice.indexOf('Alpha keyword 蝴蝶');
  const lastPos = alphaSlice.indexOf('Alpha second answer');
  assert.ok(firstPos >= 0 && hitPos > firstPos && lastPos > hitPos);

  const crossSlice = await callOk({
    action: 'session_slice',
    keywords: ['shared-token'],
    radius: 0,
    max_chars: 4000,
  });
  const betaPos = crossSlice.indexOf('[session:conv_beta');
  const alphaPos = crossSlice.indexOf('[session:conv_alpha');
  // v3 起跨会话语义改为按相关度排序，顺序会随访问计数等因子变化；两场都应返回。
  assert.ok(betaPos >= 0 && alphaPos >= 0);
  assert.ok(crossSlice.includes('#3 user: Beta follow up shared-token'));
  assert.ok(crossSlice.includes('#4 user: Alpha keyword 蝴蝶 shared-token'));

  fs.appendFileSync(
    alphaFile,
    `${alphaPartial.slice(alphaSplit)}\n${jsonLine({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: '<USER_REQUEST>Alpha incremental marker</USER_REQUEST>',
      step_index: 7,
      created_at: '2026-11-30T10:07:00Z',
    })}`,
    'utf8',
  );

  const incrementSlice = await callOk({
    action: 'session_slice',
    conv_id: 'conv_alpha',
    keywords: ['Alpha tail answer', 'Alpha incremental marker'],
    radius: 0,
  });
  assert.ok(incrementSlice.includes('[session:conv_alpha | 2026-11-30T10:07:00Z]'));
  assert.ok(incrementSlice.includes('#6 assistant: Alpha tail answer'));
  assert.ok(incrementSlice.includes('#7 user: Alpha incremental marker'));

  const index2 = readIndex((db) =>
    db.prepare('SELECT * FROM sessions WHERE conv_id = ?').get('conv_alpha'),
  );
  assert.equal(index2.turn_count, 6);
  assert.equal(index2.next_offset, fs.statSync(alphaFile).size);
  assert.equal(index2.title, 'Alpha first question');

  fs.rmSync(path.join(sessionRoot, 'conv_beta'), { recursive: true, force: true });
  const finalList = await callOk({ action: 'session_list', limit: 10 });
  assert.ok(finalList.includes('conv_alpha'));
  assert.ok(!finalList.includes('conv_beta'));
  assert.ok(finalList.includes('turns=6'));
  assert.ok(finalList.includes('Alpha first question'));
  const index3 = readIndex((db) =>
    db.prepare('SELECT * FROM sessions WHERE conv_id = ?').get('conv_beta'),
  );
  assert.equal(index3, undefined);
  assert.equal(
    Number(
      readIndex((db) =>
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM chunks WHERE source_type = 'session' AND source_key = ?",
          )
          .get('conv_beta').count,
      ),
    ),
    0,
  );
  console.error('PASS 6/7 session index');

  // ---- 6.5/7: v2.2 newest_first + title cleanup ----
  const gammaLines = [];
  for (let i = 0; i < 12; i += 1) {
    const marker = i === 1 || i === 11 ? 'needle' : 'filler';
    gammaLines.push(
      jsonLine({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: `${marker} ${'x'.repeat(180)} step-${i}`,
        step_index: i,
        created_at: `2026-12-02T10:${String(i).padStart(2, '0')}:00Z`,
      }),
    );
  }
  writeTranscript('conv_gamma', gammaLines.join(''));

  writeTranscript(
    'conv_delta',
    jsonLine({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content:
        '<USER_SETTINGS_CHANGE>the user changed setting Model Selection from A to B</USER_SETTINGS_CHANGE><USER_REQUEST>Delta title here</USER_REQUEST>',
      step_index: 0,
      created_at: '2026-12-03T10:00:00Z',
    }),
  );

  const gammaNewest = await callOk({
    action: 'session_slice',
    conv_id: 'conv_gamma',
    keywords: ['needle'],
    radius: 0,
    max_chars: 300,
  });
  const newestSeqs = [...gammaNewest.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1]));
  assert.ok(newestSeqs.length > 0, 'newest_first 应给出命中');
  assert.equal(newestSeqs[0], 11, `newest_first 应优先最新命中，实际 ${JSON.stringify(newestSeqs)}`);
  assert.ok(!newestSeqs.includes(1), 'newest_first 预算不足时不应保留旧命中');

  const gammaOldest = await callOk({
    action: 'session_slice',
    conv_id: 'conv_gamma',
    keywords: ['needle'],
    radius: 0,
    max_chars: 300,
    newest_first: false,
  });
  const oldestSeqs = [...gammaOldest.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1]));
  assert.equal(oldestSeqs[0], 1, `newest_first=false 应从旧命中开始，实际 ${JSON.stringify(oldestSeqs)}`);

  const listAfter = await callOk({ action: 'session_list', limit: 20 });
  const deltaLine = listAfter.split('\n').find((l) => l.startsWith('conv_delta'));
  assert.ok(deltaLine, 'session_list 应含 conv_delta');
  assert.ok(deltaLine.includes('Delta title here'), `标题应保留正文: ${deltaLine}`);
  assert.ok(!deltaLine.includes('USER_SETTINGS_CHANGE'), `标题不应含设置变更: ${deltaLine}`);
  console.error('PASS 6.5/7 newest_first + title cleanup');

  child.stdin.end();
  const exit = await closed;
  if (stdoutBuffer.trim()) onStdoutLine(stdoutBuffer);
  assert.equal(exit.code, 0, `server exit code=${exit.code} signal=${exit.signal}`);
  assert.deepEqual(noise, [], `stdout 出现非 JSON 或意外消息: ${noise.join('\n').slice(0, 500)}`);
  assert.ok(seenLines.length >= 20);
  console.error('PASS 7/7 stdout JSON only');
}

let exitCode = 0;
try {
  await runTests();
  console.error('ALL PASS');
} catch (err) {
  exitCode = 1;
  console.error('TEST FAIL:', err && err.stack ? err.stack : err);
  if (stderr) console.error('STDERR:', stderr.slice(0, 3000));
  console.error(`TEMP=${dataDir}`);
  console.error(`SESSION_TEMP=${sessionRoot}`);
} finally {
  clearTimeout(timeout);
  if (exitCode === 0) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(sessionRoot, { recursive: true, force: true });
  } else {
    try {
      child.kill();
    } catch {
      // Ignore kill errors.
    }
  }
}
process.exitCode = exitCode;
