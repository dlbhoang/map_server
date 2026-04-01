/**
 * Image conversion functions
 */
import sharp from 'sharp'

// ── Convert PNG → RGB565 ──────────────────────────────────
export async function pngToRgb565(pngBuffer) {
  const { data, info } = await sharp(pngBuffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const out = Buffer.alloc(info.width * info.height * 2)
  for (let i = 0, j = 0; i < data.length; i += 4, j += 2) {
    const px = ((data[i] >> 3) << 11) | ((data[i + 1] >> 2) << 5) | (data[i + 2] >> 3)
    out[j] = (px >> 8) & 0xFF; out[j + 1] = px & 0xFF
  }
  return { buffer: out, width: info.width, height: info.height }
}

// ── Convert PNG → RGB332 ──────────────────────────────────
export async function pngToRgb332(pngBuffer) {
  const { data, info } = await sharp(pngBuffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const out = Buffer.alloc(info.width * info.height)
  for (let i = 0, j = 0; i < data.length; i += 4, j++)
    out[j] = ((data[i] >> 5) << 5) | ((data[i + 1] >> 5) << 2) | (data[i + 2] >> 6)
  return { buffer: out, width: info.width, height: info.height }
}

// ── RLE encode RGB565 ─────────────────────────────────────
export function rleEncodeRgb565(buf) {
  const out = []
  let i = 0
  while (i < buf.length) {
    const px = (buf[i] << 8) | buf[i + 1]
    let count = 1
    while (i + count * 2 < buf.length && count < 255 &&
      ((buf[i + count * 2] << 8) | buf[i + count * 2 + 1]) === px) count++
    out.push(count, (px >> 8) & 0xFF, px & 0xFF)
    i += count * 2
  }
  return Buffer.from(out)
}

// ── ESP32 header (22 bytes) ───────────────────────────────
export function buildEsp32Header({ width, height, colorBit, tlLat, tlLon, brLat, brLon }) {
  const buf = Buffer.alloc(22)
  buf.writeUInt16LE(width, 0); buf.writeUInt16LE(height, 2)
  buf.writeUInt8(colorBit, 4); buf.writeUInt8(0, 5)
  buf.writeFloatLE(tlLat, 6); buf.writeFloatLE(tlLon, 10)
  buf.writeFloatLE(brLat, 14); buf.writeFloatLE(brLon, 18)
  return buf
}
