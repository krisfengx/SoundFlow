import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const dir = path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1')
const ffmpeg = process.env.FFMPEG || 'ffmpeg'

const argv = process.argv.slice(2)
const entries = argv.filter(arg => /^\d+:/.test(arg)).map(arg => {
  const [size, file] = arg.split(':')
  return { size: Number(size), file }
})
if (!entries.length) {
  console.error('usage: node make-ico.mjs 16:small16.png 32:small32.png ... -o icon.ico')
  process.exit(1)
}

function rawBgra(png, size) {
  const out = execFileSync(ffmpeg, ['-v', 'error', '-i', png, '-f', 'rawvideo', '-pix_fmt', 'bgra', '-'], {
    maxBuffer: 64 * 1024 * 1024,
  })
  if (out.length !== size * size * 4) throw new Error(`${png}: expected ${size * size * 4} bytes, got ${out.length}`)
  return out
}

function dibEntry(buf, size) {
  const xorSize = size * size * 4
  const maskRow = Math.ceil(size / 32) * 4
  const maskSize = maskRow * size
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(size, 4)
  header.writeInt32LE(size * 2, 8)
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  header.writeUInt32LE(0, 16)
  header.writeUInt32LE(xorSize, 20)

  const xor = Buffer.alloc(xorSize)
  for (let y = 0; y < size; y += 1) {
    const src = y * size * 4
    const dst = (size - 1 - y) * size * 4
    buf.copy(xor, dst, src, src + size * 4)
  }

  const mask = Buffer.alloc(maskSize)
  for (let y = 0; y < size; y += 1) {
    const srcRow = y * size * 4
    const dstRow = (size - 1 - y) * maskRow
    for (let x = 0; x < size; x += 1) {
      const alpha = buf[srcRow + x * 4 + 3]
      if (alpha === 0) mask[dstRow + (x >> 3)] |= 0x80 >> (x & 7)
    }
  }
  return Buffer.concat([header, xor, mask])
}

// tauri-codegen <= 2.6.x picks `entries()[0]` as the runtime window icon (see
// tauri issue #14596). Keep the LARGEST entry first so Windows downscales a
// high-resolution source for the taskbar instead of upscaling a 16px one.
// The shell itself scans all entries, so directory order is otherwise harmless.
const images = entries
  .sort((a, b) => b.size - a.size)
  .map(({ size, file }) => ({ size, data: dibEntry(rawBgra(file, size), size) }))

const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(images.length, 4)

let offset = 6 + images.length * 16
const directory = Buffer.alloc(images.length * 16)
images.forEach(({ size, data }, i) => {
  const p = i * 16
  directory.writeUInt8(size >= 256 ? 0 : size, p)
  directory.writeUInt8(size >= 256 ? 0 : size, p + 1)
  directory.writeUInt8(0, p + 2)
  directory.writeUInt8(0, p + 3)
  directory.writeUInt16LE(1, p + 4)
  directory.writeUInt16LE(32, p + 6)
  directory.writeUInt32LE(data.length, p + 8)
  directory.writeUInt32LE(offset, p + 12)
  offset += data.length
})

const outIdx = process.argv.indexOf('-o')
const outFile = outIdx > -1 ? process.argv[outIdx + 1] : path.join(dir, 'icon.ico')
fs.writeFileSync(outFile, Buffer.concat([header, directory, ...images.map(i => i.data)]))
console.log(`wrote ${outFile} (${images.map(i => i.size).join(', ')}) — ${fs.statSync(outFile).size} bytes`)
