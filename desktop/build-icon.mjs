import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ASSETS_DIR = path.join(__dirname, 'assets')
const SIZES = [16, 24, 32, 48, 64, 128, 256]

/* ---------- CRC32 & PNG 编码（零依赖） ---------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8  // bit depth
  ihdr[9] = 6  // RGBA
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace

  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0 // filter None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride)
  }

  const idat = zlib.deflateSync(raw, { level: 9 })
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/* ---------- Windows Vista+ PNG-in-ICO 打包 ---------- */

function encodeIco(entries) {
  const count = entries.length
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)     // reserved
  header.writeUInt16LE(1, 2)     // type = 1 (ICO)
  header.writeUInt16LE(count, 4) // image count

  let offset = 6 + count * 16
  const dir = Buffer.alloc(count * 16)
  for (let i = 0; i < count; i++) {
    const { size, png } = entries[i]
    const base = i * 16
    dir[base + 0] = size >= 256 ? 0 : size
    dir[base + 1] = size >= 256 ? 0 : size
    dir[base + 2] = 0
    dir[base + 3] = 0
    dir.writeUInt16LE(1, base + 4)          // planes
    dir.writeUInt16LE(32, base + 6)         // bpp
    dir.writeUInt32LE(png.length, base + 8) // bytes
    dir.writeUInt32LE(offset, base + 12)    // offset
    offset += png.length
  }

  return Buffer.concat([header, dir, ...entries.map((e) => e.png)])
}

/* ---------- Elysee ◈ 矢量光栅化 ---------- */

function mix(a, b, t) {
  return a + (b - a) * Math.max(0, Math.min(1, t))
}

function samplePixel(u, v, size) {
  // 圆角暗色底板（[-0.90, 0.90], 圆角 0.36）
  const R = 0.90
  const CR = 0.36
  const ax = Math.abs(u) - (R - CR)
  const ay = Math.abs(v) - (R - CR)
  const sdBox = Math.hypot(Math.max(ax, 0), Math.max(ay, 0)) + Math.min(Math.max(ax, ay), 0) - CR

  if (sdBox > 0) return [0, 0, 0, 0]

  // 细描边 #24304a（小尺寸保持至少 ~1px 清晰度）
  const border = Math.max(0.032, 2.0 / size)
  if (sdBox > -border) {
    return [0x24, 0x30, 0x4a, 255]
  }

  // 深空底色 #0f1420 + 极轻微中心氛围光
  const radial = Math.max(0, 1 - Math.hypot(u, v) / 1.1)
  let r = mix(0x0f, 0x16, radial * 0.65)
  let g = mix(0x14, 0x1f, radial * 0.65)
  let b = mix(0x20, 0x33, radial * 0.65)

  // 居中几何菱形徽章（◈）
  const d = Math.abs(u) + Math.abs(v)
  const outerMax = 0.64
  const outerMin = 0.39
  const coreMax = 0.22

  if (d <= outerMax && d >= outerMin) {
    // 钴蓝渐变 #7aa2f7 -> #5a84e8
    const t = (u + v + outerMax) / (2 * outerMax)
    const sheen = (u < 0 && v < 0) ? 0.08 : 0
    r = mix(0x7a, 0x5a, t) + 255 * sheen * 0.25
    g = mix(0xa2, 0x84, t) + 255 * sheen * 0.25
    b = mix(0xf7, 0xe8, t) + 255 * sheen * 0.15
  } else if (d <= coreMax) {
    // 内菱高光 #dce7ff（柔和渐隐至 #b9ceff）
    const t = (u + v + coreMax) / (2 * coreMax)
    r = mix(0xe6, 0xc4, t)
    g = mix(0xef, 0xd8, t)
    b = mix(0xff, 0xff, t)
  }

  return [Math.min(255, r), Math.min(255, g), Math.min(255, b), 255]
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4)
  const ss = size <= 32 ? 8 : 4
  const invTotal = 1 / (ss * ss)

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sr = 0, sg = 0, sb = 0, sa = 0
      for (let sy = 0; sy < ss; sy++) {
        const v = ((y + (sy + 0.5) / ss) / size) * 2 - 1
        for (let sx = 0; sx < ss; sx++) {
          const u = ((x + (sx + 0.5) / ss) / size) * 2 - 1
          const [pr, pg, pb, pa] = samplePixel(u, v, size)
          const alpha = pa / 255
          sr += pr * alpha
          sg += pg * alpha
          sb += pb * alpha
          sa += pa
        }
      }
      const a = sa * invTotal
      const idx = (y * size + x) * 4
      if (a > 0.5) {
        const norm = 255 / a
        rgba[idx + 0] = Math.round(Math.min(255, (sr * invTotal) * norm))
        rgba[idx + 1] = Math.round(Math.min(255, (sg * invTotal) * norm))
        rgba[idx + 2] = Math.round(Math.min(255, (sb * invTotal) * norm))
        rgba[idx + 3] = Math.round(Math.min(255, a))
      }
    }
  }
  return encodePng(size, size, rgba)
}

fs.mkdirSync(ASSETS_DIR, { recursive: true })

const entries = SIZES.map((size) => ({ size, png: renderIcon(size) }))
const png256 = entries.find((e) => e.size === 256).png
const ico = encodeIco(entries)

const pngPath = path.join(ASSETS_DIR, 'elysee.png')
const icoPath = path.join(ASSETS_DIR, 'elysee.ico')

fs.writeFileSync(pngPath, png256)
fs.writeFileSync(icoPath, ico)

console.log(`Generated ${pngPath} (${png256.length} bytes)`)
console.log(`Generated ${icoPath} (${ico.length} bytes, sizes: ${SIZES.join('/')})`)
