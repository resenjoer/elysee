import zlib from 'node:zlib'

/** 按魔数 28 b5 2f fd 切多帧，逐帧解压后拼接（Node 的 zstdDecompressSync 只解第一帧） */
export function decompressMultiFrame(buf) {
  const parts = []
  let start = -1
  for (let i = 0; i < buf.length - 3; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) {
      if (start >= 0) parts.push(buf.subarray(start, i))
      start = i
    }
  }
  if (start >= 0) parts.push(buf.subarray(start))
  const out = []
  for (const p of parts) {
    try { out.push(zlib.zstdDecompressSync(p).toString('utf8')) } catch { /* 跳过坏帧 */ }
  }
  return out.join('')
}
