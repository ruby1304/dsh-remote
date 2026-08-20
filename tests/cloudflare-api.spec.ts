import { describe, expect, it, vi } from 'vitest'
import { CloudflareApi } from '../src/setup/cloudflare.js'

function envelope(result: unknown, status = 200) {
  return new Response(JSON.stringify({ success: status < 400, result, errors: [] }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('Cloudflare HTTP adapter', () => {
  it('discovers account ownership from Zone Read without calling the accounts endpoint', async () => {
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe('https://api.example.test/zones?status=active&page=1&per_page=50')
      return envelope([{
        id: 'zone-id',
        name: 'example.test',
        status: 'active',
        account: { id: 'account-id', name: 'Test account' },
      }])
    }) as unknown as typeof fetch
    const api = new CloudflareApi('unit-token-not-a-real-secret', { fetch: fetcher, baseUrl: 'https://api.example.test' })
    await expect(api.listZones()).resolves.toEqual([{
      id: 'zone-id',
      name: 'example.test',
      status: 'active',
      account: { id: 'account-id', name: 'Test account' },
    }])
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('uses bearer auth and the official locally-managed tunnel payload', async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      expect(body).toEqual({ name: 'dsh-remote-test', config_src: 'local', tunnel_secret: 'base64-secret' })
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer unit-token-not-a-real-secret')
      return envelope({ id: 'tunnel-id', name: body.name, config_src: 'local' })
    }) as unknown as typeof fetch
    const api = new CloudflareApi('unit-token-not-a-real-secret', { fetch: fetcher, baseUrl: 'https://api.example.test' })
    await expect(api.createTunnel('account-id', {
      name: 'dsh-remote-test',
      tunnelSecret: 'base64-secret',
    })).resolves.toMatchObject({ id: 'tunnel-id', config_src: 'local' })
    expect(fetcher).toHaveBeenCalledWith(
      'https://api.example.test/accounts/account-id/cfd_tunnel',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('keeps real OTP providers even when Cloudflare omits or blanks their display name', async () => {
    const fetcher = vi.fn(async () => envelope([
      { id: 'otp-empty', type: 'onetimepin', name: '   ' },
      { id: 'otp-missing', type: 'onetimepin' },
    ])) as unknown as typeof fetch
    const api = new CloudflareApi('unit-token-not-a-real-secret', { fetch: fetcher })
    await expect(api.listIdentityProviders('account-id')).resolves.toEqual([
      { id: 'otp-empty', type: 'onetimepin', name: 'DSH Remote One-time PIN' },
      { id: 'otp-missing', type: 'onetimepin', name: 'DSH Remote One-time PIN' },
    ])
  })

  it('redacts the Token if an upstream error message reflects it', async () => {
    const token = 'unit-token-reflected-by-upstream'
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      success: false,
      errors: [{ message: `bad credential ${token}` }],
    }), { status: 403, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
    const api = new CloudflareApi(token, { fetch: fetcher })
    await expect(api.verifyToken()).rejects.toMatchObject({
      status: 412,
      code: 'cloudflare-rejected',
      message: expect.not.stringContaining(token),
    })
  })
})
