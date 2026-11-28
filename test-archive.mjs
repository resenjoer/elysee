// test-archive.mjs —— D7：归档（打包压缩，不删内容）
import fs from 'node:fs'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { packArtifacts, restore, packIndex, rebuildIndex, findColdArtifacts, findArtifactFile } from './archive.mjs'

const DIR = 'D:/ai content/ds/_out/elys-arch'
fs.rmSync(DIR, { recursive: true, force: true })
fs.mkdirSync(DIR, { recursive: true })

const ART = path.join(DIR, 'art')
const PACK = path.join(DIR, 'packs')
fs.mkdirSync(ART, { recursive: true })

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

/* 造工件（内容可校验） */
const bodies = {
  a1: JSON.stringify({ http: 401, reachable: true }),
  a2: 'x'.repeat(5000),
  a3: JSON.stringify({ list: [1, 2, 3] }),
}
for (const [id, body] of Object.entries(bodies)) fs.writeFileSync(path.join(ART, id + '.json'), body)

console.log('\n[D7] 归档\n')

/* 1. 打包 */
const r = packArtifacts({ artifactDir: ART, packDir: PACK, ids: ['a1', 'a2'], name: 'p1' })
ok('打包成功', !!r.pack, JSON.stringify(r))
ok('两个 id 入库', r.ids.length === 2, JSON.stringify(r.ids))
ok('压缩有收益', r.bytesAfter < r.bytesBefore, `${r.bytesBefore} → ${r.bytesAfter}`)

/* 2. 原件已移走，但内容在包里 */
ok('原件 a1 已移走', !findArtifactFile(ART, 'a1'))
ok('原件 a2 已移走', !findArtifactFile(ART, 'a2'))
ok('未归档的 a3 还在', !!findArtifactFile(ART, 'a3'))

/* 3. 索引可查 */
const idx = packIndex(PACK)
ok('索引含 a1', !!idx.a1 && idx.a1.pack === r.pack, JSON.stringify(idx.a1))
ok('索引含 sha256', typeof idx.a1.sha256 === 'string' && idx.a1.sha256.length === 64)

/* 4. 还原一致 */
const back = restore({ packDir: PACK, id: 'a2', artifactDir: ART })
ok('还原成功', back.ok === true, JSON.stringify(back))
ok('还原内容一致', fs.readFileSync(back.path, 'utf8') === bodies.a2)
ok('还原字节数一致', back.bytes === bodies.a2.length)

/* 5. 索引可重建 */
fs.rmSync(path.join(PACK, 'index.json'))
ok('索引删除后重建', Object.keys(rebuildIndex(PACK)).length === 2)

/* 6. 重复归档幂等 */
const r2 = packArtifacts({ artifactDir: ART, packDir: PACK, ids: ['a2'], name: 'p1' })
ok('已在包中不重复写', r2.ids.length === 0 && r2.lost.length === 0, JSON.stringify(r2))

/* 7. 不存在的 id 记为 lost，不报错 */
const r3 = packArtifacts({ artifactDir: ART, packDir: PACK, ids: ['zzz'], name: 'p1' })
ok('缺失 id 记 lost', r3.lost.includes('zzz'), JSON.stringify(r3))

/* 8. 冷工件筛选（不自动删） */
{
  const old = Date.now() / 1000 - 40 * 86400
  fs.utimesSync(path.join(ART, 'a3.json'), old, old)
  const cold = findColdArtifacts(ART, { olderThanDays: 30 })
  ok('按天数筛出冷工件', cold.some((c) => c.id === 'a3'), JSON.stringify(cold))
  ok('筛选不删除文件', fs.existsSync(path.join(ART, 'a3.json')))
}

/* 9. 包损坏时拒绝还原 */
{
  const packFile = path.join(PACK, fs.readdirSync(PACK).find((f) => f.endsWith('.gz')))
  const orig = fs.readFileSync(packFile)
  fs.writeFileSync(packFile, Buffer.concat([orig.subarray(0, 20), Buffer.from('TAMPER')]))
  const bad = restore({ packDir: PACK, id: 'a1', artifactDir: ART })
  ok('损坏包拒绝还原', bad.ok === false, JSON.stringify(bad))
  fs.writeFileSync(packFile, orig)
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
