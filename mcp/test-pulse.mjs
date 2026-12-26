#!/usr/bin/env node
// test-pulse.mjs —— pre-invocation-pulse.mjs 端到端测试（全离线、临时目录、5000ms 硬超时）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, 'pre-invocation-pulse.mjs');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-pulse-data-'));
const sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-pulse-sessions-'));
const ENV = { ...process.env, ELYS_MCP_DIR: dataDir, ELYS_SESSION_ROOT: sessionRoot };

const hardTimeout = setTimeout(() => {
  console.error('TEST FAIL: exceeded 5000ms hard timeout');
  process.exit(1);
}, 5000);

function runHook(input) {
  const child = spawn(process.execPath, [HOOK], { env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  return new Promise((resolve) => {
    child.on('close', (code) => {
      resolve({ code, out, err });
    });
    child.stdin.end(JSON.stringify(input));
  });
}

function parseSingle(out) {
  const lines = out.trim().split('\n').filter((l) => l.length > 0);
  assert.equal(lines.length, 1, `stdout 必须只有一行 JSON，实际 ${lines.length} 行: ${out.slice(0, 200)}`);
  let j;
  try {
    j = JSON.parse(lines[0]);
  } catch {
    assert.fail(`stdout 不是合法 JSON: ${lines[0].slice(0, 200)}`);
  }
  const keys = Object.keys(j);
  if (keys.length === 0) return { json: j, injected: false, text: '' };
  assert.deepEqual(keys, ['injectSteps'], `顶层键只能是 injectSteps: ${keys.join(',')}`);
  assert.ok(Array.isArray(j.injectSteps) && j.injectSteps.length >= 1);
  const s = j.injectSteps[0].systemMessage.systemMessage;
  assert.equal(typeof s, 'string');
  return { json: j, injected: true, text: s };
}

function ledgerLine(seq, text, tags) {
  const prefix = `[fact|ts=${1700000000000 + seq}|tags=${(tags || ['general']).join(',')}] `;
  const val = `${prefix}${text}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `${seq}  cls=note/1 role:s=user val:s="${val}"`;
}

function writeLedger(name, lines) {
  const file = path.join(dataDir, `${name}.elys`);
  const body = `elys/1\n${lines.join('\n')}\n`;
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

function appendLedger(name, lines) {
  const file = path.join(dataDir, `${name}.elys`);
  fs.appendFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return file;
}

function writeTranscript(convId, lines) {
  const file = path.join(sessionRoot, convId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  return file;
}

const userInput = (text, step = 0) => JSON.stringify({
  step_index: step, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
  created_at: '2026-12-23T10:00:00Z', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
});
const planner = (text, step = 1) => JSON.stringify({
  step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
  created_at: '2026-12-23T10:01:00Z', content: text,
});

async function main() {
  // 初始：一个已有 3 条记录的账本 + 一个老会话
  writeLedger('tech', [ledgerLine(1, 'old a', ['x']), ledgerLine(2, 'old b', ['x']), ledgerLine(3, 'old c', ['y'])]);
  writeTranscript('conv_a', [userInput('A 的老问题', 0), planner('A 的老回答', 1)]);

  // ---------- PASS 1: invocationNum !== 0 直接 {} ----------
  {
    const r = await runHook({ conversationId: 'conv_a', hookEventName: 'PreInvocation', invocationNum: 3 });
    assert.equal(r.code, 0);
    const p = parseSingle(r.out);
    assert.equal(p.injected, false, 'PASS1: invocationNum!=0 不应注入');
    assert.ok(!fs.existsSync(path.join(dataDir, 'window-cursors.json')), 'PASS1: 不应写游标');
    console.error('PASS 1: invocationNum !== 0 → {}（不读盘）');
  }

  // ---------- PASS 2: 新窗口首轮只建基线 ----------
  {
    const r = await runHook({ conversationId: 'conv_a', hookEventName: 'PreInvocation', invocationNum: 0 });
    assert.equal(r.code, 0);
    const p = parseSingle(r.out);
    assert.equal(p.injected, false, 'PASS2: 新窗口首轮不应注入旧内容');
    assert.ok(fs.existsSync(path.join(dataDir, 'window-cursors.json')), 'PASS2: 应写基线游标');
    const c = JSON.parse(fs.readFileSync(path.join(dataDir, 'window-cursors.json'), 'utf8'));
    assert.equal(c.conv_a.ledgers.tech, 3, 'PASS2: 基线应记录当前 lastSeq');
    assert.ok(c.conv_a.peers.conv_a !== undefined, 'PASS2: 基线应记录会话尺寸');

    const r2 = await runHook({ conversationId: 'conv_b', hookEventName: 'PreInvocation', invocationNum: 0 });
    const p2 = parseSingle(r2.out);
    assert.equal(p2.injected, false, 'PASS2: 窗口 B 首轮同样只建基线');
    console.error('PASS 2: 新窗口首轮只建基线，不灌旧历史');
  }

  // ---------- PASS 3: 自己写 + Stop → 自己下一轮零回声 ----------
  {
    appendLedger('tech', [ledgerLine(4, 'A 新写的一条事实', ['alpha', 'beta'])]);
    const stop = await runHook({ conversationId: 'conv_a', hookEventName: 'Stop' });
    assert.equal(stop.code, 0);
    assert.equal(parseSingle(stop.out).injected, false, 'PASS3: Stop 应输出 {}');

    const after = await runHook({ conversationId: 'conv_a', hookEventName: 'PreInvocation', invocationNum: 0 });
    const p = parseSingle(after.out);
    assert.equal(p.injected, false, 'PASS3: 自己写的不应回喂自己');
    console.error('PASS 3: Stop 自锁游标 → 自己下一轮 {}');
  }

  // ---------- PASS 4: 窗口 B 收到账本新增，再下一轮回归 {} ----------
  {
    const r = await runHook({ conversationId: 'conv_b', hookEventName: 'PreInvocation', invocationNum: 0 });
    const p = parseSingle(r.out);
    assert.equal(p.injected, true, 'PASS4: 窗口 B 应收到 A 的新增');
    assert.ok(p.text.includes('[ELYS-PULSE]'), 'PASS4: 首行应带 [ELYS-PULSE]');
    assert.ok(p.text.includes('[MEM tech#4]'), `PASS4: 应内联原子事实，实际: ${p.text.slice(0, 200)}`);
    assert.ok(p.text.includes('A 新写的一条事实'));

    const r2 = await runHook({ conversationId: 'conv_b', hookEventName: 'PreInvocation', invocationNum: 0 });
    assert.equal(parseSingle(r2.out).injected, false, 'PASS4: 已消费后应回归 {}');
    console.error('PASS 4: 窗口 B 精准收到新增事实，下一轮回归 {}');
  }

  // ---------- PASS 5: 一次暴增 6 条 → 目录戳 ----------
  {
    appendLedger('tech', [5, 6, 7, 8, 9, 10].map((s) => ledgerLine(s, `批量新增第 ${s} 条`, ['burst', 'bulk'])));
    const r = await runHook({ conversationId: 'conv_b', hookEventName: 'PreInvocation', invocationNum: 0 });
    const p = parseSingle(r.out);
    assert.equal(p.injected, true);
    assert.ok(/\[MEM tech \+6 \(seq 5\.\.10\) tags=/.test(p.text), `PASS5: 应退化为目录戳，实际: ${p.text.slice(0, 200)}`);
    assert.ok(!p.text.includes('批量新增第 5 条'), 'PASS5: 不应全文灌水');
    console.error('PASS 5: 暴增 6 条 → 目录戳而非全文');
  }

  // ---------- PASS 6: 隔壁会话增长 → [PEER ...]，子代理噪声被忽略 ----------
  {
    // 先让 B 消费掉当前状态
    await runHook({ conversationId: 'conv_b', hookEventName: 'PreInvocation', invocationNum: 0 });

    // 正常会话：有 USER_EXPLICIT
    writeTranscript('conv_peer', [
      userInput('隔壁窗口在问一个很长的具体问题 abcdefghijklmnopqrstuvwxyz', 0),
      planner('回答', 1),
    ]);
    // 子代理会话：只有 PLANNER_RESPONSE（无 USER_EXPLICIT）→ 应被忽略
    writeTranscript('conv_sub', [planner('subagent noise only', 1)]);

    const r = await runHook({ conversationId: 'conv_b', hookEventName: 'PreInvocation', invocationNum: 0 });
    const p = parseSingle(r.out);
    assert.equal(p.injected, true, 'PASS6: 应有 peer 脉冲');
    assert.ok(/\[PEER conv=conv_pee/.test(p.text), `PASS6: 应含 [PEER ...]，实际: ${p.text.slice(0, 300)}`);
    assert.ok(!p.text.includes('conv_sub'), 'PASS6: 子代理会话（无 USER_EXPLICIT）应被忽略');
    assert.ok(p.text.length <= 900, `PASS6: 总长应 ≤900，实际 ${p.text.length}`);
    assert.ok(p.text.includes('隔壁窗口'), 'PASS6: 摘要应含最新提问片段');
    console.error('PASS 6: 隔壁会话脉冲 + 子代理噪声过滤 + ≤900 字符');
  }

  // ---------- PASS 7: 游标损坏 → fail-open ----------
  {
    fs.writeFileSync(path.join(dataDir, 'window-cursors.json'), '{ this is not json', 'utf8');
    const r = await runHook({ conversationId: 'conv_b', hookEventName: 'PreInvocation', invocationNum: 0 });
    assert.equal(r.code, 0, 'PASS7: 退出码应为 0');
    const p = parseSingle(r.out);
    assert.equal(p.injected, false, 'PASS7: 游标损坏应 fail-open 输出 {}');
    assert.equal(r.err, '', `PASS7: stderr 不应有杂音: ${r.err.slice(0, 200)}`);
    console.error('PASS 7: 损坏游标 → fail-open {}，退出码 0');
  }

  // ---------- PASS 8: >8KB 长回复后仍准确抓到最新 USER_EXPLICIT ----------
  {
    const watcher = 'conv_watch_long';
    const baseline = await runHook({
      conversationId: watcher,
      hookEventName: 'PreInvocation',
      invocationNum: 0,
    });
    assert.equal(parseSingle(baseline.out).injected, false, 'PASS8: 新窗口首轮只建基线');

    writeTranscript('conv_long', [
      userInput('长回复前的用户问题', 0),
      planner('答'.repeat(20000), 1),
    ]);
    const longFile = path.join(
      sessionRoot,
      'conv_long',
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    assert.ok(fs.statSync(longFile).size > 8192, 'PASS8: 测试文件应超过 8KB');

    const r = await runHook({
      conversationId: watcher,
      hookEventName: 'PreInvocation',
      invocationNum: 0,
    });
    const p = parseSingle(r.out);
    assert.equal(p.injected, true, 'PASS8: 应触发 peer 脉冲');
    assert.ok(p.text.includes('conv_lon'), `PASS8: 应含 conv_long 摘要: ${p.text.slice(0, 300)}`);
    assert.ok(
      p.text.includes('长回复前的用户问题'),
      `PASS8: 应命中 8KB 之前的用户提问: ${p.text.slice(0, 300)}`,
    );
    console.error('PASS 8: >8KB 长回复后仍抓到最新 USER_EXPLICIT');
  }

  // ---------- PASS 9: 半截 <USER_SETTINGS_CHANGE 残留被剥离 ----------
  {
    const watcher = 'conv_watch_long';
    writeTranscript('conv_tag', [
      userInput('真正的问题 <USER_SETTINGS_CHANGE>设置内容没闭合', 0),
    ]);
    const r = await runHook({
      conversationId: watcher,
      hookEventName: 'PreInvocation',
      invocationNum: 0,
    });
    const p = parseSingle(r.out);
    assert.equal(p.injected, true, 'PASS9: 应触发 peer 脉冲');
    assert.ok(p.text.includes('conv_tag'), `PASS9: 应含 conv_tag 摘要: ${p.text.slice(0, 300)}`);
    assert.ok(p.text.includes('真正的问题'), `PASS9: 应保留正文: ${p.text.slice(0, 300)}`);
    assert.ok(
      !p.text.includes('设置内容没闭合'),
      `PASS9: 未闭合设置块内容应被剥离: ${p.text.slice(0, 300)}`,
    );
    assert.ok(
      !p.text.includes('USER_SETTINGS_CHANGE'),
      `PASS9: 半截标签应被剥离: ${p.text.slice(0, 300)}`,
    );
    console.error('PASS 9: 半截 <USER_SETTINGS_CHANGE 残留标签已剥离');
  }

  // ---------- PASS 10: indexTitle 优先读 index.sqlite sessions.title ----------
  {
    const db = new DatabaseSync(path.join(dataDir, 'index.sqlite'));
    try {
      db.exec("CREATE TABLE sessions (conv_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '')");
      db.prepare('INSERT INTO sessions (conv_id, title) VALUES (?, ?)').run(
        'conv_title',
        'SQLite 里的标题',
      );
    } finally {
      db.close();
    }
    writeTranscript('conv_title', [planner('只有模型回答，没有 USER_EXPLICIT', 1)]);
    const r = await runHook({
      conversationId: 'conv_watch_long',
      hookEventName: 'PreInvocation',
      invocationNum: 0,
    });
    const p = parseSingle(r.out);
    assert.equal(p.injected, true, 'PASS10: 应触发 peer 脉冲');
    assert.ok(p.text.includes('conv_tit'), `PASS10: 应含 conv_title 摘要: ${p.text.slice(0, 300)}`);
    assert.ok(
      p.text.includes('SQLite 里的标题'),
      `PASS10: 应优先读 SQLite title: ${p.text.slice(0, 300)}`,
    );
    console.error('PASS 10: indexTitle 优先读 index.sqlite sessions.title');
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
  console.error(`TEMP=${dataDir}`);
  console.error(`SESSION_TEMP=${sessionRoot}`);
} finally {
  if (exitCode === 0) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(sessionRoot, { recursive: true, force: true });
  }
}
process.exitCode = exitCode;
