// rag-corpus.mjs —— 外部语料库发现、配置加载与结构化切块（零第三方依赖）
// 支持多集合 corpus.config.json 配置、安全遍历过滤、纯文本/Markdown/概念卡切块。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const COLLECTION_RE = /^[a-zA-Z0-9_-]{1,32}$/;
export const DEFAULT_MAX_CHUNK_CHARS = 420;
export const DEFAULT_OVERLAP_CHARS = 60;
export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const HARD_EXCLUDE_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '_ppt-pipeline',
  '_logs',
  '.tmp',
]);

const SOURCE_ID_RE = /^[a-zA-Z0-9_.-]+$/;
const VALID_PARSERS = new Set(['auto', 'markdown', 'text', 'concept-cards']);
const SENTENCE_MATCH_RE = /[^。！？；.!?\n]+(?:[。！？；.!?\n]+[”’"」』）)\]]*)?/g;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_RE = /^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;

/** 将路径分隔符统一为 POSIX `/`、折叠重复斜杠并去除首尾 `/`（仅用于相对路径规范化）。 */
export function normalizePosixPath(p) {
  return String(p ?? '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

/** 按优先级解析 corpus.config.json 路径；显式传 null/false 时禁用并返回 null。 */
export function resolveCorpusConfigPath(options = {}) {
  const { corpusConfigPath, baseDir } = options ?? {};
  if (corpusConfigPath === null || corpusConfigPath === false) {
    return null;
  }
  if (typeof corpusConfigPath === 'string' && corpusConfigPath.trim()) {
    return path.resolve(corpusConfigPath.trim());
  }
  if (typeof process.env.ELYS_CORPUS_CONFIG === 'string' && process.env.ELYS_CORPUS_CONFIG.trim()) {
    return path.resolve(process.env.ELYS_CORPUS_CONFIG.trim());
  }
  if (typeof baseDir === 'string' && baseDir.trim()) {
    const candidate = path.join(path.resolve(baseDir.trim()), 'corpus.config.json');
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function toPositiveNumber(val, fallback, fieldName) {
  if (val === undefined) return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`${fieldName} 必须为正数，收到: ${String(val)}`);
  }
  return num;
}

function toNonNegativeNumber(val, fallback, fieldName) {
  if (val === undefined) return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`${fieldName} 必须为非负数，收到: ${String(val)}`);
  }
  return num;
}

function normalizeStringList(val, fieldName) {
  if (val === undefined) return [];
  if (!Array.isArray(val)) {
    throw new Error(`${fieldName} 必须为字符串数组`);
  }
  const out = [];
  for (const item of val) {
    if (typeof item !== 'string') {
      throw new Error(`${fieldName} 元素必须为字符串`);
    }
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function normalizeExtensions(val, fieldName) {
  if (val === undefined) return ['.md', '.txt'];
  const list = normalizeStringList(val, fieldName);
  const seen = new Set();
  const out = [];
  for (const ext of list) {
    const lower = ext.toLowerCase();
    const dotExt = lower.startsWith('.') ? lower : `.${lower}`;
    if (!seen.has(dotExt)) {
      seen.add(dotExt);
      out.push(dotExt);
    }
  }
  return out;
}

function compilePatterns(patterns, contextLabel) {
  const compiled = [];
  for (const pat of patterns) {
    try {
      compiled.push(new RegExp(pat));
    } catch (err) {
      throw new Error(`${contextLabel} 存在非法正则表达式 "${pat}": ${err.message}`);
    }
  }
  return compiled;
}

/** 读取并校验 corpus.config.json，返回规范化配置对象。 */
export function loadCorpusConfig(configPath) {
  if (!configPath) {
    return { configPath: null, collections: [] };
  }
  const resolvedPath = path.resolve(String(configPath));
  const rawText = fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, '');
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`解析语料配置文件失败 (${resolvedPath}): ${err.message}`);
  }
  if (!isPlainObject(raw)) {
    throw new Error(`语料配置根节点必须为 JSON 对象: ${resolvedPath}`);
  }

  const configDir = path.dirname(resolvedPath);
  const rawDefaults = raw.defaults === undefined ? {} : raw.defaults;
  if (!isPlainObject(rawDefaults)) {
    throw new Error('语料配置 defaults 必须为对象');
  }

  const defaultMaxChunkChars = toPositiveNumber(
    rawDefaults.maxChunkChars,
    DEFAULT_MAX_CHUNK_CHARS,
    'defaults.maxChunkChars',
  );
  const defaultOverlapChars = toNonNegativeNumber(
    rawDefaults.overlapChars,
    DEFAULT_OVERLAP_CHARS,
    'defaults.overlapChars',
  );
  const defaultMaxFileBytes = toPositiveNumber(
    rawDefaults.maxFileBytes,
    DEFAULT_MAX_FILE_BYTES,
    'defaults.maxFileBytes',
  );
  const defaultExcludeDirs = normalizeStringList(
    rawDefaults.excludeDirs,
    'defaults.excludeDirs',
  );
  const defaultExcludePatternStrs = normalizeStringList(
    rawDefaults.excludePatterns,
    'defaults.excludePatterns',
  );
  compilePatterns(defaultExcludePatternStrs, 'defaults.excludePatterns');

  const rawCollections = raw.collections === undefined ? [] : raw.collections;
  if (!Array.isArray(rawCollections)) {
    throw new Error('语料配置 collections 必须为数组');
  }

  const seenNames = new Set();
  const collections = rawCollections.map((col, colIdx) => {
    if (!isPlainObject(col)) {
      throw new Error(`collections[${colIdx}] 必须为对象`);
    }
    if (typeof col.name !== 'string' || !COLLECTION_RE.test(col.name)) {
      throw new Error(
        `collections[${colIdx}].name 非法 (${String(col.name)})，须匹配 ${COLLECTION_RE}`,
      );
    }
    if (seenNames.has(col.name)) {
      throw new Error(`知识库集合名重复: ${col.name}`);
    }
    seenNames.add(col.name);

    const label =
      typeof col.label === 'string' && col.label.trim() ? col.label.trim() : col.name;
    const embed = col.embed === undefined ? true : Boolean(col.embed);
    const maxChunkChars = toPositiveNumber(
      col.maxChunkChars,
      defaultMaxChunkChars,
      `collections[${col.name}].maxChunkChars`,
    );
    const overlapChars = toNonNegativeNumber(
      col.overlapChars,
      defaultOverlapChars,
      `collections[${col.name}].overlapChars`,
    );
    const maxFileBytes = toPositiveNumber(
      col.maxFileBytes,
      defaultMaxFileBytes,
      `collections[${col.name}].maxFileBytes`,
    );

    const rawSources = col.sources === undefined ? [] : col.sources;
    if (!Array.isArray(rawSources)) {
      throw new Error(`collections[${col.name}].sources 必须为数组`);
    }

    const sources = rawSources.map((src, srcIdx) => {
      if (!isPlainObject(src)) {
        throw new Error(`collections[${col.name}].sources[${srcIdx}] 必须为对象`);
      }

      let id = '';
      if (src.id !== undefined && src.id !== null) {
        if (typeof src.id !== 'string') {
          throw new Error(`collections[${col.name}].sources[${srcIdx}].id 必须为字符串`);
        }
        const trimmedId = src.id.trim();
        if (trimmedId) {
          if (!SOURCE_ID_RE.test(trimmedId)) {
            throw new Error(
              `collections[${col.name}].sources[${srcIdx}].id 仅允许 [a-zA-Z0-9_.-]，收到: ${trimmedId}`,
            );
          }
          id = trimmedId;
        }
      }

      if (typeof src.root !== 'string' || !src.root.trim()) {
        throw new Error(`collections[${col.name}].sources[${srcIdx}].root 为必填非空字符串`);
      }
      const rawRoot = src.root.trim();
      const root = path.isAbsolute(rawRoot)
        ? path.resolve(rawRoot)
        : path.resolve(configDir, rawRoot);

      const recursive = src.recursive === undefined ? true : Boolean(src.recursive);
      const parser = src.parser === undefined ? 'auto' : String(src.parser);
      if (!VALID_PARSERS.has(parser)) {
        throw new Error(
          `collections[${col.name}].sources[${srcIdx}].parser 非法: ${parser}`,
        );
      }

      const extensions = normalizeExtensions(
        src.extensions,
        `collections[${col.name}].sources[${srcIdx}].extensions`,
      );
      const includeFiles = normalizeStringList(
        src.includeFiles,
        `collections[${col.name}].sources[${srcIdx}].includeFiles`,
      ).map(normalizePosixPath);

      const srcExcludeDirs = normalizeStringList(
        src.excludeDirs,
        `collections[${col.name}].sources[${srcIdx}].excludeDirs`,
      );
      const excludeDirs = Array.from(
        new Set([...HARD_EXCLUDE_DIRS, ...defaultExcludeDirs, ...srcExcludeDirs]),
      );

      const srcPatternStrs = normalizeStringList(
        src.excludePatterns,
        `collections[${col.name}].sources[${srcIdx}].excludePatterns`,
      );
      const excludePatterns = compilePatterns(
        [...defaultExcludePatternStrs, ...srcPatternStrs],
        `collections[${col.name}].sources[${srcIdx}].excludePatterns`,
      );

      return {
        id,
        root,
        recursive,
        parser,
        extensions,
        includeFiles,
        excludeDirs,
        excludePatterns,
      };
    });

    return {
      name: col.name,
      label,
      embed,
      maxChunkChars,
      overlapChars,
      maxFileBytes,
      sources,
    };
  });

  return {
    configPath: resolvedPath,
    collections,
  };
}

function resolveAutoParser(ext, configuredParser) {
  if (configuredParser && configuredParser !== 'auto') {
    return configuredParser;
  }
  if (ext === '.md') return 'markdown';
  if (ext === '.json') return 'concept-cards';
  return 'text';
}

function matchesAnyPattern(patterns, relPosix, fileName) {
  for (const re of patterns) {
    if (re.test(relPosix) || re.test(fileName)) return true;
  }
  return false;
}

/** 扫描已配置集合中的所有语料文件，返回稳定排序后的文件清单与告警。 */
export function discoverCorpusFiles(config, { onlyCollection = null } = {}) {
  const collections = Array.isArray(config?.collections) ? config.collections : [];
  if (onlyCollection !== null && onlyCollection !== undefined && onlyCollection !== '') {
    const target = collections.find((c) => c.name === onlyCollection);
    if (!target) {
      throw new Error(`未知知识库集合: ${onlyCollection}`);
    }
  }

  const targetCollections =
    onlyCollection !== null && onlyCollection !== undefined && onlyCollection !== ''
      ? collections.filter((c) => c.name === onlyCollection)
      : collections;

  const hardExcludeLower = new Set(
    Array.from(HARD_EXCLUDE_DIRS, (d) => d.toLowerCase()),
  );

  const files = [];
  const warnings = [];
  const seenSourceKeys = new Set();

  for (const col of targetCollections) {
    const maxChunkChars = col.maxChunkChars || DEFAULT_MAX_CHUNK_CHARS;
    const overlapChars = col.overlapChars ?? DEFAULT_OVERLAP_CHARS;
    const maxFileBytes = col.maxFileBytes || DEFAULT_MAX_FILE_BYTES;
    const sources = Array.isArray(col.sources) ? col.sources : [];

    for (const source of sources) {
      let rootStat;
      try {
        rootStat = fs.statSync(source.root);
      } catch {
        warnings.push(`语料根目录不存在或不可访问，已跳过: ${source.root}`);
        continue;
      }

      const excludeDirLower = new Set(hardExcludeLower);
      for (const dirName of source.excludeDirs || []) {
        excludeDirLower.add(String(dirName).toLowerCase());
      }
      const excludePatterns = Array.isArray(source.excludePatterns)
        ? source.excludePatterns
        : [];
      const extSet = new Set(
        (source.extensions || ['.md', '.txt']).map((e) => {
          const lower = String(e).toLowerCase();
          return lower.startsWith('.') ? lower : `.${lower}`;
        }),
      );
      const includeList = Array.isArray(source.includeFiles)
        ? source.includeFiles.map(normalizePosixPath).filter(Boolean)
        : [];
      const includeSet = includeList.length > 0 ? new Set(includeList) : null;

      const considerFile = (absPath, relPosix, fileName, stat) => {
        if (matchesAnyPattern(excludePatterns, relPosix, fileName)) return;

        const ext = path.extname(fileName).toLowerCase();
        if (extSet.size > 0 && !extSet.has(ext)) return;

        if (includeSet && !includeSet.has(fileName) && !includeSet.has(relPosix)) {
          return;
        }

        if (stat.size === 0) return;
        if (stat.size > maxFileBytes) {
          warnings.push(
            `文件超出大小上限 (${stat.size} > ${maxFileBytes} 字节)，已跳过: ${absPath}`,
          );
          return;
        }

        const sourceKey = source.id
          ? `${col.name}/${source.id}/${relPosix}`
          : `${col.name}/${relPosix}`;
        if (seenSourceKeys.has(sourceKey)) {
          warnings.push(`重复 sourceKey 已跳过 (保留先声明者): ${sourceKey} (${absPath})`);
          return;
        }
        seenSourceKeys.add(sourceKey);

        const displayPath = source.id ? `${source.id}/${relPosix}` : relPosix;
        files.push({
          sourceKey,
          collection: col.name,
          collectionLabel: col.label || col.name,
          absPath,
          relPath: relPosix,
          displayPath,
          parser: resolveAutoParser(ext, source.parser),
          embedEnabled: col.embed !== false,
          maxChunkChars,
          overlapChars,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      };

      if (rootStat.isFile()) {
        const fileName = path.basename(source.root);
        const relPosix = normalizePosixPath(fileName);
        considerFile(source.root, relPosix, fileName, rootStat);
        continue;
      }

      if (!rootStat.isDirectory()) {
        warnings.push(`语料根路径既非文件也非目录，已跳过: ${source.root}`);
        continue;
      }

      const walkDir = (dirPath) => {
        let entries;
        try {
          entries = fs.readdirSync(dirPath, { withFileTypes: true });
        } catch (err) {
          warnings.push(`读取目录失败，已跳过: ${dirPath} (${err.message})`);
          return;
        }

        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;

          const entryAbs = path.join(dirPath, entry.name);
          const relPosix = normalizePosixPath(path.relative(source.root, entryAbs));

          if (entry.isDirectory()) {
            if (excludeDirLower.has(entry.name.toLowerCase())) continue;
            if (matchesAnyPattern(excludePatterns, relPosix, entry.name)) continue;
            if (source.recursive !== false) {
              walkDir(entryAbs);
            }
            continue;
          }

          if (!entry.isFile()) continue;

          let fileStat;
          try {
            fileStat = fs.statSync(entryAbs);
          } catch {
            continue;
          }
          considerFile(entryAbs, relPosix, entry.name, fileStat);
        }
      };

      walkDir(source.root);
    }
  }

  files.sort((a, b) => (a.sourceKey < b.sourceKey ? -1 : a.sourceKey > b.sourceKey ? 1 : 0));
  return { files, warnings };
}

function cleanText(raw) {
  return String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function hardSplitWithOverlap(str, bodyBudget, overlapChars) {
  const effectiveOverlap = Math.min(
    Math.max(0, overlapChars),
    Math.floor(bodyBudget / 2),
  );
  const out = [];
  let start = 0;
  while (start < str.length) {
    const end = Math.min(str.length, start + bodyBudget);
    const slice = str.slice(start, end).trim();
    if (slice) out.push(slice);
    if (end >= str.length) break;
    const nextStart = end - effectiveOverlap;
    start = nextStart > start ? nextStart : end;
  }
  return out;
}

function splitSentences(para) {
  const matches = para.match(SENTENCE_MATCH_RE);
  if (!matches || matches.length === 0) return [para];
  return matches.filter((s) => s.trim().length > 0);
}

function splitLongParagraph(para, bodyBudget, overlapChars) {
  const sentences = splitSentences(para);
  const out = [];
  let current = '';
  let currentPieces = [];

  const flushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) out.push(trimmed);
  };

  for (const piece of sentences) {
    if (piece.trim().length > bodyBudget) {
      if (current) {
        flushCurrent();
        current = '';
        currentPieces = [];
      }
      const hardChunks = hardSplitWithOverlap(piece.trim(), bodyBudget, overlapChars);
      for (const hc of hardChunks) out.push(hc);
      continue;
    }

    if (!current) {
      current = piece.trimStart();
      currentPieces = [current];
      continue;
    }

    const candidate = current + piece;
    if (candidate.length <= bodyBudget) {
      current = candidate;
      currentPieces.push(piece);
    } else {
      flushCurrent();
      // 保留不超过 overlapChars 的尾部句作为滑动重叠，且确保游标推进
      let overlap = '';
      if (overlapChars > 0 && currentPieces.length > 1) {
        const tailPieces = [];
        let accLen = 0;
        for (let i = currentPieces.length - 1; i >= 1; i -= 1) {
          const cand = currentPieces[i];
          if (accLen + cand.length <= overlapChars) {
            tailPieces.unshift(cand);
            accLen += cand.length;
          } else {
            break;
          }
        }
        overlap = tailPieces.join('').trimStart();
      }

      const nextBase = overlap ? overlap + piece : piece.trimStart();
      if (nextBase.length <= bodyBudget) {
        current = nextBase;
        currentPieces = overlap ? [overlap, piece] : [piece.trimStart()];
      } else {
        current = piece.trimStart();
        currentPieces = [current];
      }
    }
  }

  if (current) flushCurrent();
  return out;
}

function packTextToBudget(cleanedText, bodyBudget, overlapChars) {
  if (!cleanedText) return [];
  const paragraphs = cleanedText
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const bodies = [];
  let current = '';

  const flush = () => {
    if (current) {
      bodies.push(current);
      current = '';
    }
  };

  for (const para of paragraphs) {
    if (para.length > bodyBudget) {
      flush();
      const splitParts = splitLongParagraph(para, bodyBudget, overlapChars);
      for (const part of splitParts) {
        bodies.push(part);
      }
      continue;
    }

    if (!current) {
      current = para;
    } else if (current.length + 2 + para.length <= bodyBudget) {
      current = `${current}\n\n${para}`;
    } else {
      flush();
      current = para;
    }
  }
  flush();

  return bodies;
}

function resolveChunkParams(opts) {
  const maxChunkChars =
    Number.isFinite(opts?.maxChunkChars) && opts.maxChunkChars > 0
      ? opts.maxChunkChars
      : DEFAULT_MAX_CHUNK_CHARS;
  const overlapChars =
    Number.isFinite(opts?.overlapChars) && opts.overlapChars >= 0
      ? opts.overlapChars
      : DEFAULT_OVERLAP_CHARS;
  return { maxChunkChars, overlapChars };
}

/** 纯文本段落与句界切块，适配 bge-small-zh-v1.5 窗口并带重叠保护。 */
export function chunkPlainText(text, meta = {}, opts = {}) {
  const cleaned = cleanText(text);
  if (!cleaned) return [];

  const collection = meta?.collection || 'corpus';
  const labelPath = meta?.displayPath || meta?.relPath || '';
  const header = `[${collection} | ${labelPath}]`;
  const { maxChunkChars, overlapChars } = resolveChunkParams(opts);
  const bodyBudget = Math.max(120, maxChunkChars - header.length - 1);

  const bodies = packTextToBudget(cleaned, bodyBudget, overlapChars);
  return bodies.map((body, idx) => ({
    itemSeq: idx,
    heading: '',
    tags: collection,
    text: `${header}\n${body}`,
    ftsSource: `${labelPath} ${body}`.trim(),
  }));
}

function truncateBreadcrumbTail(heading, maxLen) {
  if (heading.length <= maxLen) return heading;
  if (maxLen <= 1) return heading.slice(-Math.max(1, maxLen));

  const parts = heading.split(' > ');
  if (parts.length > 1) {
    const kept = [];
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const candidate = ['…', ...kept, parts[i]].join(' > ');
      const trial =
        kept.length === 0 ? `… > ${parts[i]}` : `… > ${[parts[i], ...kept].join(' > ')}`;
      if (trial.length <= maxLen) {
        kept.unshift(parts[i]);
      } else {
        break;
      }
      void candidate;
    }
    if (kept.length > 0) {
      return `… > ${kept.join(' > ')}`;
    }
  }
  return `…${heading.slice(-(maxLen - 1))}`;
}

function formatScopedHeader(collection, scopeLabel, heading, maxChunkChars) {
  if (!heading) {
    return `[${collection} | ${scopeLabel}]`;
  }
  const full = `[${collection} | ${scopeLabel} | ${heading}]`;
  const maxHeaderLen = Math.max(60, maxChunkChars - 120 - 1);
  if (full.length <= maxHeaderLen) return full;

  const prefix = `[${collection} | ${scopeLabel} | `;
  const avail = maxHeaderLen - prefix.length - 1;
  if (avail >= 12) {
    const truncated = truncateBreadcrumbTail(heading, avail);
    return `${prefix}${truncated}]`;
  }
  return full;
}

/** Markdown 切块：识别多级 ATX 标题面包屑并跳过围栏代码块内部的 `#` 注释行。 */
export function chunkMarkdown(text, meta = {}, opts = {}) {
  const normalized = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];

  const collection = meta?.collection || 'corpus';
  const labelPath = meta?.displayPath || meta?.relPath || '';
  const { maxChunkChars, overlapChars } = resolveChunkParams(opts);

  const lines = normalized.split('\n');
  const sections = [];
  const stack = [];
  let currentHeading = '';
  let buf = [];

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  const flushSection = () => {
    const body = cleanText(buf.join('\n'));
    if (body) {
      sections.push({ heading: currentHeading, body });
    }
    buf = [];
  };

  for (const line of lines) {
    if (inFence) {
      const closeMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen
      ) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      buf.push(line);
      continue;
    }

    const openMatch = line.match(FENCE_OPEN_RE);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2] || '';
      if (!(marker[0] === '`' && info.includes('`'))) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        buf.push(line);
        continue;
      }
    }

    const headingMatch = line.match(ATX_HEADING_RE);
    if (headingMatch) {
      flushSection();
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      while (stack.length > 0 && stack[stack.length - 1].level >= level) {
        stack.pop();
      }
      stack.push({ level, title });
      currentHeading = stack.map((h) => h.title).join(' > ');
      continue;
    }

    buf.push(line);
  }
  flushSection();

  const chunks = [];
  for (const sec of sections) {
    const header = formatScopedHeader(collection, labelPath, sec.heading, maxChunkChars);
    const bodyBudget = Math.max(120, maxChunkChars - header.length - 1);
    const bodies = packTextToBudget(sec.body, bodyBudget, overlapChars);
    const tags = sec.heading ? `${collection},${sec.heading.slice(0, 100)}` : collection;

    for (const body of bodies) {
      chunks.push({
        itemSeq: chunks.length,
        heading: sec.heading,
        tags,
        text: `${header}\n${body}`,
        ftsSource: sec.heading
          ? `${labelPath} ${sec.heading} ${body}`.trim()
          : `${labelPath} ${body}`.trim(),
      });
    }
  }
  return chunks;
}

function safeText(val, seen = new Set()) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (Array.isArray(val)) {
    return val.map((item) => safeText(item, seen)).filter(Boolean).join('；');
  }
  if (typeof val === 'object') {
    if (seen.has(val)) return '';
    seen.add(val);
    try {
      const parts = [];
      for (const [k, v] of Object.entries(val)) {
        const sv = safeText(v, seen);
        if (sv) parts.push(`${k}: ${sv}`);
      }
      if (parts.length > 0) return parts.join('；');
      return JSON.stringify(val);
    } catch {
      return '';
    } finally {
      seen.delete(val);
    }
  }
  return '';
}

function emitCardChunks(chunks, { collection, labelPath, bookTitle, heading, bodyText, maxChunkChars, overlapChars }) {
  const cleaned = cleanText(bodyText);
  if (!cleaned) return;
  const shortBook =
    bookTitle.length > 64
      ? bookTitle.endsWith('》')
        ? `${bookTitle.slice(0, 62)}…》`
        : `${bookTitle.slice(0, 63)}…`
      : bookTitle;
  const header = formatScopedHeader(collection, shortBook, heading, maxChunkChars);
  const bodyBudget = Math.max(120, maxChunkChars - header.length - 1);
  const bodies = packTextToBudget(cleaned, bodyBudget, overlapChars);
  const tags = heading ? `${collection},${heading.slice(0, 100)}` : collection;

  for (const body of bodies) {
    chunks.push({
      itemSeq: chunks.length,
      heading,
      tags,
      text: `${header}\n${body}`,
      ftsSource: `${labelPath} ${bookTitle} ${heading} ${body}`.trim(),
    });
  }
}

/** 结构化解析 `.concept-tree/cards/*.json`；若非合法 JSON 对象则回退到 `chunkPlainText`。 */
export function chunkConceptCards(jsonText, meta = {}, opts = {}) {
  const raw = String(jsonText ?? '').replace(/^\uFEFF/, '');
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    return chunkPlainText(jsonText, meta, opts);
  }
  if (!isPlainObject(j)) {
    return chunkPlainText(jsonText, meta, opts);
  }

  const collection = meta?.collection || 'corpus';
  const labelPath = meta?.displayPath || meta?.relPath || '';
  const { maxChunkChars, overlapChars } = resolveChunkParams(opts);

  const rawTitle = safeText(j.title);
  const bookTitle = rawTitle ? `《${rawTitle}》` : labelPath;
  const author = safeText(j.author);
  const translator = safeText(j.translator);
  const oneLine = safeText(j.one_line);

  const chunks = [];
  const ctx = {
    collection,
    labelPath,
    bookTitle,
    maxChunkChars,
    overlapChars,
  };

  // 1. 总览
  const overviewLines = [];
  if (rawTitle) overviewLines.push(`书名：${bookTitle}`);
  if (author) overviewLines.push(`作者：${author}`);
  if (translator && !translator.toLowerCase().startsWith('unknown')) {
    overviewLines.push(`译者：${translator}`);
  }
  if (oneLine) overviewLines.push(`一句话概括：${oneLine}`);
  if (overviewLines.length > 0) {
    emitCardChunks(chunks, {
      ...ctx,
      heading: '总览',
      bodyText: overviewLines.join('\n'),
    });
  }

  // 2. 逻辑轴
  if (isPlainObject(j.logic_axis)) {
    for (const [k, v] of Object.entries(j.logic_axis)) {
      const valText = safeText(v);
      if (!valText) continue;
      emitCardChunks(chunks, {
        ...ctx,
        heading: `逻辑轴:${safeText(k)}`,
        bodyText: valText,
      });
    }
  }

  // 3. 核心论断
  if (Array.isArray(j.core_theses)) {
    j.core_theses.forEach((thesis, idx) => {
      const text = safeText(thesis);
      if (!text) return;
      emitCardChunks(chunks, {
        ...ctx,
        heading: `核心论断 #${idx + 1}`,
        bodyText: text,
      });
    });
  }

  // 4. 核心概念
  if (Array.isArray(j.concepts)) {
    j.concepts.forEach((concept, idx) => {
      if (!concept) return;
      if (!isPlainObject(concept)) {
        const text = safeText(concept);
        if (text) {
          emitCardChunks(chunks, {
            ...ctx,
            heading: `概念 #${idx + 1}`,
            bodyText: text,
          });
        }
        return;
      }

      const zh = safeText(concept.zh);
      const orig = safeText(concept.orig);
      const def = safeText(concept.definition);
      const role = safeText(concept.role);
      const anchor = safeText(concept.anchor);

      const conceptName = zh || orig || `#${idx + 1}`;
      const heading =
        zh && orig ? `概念:${zh} (${orig})` : `概念:${conceptName}`;
      const lines = [];
      if (def) lines.push(`定义：${def}`);
      if (role) lines.push(`作用：${role}`);
      if (anchor) lines.push(`锚点：${anchor}`);
      if (lines.length === 0) {
        const fallback = safeText(concept);
        if (fallback) lines.push(fallback);
      }

      emitCardChunks(chunks, {
        ...ctx,
        heading,
        bodyText: lines.join('\n'),
      });
    });
  }

  // 5. 对立轴
  if (Array.isArray(j.dichotomies)) {
    j.dichotomies.forEach((item, idx) => {
      if (!item) return;
      if (!isPlainObject(item)) {
        const text = safeText(item);
        if (text) {
          emitCardChunks(chunks, {
            ...ctx,
            heading: `对立轴 #${idx + 1}`,
            bodyText: text,
          });
        }
        return;
      }

      const pair = safeText(item.pair);
      const position = safeText(item.position);
      const evidence = safeText(item.evidence);
      const heading = pair ? `对立轴:${pair}` : `对立轴 #${idx + 1}`;
      const lines = [];
      if (position) lines.push(position);
      if (evidence) lines.push(`依据：${evidence}`);
      if (lines.length === 0) {
        const fallback = safeText(item);
        if (fallback) lines.push(fallback);
      }

      emitCardChunks(chunks, {
        ...ctx,
        heading,
        bodyText: lines.join('\n'),
      });
    });
  }

  // 6. 跨书关联
  if (Array.isArray(j.cross_refs)) {
    j.cross_refs.forEach((item, idx) => {
      if (!item) return;
      if (!isPlainObject(item)) {
        const text = safeText(item);
        if (text) {
          emitCardChunks(chunks, {
            ...ctx,
            heading: `跨书关联 #${idx + 1}`,
            bodyText: text,
          });
        }
        return;
      }

      const here = safeText(item.concept_here);
      const elsewhere = safeText(item.likely_elsewhere);
      const why = safeText(item.why);
      const evidence = safeText(item.evidence);
      const heading = here ? `跨书关联:${here}` : `跨书关联 #${idx + 1}`;
      const lines = [];
      if (elsewhere) lines.push(`关联出处：${elsewhere}`);
      if (why) lines.push(`关联理由：${why}`);
      if (evidence) lines.push(`依据：${evidence}`);
      if (lines.length === 0) {
        const fallback = safeText(item);
        if (fallback) lines.push(fallback);
      }

      emitCardChunks(chunks, {
        ...ctx,
        heading,
        bodyText: lines.join('\n'),
      });
    });
  }

  // 7. 精选原句（短句打包到 bodyBudget 内，超长句按句界切分）
  if (Array.isArray(j.quotable)) {
    const quotes = j.quotable.map((q) => safeText(q)).filter(Boolean);
    if (quotes.length > 0) {
      const heading = '精选原句';
      const shortBook =
        bookTitle.length > 64
          ? bookTitle.endsWith('》')
            ? `${bookTitle.slice(0, 62)}…》`
            : `${bookTitle.slice(0, 63)}…`
          : bookTitle;
      const header = formatScopedHeader(collection, shortBook, heading, maxChunkChars);
      const bodyBudget = Math.max(120, maxChunkChars - header.length - 1);
      const tags = `${collection},${heading}`;

      let packed = '';
      const flushPacked = () => {
        if (!packed) return;
        chunks.push({
          itemSeq: chunks.length,
          heading,
          tags,
          text: `${header}\n${packed}`,
          ftsSource: `${labelPath} ${bookTitle} ${heading} ${packed}`.trim(),
        });
        packed = '';
      };

      for (const quote of quotes) {
        if (quote.length > bodyBudget) {
          flushPacked();
          const parts = packTextToBudget(quote, bodyBudget, overlapChars);
          for (const part of parts) {
            chunks.push({
              itemSeq: chunks.length,
              heading,
              tags,
              text: `${header}\n${part}`,
              ftsSource: `${labelPath} ${bookTitle} ${heading} ${part}`.trim(),
            });
          }
          continue;
        }
        if (!packed) {
          packed = quote;
        } else if (packed.length + 1 + quote.length <= bodyBudget) {
          packed = `${packed}\n${quote}`;
        } else {
          flushPacked();
          packed = quote;
        }
      }
      flushPacked();
    }
  }

  return chunks;
}

/** 读取语料文件、计算原文 SHA-1 并按 parser 分发切块。 */
export function parseAndChunkFile(fileEntry) {
  const raw = fs.readFileSync(fileEntry.absPath, 'utf8');
  const sha1 = crypto.createHash('sha1').update(raw, 'utf8').digest('hex');
  const meta = {
    collection: fileEntry.collection,
    sourceKey: fileEntry.sourceKey,
    relPath: fileEntry.relPath,
    displayPath: fileEntry.displayPath,
  };
  const opts = {
    maxChunkChars: fileEntry.maxChunkChars,
    overlapChars: fileEntry.overlapChars,
  };

  let chunks;
  if (fileEntry.parser === 'concept-cards') {
    chunks = chunkConceptCards(raw, meta, opts);
  } else if (fileEntry.parser === 'markdown') {
    chunks = chunkMarkdown(raw, meta, opts);
  } else {
    chunks = chunkPlainText(raw, meta, opts);
  }

  return { sha1, chunks };
}

export default {
  COLLECTION_RE,
  DEFAULT_MAX_CHUNK_CHARS,
  DEFAULT_OVERLAP_CHARS,
  DEFAULT_MAX_FILE_BYTES,
  HARD_EXCLUDE_DIRS,
  normalizePosixPath,
  resolveCorpusConfigPath,
  loadCorpusConfig,
  discoverCorpusFiles,
  chunkPlainText,
  chunkMarkdown,
  chunkConceptCards,
  parseAndChunkFile,
};
