import { readFile } from 'node:fs/promises'
import { parse } from 'yaml'
import { describe, expect, it } from 'vitest'

describe('published configuration examples', () => {
  it('keeps the tunnel on /m with a final 404 and no Host rewrite', async () => {
    const text = await readFile(new URL('../config/examples/cloudflared.named.example.yml', import.meta.url), 'utf8')
    const value = parse(text) as { ingress: Array<Record<string, unknown>> }
    expect(value.ingress).toEqual([
      {
        hostname: 'dsh.example.com',
        path: '^/m(?:/.*)?$',
        service: 'http://127.0.0.1:3080',
      },
      { service: 'http_status:404' },
    ])
    expect(text).not.toContain('httpHostHeader')
    expect(text).not.toContain('0.0.0.0')
  })
})
