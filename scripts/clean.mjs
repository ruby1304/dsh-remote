import { rm } from 'node:fs/promises'

const outputs = [
  new URL('../dist', import.meta.url),
  new URL('../assets/mobile.js', import.meta.url),
  new URL('../assets/mobile.js.map', import.meta.url),
  new URL('../assets/icon-192.png', import.meta.url),
  new URL('../assets/icon-512.png', import.meta.url),
  new URL('../assets/icon-maskable-512.png', import.meta.url),
  new URL('../vitest.config.js', import.meta.url),
  new URL('../vitest.config.js.map', import.meta.url),
  new URL('../vitest.config.d.ts', import.meta.url),
]

for (const output of outputs) await rm(output, { recursive: true, force: true })
