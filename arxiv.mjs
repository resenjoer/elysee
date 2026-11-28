// arxiv.mjs —— 查学术先例（arXiv API）
const enc = encodeURIComponent
const api = (q, n = 6) =>
  `http://export.arxiv.org/api/query?search_query=${enc(q)}&start=0&max_results=${n}&sortBy=relevance`

const pick = (xml) => [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => {
  const e = m[1]
  const t = (e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || ''
  const d = (e.match(/<published>(\d{4})/) || [])[1] || ''
  return `${d}  ${t.replace(/\s+/g, ' ').trim().slice(0, 88)}`
})

const QUERIES = [
  'all:"virtual context management"',
  'all:"memory stream" AND all:agent',
  'all:"long-term memory" AND all:"language model" AND all:agent',
  'all:"external memory" AND all:"language model" AND all:retrieval',
  'all:"log-structured" AND all:agent',
  'all:"context window" AND all:"agent memory"',
]

for (const q of QUERIES) {
  try {
    const r = await fetch(api(q))
    const xml = await r.text()
    const rows = pick(xml)
    console.log('\n### ' + q + `  （${rows.length} 条）`)
    rows.forEach((l) => console.log('  ' + l))
  } catch (e) {
    console.log('\n### ' + q + '  → 查询失败: ' + e.message)
  }
  await new Promise((r) => setTimeout(r, 1200))
}
