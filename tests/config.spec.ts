import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseConfig } from '../src/config.js'

describe('configuration', () => {
  it('normalizes a strict HTTPS public origin and owner-controlled state paths', () => {
    const config = parseConfig({
      publicBaseUrl: 'https://remote.example.test',
      stateDir: '/tmp/dsh-remote-test',
      pairingTtlMinutes: 7,
      deviceTtlDays: 14,
    })
    expect(config.publicBaseUrl?.origin).toBe('https://remote.example.test')
    expect(config.deviceStorePath).toBe(join('/tmp/dsh-remote-test', 'devices.json'))
    expect(config.pairingTtlMs).toBe(7 * 60_000)
    expect(config.deviceTtlMs).toBe(14 * 86_400_000)
    expect(config.localDshOrigin.origin).toBe('http://127.0.0.1:3080')
  })

  it.each([
    'http://remote.example.test',
    'https://user:pass@remote.example.test',
    'https://remote.example.test/m',
    'https://remote.example.test/?secret=yes',
  ])('rejects unsafe publicBaseUrl %s', value => {
    expect(() => parseConfig({ publicBaseUrl: value })).toThrow()
  })

  it('rejects unknown config and unsafe Keychain selectors', () => {
    expect(() => parseConfig({ autoTunnel: true })).toThrow()
    expect(() => parseConfig({ cloudflareApiTokenKeychainService: 'bad\nselector' })).toThrow()
  })

  it.each([
    'https://127.0.0.1:3080',
    'http://0.0.0.0:3080',
    'http://192.168.1.20:3080',
    'http://127.0.0.1:3080/api',
  ])('rejects unsafe localDshOrigin %s', value => {
    expect(() => parseConfig({ localDshOrigin: value })).toThrow()
  })
})
