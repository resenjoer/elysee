// arxiv2.mjs —— 取几篇最相关论文的摘要
const enc = encodeURIComponent
const api = (q, n = 3) =>
  `http://export.arxiv.org/api/query?search_query=${enc(q)}&start=0&max_results=${n}&sortBy=relevance`

const parse = (xml) => [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => {
  const e = m[1]
  const g = (re) => ((e.match(re) || [])[1] || '').replace(/\s+/g, ' ').trim()
  return {
    title: g(/<title>([\s\S]*?)<\/title>/),
    date: g(/<published>(\d{4})/),
    id: g(/<id>([\s\S]*?)<\/id>/),
    abs: g(/<summary>([\s\S]*?)<\/summary>/),
  }
})

const WANT = [
  'ti:"LAM" AND abs:"agent memory"',
  'ti:"Budget-Tier Routing"',
  'ti:"GitOfThoughts"',
  'ti:"MemGPT"',
]

for (const q of WANT) {
  try {
    const xml = await (await fetch(api(q))).text()
    for (const p of parse(xml)) {
      console.log(`\n### ${p.date} ${p.title}`)
      console.log('    ' + p.abs.slice(0, 420) + (p.abs.length > 420 ? '…' : ''))
      console.log('    ' + p.id)
      break
    }
  } catch (e) { console.log('\n### ' + q + ' 失败: ' + e.message) }
  await new Promise((r) => setTimeout(r, 1200))
}
