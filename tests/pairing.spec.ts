import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEVICE_COOKIE, PairingService } from '../src/pairing.js'

const roots: string[] = []

async function service(now: () => number = Date.now) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-remote-pairing-'))
  roots.push(root)
  const pairing = new PairingService({
    storePath: join(root, 'state', 'devices.json'),
    pairingTtlMs: 60_000,
    deviceTtlMs: 86_400_000,
    now,
  })
  await pairing.start()
  return { pairing, root }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('pairing', () => {
  it('uses a fragment ticket once and persists only the device credential digest', async () => {
    const { pairing, root } = await service()
    const issued = pairing.issue(new URL('https://remote.example.test'))
    const url = new URL(issued.url)
    expect(url.pathname).toBe('/m/')
    expect(url.search).toBe('')
    const token = new URLSearchParams(url.hash.slice(1)).get('pair')
    expect(token).toMatch(/^[A-Za-z0-9_-]{32,}$/)

    const paired = await pairing.pair(token!, 'Ruby phone')
    expect(paired.cookie).toContain(`${DEVICE_COOKIE}=`)
    expect(paired.cookie).toContain('Path=/m')
    expect(paired.cookie).toContain('Secure')
    expect(paired.cookie).toContain('HttpOnly')
    expect(paired.cookie).toContain('SameSite=Strict')
    await expect(pairing.pair(token!, 'Replay')).rejects.toMatchObject({ code: 'pairing-invalid' })

    const cookiePair = paired.cookie.split(';', 1)[0]!
    const rawCredential = cookiePair.slice(cookiePair.indexOf('=') + 1).split('.', 2)[1]!
    const persisted = await readFile(join(root, 'state', 'devices.json'), 'utf8')
    expect(persisted).not.toContain(rawCredential)
    expect(persisted).not.toContain(token!)
    expect(persisted).toContain('credentialDigest')

    expect(await pairing.authenticate(cookiePair)).toMatchObject({ name: 'Ruby phone' })
    await pairing.close()
  })

  it('survives restart, revokes streams, and clears the cookie', async () => {
    const { pairing, root } = await service()
    const token = new URLSearchParams(new URL(pairing.issue(new URL('https://remote.example.test')).url).hash.slice(1)).get('pair')!
    const paired = await pairing.pair(token, 'Phone')
    const cookie = paired.cookie.split(';', 1)[0]!
    await pairing.close()

    const restarted = new PairingService({
      storePath: join(root, 'state', 'devices.json'),
      pairingTtlMs: 60_000,
      deviceTtlMs: 86_400_000,
    })
    await restarted.start()
    const device = await restarted.authenticate(cookie)
    expect(device?.id).toBe(paired.device.id)
    const stream = restarted.registerStream(paired.device.id)
    await restarted.revoke(paired.device.id)
    expect(stream.signal.aborted).toBe(true)
    expect(await restarted.authenticate(cookie)).toBeNull()
    expect(restarted.clearCookie()).toContain('Max-Age=0')
    await restarted.close()
  })

  it('expires a device at an absolute time and aborts its active stream', async () => {
    let now = 1_000
    const { pairing } = await service(() => now)
    const token = new URLSearchParams(new URL(pairing.issue(new URL('https://remote.example.test')).url).hash.slice(1)).get('pair')!
    const paired = await pairing.pair(token, 'Phone')
    const cookie = paired.cookie.split(';', 1)[0]!
    const stream = pairing.registerStream(paired.device.id)
    now += 86_400_001
    expect(await pairing.authenticate(cookie)).toBeNull()
    expect(stream.signal.aborted).toBe(true)
    await pairing.close()
  })
})
