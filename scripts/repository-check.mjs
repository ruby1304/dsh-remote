import { readdir, readFile, stat } from 'node:fs/promises'
import { relative, resolve } from 'node:path'

const root = resolve(new URL('..', import.meta.url).pathname)
const excluded = new Set(['.git', 'node_modules', 'dist', 'coverage'])
const textExtensions = new Set(['.css', '.html', '.js', '.json', '.md', '.mjs', '.ts', '.tsx', '.yml', '.yaml'])
const files = []

async function walk(directory) {
  for (const entry of await readdir(directory)) {
    if (excluded.has(entry)) continue
    const path = resolve(directory, entry)
    const info = await stat(path)
    if (info.isDirectory()) await walk(path)
    else if ([...textExtensions].some(extension => entry.endsWith(extension))) files.push(path)
  }
}

await walk(root)

const secretPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bCF_API_TOKEN\s*=/,
  /\bcloudflareApiToken\s*:\s*["'][^"']+["']/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b/,
]
const excludedImplementationMarkers = [/@linxin666/, /dsh-remote-web-ui/]

for (const path of files) {
  const name = relative(root, path)
  if ((name.startsWith('src/') || name.startsWith('tests/')) && /(?:\.js|\.js\.map|\.d\.ts)$/.test(name)) {
    throw new Error(`${name} is a stale compiler sibling; build output belongs only in dist/`)
  }
  const text = await readFile(path, 'utf8')
  for (const pattern of secretPatterns) {
    if (pattern.test(text)) throw new Error(`${name} contains a credential-like value`)
  }
  if (name.startsWith('src/') || name.startsWith('tests/') || name.startsWith('assets/')) {
    for (const pattern of excludedImplementationMarkers) {
      if (pattern.test(text)) throw new Error(`${name} contains an excluded implementation marker`)
    }
  }
}

const packageJson = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
if (packageJson.name !== '@ruby1304/dsh-remote') throw new Error('unexpected package name')
if (packageJson.license !== 'Apache-2.0') throw new Error('unexpected package license')
if (packageJson.repository?.url !== 'git+https://github.com/ruby1304/dsh-remote.git') {
  throw new Error('repository metadata does not point at the owner-controlled repository')
}
