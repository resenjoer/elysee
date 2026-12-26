// rag-tokenize.mjs —— FTS5 专用中英文切词（零依赖）
// 入库：中文 unigram + bigram；英文/数字：保留完整词元并小写。
// 查询：长度 >=2 的连续中文只出 bigram，仅单个汉字才出 unigram，避免高频单字灌满 Top 60。
// 句读与 FTS5 语法字符被当作分隔符丢弃，查询侧再统一加引号。

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;
const WORD_RE = /[\p{L}\p{N}]/u;

function isCjk(ch) {
  return CJK_RE.test(ch);
}

function tokenize(text, { query = false } = {}) {
  const tokens = [];
  let word = '';
  let cjk = '';

  const flushWord = () => {
    if (word) {
      tokens.push(word.toLowerCase());
      word = '';
    }
  };

  const flushCjk = () => {
    if (!cjk) return;
    if (query) {
      if (cjk.length === 1) {
        tokens.push(cjk);
      } else {
        for (let i = 0; i + 1 < cjk.length; i += 1) {
          tokens.push(cjk.slice(i, i + 2));
        }
      }
    } else {
      for (let i = 0; i < cjk.length; i += 1) {
        tokens.push(cjk[i]);
        if (i + 1 < cjk.length) tokens.push(cjk.slice(i, i + 2));
      }
    }
    cjk = '';
  };

  for (const ch of String(text ?? '')) {
    if (isCjk(ch)) {
      flushWord();
      cjk += ch;
      continue;
    }
    if (WORD_RE.test(ch)) {
      flushCjk();
      word += ch;
      continue;
    }
    flushWord();
    flushCjk();
  }
  flushWord();
  flushCjk();
  return tokens;
}

/** 入库用：保留顺序与重复（unigram + bigram）。 */
export function tokenizeTokens(text) {
  return tokenize(text, { query: false });
}

/** 查询用：连续中文只取 bigram；单字词保留 unigram。 */
export function tokenizeQueryTokens(text) {
  return tokenize(text, { query: true });
}

/** 入库用：以空格分隔的词元串。 */
export function tokenizeForFts(text) {
  return tokenizeTokens(text).join(' ');
}

/** 查询用：把词元包成 FTS5 安全短语，并以 OR 组合；无词元返回 null。 */
export function buildFtsQuery(text) {
  const unique = Array.from(new Set(tokenizeQueryTokens(text)));
  if (unique.length === 0) return null;
  return unique.map((token) => `"${token.replace(/"/g, '""')}"`).join(' OR ');
}

export default {
  tokenizeTokens,
  tokenizeQueryTokens,
  tokenizeForFts,
  buildFtsQuery,
};
