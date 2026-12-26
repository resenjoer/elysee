// rag-embed.mjs —— 本地 Embedding HTTP 客户端（零依赖）
// 默认 Ollama POST /api/embed（未设 ELYS_EMBED_URL 时读取 OLLAMA_HOST）；
// 可切 OpenAI /v1/embeddings。交互请求默认硬超时 800ms；
// 离线 backfill 可显式传入更长 timeoutMs。任何失败都返回 null，由上层降级到 FTS5。

const DEFAULT_URL = 'http://127.0.0.1:11434/api/embed';
const DEFAULT_MODEL = 'quentinz/bge-small-zh-v1.5';
const EMBED_TIMEOUT_MS = 800;

const OFF_VALUES = new Set(['off', '0', 'false', 'disabled', 'none']);

function defaultEmbedUrl() {
  const raw = process.env.OLLAMA_HOST;
  if (!raw) return DEFAULT_URL;
  try {
    const trimmed = String(raw).trim();
    if (!trimmed) return DEFAULT_URL;
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? trimmed
      : `http://${trimmed}`;
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return DEFAULT_URL;
    let hostname = parsed.hostname;
    if (hostname === '0.0.0.0' || hostname === '::' || hostname === '[::]') {
      hostname = '127.0.0.1';
    }
    const port = parsed.port || '11434';
    return `${parsed.protocol}//${hostname}:${port}/api/embed`;
  } catch {
    return DEFAULT_URL;
  }
}

export function getEmbedConfig() {
  const rawMode = String(process.env.ELYS_EMBED_MODE ?? 'auto').trim().toLowerCase();
  const url =
    String(process.env.ELYS_EMBED_URL ?? defaultEmbedUrl()).trim() || defaultEmbedUrl();
  const model = String(process.env.ELYS_EMBED_MODEL ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const off = OFF_VALUES.has(rawMode);
  let format;
  if (rawMode === 'openai') format = 'openai';
  else if (rawMode === 'ollama') format = 'ollama';
  else if (/\/v1\/embeddings(?:[/?#]|$)/i.test(url)) format = 'openai';
  else format = 'ollama';
  return { enabled: !off, mode: rawMode, format, url, model };
}

export function l2Normalize(vector) {
  if (!vector || typeof vector.length !== 'number' || vector.length === 0) return null;
  const values = new Float32Array(vector.length);
  let sumSquares = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const value = Number(vector[i]);
    if (!Number.isFinite(value)) return null;
    values[i] = value;
    sumSquares += value * value;
  }
  const norm = Math.sqrt(sumSquares);
  if (!Number.isFinite(norm) || norm === 0) return null;
  for (let i = 0; i < values.length; i += 1) values[i] /= norm;
  return values;
}

export function encodeVec(vec) {
  const values = vec instanceof Float32Array ? vec : Float32Array.from(vec || []);
  return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
}

export function decodeVec(blob) {
  if (!blob) return null;
  let bytes;
  try {
    bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  } catch {
    return null;
  }
  if (!bytes.byteLength || bytes.byteLength % 4 !== 0) return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

export function dotProduct(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return null;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return Number.isFinite(sum) ? sum : null;
}

function requestBody(texts, model) {
  return JSON.stringify({ model, input: texts });
}

function parseOllama(json, count) {
  if (Array.isArray(json?.embeddings)) {
    if (json.embeddings.length !== count) return null;
    return json.embeddings;
  }
  if (count === 1 && Array.isArray(json?.embedding)) return [json.embedding];
  return null;
}

function parseOpenAI(json, count) {
  if (!Array.isArray(json?.data)) return null;
  const data = json.data
    .slice()
    .sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0));
  if (data.length !== count) return null;
  return data.map((item) => item?.embedding);
}

export async function embedTexts(texts, options = {}) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  if (texts.some((text) => typeof text !== 'string' || text.length === 0)) return null;

  const config = getEmbedConfig();
  if (!config.enabled) return null;

  const requestedTimeout =
    options && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : EMBED_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestedTimeout);
  try {
    const response = await fetch(config.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: requestBody(texts, config.model),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const json = await response.json();
    const embeddings =
      config.format === 'openai'
        ? parseOpenAI(json, texts.length)
        : parseOllama(json, texts.length);
    if (!embeddings) return null;
    const normalized = [];
    for (const embedding of embeddings) {
      const vec = l2Normalize(embedding);
      if (!vec) return null;
      normalized.push(vec);
    }
    return normalized;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function embedText(text, options = {}) {
  const result = await embedTexts([text], options);
  return result ? result[0] : null;
}

export default {
  getEmbedConfig,
  embedText,
  embedTexts,
  l2Normalize,
  encodeVec,
  decodeVec,
  dotProduct,
};
