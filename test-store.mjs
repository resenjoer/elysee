// test-store.mjs —— store.mjs 验收测试
// 验收标准（规范 §7）：杀掉进程后能尾读到最后一条完整记录。
import fs from 'node:fs'
import { ElysStore } from './store.mjs'

const F = 'D:/ai content/ds/_out/elys-test/t1.elys'
fs.rmSync('D:/ai content/ds/_out/elys-test', { recursive: true, force: true })

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✅ ' + name + (extra ? '  ' + extra : '')) }
  else { fail++; console.log('  ❌ ' + name + '  ' + extra) }
}

/* ---- 1. 创建 + 追加 ---- */
console.log('\n[1] 创建与追加')
const st = ElysStore.create(F)
ok('头行为 elys/1', fs.readFileSync(F, 'utf8').split('\n')[0] === 'elys/1')

const s1 = st.append({ cls: 'msg', id: 't1', role: 'user' })
ok('首条 seq=1', s1 === 1)

st.append({ cls: 'note', in: 't1', val: '查一下网络出口' })
st.append({ cls: 'call', id: 'c1', in: 't1', tool: 'net_probe', 'arg.url': 'https://api.deepseek.com/' })
st.append({ cls: 'ret', of: 'c1', status: 'ok', val: '401 reachable', ev: 'e1' })
ok('连续追加 seq 递增', st.lastSeq === 4, 'lastSeq=' + st.lastSeq)

/* ---- 2. 落盘后可重新打开 ---- */
console.log('\n[2] 重新打开（模拟重启）')
st.close()
const st2 = ElysStore.open(F)
ok('lastSeq 恢复', st2.lastSeq === 4, 'lastSeq=' + st2.lastSeq)
const all = st2.readAll()
ok('记录数 4', all.length === 4, 'len=' + all.length)
ok('类型还原：字符串', all[1].val === '查一下网络出口')
ok('类型还原：字段名 arg.url', all[2]['arg.url'] === 'https://api.deepseek.com/')

/* ---- 3. 尾读 ---- */
console.log('\n[3] 尾读')
const t = st2.tail(2)
ok('tail(2) 返回 2 条', t.length === 2)
ok('最后一条是 ret', t[t.length - 1].cls === 'ret', 'cls=' + t[t.length - 1].cls)

/* ---- 4. 断流恢复（核心验收）---- */
console.log('\n[4] 断流恢复：写入半行后重开')
st2.close()
fs.appendFileSync(F, '5  cls=note/1 val:s="这句没写完', 'utf8') // 故意不写 end 和换行
const st3 = ElysStore.open(F)
const rep = st3.recover({ repair: false })
ok('检测到截断', rep.truncated === true, 'bytes=' + rep.bytes)
ok('最后完整 seq=4', rep.lastGoodSeq === 4, 'lastGoodSeq=' + rep.lastGoodSeq)
ok('半行内容可读回', rep.partial.includes('这句没写完'))

const rep2 = st3.recover({ repair: true })
ok('修复后文件尾为换行', fs.readFileSync(F, 'utf8').endsWith('\n'))
ok('修复后 lastSeq=4', st3.lastSeq === 4, 'lastSeq=' + st3.lastSeq)
const s5 = st3.append({ cls: 'note', in: 't1', val: '恢复后继续写' })
ok('修复后可继续追加 seq=5', s5 === 5, 'seq=' + s5)

/* ---- 5. 索引 ---- */
console.log('\n[5] 索引重建')
st3.close()
const st4 = ElysStore.open(F)
const n = st4.rebuildIndex()
ok('索引锚点数 ≥1', n >= 1, 'anchors=' + n)
ok('索引文件已生成', fs.existsSync(F + '.idx'))

/* ---- 6. 一万条压力 ---- */
console.log('\n[6] 1 万条追加')
st4.close()
const F2 = 'D:/ai content/ds/_out/elys-test/t2.elys'
const st5 = ElysStore.create(F2)
const t0 = Date.now()
for (let i = 0; i < 10000; i++) {
  st5.append({ cls: 'note', val: 'row ' + i, n: i })
}
const ms = Date.now() - t0
st5.close()
const st6 = ElysStore.open(F2)
ok('10000 条写入', st6.lastSeq === 10000, `${ms}ms → ${Math.round(10000 / (ms / 1000))} 条/秒`)
ok('尾读正确', st6.tail(1)[0].n === 9999, 'n=' + st6.tail(1)[0].n)

console.log('\n[7] 超大记录（300KB，超过旧扫描窗口）')
{
  const F3 = 'D:/ai content/ds/_out/elys-test/t3.elys'
  const big = ElysStore.create(F3)
  big.append({ cls: 'note', val: 'small' })
  big.append({ cls: 'note', val: 'x'.repeat(300 * 1024) })
  big.append({ cls: 'note', val: 'after-big' })
  big.close()
  const big2 = ElysStore.open(F3)
  ok('超大记录后 lastSeq 正确', big2.lastSeq === 3, 'lastSeq=' + big2.lastSeq)
  ok('尾读正确', big2.tail(1)[0].val === 'after-big')
  big2.close()
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
