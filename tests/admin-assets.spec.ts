import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

describe('local setup UI assets', () => {
  it('wires plan, apply, verify, and rollback without browser credential persistence', async () => {
    const script = await readFile(new URL('../assets/admin.js', import.meta.url), 'utf8')
    for (const path of [
      '/api/dsh-remote/setup/status',
      '/api/dsh-remote/setup/plan',
      '/api/dsh-remote/setup/apply',
      '/api/dsh-remote/setup/verify',
      '/api/dsh-remote/setup/rollback',
    ]) expect(script).toContain(path)
    expect(script).not.toContain('localStorage')
    expect(script).not.toContain('sessionStorage')
    expect(script).not.toContain('innerHTML')
  })

  it('explains the propagation wait in the active verification view', async () => {
    const html = await readFile(new URL('../assets/admin.html', import.meta.url), 'utf8')
    expect(html).toContain('60–90 seconds')
    expect(html).toContain('Keep this page open')
    expect(html).toContain('not stuck')
  })
})
