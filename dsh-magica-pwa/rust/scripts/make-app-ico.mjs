// Generate app.ico: the artwork is the same whale.svg used for the logo on the left of the title bar.
//
// Two key points (the previous version failed on exactly these two):
// 1. **Small sizes must use BMP (DIB) frames**. Windows only guarantees PNG encoding for 256×256,
//    a PNG frame smaller than 256 is interpreted as a bitmap and becomes pink/red garbage.
// 2. Rasterize the SVG with Chromium (Playwright is installed), more reliable than a hand-written SVG parser.
//
// Usage: node scripts/make-app-ico.mjs

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const svgPath = join(root, 'icons', 'whale.svg')
const target = join(root, 'icons', 'app.ico')
const work = join(root, '.tmp-search', 'ico2')

/** Small sizes use BMP; only 256 uses PNG (small and supported by all Windows). */
const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]
const PNG_FROM = 256

// Whale ink: the same gray as the title bar logo. Visible on both dark and light taskbars.
const INK = '#0f1115'

mkdirSync(work, { recursive: true })

const svg = readFileSync(svgPath, 'utf8')
const html = `<!doctype html><meta charset="utf-8">
<style>
  html,body{margin:0;padding:0;background:transparent}
  svg{display:block;width:100%;height:100%;color:${INK};fill:${INK}}
  svg *{fill:${INK} !important;stroke:${INK} !important}
</style>${svg}`

// 1) Screenshot with Chromium at each size (transparent background).
const { chromium } = await import('file:///D:/project-tools/nodejs/node24/node_global/node_modules/playwright/index.mjs')
const browser = await chromium.launch({ headless: true })
const page = await browser.newPage({ viewport: { width: 256, height: 256 }, deviceScaleFactor: 1 })
await page.setContent(html, { waitUntil: 'load' })
for (const size of SIZES) {
  await page.setViewportSize({ width: size, height: size })
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => r())))
  await page.screenshot({ path: join(work, `${size}.png`), omitBackground: true })
}
await browser.close()

// 2) Convert PNGs to DIB (32bpp BGRA, bottom-up row order, with an all-zero AND mask).
const ps = `
Add-Type -AssemblyName System.Drawing
$dir = '${work.replaceAll("'", "''")}'
foreach ($size in @(${SIZES.filter(s => s < PNG_FROM).join(',')})) {
  $src = [System.Drawing.Bitmap]::FromFile((Join-Path $dir "$size.png"))
  $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.DrawImage($src, 0, 0, $size, $size)
  $g.Dispose(); $src.Dispose()

  $rect = New-Object System.Drawing.Rectangle 0, 0, $size, $size
  $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $bytes = New-Object byte[] ($data.Stride * $size)
  [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
  $bmp.UnlockBits($data)

  # Header 40 bytes: biHeight must be twice the size (XOR image + AND mask)
  $ms = New-Object System.IO.MemoryStream
  $w = New-Object System.IO.BinaryWriter $ms
  $w.Write([int]40); $w.Write([int]$size); $w.Write([int]($size * 2))
  $w.Write([int16]1); $w.Write([int16]32); $w.Write([int]0)
  $w.Write([int]($size * $size * 4)); $w.Write([int]0); $w.Write([int]0); $w.Write([int]0); $w.Write([int]0)
  # Pixels bottom-up
  for ($y = $size - 1; $y -ge 0; $y--) {
    $w.Write($bytes, $y * $data.Stride, $size * 4)
  }
  # AND mask: all 0 (transparency is expressed by alpha), each row padded to 4 bytes
  $maskRow = [int]([math]::Ceiling($size / 32.0) * 4)
  $w.Write((New-Object byte[] ($maskRow * $size)))
  $w.Flush()
  [System.IO.File]::WriteAllBytes((Join-Path $dir "$size.dib"), $ms.ToArray())
  $w.Dispose(); $ms.Dispose(); $bmp.Dispose()
}
`
execFileSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'inherit' })

// 3) Assemble the ICO.
const frames = SIZES.map(size => ({
  size,
  data: readFileSync(join(work, size >= PNG_FROM ? `${size}.png` : `${size}.dib`)),
}))
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(frames.length, 4)

const entries = Buffer.alloc(16 * frames.length)
let offset = header.length + entries.length
frames.forEach((frame, index) => {
  const base = index * 16
  entries.writeUInt8(frame.size >= 256 ? 0 : frame.size, base)
  entries.writeUInt8(frame.size >= 256 ? 0 : frame.size, base + 1)
  entries.writeUInt8(0, base + 2)
  entries.writeUInt8(0, base + 3)
  entries.writeUInt16LE(1, base + 4)
  entries.writeUInt16LE(32, base + 6)
  entries.writeUInt32LE(frame.data.length, base + 8)
  entries.writeUInt32LE(offset, base + 12)
  offset += frame.data.length
})

writeFileSync(target, Buffer.concat([header, entries, ...frames.map(f => f.data)]))
console.log(`已生成 ${target}（${frames.length} 帧；<256 为 BMP，256 为 PNG）`)
