// test-viewport.mjs —— 结构化多轮投影 + 分级 args 指针摘要 + adapter 原生多轮透传
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { toolCallToRecord } from './adapt.mjs'
import { resolvePtr } from './pointer.mjs'
import { installArtifactReader } from './loop-tools.mjs'
import { summarizeCallArgs, recordToText, projectViewport } from './viewport.mjs'
import { OpenAICompatAdapter } from './adapter.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + (e ? '  ' + e : '')) } }

console.log('\n[1] summarizeCallArgs 与 recordToText\n')
{
  const empty1 = summarizeCallArgs({ cls: 'call', seq: 1, tool: 'ping', args: {} })
  ok('空对象返回 {} 与 "{}"', empty1.json === '{}' && empty1.empty === true && Object.keys(empty1.summary).length === 0)
  ok('空参数 recordToText 保持 [调用 ping]', recordToText({ cls: 'call', seq: 1, tool: 'ping', args: {} }) === '[调用 ping]')

  const shortRec = { cls: 'call', seq: 2, tool: 'read_file', args: { path: '_probe_dsh.py', offset: 0 } }
  const shortSum = summarizeCallArgs(shortRec)
  ok('短参数直出保留全部字段', shortSum.empty === false && shortSum.summary.path === '_probe_dsh.py' && shortSum.summary.offset === 0)
  ok('短参数 JSON 与原参数一致', shortSum.json === JSON.stringify(shortRec.args))

  const longScript = 'import sys\n\ndef main():\n    print("hello   world")\n' + '# padding line\n'.repeat(20)
  const longRec = {
    cls: 'call', seq: 17, tool: 'write_file',
    args: {
      path: '_probe_dsh.py',
      content: longScript,
      nested: { items: Array.from({ length: 30 }, (_, i) => ({ idx: i, tag: 'v' + i })) },
    },
  }
  const s1 = summarizeCallArgs(longRec)
  const s2 = summarizeCallArgs(longRec)
  ok('大字段折叠保留短标量 path', s1.summary.path === '_probe_dsh.py', s1.summary.path)
  ok('大字符串折叠带精确 ptr 与压缩 head',
    typeof s1.summary.content === 'string' &&
    s1.summary.content.startsWith(`<${longScript.length} chars; ptr: 17#args/content; head: import sys def main(): print("hello world")`) &&
    s1.summary.content.endsWith('>'),
    s1.summary.content)
  ok('超长复合字段折叠带 ptr',
    typeof s1.summary.nested === 'string' && s1.summary.nested.includes('ptr: 17#args/nested; head: '),
    s1.summary.nested)
  ok('静态确定性：重复调用输出恒等', s1.json === s2.json)
  ok('recordToText call 输出紧凑 JSON 摘要', recordToText(longRec) === `[调用 write_file ${s1.json}]`)

  const noSeq = summarizeCallArgs({ cls: 'call', tool: 'write_file', args: { content: 'a\nb '.repeat(60) } })
  ok('无 seq 时折叠不含 ptr 字段',
    noSeq.summary.content.includes('chars; head: ') && !noSeq.summary.content.includes('ptr:'),
    noSeq.summary.content)

  const legacy = { cls: 'call', seq: 9, tool: 'shell', 'arg.cmd': 'ls -la', 'arg.body': 'x'.repeat(200) }
  const legSum = summarizeCallArgs(legacy)
  ok('兼容旧版 arg.* 扁平字段', legSum.summary.cmd === 'ls -la' && legSum.summary.body.includes('ptr: 9#args/body;'))

  ok('note user/system/assistant 三分',
    recordToText({ cls: 'note', role: 'user', val: 'u' }) === '用户: u' &&
    recordToText({ cls: 'note', role: 'system', val: 's' }) === '系统: s' &&
    recordToText({ cls: 'note', role: 'assistant', val: 'a' }) === '助手: a')
}

console.log('\n[2] 端到端闭环：折叠指针 → resolvePtr / read_artifact 取回全文\n')
{
  const D = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-vp-'))
  const st = ElysStore.create(path.join(D, 'ledger.elys'))
  const original = 'line1\nline2\n' + 'const x = "alpha";\n'.repeat(30)
  const seq = st.append(toolCallToRecord({
    id: 'call_ptr_1',
    name: 'write_file',
    arguments: { path: 'app/demo.js', content: original },
  }, { in: 't1' }), { validate: true })
  const callRec = st.readAll().find((r) => r.seq === seq)

  const { summary } = summarizeCallArgs(callRec)
  const m = summary.content.match(/ptr:\s*([^;>\s]+)/)
  ok('从折叠占位提取出指针', Boolean(m), summary.content)
  const ptr = m[1]
  ok('指针格式为 seq#args/content', ptr === `${callRec.seq}#args/content`, ptr)

  const resolved = resolvePtr({ records: st.readAll(), ptr })
  ok('resolvePtr 精确取回原始脚本全文', resolved.ok && resolved.value === original, JSON.stringify(resolved))

  const tools = installArtifactReader({ store: st, tools: {} })
  const viaTool = tools.read_artifact.run({ ptr, limit: 10000 })
  ok('read_artifact 工具精确读回完整内容', viaTool.content === original && viaTool.ptr === ptr, JSON.stringify(viaTool))

  st.close()
  fs.rmSync(D, { recursive: true, force: true })
}

console.log('\n[3] projectViewport structured 模式与 KV Cache 前缀稳定性\n')
{
  const recs = [
    { seq: 1, cls: 'msg', id: 't1', role: 'user' },
    { seq: 2, cls: 'note', in: 't1', role: 'user', val: '帮我检查并修复脚本' },
    { seq: 3, cls: 'note', in: 't1', role: 'assistant', val: '我先并行读两个文件。' },
    { seq: 4, cls: 'call', in: 't1', id: 'c1', tool: 'read_file', args: { path: 'a.js' } },
    { seq: 5, cls: 'ev', id: 'ev-audit-1', kind: 'human', src: 'policy', detail: 'ignored' },
    { seq: 6, cls: 'call', in: 't1', id: 'c2', tool: 'read_file', args: { path: 'b.js' } },
    { seq: 7, cls: 'art', id: 'a7', path: 'artifacts/a7.json', mime: 'application/json', bytes: 9999 },
    { seq: 8, cls: 'ret', of: 'c1', status: 'ok', val: 'console.log(1)' },
    { seq: 9, cls: 'ret', of: 'c2', status: 'ok', val: '形状摘要', ref: 'a7' },
    { seq: 10, cls: 'note', in: 't1', role: 'system', val: '结果已外置为工件 a7，请用 read_artifact 按指针取值。' },
    { seq: 11, cls: 'ev', id: 'turn-end-t1', kind: 'limit', src: 'loop', detail: 'stop=completed' },
  ]

  // 默认 prose 模式 100% 向后兼容
  const prose = projectViewport(recs, { turnId: 't1', blocks: ['系统规则'] })
  ok('默认 format=prose 返回单条 system 消息', prose.messages.length === 1 && prose.messages[0].role === 'system')

  // structured 模式
  const st1 = projectViewport(recs.slice(0, 2), {
    turnId: 't1', blocks: ['静态规则A', '静态档案B'], tail: '【已知结论】foo=bar', format: 'structured',
  })
  ok('structured 返回格式标记', st1.format === 'structured')
  ok('messages[0] 固定为静态 system 前缀且不含 tail',
    st1.messages[0].role === 'system' &&
    st1.messages[0].content === '静态规则A\n\n静态档案B' &&
    !st1.messages[0].content.includes('【已知结论】'))
  ok('tail 合并进当前回合 user 消息末尾',
    st1.messages[1].role === 'user' &&
    st1.messages[1].content.includes('帮我检查并修复脚本') &&
    st1.messages[1].content.includes('<system-reminder>\n【已知结论】foo=bar\n</system-reminder>'))

  const st2 = projectViewport(recs, {
    turnId: 't1', blocks: ['静态规则A', '静态档案B'], tail: '【已知结论】foo=bar', format: 'structured',
  })
  ok('多步追加后 KV Cache 前缀逐字一致（messages[0..1]）',
    JSON.stringify(st1.messages[0]) === JSON.stringify(st2.messages[0]) &&
    JSON.stringify(st1.messages[1]) === JSON.stringify(st2.messages[1]))

  // 验证 assistant(tool_calls) -> tool -> tool 配对及附言合并
  const roles = st2.messages.map((m) => m.role)
  ok('消息角色序列严格为 system -> user -> assistant -> tool -> tool',
    JSON.stringify(roles) === JSON.stringify(['system', 'user', 'assistant', 'tool', 'tool']),
    JSON.stringify(roles))
  const asst = st2.messages[2]
  ok('assistant note 与同回合并发 call 合并在同一条 assistant 消息上',
    asst.content === '我先并行读两个文件。' &&
    Array.isArray(asst.tool_calls) && asst.tool_calls.length === 2 &&
    asst.tool_calls[0].id === 'c1' && asst.tool_calls[1].id === 'c2',
    JSON.stringify(asst))
  ok('tool 消息按顺序对应 tool_call_id',
    st2.messages[3].tool_call_id === 'c1' && st2.messages[3].content === 'console.log(1)' &&
    st2.messages[4].tool_call_id === 'c2' && st2.messages[4].content.includes('见工件 a7'),
    JSON.stringify(st2.messages.slice(3)))
  ok('工具附言并入 tool 消息末尾且未拆散 assistant -> tool 配对',
    st2.messages[4].content.includes('<system-reminder>\n结果已外置为工件 a7'))

  // 孤立 call / 孤立 ret / 会话级 system note / ent & rel
  const broken = [
    { seq: 1, cls: 'msg', id: 't2', role: 'user' },
    { seq: 2, cls: 'note', in: 't2', role: 'user', val: '继续' },
    { seq: 3, cls: 'note', in: 't2', role: 'system', val: '窗口截断提醒' },
    { seq: 4, cls: 'ent', id: 'e1', name: 'Elys' },
    { seq: 5, cls: 'call', in: 't2', id: 'orphan_c', tool: 'bash', args: { cmd: 'pwd' } },
    { seq: 6, cls: 'ret', of: 'missing_c', status: 'err', code: 'ENOENT', val: 'missing' },
  ]
  const stBroken = projectViewport(broken, { turnId: 't2', blocks: ['SYS'], tail: 'TAIL', format: 'structured' })
  ok('孤立 call 不生成悬空 tool_calls',
    stBroken.messages.every((m) => !m.tool_calls || m.tool_calls.length === 0))
  ok('孤立 ret 不生成孤立 role=tool',
    stBroken.messages.every((m) => m.role !== 'tool'))
  ok('对话中间不出现多个 role=system',
    stBroken.messages.filter((m) => m.role === 'system').length === 1)
  ok('非 tool 后的 system note 与 ent 降级为 user <system-reminder>',
    stBroken.messages.some((m) => m.role === 'user' && m.content.includes('窗口截断提醒')) &&
    stBroken.messages.some((m) => m.role === 'user' && m.content.includes('[实体 Elys]')))

  // 无当前回合 user 消息时 tail 落在末尾
  const noUserTurn = [{ seq: 1, cls: 'note', in: 't0', role: 'assistant', val: 'prev' }]
  const stTail = projectViewport(noUserTurn, { turnId: 't3', tail: '召回尾块', format: 'structured' })
  ok('无当前回合 user 消息时 tail 作为末尾 user reminder',
    stTail.messages.at(-1).role === 'user' && stTail.messages.at(-1).content.includes('召回尾块'))
}

console.log('\n[4] OpenAICompatAdapter：complete 与 completeStream 透传原生多轮结构\n')
{
  const sentBodies = []
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    sentBodies.push(body)
    if (body.stream) {
      const sse = [
        'data: ' + JSON.stringify({ choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }], usage: { total_tokens: 5 } }),
        'data: [DONE]',
      ].join('\n\n') + '\n\n'
      return {
        ok: true,
        status: 200,
        body: (async function* () { yield new TextEncoder().encode(sse) })(),
      }
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { content: '收到', tool_calls: [] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      }),
    }
  }

  const adapter = new OpenAICompatAdapter({ apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9', fetch: mockFetch })
  const inputMsgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: '{"a":1}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    { role: 'tool', content: 'legacy-tool-without-id' },
  ]

  const r1 = await adapter.complete({ messages: inputMsgs })
  const r2 = await adapter.completeStream({ messages: inputMsgs })

  ok('complete 正常返回', r1.text === '收到')
  ok('completeStream 正常返回', r2.text === '完成')
  ok('两次请求均发送了格式化后的 messages', sentBodies.length === 2)

  for (const [idx, label] of [[0, 'complete'], [1, 'completeStream']]) {
    const msgs = sentBodies[idx].messages
    ok(`${label}: assistant.tool_calls 与 content:null 完整透传`,
      msgs[2].role === 'assistant' && msgs[2].content === null &&
      Array.isArray(msgs[2].tool_calls) && msgs[2].tool_calls[0].id === 'c1',
      JSON.stringify(msgs[2]))
    ok(`${label}: role=tool 与 tool_call_id 完整透传`,
      msgs[3].role === 'tool' && msgs[3].tool_call_id === 'c1' && msgs[3].content === 'ok',
      JSON.stringify(msgs[3]))
    ok(`${label}: 缺 tool_call_id 的历史 tool 消息降级为 user`,
      msgs[4].role === 'user' && msgs[4].content === 'legacy-tool-without-id',
      JSON.stringify(msgs[4]))
  }
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
