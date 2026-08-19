import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'

const selectorSchema = z.string().trim().min(1).max(256).regex(/^[A-Za-z0-9._:@/+ -]+$/)

const configSchema = z.object({
  publicBaseUrl: z.string().trim().optional(),
  localDshOrigin: z.string().trim().optional(),
  stateDir: z.string().trim().min(1).optional(),
  pairingTtlMinutes: z.number().int().min(1).max(60).optional(),
  deviceTtlDays: z.number().int().min(1).max(365).optional(),
  maxPromptChars: z.number().int().min(256).max(100_000).optional(),
  cloudflareApiTokenKeychainService: selectorSchema.optional(),
  cloudflareApiTokenKeychainAccount: selectorSchema.optional(),
}).strict()

export interface RemoteConfigInput {
  publicBaseUrl?: string
  localDshOrigin?: string
  stateDir?: string
  pairingTtlMinutes?: number
  deviceTtlDays?: number
  maxPromptChars?: number
  cloudflareApiTokenKeychainService?: string
  cloudflareApiTokenKeychainAccount?: string
}

export interface RemoteConfig {
  publicBaseUrl?: URL
  localDshOrigin: URL
  stateDir: string
  deviceStorePath: string
  setupJournalPath: string
  runtimeSettingsPath: string
  pairingTtlMs: number
  deviceTtlMs: number
  maxPromptChars: number
  maxBodyBytes: number
  cloudflareApiTokenKeychainService?: string
  cloudflareApiTokenKeychainAccount?: string
}

function expandPath(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return isAbsolute(value) ? value : resolve(value)
}

function normalizePublicBaseUrl(value: string | undefined): URL | undefined {
  if (value === undefined || value.length === 0) return undefined
  const parsed = new URL(value)
  if (parsed.protocol !== 'https:') throw new Error('publicBaseUrl must use https')
  if (parsed.username || parsed.password) throw new Error('publicBaseUrl must not contain credentials')
  if (parsed.search || parsed.hash) throw new Error('publicBaseUrl must not contain a query or fragment')
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('publicBaseUrl must be an origin without a path')
  }
  parsed.pathname = '/'
  return parsed
}

function normalizeLocalDshOrigin(value: string | undefined): URL {
  const parsed = new URL(value ?? 'http://127.0.0.1:3080')
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('localDshOrigin must be a plain HTTP loopback origin')
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '[::1]') {
    throw new Error('localDshOrigin must use a loopback hostname')
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') throw new Error('localDshOrigin must not contain a path')
  parsed.pathname = '/'
  return parsed
}

export function parseConfig(input: unknown): RemoteConfig {
  const value = configSchema.parse(input ?? {})
  const dshHome = process.env.DSH_HOME === undefined ? join(homedir(), '.dsh') : expandPath(process.env.DSH_HOME)
  const stateDir = expandPath(value.stateDir ?? join(dshHome, 'remote'))
  const publicBaseUrl = normalizePublicBaseUrl(value.publicBaseUrl)
  const localDshOrigin = normalizeLocalDshOrigin(value.localDshOrigin)
  return {
    ...(publicBaseUrl === undefined ? {} : { publicBaseUrl }),
    localDshOrigin,
    stateDir,
    deviceStorePath: join(stateDir, 'devices.json'),
    setupJournalPath: join(stateDir, 'cloudflare-setup.json'),
    runtimeSettingsPath: join(stateDir, 'runtime.json'),
    pairingTtlMs: (value.pairingTtlMinutes ?? 10) * 60_000,
    deviceTtlMs: (value.deviceTtlDays ?? 30) * 86_400_000,
    maxPromptChars: value.maxPromptChars ?? 20_000,
    maxBodyBytes: 64 * 1024,
    ...(value.cloudflareApiTokenKeychainService === undefined
      ? {}
      : { cloudflareApiTokenKeychainService: value.cloudflareApiTokenKeychainService }),
    ...(value.cloudflareApiTokenKeychainAccount === undefined
      ? {}
      : { cloudflareApiTokenKeychainAccount: value.cloudflareApiTokenKeychainAccount }),
  }
}
