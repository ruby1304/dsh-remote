import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MobileBridge } from '../src/bridge.js'
import { parseConfig } from '../src/config.js'
import { PairingService } from '../src/pairing.js'
import { registerRoutes } from '../src/routes.js'
import { RuntimeSettings } from '../src/settings.js'
import type { CloudflareSetupService } from '../src/setup/service.js'

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

interface RegisteredRoute {
  kind: 'prefix'
  path: string
  handler: Handler
}

interface ResponseView {
  status: number
  headers: IncomingMessage['headers']
  text: string
  json: unknown
}

describe('HTTP route boundary', () => {
  let root: string
  let server: Server
  let port: number
  let pairing: PairingService
  let disposeRoutes: () => void
  const routes: RegisteredRoute[] = []
  const call = vi.fn(async () => ({ rpcId: 'phone-test', result: { ok: true, value: { items: [] } } }))

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-remote-routes-'))
    routes.length = 0
    call.mockClear()
    pairing = new PairingService({
      storePath: join(root, 'devices.json'),
      pairingTtlMs: 60_000,
      deviceTtlMs: 86_400_000,
    })
    await pairing.start()
    const webServer = {
      register(route: RegisteredRoute) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    } as unknown as WebServer
    const bridge = {
      call,
      respond: vi.fn(),
      stream: vi.fn(),
    } as unknown as MobileBridge
    const config = parseConfig({
      publicBaseUrl: 'https://remote.example.test',
      stateDir: root,
    })
    const settings = new RuntimeSettings(config.runtimeSettingsPath, config.publicBaseUrl)
    await settings.start()
    const setup = {
      status: vi.fn(),
      plan: vi.fn(),
      apply: vi.fn(),
      verify: vi.fn(),
      rollback: vi.fn(),
    } as unknown as CloudflareSetupService
    disposeRoutes = registerRoutes({ webServer, config, pairing, bridge, settings, setup, version: '0.1.0-test' })
    server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://local.test').pathname
      const route = routes
        .filter(candidate => path.startsWith(candidate.path))
        .sort((left, right) => right.path.length - left.path.length)[0]
      if (route === undefined) {
        res.writeHead(404).end()
        return
      }
      void route.handler(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('test server did not bind TCP')
    port = address.port
  })

  afterEach(async () => {
    disposeRoutes()
    await pairing.close()
    await new Promise<void>((resolve, reject) => server.close(error => error === undefined ? resolve() : reject(error)))
    await rm(root, { recursive: true, force: true })
  })

  function send(options: {
    path: string
    method?: 'GET' | 'POST'
    host?: string
    origin?: string
    cookie?: string
    body?: unknown
  }): Promise<ResponseView> {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body)
    const headers: Record<string, string> = {
      host: options.host ?? `127.0.0.1:${port}`,
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...(body === undefined ? {} : {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      }),
    }
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port,
        path: options.path,
        method: options.method ?? 'GET',
        headers,
      }, res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.from(chunk)))
        res.once('error', reject)
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: unknown
          try {
            json = JSON.parse(text) as unknown
          } catch {
            json = undefined
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json })
        })
      })
      req.once('error', reject)
      if (body !== undefined) req.end(body)
      else req.end()
    })
  }

  it('serves a CSP-protected phone shell but never exposes the local control plane', async () => {
    const shell = await send({ path: '/m/', host: 'remote.example.test' })
    expect(shell.status).toBe(200)
    expect(shell.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(shell.headers['content-security-policy']).not.toContain('unsafe-inline')
    expect(shell.headers['x-content-type-options']).toBe('nosniff')

    const admin = await send({ path: '/remote/', host: 'remote.example.test' })
    expect(admin.status).toBe(403)
    const control = await send({ path: '/api/dsh-remote/status', host: 'remote.example.test' })
    expect(control.status).toBe(403)
  })

  it('requires a local same-origin action to issue a fragment-only one-time link', async () => {
    const missingOrigin = await send({ path: '/api/dsh-remote/pair/issue', method: 'POST', body: {} })
    expect(missingOrigin.status).toBe(403)

    const localOrigin = `http://127.0.0.1:${port}`
    const issued = await send({
      path: '/api/dsh-remote/pair/issue',
      method: 'POST',
      origin: localOrigin,
      body: {},
    })
    expect(issued.status).toBe(200)
    const pairingUrl = new URL((issued.json as { pairing: { url: string } }).pairing.url)
    expect(pairingUrl.origin).toBe('https://remote.example.test')
    expect(pairingUrl.pathname).toBe('/m/')
    expect(pairingUrl.search).toBe('')
    expect(pairingUrl.hash).toMatch(/^#pair=[A-Za-z0-9_-]+$/)
  })

  it('pairs on the exact public origin and rejects payload expansion at the HTTP boundary', async () => {
    const localOrigin = `http://127.0.0.1:${port}`
    const issued = await send({
      path: '/api/dsh-remote/pair/issue',
      method: 'POST',
      origin: localOrigin,
      body: {},
    })
    const pairingUrl = new URL((issued.json as { pairing: { url: string } }).pairing.url)
    const token = new URLSearchParams(pairingUrl.hash.slice(1)).get('pair')!
    const paired = await send({
      path: '/m/pair',
      method: 'POST',
      host: 'remote.example.test',
      origin: 'https://remote.example.test',
      body: { token, deviceName: 'HTTP test phone' },
    })
    expect(paired.status).toBe(200)
    const cookieHeader = paired.headers['set-cookie']?.[0]
    expect(cookieHeader).toContain('Path=/m')
    const cookie = cookieHeader!.split(';', 1)[0]!

    const expanded = await send({
      path: '/m/api/call',
      method: 'POST',
      host: 'remote.example.test',
      origin: 'https://remote.example.test',
      cookie,
      body: { method: 'session.create', payload: { cwd: '/' } },
    })
    expect(expanded.status).toBe(400)
    expect(expanded.json).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    expect(call).not.toHaveBeenCalled()

    const listed = await send({
      path: '/m/api/call',
      method: 'POST',
      host: 'remote.example.test',
      origin: 'https://remote.example.test',
      cookie,
      body: { method: 'session.list', payload: {} },
    })
    expect(listed.status).toBe(200)
    expect(call).toHaveBeenCalledWith({ method: 'session.list', payload: {} })
  })
})
