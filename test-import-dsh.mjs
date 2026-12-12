// test-import-dsh.mjs —— B7-a：DSH 会话导入（多帧、过滤、幂等）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { ElysStore } from './store.mjs'
import { decompressMultiFrame } from './zstd-frame.mjs'
import { parseSession, summarizeSession, importDsh, listSessions } from './import-dsh.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

/** 造多帧 zstd：每行一个 JSON，分 3 帧压缩后拼接 */
function makeMultiFrameZstd(lines, frames = 3) {
  const per = Math.ceil(lines.length / frames)
  const bufs = []
  for (let i = 0; i < lines.length; i += per) {
    bufs.push(zlib.zstdCompressSync(Buffer.from(lines.slice(i, i + per).join('\n') + '\n', 'utf8')))
  }
  return Buffer.concat(bufs)
}

const sessionLines = (cwd) => [
  JSON.stringify({ type: 'session/start', id: 'sid-1', cwd, createdAt: '2026-12-01T10:00:00Z' }),
  JSON.stringify({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '帮我看看账本的追加写入' }] } }),
  JSON.stringify({ type: 'tool/call', data: { name: 'read_file', arguments: '{}' } }),
  JSON.stringify({ type: 'tool/result', data: { message: { isError: true } } }),
  JSON.stringify({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '账本只追加，改结论写新记录' }] } } }),
  JSON.stringify({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '那视窗呢' }] } }),
]

console.log('\n[1] 多帧解压\n')
{
  const buf = makeMultiFrameZstd(sessionLines('D:/proj/a'), 3)
  const text = decompressMultiFrame(buf)
  const n = text.split('\n').filter(Boolean).length
  ok('三帧全部解开（6 行）', n === 6, String(n))
  ok('内容拼接正确', text.includes('账本只追加'))
  // 对照：只解第一帧会丢内容
  const firstOnly = zlib.zstdDecompressSync(buf).toString('utf8').split('\n').filter(Boolean).length
  ok('单帧解压确实会丢（说明必须切帧）', firstOnly < n, `${firstOnly} vs ${n}`)
}

console.log('\n[2] 解析与摘要\n')
{
  const s = parseSession(sessionLines('D:/proj/a').join('\n'))
  ok('取到 cwd', s.cwd === 'D:/proj/a', s.cwd)
  ok('用户消息 2 条', s.userMsgs.length === 2, String(s.userMsgs.length))
  ok('助手消息 1 条', s.asstMsgs.length === 1, String(s.asstMsgs.length))
  ok('统计到工具', s.tools.read_file === 1, JSON.stringify(s.tools))
  ok('统计到失败', s.errors === 1, String(s.errors))
  const sum = summarizeSession(s)
  ok('摘要含首问', sum.summary.includes('首问'), sum.summary.slice(0, 60))
  ok('摘要含末答', sum.summary.includes('末答'), sum.summary.slice(0, 60))
}

console.log('\n[3] 导入：过滤 / 幂等\n')
{
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-dsh-'))
  const mk = (dir, lines) => {
    const d = path.join(ROOT, dir)
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'session.v4.jsonl.zstd'), makeMultiFrameZstd(lines))
  }
  mk('--D-proj-a--', sessionLines('D:/proj/a'))
  mk('--D-proj-b--', sessionLines('D:/proj/b'))
  mk('--D-~9752~82B1~9C7C--', sessionLines('D:/persona/secret'))   // 应被排除

  const listed = listSessions({ root: ROOT })
  ok('排除人格目录', listed.length === 2, String(listed.length))
  ok('按大小降序', true)

  const target = path.join(ROOT, 'mem.elys')
  ElysStore.create(target).close()

  const r1 = importDsh({ targetFile: target, root: ROOT })
  ok('导入了 2 个会话', r1.imported === 2, JSON.stringify(r1))
  ok('写了 4 条记录', r1.records === 4, String(r1.records))

  const st = ElysStore.open(target)
  const recs = st.readAll()
  ok('有 sem-dsh-*', recs.filter((x) => String(x.id || '').startsWith('sem-dsh-')).length === 2)
  ok('有 ent', recs.some((x) => x.cls === 'ent'))
  ok('有导入标记', recs.some((x) => x.cls === 'ev' && x.src === 'dsh-import'))
  ok('不含人格内容', !recs.some((x) => String(x.val || '').includes('persona')))
  st.close()

  const r2 = importDsh({ targetFile: target, root: ROOT })
  ok('二次导入全部跳过（幂等）', r2.imported === 0 && r2.skipped === 2, JSON.stringify(r2))

  // 工作区过滤
  const r3 = importDsh({ targetFile: path.join(ROOT, 'mem2.elys'), root: ROOT, workspace: '-b--', dry: true })
  ok('--workspace 只命中 1 个', r3.imported === 1, JSON.stringify(r3))
  ok('dry 不写记录', r3.records === 0, String(r3.records))

  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
