/**
 * 零依赖 POST + SSE 流式客户端。
 */

function dispatchFrame(frame, onEvent) {
  let eventName = 'message';
  const dataLines = [];

  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') {
      eventName = value || 'message';
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) return;
  const raw = dataLines.join('\n');
  let payload = raw;
  try {
    payload = JSON.parse(raw);
  } catch {
    // 非 JSON 数据保留原始字符串
  }
  onEvent?.(eventName, payload);
}

function flushFrames(buffer, onEvent) {
  let idx;
  while ((idx = buffer.indexOf('\n\n')) !== -1) {
    const frame = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 2);
    if (frame) dispatchFrame(frame, onEvent);
  }
  return buffer;
}

/**
 * 发起 POST 请求并逐帧解析 SSE 响应流。
 * @param {string} url
 * @param {unknown} body
 * @param {{ onEvent?: (event: string, payload: unknown) => void, signal?: AbortSignal }} [options]
 */
export async function streamPost(url, body, { onEvent, signal } = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal,
  });

  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const text = await res.text();
      if (text) {
        try {
          const parsed = JSON.parse(text);
          message = parsed?.error ? String(parsed.error) : text;
        } catch {
          message = text;
        }
      }
    } catch {
      // 忽略错误体读取异常，保留状态码提示
    }
    throw new Error(message);
  }

  if (!res.body) return;

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // 仅归一化完整 \r\n 及非末尾 \r，避免跨块截断 \r|\n 误拆帧
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r(?=[^\n])/g, '\n');
      buffer = flushFrames(buffer, onEvent);
    }

    const tail = decoder.decode();
    if (tail) buffer += tail;
    buffer = buffer.replace(/\r\n?/g, '\n');
    buffer = flushFrames(buffer, onEvent);
    if (buffer.trim()) {
      dispatchFrame(buffer, onEvent);
    }
  } finally {
    reader.releaseLock();
  }
}
