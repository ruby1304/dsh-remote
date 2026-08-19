import { access, readFile } from 'node:fs/promises'

const required = [
  '../dist/index.js',
  '../dist/index.d.ts',
  '../assets/mobile.js',
  '../assets/mobile.js.map',
  '../assets/icon-192.png',
  '../assets/icon-512.png',
  '../assets/icon-maskable-512.png',
]

await Promise.all(required.map(path => access(new URL(path, import.meta.url))))

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const versionSource = await readFile(new URL('../src/version.ts', import.meta.url), 'utf8')
if (!versionSource.includes(`'${packageJson.version}'`)) {
  throw new Error('src/version.ts does not match package.json')
}

const generated = await readFile(new URL('../assets/mobile.js', import.meta.url), 'utf8')
for (const forbidden of ['@linxin666', 'dsh-remote-web-ui', 'cloudflared install']) {
  if (generated.includes(forbidden)) throw new Error(`generated client contains forbidden marker: ${forbidden}`)
}
