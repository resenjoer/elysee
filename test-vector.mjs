// test-vector.mjs —— B2：向量索引 + 混合召回（用假 embedder，不调 API）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { buildIndex } from './recall.mjs'
import { buildVecIndex, searchVec } from './vecindex.mjs'
import { recallHybrid } from './hybrid.mjs'
import { cosine, normalize, makeEmbedder, readCredential } from './embed.mjs'

let pass = 0, fail = 0
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  ✅ ' + n) } else { fail++; console.log('  ❌ ' + n + '  ' + e) } }

/** 假 embedder：把文本按字符哈希成固定维度向量（可复现、可区分） */
function fakeEmbedder(dim = 32) {
  return {
    model: 'fake',
    async embed(texts) {
      return texts.map((t) => {
        const v = new Array(dim).fill(0)
        for (const ch of String(t)) {
          const h = ch.codePointAt(0) % dim
          v[h] += 1
        }
        return normalize(v)
      })
    },
  }
}

console.log('\n[1] 基础向量运算\n')
{
  ok('normalize 后长度为 1', Math.abs(Math.hypot(...normalize([3, 4])) - 1) < 1e-9)
  ok('余弦自相似为 1', Math.abs(cosine(normalize([1, 2, 3]), normalize([1, 2, 3])) - 1) < 1e-9)
  ok('正交为 0', Math.abs(cosine([1, 0], [0, 1])) < 1e-9)
}

console.log('\n[2] 建索引 + 检索\n')
{
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-vec-'))
  const st = ElysStore.create(path.join(DIR, 'v.elys'))
  st.append({ cls: 'note', id: 'sem-a', role: 'assistant', 'from.1': 1, val: '账本只追加不修改' })
  st.append({ cls: 'note', id: 'sem-b', role: 'assistant', 'from.1': 1, val: '沙箱禁止写工作区外' })
  st.append({ cls: 'msg', id: 't1', role: 'user' })   // 非语义节点，不该被索引

  const emb = fakeEmbedder()
  const vi = await buildVecIndex(st.readAll(), { embedder: emb, ledgerFile: path.join(DIR, 'v.elys') })
  ok('只索引语义节点', vi.items.length === 2, String(vi.items.length))
  ok('索引落盘', fs.existsSync(vi.file))
  ok('维度正确', vi.dim === 32, String(vi.dim))

  const [qv] = await emb.embed(['账本只追加'])
  const hits = searchVec(vi, qv, { k: 2 })
  ok('相似度排序合理', hits[0].id === 'sem-a', JSON.stringify(hits.map((h) => h.id)))

  // 复用
  const vi2 = await buildVecIndex(st.readAll(), { embedder: emb, ledgerFile: path.join(DIR, 'v.elys') })
  ok('可复用已建索引', vi2.reused === true)

  // 混合召回
  const index = buildIndex(st.readAll(), { file: path.join(DIR, 'v.elys') })
  const hyb = await recallHybrid('账本追加', { index, vecIndex: vi2, embedder: emb })
  ok('混合召回有结果', hyb.length > 0, JSON.stringify(hyb.map((h) => h.id)))
  ok('混合召回含正确项', hyb.some((h) => h.id === 'sem-a'), JSON.stringify(hyb.map((h) => h.id)))
  st.close()
  fs.rmSync(DIR, { recursive: true, force: true })
}

console.log('\n[3] 降级：没有 embedder 时不崩\n')
{
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elys-vec2-'))
  const st = ElysStore.create(path.join(DIR, 'v.elys'))
  st.append({ cls: 'note', id: 'sem-a', role: 'assistant', 'from.1': 1, val: '账本追加' })
  const index = buildIndex(st.readAll(), { file: path.join(DIR, 'v.elys') })
  const hyb = await recallHybrid('账本', { index, vecIndex: null, embedder: null })
  ok('无向量时退回词法', hyb.length > 0, JSON.stringify(hyb.map((h) => h.id)))
  st.close()
  fs.rmSync(DIR, { recursive: true, force: true })
}

console.log('\n[4] 凭据解析\n')
{
  const k = readCredential('GOOGLE_API_KEY')
  ok('能读到 GOOGLE_API_KEY（或为空）', k === null || typeof k === 'string')
  if (k) {
    ok('有 key 时可构造', !!makeEmbedder({}).model)
  } else {
    let threw = false
    try { makeEmbedder({}) } catch { threw = true }
    ok('无 key 时构造报错', threw)
  }
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
