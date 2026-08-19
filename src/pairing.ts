import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { HttpError, parseCookies } from './http.js'

export const DEVICE_COOKIE = '__Secure-dsh_remote'

const persistedDeviceSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(64),
  credentialDigest: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  lastSeenAt: z.number().int().nonnegative(),
}).strict()

const storeSchema = z.object({
  schemaVersion: z.literal(1),
  devices: z.array(persistedDeviceSchema).max(100),
}).strict()

type PersistedDevice = z.infer<typeof persistedDeviceSchema>

export interface DeviceView {
  id: string
  name: string
  createdAt: number
  expiresAt: number
  lastSeenAt: number
}

interface PairTicket {
  digest: string
  expiresAt: number
}

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function secureEqualHex(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
}

function toView(device: PersistedDevice): DeviceView {
  return {
    id: device.id,
    name: device.name,
    createdAt: device.createdAt,
    expiresAt: device.expiresAt,
    lastSeenAt: device.lastSeenAt,
  }
}

export class PairingService {
  readonly #storePath: string
  readonly #pairingTtlMs: number
  readonly #deviceTtlMs: number
  readonly #now: () => number
  readonly #devices = new Map<string, PersistedDevice>()
  readonly #tickets = new Map<string, PairTicket>()
  readonly #streams = new Map<string, Set<AbortController>>()
  #writeQueue: Promise<void> = Promise.resolve()
  #janitor: ReturnType<typeof setInterval> | undefined

  constructor(options: { storePath: string; pairingTtlMs: number; deviceTtlMs: number; now?: () => number }) {
    this.#storePath = options.storePath
    this.#pairingTtlMs = options.pairingTtlMs
    this.#deviceTtlMs = options.deviceTtlMs
    this.#now = options.now ?? Date.now
  }

  async start(): Promise<void> {
    await this.#load()
    await this.#expire()
    this.#janitor = setInterval(() => {
      void this.#expire()
    }, 60_000)
    this.#janitor.unref()
  }

  async close(): Promise<void> {
    if (this.#janitor !== undefined) clearInterval(this.#janitor)
    for (const controllers of this.#streams.values()) {
      for (const controller of controllers) controller.abort('service-stopped')
    }
    this.#streams.clear()
    await this.#writeQueue
  }

  issue(publicBaseUrl: URL | undefined): { url: string; expiresAt: number } {
    if (publicBaseUrl === undefined) {
      throw new HttpError(409, 'public-url-required', 'Configure publicBaseUrl before issuing a pairing link')
    }
    this.#pruneTickets()
    const token = randomBytes(32).toString('base64url')
    const expiresAt = this.#now() + this.#pairingTtlMs
    const key = digest(token)
    this.#tickets.set(key, { digest: key, expiresAt })
    const url = new URL('/m/', publicBaseUrl)
    url.hash = `pair=${token}`
    return { url: url.toString(), expiresAt }
  }

  async pair(token: string, nameInput: string | undefined): Promise<{ device: DeviceView; cookie: string }> {
    this.#pruneTickets()
    const key = digest(token)
    const ticket = this.#tickets.get(key)
    if (ticket === undefined || ticket.expiresAt <= this.#now() || !secureEqualHex(ticket.digest, key)) {
      throw new HttpError(401, 'pairing-invalid', 'The pairing link is invalid or expired')
    }
    this.#tickets.delete(key)

    const credential = randomBytes(32).toString('base64url')
    const now = this.#now()
    const device: PersistedDevice = {
      id: randomUUID(),
      name: nameInput?.trim() || 'Phone',
      credentialDigest: digest(credential),
      createdAt: now,
      expiresAt: now + this.#deviceTtlMs,
      lastSeenAt: now,
    }
    this.#devices.set(device.id, device)
    await this.#persist()
    const maxAge = Math.max(0, Math.floor((device.expiresAt - now) / 1000))
    const cookie = `${DEVICE_COOKIE}=${device.id}.${credential}; Path=/m; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`
    return { device: toView(device), cookie }
  }

  async authenticate(cookieHeader: string | undefined): Promise<DeviceView | null> {
    const value = parseCookies(cookieHeader).get(DEVICE_COOKIE)
    if (value === undefined) return null
    const separator = value.indexOf('.')
    if (separator <= 0 || separator === value.length - 1) return null
    const id = value.slice(0, separator)
    const credential = value.slice(separator + 1)
    const device = this.#devices.get(id)
    if (device === undefined) return null
    if (device.expiresAt <= this.#now()) {
      await this.revoke(id)
      return null
    }
    const candidate = digest(credential)
    if (!secureEqualHex(device.credentialDigest, candidate)) return null
    if (this.#now() - device.lastSeenAt >= 5 * 60_000) {
      device.lastSeenAt = this.#now()
      await this.#persist()
    }
    return toView(device)
  }

  list(): DeviceView[] {
    return [...this.#devices.values()].map(toView).sort((left, right) => right.lastSeenAt - left.lastSeenAt)
  }

  async revoke(deviceId: string): Promise<boolean> {
    const removed = this.#devices.delete(deviceId)
    const controllers = this.#streams.get(deviceId)
    if (controllers !== undefined) {
      for (const controller of controllers) controller.abort('device-revoked')
      this.#streams.delete(deviceId)
    }
    if (removed) await this.#persist()
    return removed
  }

  async revokeAll(): Promise<number> {
    const count = this.#devices.size
    for (const deviceId of [...this.#devices.keys()]) {
      const controllers = this.#streams.get(deviceId)
      if (controllers !== undefined) {
        for (const controller of controllers) controller.abort('all-devices-revoked')
      }
    }
    this.#streams.clear()
    this.#devices.clear()
    if (count > 0) await this.#persist()
    return count
  }

  registerStream(deviceId: string): { signal: AbortSignal; dispose: () => void } {
    if (!this.#devices.has(deviceId)) throw new HttpError(401, 'device-invalid', 'The device is not paired')
    const controller = new AbortController()
    const controllers = this.#streams.get(deviceId) ?? new Set<AbortController>()
    controllers.add(controller)
    this.#streams.set(deviceId, controllers)
    return {
      signal: controller.signal,
      dispose: () => {
        controllers.delete(controller)
        if (controllers.size === 0) this.#streams.delete(deviceId)
      },
    }
  }

  clearCookie(): string {
    return `${DEVICE_COOKIE}=; Path=/m; Secure; HttpOnly; SameSite=Strict; Max-Age=0`
  }

  #pruneTickets(): void {
    const now = this.#now()
    for (const [key, ticket] of this.#tickets) {
      if (ticket.expiresAt <= now) this.#tickets.delete(key)
    }
  }

  async #expire(): Promise<void> {
    this.#pruneTickets()
    const expired = [...this.#devices.values()]
      .filter(device => device.expiresAt <= this.#now())
      .map(device => device.id)
    if (expired.length === 0) return
    for (const id of expired) {
      this.#devices.delete(id)
      const controllers = this.#streams.get(id)
      if (controllers !== undefined) {
        for (const controller of controllers) controller.abort('device-expired')
        this.#streams.delete(id)
      }
    }
    await this.#persist()
  }

  async #load(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.#storePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const parsed = storeSchema.parse(JSON.parse(text) as unknown)
    for (const device of parsed.devices) this.#devices.set(device.id, device)
  }

  #persist(): Promise<void> {
    const snapshot = JSON.stringify({ schemaVersion: 1, devices: [...this.#devices.values()] }, null, 2) + '\n'
    this.#writeQueue = this.#writeQueue.then(async () => {
      const directory = dirname(this.#storePath)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const info = await stat(directory)
      if (!info.isDirectory()) throw new Error('Remote state path is not a directory')
      await chmod(directory, 0o700)
      const temporary = join(directory, `.devices-${randomUUID()}.tmp`)
      await writeFile(temporary, snapshot, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await rename(temporary, this.#storePath)
      await chmod(this.#storePath, 0o600)
    })
    return this.#writeQueue
  }
}
