import { writeFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { PNG } from 'pngjs'

await build({
  entryPoints: [new URL('../src/client/app.ts', import.meta.url).pathname],
  outfile: new URL('../assets/mobile.js', import.meta.url).pathname,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  sourcemap: 'external',
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'warning',
})

function clamp(value) {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function roundedSquare(x, y, size, radius) {
  const edge = size - 1
  const dx = Math.max(radius - x, 0, x - (edge - radius))
  const dy = Math.max(radius - y, 0, y - (edge - radius))
  return dx * dx + dy * dy <= radius * radius
}

function inDShape(x, y, size) {
  const scale = size / 512
  const outerTop = 126 * scale
  const outerBottom = 386 * scale
  const outerLeft = 142 * scale
  const centerX = 246 * scale
  const outerRx = 136 * scale
  const outerRy = 130 * scale
  const inOuterRect = x >= outerLeft && x <= centerX && y >= outerTop && y <= outerBottom
  const inOuterCurve = x >= centerX && ((x - centerX) / outerRx) ** 2 + ((y - 256 * scale) / outerRy) ** 2 <= 1
  const innerTop = 177 * scale
  const innerBottom = 335 * scale
  const innerLeft = 198 * scale
  const innerRx = 82 * scale
  const innerRy = 79 * scale
  const inInnerRect = x >= innerLeft && x <= centerX && y >= innerTop && y <= innerBottom
  const inInnerCurve = x >= centerX && ((x - centerX) / innerRx) ** 2 + ((y - 256 * scale) / innerRy) ** 2 <= 1
  return (inOuterRect || inOuterCurve) && !(inInnerRect || inInnerCurve)
}

function renderIcon(size, maskable) {
  const png = new PNG({ width: size, height: size })
  const radius = size * 0.205
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const offset = (y * size + x) * 4
      const visible = maskable || roundedSquare(x, y, size, radius)
      if (!visible) {
        png.data[offset + 3] = 0
        continue
      }
      const radial = Math.max(0, 1 - Math.hypot(x - size * 0.48, y - size * 0.34) / (size * 0.8))
      let red = 7 + radial * 9
      let green = 16 + radial * 18
      let blue = 26 + radial * 23
      if (inDShape(x, y, size)) {
        const glow = Math.max(0, 1 - Math.hypot(x - size * 0.55, y - size * 0.35) / (size * 0.5))
        red = 47 + glow * 35
        green = 205 + glow * 25
        blue = 179 + glow * 25
      }
      png.data[offset] = clamp(red)
      png.data[offset + 1] = clamp(green)
      png.data[offset + 2] = clamp(blue)
      png.data[offset + 3] = 255
    }
  }
  return PNG.sync.write(png, { colorType: 6, inputColorType: 6 })
}

await Promise.all([
  writeFile(new URL('../assets/icon-192.png', import.meta.url), renderIcon(192, false)),
  writeFile(new URL('../assets/icon-512.png', import.meta.url), renderIcon(512, false)),
  writeFile(new URL('../assets/icon-maskable-512.png', import.meta.url), renderIcon(512, true)),
])
