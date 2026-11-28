#!/usr/bin/env node
// elys.mjs —— ELYS 命令行
//
// 两条用法，对应两类使用者：
//   人用层（你）：note / log / remember / relate / recall / find / tail
//   格式层（程序）：add / show / validate / replay / stat / resume
//
// 你不用记七个记号 —— 只记两个动词：log（记一笔）、recall（想起来）。

import fs from 'node:fs'
import path from 'node:path'
import { ElysStore } from './store.mjs'
import { renderRecord, renderLedger, renderHits } from './render.mjs'
import { validate } from './validate.mjs'
import { Loop } from './loop.mjs'
import { packArtifacts, restore as restoreArtifact, packIndex, findColdArtifacts } from './archive.mjs'
import { listRules, addRule } from './rules.mjs'

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  b: (s) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
}

const DEFAULT_FILE = process.env.ELYS_FILE || path.join(process.cwd(), 'main.elys')

function parseArgs(argv) {
  const pos = []
  const opt = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const k = a.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) opt[k] = true
      else { opt[k] = next; i++ }
    } else pos.push(a)
  }
  return { pos, opt }
}

function open(file, { create = false } = {}) {
  if (!fs.existsSync(file)) {
    if (!create) {
      console.error(C.red(`找不到账本：${file}`))
      console.error(C.dim('用 `elys new <file>` 创建一个，或设 ELYS_FILE 环境变量'))
      process.exit(2)
    }
    return ElysStore.create(file)
  }
  return ElysStore.open(file)
}

/** 把「名字或别名」解析成实体 id；找不到则报错 */
function resolveEnt(store, nameOrAlias) {
  const recs = store.readAll().filter((r) => r.cls === 'ent')
  const hit = recs.find((r) =>
    r.id === nameOrAlias ||
    String(r.name || '') === nameOrAlias ||
    Object.keys(r).some((k) => k.startsWith('alias.') && String(r[k]) === nameOrAlias))
  if (!hit) {
    console.error(C.yellow(`提示：没有实体叫「${nameOrAlias}」，先 remember 一下`))
    return 'nothere:' + nameOrAlias
  }
  return hit.id
}

const need = (cond, msg) => { if (!cond) { console.error(C.red(msg)); process.exit(2) } }

/* ---------- 子命令 ---------- */

const CMDS = {
  help() {
    console.log(`${C.b('elys')} — 日志与记忆库

${C.b('人用')}
  elys new <file>                       新建账本
  elys log "<一句话>"                    记一笔（日志）
  elys note "<一句话>" --role user       记一条注记
  elys remember <名字> [--alias a,b]     记一个实体
  elys relate <from> <关系> <to>         记一条关系
  elys recall <名字|id>                  想起来：实体 + 别名 + 关系 + 相关记录
  elys find <关键词> [--cls call]        搜
  elys tail [n]                         看最近 n 条（默认 10）
  elys show <seq>                       看某一条
  elys log-all                          看全部（按回合分组）

${C.b('机器')}
  elys add '<json>'                     直接追加一条记录
  elys validate [file]                  校验
  elys replay                          重放全部记录
  elys stat                            分类统计
  elys resume                          补未完成的调用（崩溃恢复）
  elys rule list                       列出人写层规则
  elys rule add <id> <内容>             写一条规则（--scope/--priority）
  elys archive [--older-than 30]        列出冷工件（--yes 才打包）
  elys packs                           列出归档包
  elys restore <工件id>                 从归档还原

${C.dim('全局：--file <path> 或环境变量 ELYS_FILE（默认 ./main.elys）')}`)
  },

  new({ pos, opt }) {
    const file = pos[0] || opt.file || DEFAULT_FILE
    if (fs.existsSync(file)) { console.error(C.red('已存在：' + file)); process.exit(2) }
    const st = ElysStore.create(file)
    st.close()
    console.log(C.cyan('已创建 ') + file)
  },

  log({ pos, opt }) {
    const text = pos.join(' ')
    need(text, '用法：elys log "<一句话>"')
    const st = open(opt.file || DEFAULT_FILE, { create: true })
    const rec = { cls: 'note', role: 'assistant', val: text }
    if (opt.for) rec.about = resolveEnt(st, opt.for)
    const seq = st.append(rec)
    st.close()
    console.log(C.dim('#' + seq) + ' ' + text)
  },

  note({ pos, opt }) {
    const text = pos.join(' ')
    need(text, '用法：elys note "<一句话>" [--role user]')
    const st = open(opt.file || DEFAULT_FILE, { create: true })
    const rec = { cls: 'note', role: opt.role || 'assistant', val: text }
    if (opt.for) rec.about = resolveEnt(st, opt.for)
    const seq = st.append(rec)
    st.close()
    console.log(C.dim('#' + seq) + ' ' + text)
  },

  remember({ pos, opt }) {
    const name = pos.join(' ')
    need(name, '用法：elys remember <名字> [--alias 别名1,别名2] [--kind tool|person|project|concept]')
    const st = open(opt.file || DEFAULT_FILE, { create: true })
    const id = opt.id || 'x' + (st.lastSeq + 1)
    const rec = { cls: 'ent', id, kind: opt.kind || 'concept', name }
    const aliases = String(opt.alias || '').split(',').map((s) => s.trim()).filter(Boolean)
    aliases.forEach((a, i) => { rec[`alias.${i + 1}`] = a })
    const seq = st.append(rec)
    st.close()
    console.log(`${C.dim('#' + seq)} 记住 ${C.b(name)}${aliases.length ? C.dim('（别名：' + aliases.join('、') + '）') : ''}`)
  },

  relate({ pos, opt }) {
    const [from, kind, to] = pos
    need(from && kind && to, '用法：elys relate <from> <关系> <to>，关系如 uses/owns/partof/sameas')
    const st = open(opt.file || DEFAULT_FILE, { create: true })
    const id = 'r' + (st.lastSeq + 1)
    const seq = st.append({ cls: 'rel', id, from, to, kind })
    st.close()
    console.log(`${C.dim('#' + seq)} ${from} -${kind}-> ${to}`)
  },

  recall({ pos, opt }) {
    const q = pos.join(' ')
    need(q, '用法：elys recall <名字|id>')
    const st = open(opt.file || DEFAULT_FILE)
    const recs = st.readAll()
    st.close()

    // 找实体：id 或 名字/别名 包含 q
    const ents = recs.filter((r) => r.cls === 'ent' && (
      r.id === q || String(r.name || '').includes(q) ||
      Object.keys(r).some((k) => k.startsWith('alias.') && String(r[k]).includes(q))
    ))
    if (!ents.length) {
      const hits = recs.filter((r) => JSON.stringify(r).includes(q))
      console.log(`没有实体叫「${q}」。相关记录 ${hits.length} 条：`)
      console.log(renderHits(hits.slice(-10), { query: q }))
      return
    }

    for (const e of ents) {
      const aliases = Object.keys(e).filter((k) => k.startsWith('alias.')).map((k) => e[k])
      console.log(C.b(e.name || e.id) + C.dim(`  [${e.kind}]  #${e.seq}`))
      if (aliases.length) console.log('  别名：' + aliases.join('、'))
      const rels = recs.filter((r) => r.cls === 'rel' && (r.from === e.id || r.to === e.id))
      if (rels.length) {
        console.log('  关系：')
        for (const r of rels) console.log(`    ${r.from} -${r.kind}-> ${r.to}`)
      }
      const related = recs.filter((r) => r.seq !== e.seq && r.cls !== 'rel' &&
        (r.about === e.id ||                      // 显式挂接（最可靠）
         r.id === e.id ||
         JSON.stringify(r).includes(e.id) ||
         aliases.some((a) => JSON.stringify(r).includes(a))))
      if (related.length) {
        console.log('  相关记录：')
        console.log(related.slice(-10).map((r) => '    ' + renderRecord(r)).join('\n'))
      }
      console.log('')
    }
  },

  find({ pos, opt }) {
    const q = pos.join(' ')
    const st = open(opt.file || DEFAULT_FILE)
    let recs = st.readAll()
    st.close()
    if (opt.cls) recs = recs.filter((r) => r.cls === opt.cls)
    if (opt.in) recs = recs.filter((r) => r.in === opt.in)
    if (q) recs = recs.filter((r) => JSON.stringify(r).includes(q))
    if (opt.limit) recs = recs.slice(-Number(opt.limit))
    console.log(renderHits(recs, { query: q }))
  },

  tail({ pos, opt }) {
    const n = Number(pos[0] || 10)
    const st = open(opt.file || DEFAULT_FILE)
    const recs = st.tail(n)
    st.close()
    console.log(recs.map((r) => renderRecord(r)).join('\n'))
  },

  show({ pos, opt }) {
    const seq = Number(pos[0])
    need(seq > 0, '用法：elys show <seq>')
    const st = open(opt.file || DEFAULT_FILE)
    const rec = st.readAll().find((r) => r.seq === seq)
    st.close()
    need(rec, '没有 seq=' + seq)
    console.log(JSON.stringify(rec, null, 2))
  },

  'log-all'({ opt }) {
    const st = open(opt.file || DEFAULT_FILE)
    const recs = st.readAll()
    st.close()
    console.log(renderLedger(recs))
  },

  add({ pos, opt }) {
    const json = pos.join(' ')
    need(json, "用法：elys add '{\"cls\":\"note\",\"val\":\"x\"}'")
    let rec
    try { rec = JSON.parse(json) } catch (e) { console.error(C.red('JSON 解析失败: ' + e.message)); process.exit(2) }
    const st = open(opt.file || DEFAULT_FILE, { create: true })
    const seq = st.append(rec, { validate: true })
    st.close()
    console.log(C.dim('#' + seq) + ' 已追加 ' + rec.cls)
  },

  validate({ pos, opt }) {
    const file = pos[0] || opt.file || DEFAULT_FILE
    if (!fs.existsSync(file)) { console.error(C.red('找不到：' + file)); process.exit(2) }
    const r = validate(fs.readFileSync(file, 'utf8'))
    console.log(`记录 ${r.count} 条 | 错误 ${r.errors.length} | 警告 ${r.warnings.length}`)
    r.errors.forEach((e) => console.log('  ' + C.red('✗ ' + e)))
    r.warnings.forEach((w) => console.log('  ' + C.yellow('! ' + w)))
    process.exit(r.ok ? 0 : 1)
  },

  replay({ opt }) {
    const st = open(opt.file || DEFAULT_FILE)
    const recs = st.readAll()
    st.close()
    for (const r of recs) console.log(renderRecord(r))
  },

  stat({ opt }) {
    const st = open(opt.file || DEFAULT_FILE)
    const recs = st.readAll()
    st.close()
    const by = {}
    for (const r of recs) by[r.cls] = (by[r.cls] || 0) + 1
    console.log(`共 ${recs.length} 条`)
    for (const [k, v] of Object.entries(by).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(k).padEnd(6)} ${String(v).padStart(5)}`)
    }
  },

  resume({ opt }) {
    const st = open(opt.file || DEFAULT_FILE)
    const loop = new Loop({ store: st, model: { complete: async () => ({ text: '' }) }, tools: {} })
    const n = loop.resume()
    st.close()
    console.log(n ? C.yellow(`补了 ${n} 条中断记录`) : '没有需要修复的调用')
  },

  /** 人写层：规则 */
  rule({ pos, opt }) {
    const file = opt.file || DEFAULT_FILE
    const sub = pos[0]
    const st = open(file)
    if (sub === 'list' || !sub) {
      const rules = listRules(st.readAll())
      st.close()
      if (!rules.length) { console.log('还没有规则'); return }
      for (const r of rules) console.log(`  ${C.b(r.id)}  [${r.scope || 'global'}${r.priority ? ' p' + r.priority : ''}]  ${r.val}`)
      return
    }
    if (sub === 'add') {
      const id = pos[1]
      const val = pos.slice(2).join(' ')
      need(id && val, '用法：elys rule add <id> <规则内容> [--scope global|project|task] [--priority N]')
      const seq = addRule(st, { id, val, scope: opt.scope, priority: opt.priority ? Number(opt.priority) : undefined })
      st.close()
      console.log(C.cyan(`已写入规则 ${id}（seq ${seq}）`))
      return
    }
    st.close()
    console.error('未知子命令。用 list 或 add')
    process.exit(1)
  },
  /** 列出归档包 */
  packs({ opt }) {
    const file = opt.file || DEFAULT_FILE
    const dir = path.join(path.dirname(file), 'packs')
    if (!fs.existsSync(dir)) { console.log('还没有归档包'); return }
    const packs = fs.readdirSync(dir).filter((f) => f.endsWith('.elyspack.gz'))
    if (!packs.length) { console.log('还没有归档包'); return }
    const idx = packIndex(dir)
    const byPack = {}
    for (const [id, m] of Object.entries(idx)) (byPack[m.pack] ||= []).push(id)
    for (const p of packs) {
      const size = fs.statSync(path.join(dir, p)).size
      const ids = byPack[p] || []
      console.log(`${C.b(p)}  ${(size / 1024).toFixed(1)} KB  ${ids.length} 个工件`)
      if (ids.length) console.log('    ' + ids.slice(0, 12).join(' ') + (ids.length > 12 ? ' …' : ''))
    }
  },

  /** 从归档还原一个工件 */
  restore({ pos, opt }) {
    const id = pos[0]
    need(id, '用法：elys restore <工件id>')
    const file = opt.file || DEFAULT_FILE
    const dir = path.dirname(file)
    const r = restoreArtifact({ packDir: path.join(dir, 'packs'), id, artifactDir: path.join(dir, 'artifacts') })
    if (!r.ok) { console.error(C.red('还原失败：' + r.error)); process.exit(1) }
    console.log(C.cyan('已还原 ') + r.path + C.dim(`（${r.bytes} 字节）`))
  },

  /** 归档冷工件（默认只列出，--yes 才真的打包） */
  archive({ opt }) {
    const file = opt.file || DEFAULT_FILE
    const dir = path.dirname(file)
    const art = path.join(dir, 'artifacts')
    const days = Number(opt['older-than'] || 30)
    const cold = findColdArtifacts(art, { olderThanDays: days })
    if (!cold.length) { console.log(`没有超过 ${days} 天未动的工件`); return }
    const total = cold.reduce((n, c) => n + c.bytes, 0)
    console.log(`候选 ${cold.length} 个，共 ${(total / 1024).toFixed(1)} KB：`)
    for (const c of cold.slice(0, 20)) console.log(`  ${c.id}  ${(c.bytes / 1024).toFixed(1)} KB  ${c.ageDays} 天未动`)
    if (!opt.yes) { console.log(C.dim('\n只列出，未打包。加 --yes 执行。')); return }
    const r = packArtifacts({ artifactDir: art, packDir: path.join(dir, 'packs'), ids: cold.map((c) => c.id) })
    // 账本留痕
    const st = open(file)
    st.append({ cls: 'ev', id: 'ev-arch-' + (st.lastSeq + 1), kind: 'limit', src: 'archiver',
      detail: `packed ${r.ids.length} artifacts into ${r.pack} (${r.bytesBefore}B→${r.bytesAfter}B)` }, { validate: true })
    st.close()
    console.log(C.cyan(`已打包 ${r.ids.length} 个 → ${r.pack}（${(r.bytesBefore / 1024).toFixed(1)} KB → ${(r.bytesAfter / 1024).toFixed(1)} KB）`))
  },

}

/* ---------- 入口 ---------- */

const [, , cmd = 'help', ...rest] = process.argv
const handler = CMDS[cmd]
if (!handler) {
  console.error(C.red(`未知命令：${cmd}`))
  CMDS.help()
  process.exit(2)
}
handler(parseArgs(rest))
