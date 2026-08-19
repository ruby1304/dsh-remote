import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { z } from 'zod'
import type { MobileBridge } from './bridge.js'
import { emptyObjectSchema, mobileCallSchema, mobileResponseSchema, pairRequestSchema, revokeDeviceSchema } from './contract.js'
import type { RemoteConfig } from './config.js'
import {
  HttpError,
  STATIC_SECURITY_HEADERS,
  assertLoopbackMutation,
  assertLoopbackRead,
  assertMobileSurface,
  readJson,
  requestUrl,
  requireMethod,
  sendError,
  sendJson,
} from './http.js'
import type { PairingService } from './pairing.js'
import type { RuntimeSettings } from './settings.js'
import {
  setupApplyRequestSchema,
  setupPlanRequestSchema,
  setupRollbackRequestSchema,
  setupVerifyRequestSchema,
} from './setup/contract.js'
import type { CloudflareSetupService } from './setup/service.js'

const ASSETS = new Map<string, { file: string; type: string; cache: string; extra?: Record<string, string> }>([
  ['/m', { file: 'index.html', type: 'text/html; charset=utf-8', cache: 'no-cache' }],
  ['/m/', { file: 'index.html', type: 'text/html; charset=utf-8', cache: 'no-cache' }],
  ['/m/mobile.css', { file: 'mobile.css', type: 'text/css; charset=utf-8', cache: 'no-cache' }],
  ['/m/mobile.js', { file: 'mobile.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache' }],
  ['/m/manifest.webmanifest', { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8', cache: 'no-cache' }],
  ['/m/sw.js', { file: 'sw.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache', extra: { 'service-worker-allowed': '/m/' } }],
  ['/m/icon-192.png', { file: 'icon-192.png', type: 'image/png', cache: 'public, max-age=86400' }],
  ['/m/icon-512.png', { file: 'icon-512.png', type: 'image/png', cache: 'public, max-age=86400' }],
  ['/m/icon-maskable-512.png', { file: 'icon-maskable-512.png', type: 'image/png', cache: 'public, max-age=86400' }],
  ['/remote', { file: 'admin.html', type: 'text/html; charset=utf-8', cache: 'no-cache' }],
  ['/remote/', { file: 'admin.html', type: 'text/html; charset=utf-8', cache: 'no-cache' }],
  ['/remote/admin.css', { file: 'admin.css', type: 'text/css; charset=utf-8', cache: 'no-cache' }],
  ['/remote/admin.js', { file: 'admin.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache' }],
])

async function loadAsset(file: string): Promise<Buffer> {
  return readFile(new URL(`../assets/${file}`, import.meta.url))
}

async function sendAsset(res: ServerResponse, asset: NonNullable<ReturnType<typeof ASSETS.get>>): Promise<void> {
  let body: Buffer
  try {
    body = await loadAsset(asset.file)
  } catch {
    throw new HttpError(503, 'asset-unavailable', 'The plugin assets have not been built')
  }
  res.writeHead(200, {
    ...STATIC_SECURITY_HEADERS,
    'cache-control': asset.cache,
    'content-type': asset.type,
    'content-length': String(body.length),
    ...(asset.extra ?? {}),
  })
  res.end(body)
}

async function requireDevice(req: IncomingMessage, pairing: PairingService) {
  const device = await pairing.authenticate(req.headers.cookie)
  if (device === null) throw new HttpError(401, 'pairing-required', 'Pair this phone with the computer first')
  return device
}

export interface RouteDependencies {
  webServer: WebServer
  config: RemoteConfig
  pairing: PairingService
  bridge: MobileBridge
  settings: RuntimeSettings
  setup: CloudflareSetupService
  version: string
}

export function registerRoutes(deps: RouteDependencies): () => void {
  const disposers = [
    deps.webServer.register({
      kind: 'prefix',
      path: '/m',
      handler: async (req, res) => {
        try {
          await handleMobile(req, res, deps)
        } catch (error) {
          sendError(res, formatZodError(error))
        }
      },
    }),
    deps.webServer.register({
      kind: 'prefix',
      path: '/remote',
      handler: async (req, res) => {
        try {
          assertLoopbackRead(req)
          requireMethod(req, 'GET')
          const asset = ASSETS.get(requestUrl(req).pathname)
          if (asset === undefined) throw new HttpError(404, 'not-found', 'Not found')
          await sendAsset(res, asset)
        } catch (error) {
          sendError(res, formatZodError(error))
        }
      },
    }),
    deps.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-remote',
      handler: async (req, res) => {
        try {
          await handleControl(req, res, deps)
        } catch (error) {
          sendError(res, formatZodError(error))
        }
      },
    }),
  ]
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

async function handleMobile(req: IncomingMessage, res: ServerResponse, deps: RouteDependencies): Promise<void> {
  const path = requestUrl(req).pathname
  const asset = ASSETS.get(path)
  if (asset !== undefined && path.startsWith('/m')) {
    assertMobileSurface(req, deps.settings.publicBaseUrl)
    requireMethod(req, 'GET')
    await sendAsset(res, asset)
    return
  }

  if (path === '/m/pair/status') {
    assertMobileSurface(req, deps.settings.publicBaseUrl)
    requireMethod(req, 'GET')
    const device = await deps.pairing.authenticate(req.headers.cookie)
    sendJson(res, 200, { ok: true, paired: device !== null, device })
    return
  }
  if (path === '/m/pair') {
    assertMobileSurface(req, deps.settings.publicBaseUrl, true)
    requireMethod(req, 'POST')
    const input = pairRequestSchema.parse(await readJson(req, deps.config.maxBodyBytes))
    const result = await deps.pairing.pair(input.token, input.deviceName)
    sendJson(res, 200, { ok: true, device: result.device }, { 'set-cookie': result.cookie })
    return
  }
  if (path === '/m/unpair') {
    assertMobileSurface(req, deps.settings.publicBaseUrl, true)
    requireMethod(req, 'POST')
    emptyObjectSchema.parse(await readJson(req, deps.config.maxBodyBytes))
    const device = await requireDevice(req, deps.pairing)
    await deps.pairing.revoke(device.id)
    sendJson(res, 200, { ok: true }, { 'set-cookie': deps.pairing.clearCookie() })
    return
  }
  if (path === '/m/api/call') {
    assertMobileSurface(req, deps.settings.publicBaseUrl, true)
    requireMethod(req, 'POST')
    await requireDevice(req, deps.pairing)
    const input = mobileCallSchema.parse(await readJson(req, deps.config.maxBodyBytes))
    sendJson(res, 200, await deps.bridge.call(input))
    return
  }
  if (path === '/m/api/respond') {
    assertMobileSurface(req, deps.settings.publicBaseUrl, true)
    requireMethod(req, 'POST')
    await requireDevice(req, deps.pairing)
    const input = mobileResponseSchema.parse(await readJson(req, deps.config.maxBodyBytes))
    sendJson(res, 200, { ok: true, receipt: await deps.bridge.respond(input) })
    return
  }
  if (path === '/m/events') {
    assertMobileSurface(req, deps.settings.publicBaseUrl)
    requireMethod(req, 'GET')
    const device = await requireDevice(req, deps.pairing)
    await deps.bridge.stream(req, res, deps.pairing, device)
    return
  }
  throw new HttpError(404, 'not-found', 'Not found')
}

async function handleControl(req: IncomingMessage, res: ServerResponse, deps: RouteDependencies): Promise<void> {
  const path = requestUrl(req).pathname
  if (path === '/api/dsh-remote/status') {
    assertLoopbackRead(req)
    requireMethod(req, 'GET')
    sendJson(res, 200, {
      ok: true,
      version: deps.version,
      publicBaseUrl: deps.settings.publicBaseUrl?.origin ?? null,
      deviceCount: deps.pairing.list().length,
      adminUrl: `http://${req.headers.host}/remote/`,
    })
    return
  }
  if (path === '/api/dsh-remote/pair/issue') {
    assertLoopbackMutation(req)
    requireMethod(req, 'POST')
    emptyObjectSchema.parse(await readJson(req, deps.config.maxBodyBytes))
    sendJson(res, 200, { ok: true, pairing: deps.pairing.issue(deps.settings.publicBaseUrl) })
    return
  }
  if (path === '/api/dsh-remote/devices') {
    assertLoopbackRead(req)
    requireMethod(req, 'GET')
    sendJson(res, 200, { ok: true, devices: deps.pairing.list() })
    return
  }
  if (path === '/api/dsh-remote/devices/revoke') {
    assertLoopbackMutation(req)
    requireMethod(req, 'POST')
    const input = revokeDeviceSchema.parse(await readJson(req, deps.config.maxBodyBytes))
    sendJson(res, 200, { ok: true, revoked: await deps.pairing.revoke(input.deviceId) })
    return
  }
  if (path === '/api/dsh-remote/devices/revoke-all') {
    assertLoopbackMutation(req)
    requireMethod(req, 'POST')
    emptyObjectSchema.parse(await readJson(req, deps.config.maxBodyBytes))
    sendJson(res, 200, { ok: true, revoked: await deps.pairing.revokeAll() })
    return
  }
  if (path === '/api/dsh-remote/setup/status') {
    assertLoopbackRead(req)
    requireMethod(req, 'GET')
    sendJson(res, 200, { ok: true, setup: await deps.setup.status() })
    return
  }
  if (path === '/api/dsh-remote/setup/plan') {
    assertLoopbackMutation(req)
    requireMethod(req, 'POST')
    const input = setupPlanRequestSchema.parse(await readJson(req, deps.config.maxBodyBytes))
    sendJson(res, 200, { ok: true, plan: await deps.setup.plan(input) })
    return
  }
  if (path === '/api/dsh-remote/setup/apply') {
    assertLoopbackMutation(req)
    requireMethod(req, 'POST')
    const input = setupApplyRequestSchema.parse(await readJson(req, deps.config.maxBodyBytes))
    sendJson(res, 200, { ok: true, setup: await deps.setup.apply(input) })
    return
  }
  if (path === '/api/dsh-remote/setup/verify') {
    assertLoopbackMutation(req)
    requireMethod(req, 'POST')
    setupVerifyRequestSchema.parse(await readJson(req, deps.config.maxBodyBytes))
    sendJson(res, 200, { ok: true, verification: await deps.setup.verify() })
    return
  }
  if (path === '/api/dsh-remote/setup/rollback') {
    assertLoopbackMutation(req)
    requireMethod(req, 'POST')
    const input = setupRollbackRequestSchema.parse(await readJson(req, deps.config.maxBodyBytes))
    sendJson(res, 200, { ok: true, rollback: await deps.setup.rollback(input) })
    return
  }
  throw new HttpError(404, 'not-found', 'Not found')
}

export function formatZodError(error: unknown): HttpError | unknown {
  if (error instanceof z.ZodError) return new HttpError(400, 'invalid-request', 'Request payload does not match the phone contract')
  return error
}
