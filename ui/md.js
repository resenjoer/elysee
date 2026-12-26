/**
 * 零依赖安全 Markdown 渲染器（纯 DOM API，杜绝 HTML 字符串注入）。
 */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * 将纯文本写入剪贴板，优先使用 Clipboard API，失败时回退临时 textarea。
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyText(text) {
  const value = String(text ?? '');
  if (typeof window !== 'undefined' && typeof window.elyseeDesktop?.clipboardWriteText === 'function') {
    try {
      const ok = await window.elyseeDesktop.clipboardWriteText(value);
      if (ok) return true;
    } catch {
      // 回退到 Web Clipboard API
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // 权限受限或非安全上下文时回退 execCommand
    }
  }
  if (typeof document === 'undefined' || !document.body) return false;
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '-9999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  try {
    ta.select();
    ta.setSelectionRange(0, value.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(ta);
  }
}

function isSafeHttpUrl(url) {
  return /^https?:\/\//i.test(url);
}

/**
 * 匹配从 index 开始的 `[label](url)`，支持 URL 内一层括号。
 */
function matchLink(str, start) {
  let labelEnd = -1;
  for (let i = start + 1; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\n') return null;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === ']') {
      labelEnd = i;
      break;
    }
  }
  if (labelEnd <= start + 1 || str[labelEnd + 1] !== '(') return null;

  let depth = 0;
  let urlEnd = -1;
  for (let i = labelEnd + 2; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\n' || /\s/.test(ch)) return null;
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      if (depth === 0) {
        urlEnd = i;
        break;
      }
      depth--;
    }
  }
  if (urlEnd === -1) return null;

  const label = str.slice(start + 1, labelEnd);
  const url = str.slice(labelEnd + 2, urlEnd).trim();
  if (!url) return null;
  return { label, url, end: urlEnd + 1 };
}

/**
 * 查找 `*text*` 的闭合星号（跳过行内代码，避免误伤数学乘号）。
 */
function findClosingItalic(str, start) {
  for (let i = start + 1; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '`') {
      const codeEnd = str.indexOf('`', i + 1);
      if (codeEnd !== -1) {
        i = codeEnd;
        continue;
      }
    }
    if (ch === '*') {
      if (str[i + 1] === '*') {
        // 跳过连续 **，避免拆断内部粗体
        while (str[i + 1] === '*') i++;
        continue;
      }
      if (/\s/.test(str[i - 1])) continue;
      if (i + 1 < str.length && /[0-9]/.test(str[i + 1])) continue;
      return i;
    }
  }
  return -1;
}

/**
 * 单遍扫描行内语法，递归深度封顶，杜绝嵌套死循环。
 */
function appendInline(parent, text, depth = 0) {
  if (!text) return;
  let buf = '';
  const flush = () => {
    if (buf) {
      parent.appendChild(document.createTextNode(buf));
      buf = '';
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    // 转义常见行内标记字符
    if (ch === '\\' && i + 1 < text.length && '`*[]\\'.includes(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    // 行内代码
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end !== -1) {
        flush();
        parent.appendChild(el('code', 'md-inline-code', text.slice(i + 1, end)));
        i = end + 1;
        continue;
      }
    }

    // 链接 [label](url)
    if (ch === '[') {
      const link = matchLink(text, i);
      if (link) {
        flush();
        if (isSafeHttpUrl(link.url)) {
          const a = el('a', 'md-link');
          a.href = link.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          if (depth < 4) {
            appendInline(a, link.label, depth + 1);
          } else {
            a.textContent = link.label;
          }
          parent.appendChild(a);
        } else {
          // 非 http(s) 协议退回纯文本，防止 javascript: 等 XSS
          parent.appendChild(document.createTextNode(text.slice(i, link.end)));
        }
        i = link.end;
        continue;
      }
    }

    // 加粗 **text**
    if (ch === '*' && text[i + 1] === '*') {
      let end = text.indexOf('**', i + 2);
      if (end !== -1) {
        // 如遇 *** 同时结束粗体与内部斜体，归并到末尾 **
        while (text[end + 2] === '*') end++;
        const inner = text.slice(i + 2, end);
        if (inner.trim()) {
          flush();
          const strong = document.createElement('strong');
          if (depth < 4) {
            appendInline(strong, inner, depth + 1);
          } else {
            strong.textContent = inner;
          }
          parent.appendChild(strong);
          i = end + 2;
          continue;
        }
      }
      buf += '**';
      i += 2;
      continue;
    }

    // 斜体 *text*（避免数字乘号与空格分隔的运算符）
    if (
      ch === '*' &&
      i + 1 < text.length &&
      !/\s/.test(text[i + 1]) &&
      !(i > 0 && /[0-9]/.test(text[i - 1]))
    ) {
      const end = findClosingItalic(text, i);
      if (end > i + 1) {
        flush();
        const em = document.createElement('em');
        const inner = text.slice(i + 1, end);
        if (depth < 4) {
          appendInline(em, inner, depth + 1);
        } else {
          em.textContent = inner;
        }
        parent.appendChild(em);
        i = end + 1;
        continue;
      }
    }

    buf += ch;
    i++;
  }
  flush();
}

function renderCodeBlock(lang, code) {
  const wrap = el('div', 'md-codeblock');
  const lineCount = code ? code.split('\n').length : 0;
  const isLong = lineCount > 20;
  if (isLong) wrap.classList.add('is-collapsed');

  const head = el('div', 'md-codehead');
  const langSpan = el('span', 'md-lang', lang || 'text');
  const btn = el('button', 'md-copy', '复制');
  btn.type = 'button';

  let resetTimer = null;
  btn.addEventListener('click', async () => {
    const ok = await copyText(code);
    if (!ok) return;
    btn.textContent = '已复制';
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      btn.textContent = '复制';
      resetTimer = null;
    }, 1400);
  });

  head.appendChild(langSpan);
  head.appendChild(btn);

  const pre = el('pre', 'md-pre');
  const codeEl = document.createElement('code');
  codeEl.textContent = code;
  pre.appendChild(codeEl);

  wrap.appendChild(head);
  wrap.appendChild(pre);

  if (isLong) {
    const toggle = el('button', 'md-code-toggle', `展开全部代码 (${lineCount} 行)`);
    toggle.type = 'button';
    toggle.addEventListener('click', () => {
      const collapsed = wrap.classList.toggle('is-collapsed');
      toggle.textContent = collapsed ? `展开全部代码 (${lineCount} 行)` : '收起代码';
    });
    wrap.appendChild(toggle);
  }

  return wrap;
}

const RE_FENCE = /^[ ]{0,3}```(.*)$/;
const RE_FENCE_END = /^[ ]{0,3}```\s*$/;
const RE_HEADING = /^[ ]{0,3}(#{1,4})\s+(.+)$/;
const RE_HR = /^[ ]{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const RE_QUOTE = /^[ ]{0,3}>\s?(.*)$/;
const RE_UL = /^[ ]{0,3}[-*·]\s+(.*)$/;
const RE_OL = /^[ ]{0,3}\d+\.\s+(.*)$/;
const RE_TABLE_SEP = /^\s*\|?(?:\s*:?-{1,}:?\s*\|)+\s*(?::?-{1,}:?\s*\|?)?\s*$/;

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (s[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += s[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableStart(lines, idx) {
  if (idx + 1 >= lines.length) return false;
  const head = lines[idx];
  const sep = lines[idx + 1];
  return head.includes('|') && sep.includes('|') && RE_TABLE_SEP.test(sep);
}

function isBlockStarter(lines, idx) {
  const line = lines[idx];
  return (
    RE_FENCE.test(line) ||
    RE_HEADING.test(line) ||
    RE_HR.test(line) ||
    RE_QUOTE.test(line) ||
    RE_UL.test(line) ||
    RE_OL.test(line) ||
    isTableStart(lines, idx)
  );
}

function appendParagraph(container, paraLines) {
  const p = el('p', 'md-p');
  for (let i = 0; i < paraLines.length; i++) {
    if (i > 0) p.appendChild(document.createElement('br'));
    appendInline(p, paraLines[i]);
  }
  container.appendChild(p);
}

function renderQuote(quoteLines) {
  const bq = el('blockquote', 'md-quote');
  let buf = [];
  for (const line of quoteLines) {
    if (!line.trim()) {
      if (buf.length) {
        appendParagraph(bq, buf);
        buf = [];
      }
    } else {
      buf.push(line);
    }
  }
  if (buf.length) appendParagraph(bq, buf);
  return bq;
}

function renderTable(headerLine, sepLine, bodyLines) {
  const headers = splitTableRow(headerLine);
  const aligns = splitTableRow(sepLine).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return '';
  });

  const wrap = el('div', 'md-table-wrap');
  const table = el('table', 'md-table');
  const thead = document.createElement('thead');
  const headTr = document.createElement('tr');
  headers.forEach((cell, col) => {
    const th = document.createElement('th');
    if (aligns[col]) th.style.textAlign = aligns[col];
    appendInline(th, cell);
    headTr.appendChild(th);
  });
  thead.appendChild(headTr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const rowLine of bodyLines) {
    const cells = splitTableRow(rowLine);
    const tr = document.createElement('tr');
    const colCount = Math.max(headers.length, cells.length);
    for (let col = 0; col < colCount; col++) {
      const td = document.createElement('td');
      if (aligns[col]) td.style.textAlign = aligns[col];
      appendInline(td, cells[col] ?? '');
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  return wrap;
}

/**
 * 将 Markdown 文本渲染为安全的 DocumentFragment。
 * @param {string} text
 * @returns {DocumentFragment}
 */
export function renderMarkdown(text) {
  const frag = document.createDocumentFragment();
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!src) return frag;

  const lines = src.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 1. 围栏代码块（支持流式未闭合）
    const fenceMatch = RE_FENCE.exec(line);
    if (fenceMatch) {
      const lang = fenceMatch[1].trim();
      const codeLines = [];
      i++;
      while (i < lines.length && !RE_FENCE_END.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && RE_FENCE_END.test(lines[i])) i++;
      frag.appendChild(renderCodeBlock(lang, codeLines.join('\n')));
      continue;
    }

    // 空行跳过
    if (!line.trim()) {
      i++;
      continue;
    }

    // 2. 分隔线（置于列表之前，避免 * * * 误判为列表）
    if (RE_HR.test(line)) {
      frag.appendChild(el('hr', 'md-hr'));
      i++;
      continue;
    }

    // 3. 标题 #..####
    const headMatch = RE_HEADING.exec(line);
    if (headMatch) {
      const h = el(`h${headMatch[1].length}`, 'md-h');
      appendInline(h, headMatch[2].trim());
      frag.appendChild(h);
      i++;
      continue;
    }

    // 4. 引用块
    if (RE_QUOTE.test(line)) {
      const quoteLines = [];
      while (i < lines.length) {
        const m = RE_QUOTE.exec(lines[i]);
        if (!m) break;
        quoteLines.push(m[1]);
        i++;
      }
      frag.appendChild(renderQuote(quoteLines));
      continue;
    }

    // 5. 表格
    if (isTableStart(lines, i)) {
      const headerLine = lines[i];
      const sepLine = lines[i + 1];
      i += 2;
      const bodyLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        lines[i].includes('|') &&
        !RE_FENCE.test(lines[i]) &&
        !RE_HR.test(lines[i])
      ) {
        bodyLines.push(lines[i]);
        i++;
      }
      frag.appendChild(renderTable(headerLine, sepLine, bodyLines));
      continue;
    }

    // 6. 无序 / 有序列表
    if (RE_UL.test(line) || RE_OL.test(line)) {
      const ordered = RE_OL.test(line);
      const re = ordered ? RE_OL : RE_UL;
      const list = el(ordered ? 'ol' : 'ul', 'md-list');
      while (i < lines.length) {
        const m = re.exec(lines[i]);
        if (!m) break;
        const li = document.createElement('li');
        appendInline(li, m[1]);
        list.appendChild(li);
        i++;
      }
      frag.appendChild(list);
      continue;
    }

    // 7. 普通段落（单换行保留 <br>）
    const paraLines = [];
    while (i < lines.length && lines[i].trim() && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    appendParagraph(frag, paraLines);
  }

  return frag;
}
