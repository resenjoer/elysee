// make-prompt-viewer.mjs —— 生成一个自包含的 HTML，用来对照各家提示词
//
// 数据来源（都可核对）：
//   · DSH 的槽位结构：从 dsh-system-prompt/lib/index.js 的 SECTION_ORDERS 读出
//   · DSH 实际生效的提示词：~/.dsh/AGENTS.md（本机文件，全文嵌入）
//   · Gemini：公开泄露版 gemini-3.8-flash.md 的统计与片段
//   · Claude Code：公开仓库的分节统计（tone-and-style 两节全文）
//
// 输出：ui/prompt-viewer.html（双击即可打开，无服务器）

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(HERE, 'ui', 'prompt-viewer.html')

/* ---------- DSH 槽位（从代码读出） ---------- */
const DSH_SLOTS = [
  ['HARNESS_IDENTITY', -1000, '身份：你是谁、在什么环境里'],
  ['DEPLOYMENT_PERSONA_PREFIX', 0, '部署级人格前缀'],
  ['PLAN_POLICY', 500, '计划模式策略'],
  ['TEAM_POLICY', 600, '多代理/团队策略'],
  ['PTC_ONLY', 800, '纯工具调用模式'],
  ['FILE_REFERENCE', 900, '文件引用规范'],
  ['TOOL_BASH', 1000, 'bash 工具说明'],
  ['TOOL_PWSH', 1010, 'PowerShell 工具说明'],
  ['TOOL_READ', 1100, '读文件'],
  ['TOOL_WRITE', 1200, '写文件'],
  ['TOOL_EDIT', 1300, '编辑文件'],
  ['TOOL_GLOB', 1400, '文件名匹配'],
  ['TOOL_GREP', 1500, '内容搜索'],
  ['TOOL_JOBS', 1600, '后台任务'],
  ['TOOL_PTY', 1700, '交互终端'],
  ['TOOL_WEB_SEARCH', 2000, '联网搜索'],
  ['TOOL_WEB_FETCH', 2100, '抓网页'],
  ['TOOL_LSP', 2200, '语言服务'],
  ['TOOL_SESSION_QUERY', 2300, '会话查询'],
  ['TOOL_GOAL', 2400, '目标管理'],
  ['TOOL_WORKFLOW', 2600, '工作流'],
  ['TOOL_RALPH', 2700, '循环执行'],
  ['TOOL_SUBAGENT', 2800, '子代理'],
  ['TOOL_REPORT', 2900, '汇报'],
  ['TOOL_COMPUTER_USE', 3000, '电脑操作'],
  ['MCP_SERVERS', 3100, 'MCP 服务说明'],
  ['TOOLS_SDK', 5000, '工具 SDK'],
  ['DELIVERABLE_FILE_REFERENCES', 9000, '交付物文件引用'],
  ['STRUCTURED_OUTPUT', 9900, '结构化输出'],
  ['HARNESS_SOURCE', 10000, 'harness 源码说明'],
  ['WEB_SURFACE', 10100, 'Web 界面'],
  ['DEPLOYMENT_PERSONA_SUFFIX', 10200, '部署级人格后缀'],
]

/* ---------- 读本机 AGENTS.md ---------- */
const agentsPath = path.join(os.homedir(), '.dsh', 'AGENTS.md')
const agentsText = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : '（未找到 ~/.dsh/AGENTS.md）'

/* ---------- 参考数据 ---------- */
const REFERENCE = {
  claudeCode: {
    files: 1293,
    note: '拆成 1293 个 md 文件，每文件一条指令 + ccVersion',
    samples: [
      { name: 'tone-and-style/concise-output-short', bytes: 197, text: 'Your responses should be short and concise.' },
      { name: 'tone-and-style/code-references', bytes: 329, text: '（代码引用格式：path:line）' },
      { name: 'action-safety-and-truthful-reporting', bytes: 770, text: 'For actions that are hard to reverse or outward-facing, confirm first unless durably authorized or explicitly told to proceed without asking; approval in one context doesn\'t extend to the next. Sending content to an external service publishes it; it may be cached or indexed even if later deleted. Before deleting or overwriting, look at the target. Report outcomes faithfully: if tests fail, say so with the output; if a step was skipped, say that; when something is done and verified, state it plainly without hedging.' },
    ],
  },
  gemini: {
    bytes: 57750,
    note: '单个大文档，分 16 个区（system_instructions / workflow / tool_strategies / component_library …）',
    samples: [
      { name: '身份', text: 'You are Gemini. You are an authentic, adaptive AI collaborator with a touch of wit.' },
      { name: '长度预算', text: 'For context-rich queries, aim for a 350-word target… Shopping & Product Comparisons: keep total response under 200 words.' },
      { name: '禁套话', text: 'NEVER write generic introductory setup sentences (e.g., "Here is a breakdown of...") before providing structured data.' },
      { name: '禁标签结尾', text: 'Never end a response with a "Summary:", "Bottom Line:", "In Conclusion:" section header.' },
      { name: '前提独立验算', text: 'If a user query presents a mathematical calculation… you must calculate the result independently step-by-step BEFORE stating whether the user is correct.' },
    ],
  },
}

/* ---------- 统计 ---------- */
const stats = (s) => {
  const chars = s.length
  const cjk = (s.match(/[\u4e00-\u9fa5]/g) || []).length
  const words = (s.match(/[A-Za-z][A-Za-z0-9'-]*/g) || []).length
  return { chars, cjk, words, lines: s.split('\n').length, approxTokens: Math.ceil(chars / 1.6) }
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/* ---------- 极简 Markdown → HTML ---------- */
function md(src) {
  const lines = esc(src).split('\n')
  const out = []
  let inCode = false
  for (const raw of lines) {
    const line = raw
    if (/^```/.test(line.trim())) { inCode = !inCode; out.push(inCode ? '<pre><code>' : '</code></pre>'); continue }
    if (inCode) { out.push(line); continue }
    const h = line.match(/^(#{1,4})\s+(.*)$/)
    if (h) { out.push(`<h${h[1].length}>${h[2]}</h${h[1].length}>`); continue }
    if (/^\s*[-*]\s+/.test(line)) { out.push('<li>' + line.replace(/^\s*[-*]\s+/, '') + '</li>'); continue }
    if (/^\s*\d+[.)]\s+/.test(line)) { out.push('<li>' + line.replace(/^\s*\d+[.)]\s+/, '') + '</li>'); continue }
    if (/^\s*\|/.test(line)) { out.push('<div class="tbl">' + line + '</div>'); continue }
    if (!line.trim()) { out.push(''); continue }
    out.push('<p>' + line + '</p>')
  }
  return out.join('\n').replace(/(<li>[\s\S]*?<\/li>)(?!\s*<li>)/g, '<ul>$1</ul>')
}

/* ---------- HTML ---------- */
const s = stats(agentsText)

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>提示词对照 · DSH / CC / Gemini</title>
<style>
:root{
  --bg:#0e1116; --panel:#151a21; --line:#232a34; --fg:#e6e9ef; --dim:#98a2b3; --faint:#5f6b7a;
  --accent:#7aa2f7; --ok:#6cc08b; --warn:#d8a657;
  --mono:ui-monospace,Consolas,monospace; --sans:system-ui,"Microsoft YaHei",sans-serif;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 var(--sans)}
header{padding:18px 24px;border-bottom:1px solid var(--line);background:#0b0e13;position:sticky;top:0;z-index:9}
h1{margin:0 0 6px;font-size:17px;letter-spacing:.02em}
.sub{color:var(--dim);font-size:12px;font-family:var(--mono)}
.tabs{display:flex;gap:6px;margin-top:12px}
.tab{padding:6px 12px;border:1px solid var(--line);border-radius:6px;cursor:pointer;font-size:12px;font-family:var(--mono);color:var(--dim)}
.tab.on{background:var(--accent);color:#0b0e13;border-color:var(--accent);font-weight:600}
main{padding:20px 24px;max-width:1100px;margin:0 auto}
.panel{display:none}
.panel.on{display:block}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:14px 16px;margin:0 0 14px}
.card h3{margin:0 0 8px;font-size:13px;color:var(--accent);font-family:var(--mono);letter-spacing:.06em}
.kv{display:grid;grid-template-columns:140px 1fr;gap:6px 12px;font-family:var(--mono);font-size:12px}
.kv b{color:var(--dim);font-weight:400}
table{width:100%;border-collapse:collapse;font-family:var(--mono);font-size:12px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line)}
th{color:var(--faint);font-weight:500}
td.n{color:var(--warn);text-align:right}
pre{background:#0b0e13;border:1px solid var(--line);border-radius:6px;padding:10px;overflow:auto;font-family:var(--mono);font-size:12px}
code{font-family:var(--mono)}
.doc{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:18px 22px}
.doc h1,.doc h2,.doc h3,.doc h4{color:var(--accent);margin:18px 0 8px}
.doc h1{font-size:17px}.doc h2{font-size:15px}.doc h3{font-size:13px}
.doc p{margin:6px 0}
.doc li{margin:3px 0}
.doc ul{margin:6px 0 6px 18px;padding:0}
.tbl{font-family:var(--mono);font-size:12px;color:var(--dim);white-space:pre-wrap}
.hint{color:var(--faint);font-size:12px;margin-top:8px}
.badge{display:inline-block;padding:1px 7px;border-radius:4px;background:#1d2430;color:var(--dim);font-size:11px;font-family:var(--mono)}
.warnc{color:var(--warn)}
</style>
</head>
<body>
<header>
  <h1>提示词对照 · DSH / Claude Code / Gemini</h1>
  <div class="sub">数据可核对：DSH 槽位来自 dsh-system-prompt 源码；AGENTS.md 来自本机文件；CC/Gemini 来自公开仓库</div>
  <div class="tabs">
    <div class="tab on" data-t="dsh">DSH（本机实际生效）</div>
    <div class="tab" data-t="struct">DSH 槽位结构</div>
    <div class="tab" data-t="cc">Claude Code</div>
    <div class="tab" data-t="gemini">Gemini</div>
    <div class="tab" data-t="guide">长度 / 中英 / 结构</div>
  </div>
</header>

<main>

<section class="panel on" id="p-dsh">
  <div class="card">
    <h3>DSH 实际生效的提示词 = 内置槽位 + 这份文件</h3>
    <div class="kv">
      <b>文件</b><span>${esc(agentsPath)}</span>
      <b>字符 / 行</b><span>${s.chars} 字 · ${s.lines} 行</span>
      <b>中文字数</b><span>${s.cjk}</span>
      <b>英文词数</b><span>${s.words}</span>
      <b>约合 token</b><span>${s.approxTokens}</span>
    </div>
    <div class="hint">说明：DSH 的内置各节（身份、工具说明等）是运行时按部署/语言/工具动态生成的，安装包里没有静态全文；这份 AGENTS.md 是"这台机器上真正被读进去"的人写层。</div>
  </div>
  <div class="doc">${md(agentsText)}</div>
</section>

<section class="panel" id="p-struct">
  <div class="card">
    <h3>DSH 内置槽位（共 ${DSH_SLOTS.length} 段，按 order 升序拼接）</h3>
    <table>
      <tr><th>order</th><th>槽位</th><th>用途</th></tr>
      ${DSH_SLOTS.map(([n, o, d]) => `<tr><td class="n">${o}</td><td>${esc(n)}</td><td>${esc(d)}</td></tr>`).join('\n      ')}
    </table>
    <div class="hint">读法：负数是"身份"，0–900 是策略，1000–3100 是每个工具一段，9000+ 是交付/结构化输出。插入新工具只要给它一个中间编号，不用重排。</div>
  </div>
</section>

<section class="panel" id="p-cc">
  <div class="card">
    <h3>Claude Code · 拆成 ${REFERENCE.claudeCode.files} 个文件</h3>
    <div class="kv"><b>组织方式</b><span>${esc(REFERENCE.claudeCode.note)}</span></div>
  </div>
  ${REFERENCE.claudeCode.samples.map((x) => `
  <div class="card">
    <h3>${esc(x.name)} · ${x.bytes} B</h3>
    <pre>${esc(x.text)}</pre>
  </div>`).join('')}
  <div class="card">
    <h3>观察</h3>
    <p>CC 的"语气与风格"全部内容只有 <b class="warnc">526 字节</b>（concise-output 197 B + code-references 329 B）。它的审美来自训练，不来自提示词。</p>
  </div>
</section>

<section class="panel" id="p-gemini">
  <div class="card">
    <h3>Gemini · ${(REFERENCE.gemini.bytes / 1024).toFixed(0)} KB 单文档</h3>
    <div class="kv"><b>组织方式</b><span>${esc(REFERENCE.gemini.note)}</span></div>
  </div>
  ${REFERENCE.gemini.samples.map((x) => `
  <div class="card">
    <h3>${esc(x.name)}</h3>
    <pre>${esc(x.text)}</pre>
  </div>`).join('')}
</section>

<section class="panel" id="p-guide">
  <div class="card">
    <h3>一、一般写多长</h3>
    <table>
      <tr><th>部分</th><th>常见量级</th><th>说明</th></tr>
      <tr><td>核心行为指令</td><td class="n">200–800 tokens</td><td>超过就互相稀释</td></tr>
      <tr><td>每个工具说明</td><td class="n">50–200 tokens</td><td>参数靠 schema，不靠文字</td></tr>
      <tr><td>项目/用户层（AGENTS.md 类）</td><td class="n">1–10 KB</td><td>&gt;15KB 开始挤占上下文</td></tr>
      <tr><td>整包系统提示</td><td class="n">5k–30k tokens</td><td>&gt;30k 边际收益极低</td></tr>
      <tr><td>CC 单条指令</td><td class="n">200–800 B</td><td>一条一个文件</td></tr>
      <tr><td>Gemini 整包</td><td class="n">58 KB</td><td>≈15–20k tokens</td></tr>
      <tr><td>DSH 人写层（本机）</td><td class="n">${(s.chars / 1024).toFixed(1)} KB</td><td>${s.lines} 行</td></tr>
    </table>
    <div class="hint">判据不是"多长"，是"每条能不能判分"。判不了的句子，多长都是噪声。</div>
  </div>

  <div class="card">
    <h3>二、中文还是英文</h3>
    <table>
      <tr><th>维度</th><th>中文</th><th>英文</th></tr>
      <tr><td>token 效率</td><td class="n">更省（同义约 0.6–0.9×）</td><td>更费</td></tr>
      <tr><td>指令遵循稳定性</td><td>中文模型好（DeepSeek/Qwen）</td><td>英文模型略稳</td></tr>
      <tr><td>术语精确度</td><td>易歧义（"精度""结构"多义）</td><td>更精确</td></tr>
      <tr><td>混排风险</td><td colspan="2">中英混写最容易出歧义，术语务必统一</td></tr>
    </table>
    <div class="hint">务实做法：<b>指令用中文，术语保留英文原文</b>（schema、token、patch、commit）。DeepSeek 上中文指令完全够用，还省 token。</div>
  </div>

  <div class="card">
    <h3>三、结构怎么排</h3>
    <pre>【身份】        你是谁、能做什么、不能做什么
【行为】        先结论 / 不重复 / 不确定就说不确定 / 自己验
【工具】        何时调、失败怎么办、大结果怎么读
【证据】        引用 sem-14、seq#字段
【格式】        短答散文、长答分点、不写套话
【安全】        破坏性先问、不可逆先备份
【语言】        中文思考、中文作答</pre>
    <p>三条纪律：</p>
    <ul>
      <li><b>越靠前权重越高</b>——身份和行为必须在前，安全条款不要指望放最后还管用。</li>
      <li><b>一节一改</b>——同时改三节，出了效果也不知道是谁的。</li>
      <li><b>每条要能判分</b>——"请简洁"判不了；"首句不是'好的/让我'"能判。</li>
    </ul>
  </div>
</section>

</main>

<script>
document.querySelectorAll('.tab').forEach(function (t) {
  t.addEventListener('click', function () {
    document.querySelectorAll('.tab').forEach(function (x) { x.classList.remove('on') })
    document.querySelectorAll('.panel').forEach(function (x) { x.classList.remove('on') })
    t.classList.add('on')
    document.getElementById('p-' + t.dataset.t).classList.add('on')
    window.scrollTo(0, 0)
  })
})
</script>
</body>
</html>
`

fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, html, 'utf8')
console.log('生成：' + OUT)
console.log('大小：' + (fs.statSync(OUT).size / 1024).toFixed(1) + ' KB')
console.log('AGENTS.md：' + s.chars + ' 字 / ' + s.lines + ' 行 / 约 ' + s.approxTokens + ' tokens')
