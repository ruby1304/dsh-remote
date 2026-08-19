import type { IncomingMessage, ServerResponse } from 'node:http'

export class HttpError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
  }
}

const COMMON_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-resource-policy': 'same-origin',
} as const

export const STATIC_SECURITY_HEADERS = {
  ...COMMON_HEADERS,
  'content-security-policy': "default-src 'self'; base-uri 'none'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; manifest-src 'self'; object-src 'none'; script-src 'self'; style-src 'self'; worker-src 'self'",
  'x-frame-options': 'DENY',
} as const

export function requestUrl(req: IncomingMessage): URL {
  const host = req.headers.host ?? 'invalid.local'
  return new URL(req.url ?? '/', `http://${host}`)
}

export function isLoopbackAddress(value: string | undefined): boolean {
  if (value === undefined) return false
  const normalized = value.toLowerCase().split('%')[0]
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1'
}

function hostnameFromAuthority(authority: string | undefined): string | undefined {
  if (authority === undefined) return undefined
  try {
    return new URL(`http://${authority}`).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

export function isLoopbackAuthority(authority: string | undefined): boolean {
  const hostname = hostnameFromAuthority(authority)
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

export function assertLoopbackRead(req: IncomingMessage): void {
  if (!isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackAuthority(req.headers.host)) {
    throw new HttpError(403, 'loopback-required', 'This route is available only from the local computer')
  }
}

export function isLoopbackRequest(req: IncomingMessage): boolean {
  return isLoopbackAddress(req.socket.remoteAddress) && isLoopbackAuthority(req.headers.host)
}

export function assertLoopbackMutation(req: IncomingMessage): void {
  assertLoopbackRead(req)
  const origin = req.headers.origin
  if (origin === undefined) throw new HttpError(403, 'same-origin-required', 'A same-origin browser request is required')
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    throw new HttpError(403, 'same-origin-required', 'The request Origin is invalid')
  }
  if (parsed.protocol !== 'http:' || parsed.host.toLowerCase() !== req.headers.host?.toLowerCase()) {
    throw new HttpError(403, 'same-origin-required', 'The request Origin does not match the local DSH origin')
  }
}

export function assertPublicRequest(req: IncomingMessage, publicBaseUrl: URL | undefined, mutation = false): void {
  if (publicBaseUrl === undefined) {
    throw new HttpError(409, 'public-url-required', 'Configure publicBaseUrl before using the phone entry')
  }
  if (req.headers.host?.toLowerCase() !== publicBaseUrl.host.toLowerCase()) {
    throw new HttpError(403, 'public-host-mismatch', 'The request Host is not the configured public Host')
  }
  if (mutation) {
    const origin = req.headers.origin
    if (origin !== publicBaseUrl.origin) {
      throw new HttpError(403, 'public-origin-mismatch', 'The request Origin is not the configured public origin')
    }
  }
}

export function assertMobileSurface(req: IncomingMessage, publicBaseUrl: URL | undefined, mutation = false): void {
  if (isLoopbackRequest(req)) {
    if (mutation) assertLoopbackMutation(req)
    return
  }
  assertPublicRequest(req, publicBaseUrl, mutation)
}

export async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const mediaType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'json-required', 'Content-Type must be application/json')
  }
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, 'body-too-large', 'Request body is too large')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new HttpError(413, 'body-too-large', 'Request body is too large')
    chunks.push(buffer)
  }
  if (size === 0) throw new HttpError(400, 'body-required', 'A JSON request body is required')
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new HttpError(400, 'invalid-json', 'Request body is not valid JSON')
  }
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    ...COMMON_HEADERS,
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    ...extraHeaders,
  })
  res.end(payload)
}

export function sendError(res: ServerResponse, error: unknown): void {
  if (error instanceof HttpError) {
    sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
    return
  }
  sendJson(res, 500, { ok: false, error: { code: 'internal', message: 'Internal server error' } })
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const result = new Map<string, string>()
  if (header === undefined) return result
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (name.length > 0 && !result.has(name)) result.set(name, value)
  }
  return result
}

export function requireMethod(req: IncomingMessage, method: 'GET' | 'POST'): void {
  if (req.method !== method) throw new HttpError(405, 'method-not-allowed', `Use ${method}`)
}
