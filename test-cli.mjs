// test-cli.mjs —— CLI 端到端测试（真 spawning 子进程）
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ElysStore } from './store.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(here, 'elys.mjs')
const DIR = 'D:/ai content/ds/_out/elys-cli-test'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })
const F = path.join(DIR, 'main.elys')

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

const elys = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args, '--file', F], { encoding: 'utf8' })
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }
}

console.log('\n[1] new')
{
  const r = elys('new')
  ok('创建成功', fs.existsSync(F), r.out)
  ok('头行正确', fs.readFileSync(F, 'utf8').split('\n')[0] === 'elys/1')
  const again = elys('new')
  ok('重复创建被拒', again.code === 2, String(again.code))
}

console.log('\n[2] log / note')
{
  ok('log 写入', elys('log', '第一条日志').code === 0)
  ok('note --role user', elys('note', '用户说的', '--role', 'user').code === 0)
  const st = ElysStore.open(F); const recs = st.readAll(); st.close()
  ok('两条 note', recs.filter((r) => r.cls === 'note').length === 2)
  ok('role 正确', recs.some((r) => r.role === 'user' && r.val === '用户说的'))
}

console.log('\n[3] remember / relate')
{
  ok('remember 带别名', elys('remember', 'god-eye', '--alias', '全球新闻,看地图的', '--kind', 'tool').code === 0)
  ok('remember 第二实体', elys('remember', 'worldmonitor', '--kind', 'tool').code === 0)
  const st = ElysStore.open(F); const ents = st.readAll().filter((r) => r.cls === 'ent'); st.close()
  ok('两个实体', ents.length === 2, JSON.stringify(ents.map((e) => e.name)))
  ok('别名落盘', ents.some((e) => e['alias.1'] === '全球新闻' && e['alias.2'] === '看地图的'))
  const idA = ents[0].id, idB = ents[1].id
  ok('relate 写入', elys('relate', idA, 'uses', idB).code === 0)
}

console.log('\n[4] recall（记忆库的核心）')
{
  const r = elys('recall', '全球新闻')
  ok('按别名命中', r.out.includes('god-eye'), r.out)
  ok('显示别名', r.out.includes('看地图的'), r.out)
  ok('显示关系', r.out.includes('uses'), r.out)
  const miss = elys('recall', '不存在的东西')
  ok('未命中给提示', miss.out.includes('没有实体'), miss.out)
}

console.log('\n[4b] --for 挂接 + recall 找回')
{
  ok('log --for 写入', elys('log', '这条挂到实体上', '--for', 'god-eye').code === 0)
  const st = ElysStore.open(F)
  const gid = st.readAll().filter((r) => r.cls === 'ent').find((e) => e.name === 'god-eye').id
  const note = st.readAll().find((x) => x.val === '这条挂到实体上')
  st.close()
  ok('about 指向实体 id', note.about === gid, `${note.about} vs ${gid}`)
  const r = elys('recall', 'god-eye')
  ok('recall 找出挂接注记', r.out.includes('这条挂到实体上'), r.out)
  ok('recall 经别名也能命中', elys('recall', '全球新闻').out.includes('这条挂到实体上'))
}

console.log('\n[5] find / tail / show / stat')
{
  ok('find 命中', elys('find', '日志').out.includes('第一条日志'))
  ok('find --cls 过滤', !elys('find', '', '--cls', 'ent').out.includes('注记'))
  ok('tail 有限条数', elys('tail', '2').out.trim().split('\n').length === 2)
  const st = ElysStore.open(F); const first = st.readAll()[0]; st.close()
  ok('show 输出 JSON', elys('show', String(first.seq)).out.includes('"cls"'))
  ok('stat 有分类统计', elys('stat').out.includes('note'))
}

console.log('\n[6] add（机器层）')
{
  const r = elys('add', JSON.stringify({ cls: 'ev', id: 'e-cli', kind: 'human', detail: '手工注入' }))
  ok('add 成功', r.code === 0, r.out)
  const bad = elys('add', JSON.stringify({ cls: 'nope' }))
  ok('非法记录被拒', bad.code !== 0)
}

console.log('\n[7] validate / replay / resume')
{
  const v = elys('validate')
  ok('validate 通过', v.code === 0, v.out)
  ok('replay 有输出', elys('replay').out.length > 20)
  const rs = elys('resume')
  ok('resume 无异常', rs.code === 0, rs.out)
}

console.log('\n[8] 崩溃恢复：手工写入半个 call')
{
  const st = ElysStore.open(F)
  st.append({ cls: 'call', id: 'c-orphan', tool: 'ghost' })
  st.close()
  const r = elys('resume')
  ok('补了中断记录', r.out.includes('补了 1 条'), r.out)
  const st2 = ElysStore.open(F); const ret = st2.readAll().find((x) => x.of === 'c-orphan'); st2.close()
  ok('补的是 interrupted', ret && ret.status === 'interrupted', JSON.stringify(ret))
}

console.log('\n[9] 未知命令')
{
  const r = elys('nonsense')
  ok('退出码 2', r.code === 2, String(r.code))
  ok('打印帮助', r.out.includes('日志与记忆库'))
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
