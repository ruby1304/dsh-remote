import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, chmod, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { stringify as stringifyYaml } from 'yaml'
import { z } from 'zod'
import type { RemoteConfig } from '../config.js'
import { HttpError } from '../http.js'
import type { RuntimeSettings } from '../settings.js'
import { CloudflareApi, type CloudflareAccount, type CloudflareClient, type CloudflareZone } from './cloudflare.js'
import type { SetupApplyRequest, SetupCredential, SetupPlanRequest } from './contract.js'
import { CLOUDFLARE_TOKEN_PERMISSIONS } from './contract.js'

const execFileAsync = promisify(execFile)

type CommandResult = { stdout: string; stderr: string }
type CommandRunner = (file: string, args: string[]) => Promise<CommandResult>

const ownershipSchema = z.enum(['wizard-created', 'pre-existing', 'retained'])
const resourceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  ownership: ownershipSchema,
}).strict()
const fileSchema = z.object({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
const intentSchema = z.object({
  kind: z.enum(['tunnel', 'dns', 'otp-idp', 'app', 'policy', 'file']),
  target: z.string().min(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  startedAt: z.number().int().nonnegative(),
}).strict()
const journalSchema = z.object({
  schemaVersion: z.literal(1),
  installationId: z.string().uuid(),
  phase: z.enum(['applying', 'recovery', 'completed', 'rolling-back', 'rollback-failed', 'rolled-back']),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  target: z.object({
    accountId: z.string().min(1),
    accountName: z.string().min(1),
    zoneId: z.string().min(1),
    zoneName: z.string().min(1),
    hostname: z.string().min(1),
    email: z.string().email(),
    tunnelName: z.string().min(1),
    appName: z.string().min(1),
    policyName: z.string().min(1),
  }).strict(),
  resources: z.object({
    tunnel: resourceSchema.optional(),
    dns: resourceSchema.extend({ zoneId: z.string().min(1), content: z.string().min(1) }).optional(),
    otpIdp: resourceSchema.optional(),
    app: resourceSchema.optional(),
    policy: resourceSchema.optional(),
    files: z.array(fileSchema),
    service: z.object({
      label: z.string().min(1),
      plistPath: z.string().min(1),
      cloudflaredPath: z.string().min(1),
      arguments: z.array(z.string()).min(1),
      loaded: z.boolean(),
    }).strict().optional(),
  }).strict(),
  intents: z.array(intentSchema),
  publicBaseUrlSaved: z.boolean(),
  lastError: z.string().max(1000).optional(),
}).strict()

type Journal = z.infer<typeof journalSchema>
type Intent = z.infer<typeof intentSchema>

interface ResolvedTarget {
  accountId: string
  accountName: string
  zoneId: string
  zoneName: string
  hostname: string
  email: string
  tunnelName: string
  appName: string
  policyName: string
}

export interface SetupPlanResult {
  ready: boolean
  accounts: Array<{ id: string; name: string }>
  target?: ResolvedTarget
  conflicts: string[]
  actions: string[]
  permissions: readonly string[]
  automaticService: boolean
  cloudflared?: { path: string; version: string }
}

interface SetupServiceOptions {
  config: RemoteConfig
  settings: RuntimeSettings
  apiFactory?: (token: string) => CloudflareClient
  runCommand?: CommandRunner
  fetch?: typeof fetch
  now?: () => number
  monotonicNow?: () => number
  sleep?: (milliseconds: number) => Promise<void>
  platform?: NodeJS.Platform
  uid?: number
  homeDir?: string
  cloudflaredCandidates?: string[]
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function errorMessage(error: unknown): string {
  if (error instanceof HttpError) return error.message.slice(0, 1000)
  return 'The setup operation stopped unexpectedly. Retry or use safe rollback.'
}

function equalJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function zoneAccount(zone: CloudflareZone): CloudflareAccount | undefined {
  const accountId = zone.account?.id?.trim()
  if (accountId === undefined || accountId.length === 0) return undefined
  const suppliedName = zone.account?.name?.trim()
  return {
    id: accountId,
    name: suppliedName || `Cloudflare account ${accountId.slice(0, 8)}`,
  }
}

function uniqueZoneAccounts(zones: CloudflareZone[]): CloudflareAccount[] {
  const accounts = new Map<string, CloudflareAccount>()
  for (const zone of zones) {
    const account = zoneAccount(zone)
    if (account !== undefined && !accounts.has(account.id)) accounts.set(account.id, account)
  }
  return [...accounts.values()].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
}

function isDirectZoneChild(hostname: string, zoneName: string): boolean {
  const suffix = `.${zoneName}`
  if (!hostname.endsWith(suffix)) return false
  const label = hostname.slice(0, -suffix.length)
  return label.length > 0 && !label.includes('.')
}

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function accessAppPayload(target: ResolvedTarget, otpId: string, policyId?: string): Record<string, unknown> {
  return {
    name: target.appName,
    type: 'self_hosted',
    domain: target.hostname,
    destinations: [{ type: 'public', uri: target.hostname }],
    allowed_idps: [otpId],
    auto_redirect_to_identity: true,
    app_launcher_visible: false,
    session_duration: '24h',
    ...(policyId === undefined ? {} : { policies: [{ id: policyId, precedence: 1 }] }),
  }
}

function accessPolicyPayload(target: ResolvedTarget, otpId: string): Record<string, unknown> {
  return {
    name: target.policyName,
    decision: 'allow',
    include: [{ email: { email: target.email } }],
    require: [{ login_method: { id: otpId } }],
  }
}

function launchdArguments(cloudflaredPath: string, configPath: string, tunnelId: string): string[] {
  return [cloudflaredPath, 'tunnel', '--no-autoupdate', '--config', configPath, 'run', tunnelId]
}

function launchdPlist(label: string, args: string[], logsDir: string): string {
  const values = args.map(value => `      <string>${xml(value)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xml(label)}</string>
    <key>ProgramArguments</key>
    <array>
${values}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ProcessType</key>
    <string>Background</string>
    <key>StandardOutPath</key>
    <string>${xml(join(logsDir, 'cloudflared.stdout.log'))}</string>
    <key>StandardErrorPath</key>
    <string>${xml(join(logsDir, 'cloudflared.stderr.log'))}</string>
  </dict>
</plist>
`
}

function parseLaunchdArguments(output: string): string[] | null {
  const lines = output.split(/\r?\n/)
  const start = lines.findIndex(line => line.trim() === 'arguments = {')
  if (start < 0) return null
  const values: string[] = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]!.trim()
    if (line === '}') return values
    if (line.length === 0) continue
    values.push(line.startsWith('"') && line.endsWith('"') ? line.slice(1, -1) : line)
  }
  return null
}

export class CloudflareSetupService {
  readonly #config: RemoteConfig
  readonly #settings: RuntimeSettings
  readonly #apiFactory: (token: string) => CloudflareClient
  readonly #run: CommandRunner
  readonly #fetch: typeof fetch
  readonly #now: () => number
  readonly #monotonicNow: () => number
  readonly #sleep: (milliseconds: number) => Promise<void>
  readonly #platform: NodeJS.Platform
  readonly #uid: number
  readonly #homeDir: string
  readonly #cloudflaredCandidates: string[] | undefined
  #busy = false

  constructor(options: SetupServiceOptions) {
    this.#config = options.config
    this.#settings = options.settings
    this.#apiFactory = options.apiFactory ?? (token => new CloudflareApi(token))
    this.#run = options.runCommand ?? (async (file, args) => {
      try {
        const result = await execFileAsync(file, args, { timeout: 20_000, maxBuffer: 1024 * 1024 })
        return { stdout: result.stdout, stderr: result.stderr }
      } catch {
        throw new HttpError(412, 'command-failed', `Required local command failed: ${file}`)
      }
    })
    this.#fetch = options.fetch ?? fetch
    this.#now = options.now ?? Date.now
    this.#monotonicNow = options.monotonicNow ?? performance.now.bind(performance)
    this.#sleep = options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)))
    this.#platform = options.platform ?? process.platform
    this.#uid = options.uid ?? process.getuid?.() ?? 0
    this.#homeDir = options.homeDir ?? homedir()
    this.#cloudflaredCandidates = options.cloudflaredCandidates
  }

  async status(): Promise<Record<string, unknown>> {
    const journal = await this.#loadJournal()
    const cloudflared = await this.#findCloudflared().catch(() => undefined)
    const keychain = await this.#keychainAvailable()
    return {
      phase: journal?.phase ?? 'idle',
      target: journal?.target ?? null,
      resources: journal === null ? null : {
        tunnel: journal.resources.tunnel ?? null,
        dns: journal.resources.dns ?? null,
        otpIdp: journal.resources.otpIdp ?? null,
        app: journal.resources.app ?? null,
        policy: journal.resources.policy ?? null,
        service: journal.resources.service === undefined ? null : {
          label: journal.resources.service.label,
          loaded: journal.resources.service.loaded,
        },
      },
      unresolvedIntents: journal?.intents.map(intent => ({ kind: intent.kind, target: intent.target })) ?? [],
      lastError: journal?.lastError ?? null,
      publicBaseUrl: this.#settings.publicBaseUrl?.origin ?? null,
      credentialSources: {
        request: { available: true, displayName: 'Paste an API Token for this request' },
        keychain: {
          available: keychain,
          displayName: this.#config.cloudflareApiTokenKeychainService === undefined
            ? 'macOS Keychain is not configured for this plugin'
            : `macOS Keychain: ${this.#config.cloudflareApiTokenKeychainService}`,
        },
      },
      cloudflared: cloudflared ?? null,
      platform: this.#platform,
      automaticService: this.#platform === 'darwin',
      permissions: CLOUDFLARE_TOKEN_PERMISSIONS,
    }
  }

  async plan(input: SetupPlanRequest): Promise<SetupPlanResult> {
    const existing = await this.#loadJournal()
    if (existing !== null && existing.phase !== 'rolled-back') {
      throw new HttpError(409, 'setup-exists', 'A setup journal already exists. Resume or roll it back before planning another hostname.')
    }
    const token = await this.#token(input)
    return this.#buildPlan(input, this.#apiFactory(token))
  }

  async apply(input: SetupApplyRequest): Promise<Record<string, unknown>> {
    return this.#exclusive(async () => {
      if (input.confirmation !== input.hostname) {
        throw new HttpError(400, 'confirmation-mismatch', 'Type the exact hostname to confirm Cloudflare changes')
      }
      const token = await this.#token(input)
      const api = this.#apiFactory(token)
      let journal = await this.#loadJournal()
      if (journal === null || journal.phase === 'rolled-back') {
        const plan = await this.#buildPlan(input, api)
        if (!plan.ready || plan.target === undefined) {
          throw new HttpError(409, 'plan-not-ready', plan.conflicts.join('; ') || 'Choose a Cloudflare account before applying')
        }
        const now = this.#now()
        journal = {
          schemaVersion: 1,
          installationId: randomUUID(),
          phase: 'applying',
          createdAt: now,
          updatedAt: now,
          target: plan.target,
          resources: { files: [] },
          intents: [],
          publicBaseUrlSaved: false,
        }
        await this.#persistJournal(journal)
      } else {
        if (journal.target.hostname !== input.hostname || journal.target.email !== input.email ||
          (input.accountId !== undefined && journal.target.accountId !== input.accountId)) {
          throw new HttpError(409, 'setup-target-mismatch', 'The existing recovery journal belongs to another target')
        }
        if (journal.phase === 'completed') return { phase: journal.phase, target: journal.target }
        journal.phase = 'applying'
        delete journal.lastError
        await this.#persistJournal(journal)
      }

      try {
        const cloudflared = await this.#findCloudflared()
        await this.#ensureLocalOrigin()
        await this.#ensureLoopbackBinding()
        await api.verifyToken()
        await this.#recoverSafeIntents(journal, api)
        const blocking = journal.intents.find(intent => intent.kind !== 'otp-idp' &&
          !this.#intentHasRecordedResource(journal, intent))
        if (blocking !== undefined) {
          throw new HttpError(409, 'ambiguous-create', `A previous ${blocking.kind} create may have reached Cloudflare. The wizard will not guess ownership or delete it.`)
        }
        journal.intents = journal.intents.filter(intent => !this.#intentHasRecordedResource(journal, intent))
        await this.#persistJournal(journal)

        const secretPath = join(this.#config.stateDir, 'cloudflare', `tunnel-secret-${journal.installationId}`)
        let tunnelSecret: string | undefined
        if (journal.resources.tunnel === undefined) {
          try {
            tunnelSecret = (await readFile(secretPath, 'utf8')).trim()
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            tunnelSecret = randomBytes(32).toString('base64')
            await this.#writeOwnedFile(journal, secretPath, `${tunnelSecret}\n`)
          }
          await this.#startIntent(journal, 'tunnel', journal.target.tunnelName)
          const tunnel = await api.createTunnel(journal.target.accountId, {
            name: journal.target.tunnelName,
            tunnelSecret,
          })
          journal.resources.tunnel = { id: tunnel.id, name: tunnel.name, ownership: 'wizard-created' }
          await this.#persistJournal(journal)
          await this.#clearIntent(journal, 'tunnel')
        }
        const tunnel = journal.resources.tunnel
        if (tunnel === undefined) throw new Error('Tunnel journal invariant failed')
        if (tunnelSecret === undefined) {
          try {
            tunnelSecret = (await readFile(secretPath, 'utf8')).trim()
          } catch {
            const credentialsPath = join(this.#config.stateDir, 'cloudflare', `${tunnel.id}.json`)
            const existingCredentials = JSON.parse(await readFile(credentialsPath, 'utf8')) as { TunnelSecret?: unknown }
            if (typeof existingCredentials.TunnelSecret !== 'string') {
              throw new HttpError(409, 'tunnel-secret-missing', 'The local tunnel credential cannot be recovered safely')
            }
            tunnelSecret = existingCredentials.TunnelSecret
          }
        }

        const credentialsPath = join(this.#config.stateDir, 'cloudflare', `${tunnel.id}.json`)
        await this.#writeOwnedFile(journal, credentialsPath, JSON.stringify({
          AccountTag: journal.target.accountId,
          TunnelSecret: tunnelSecret,
          TunnelID: tunnel.id,
        }, null, 2) + '\n')

        if (journal.resources.dns === undefined) {
          await this.#startIntent(journal, 'dns', journal.target.hostname)
          const dns = await api.createDnsRecord(journal.target.zoneId, {
            hostname: journal.target.hostname,
            tunnelId: tunnel.id,
            comment: `Managed by @ruby1304/dsh-remote ${journal.installationId}`,
          })
          journal.resources.dns = {
            id: dns.id,
            name: dns.name,
            zoneId: journal.target.zoneId,
            content: dns.content,
            ownership: 'wizard-created',
          }
          await this.#persistJournal(journal)
          await this.#clearIntent(journal, 'dns')
        }

        if (journal.resources.otpIdp === undefined) {
          const providers = await api.listIdentityProviders(journal.target.accountId)
          const existingOtp = providers.find(provider => provider.type === 'onetimepin')
          if (existingOtp !== undefined) {
            journal.resources.otpIdp = { id: existingOtp.id, name: existingOtp.name, ownership: 'pre-existing' }
            await this.#persistJournal(journal)
          } else {
            await this.#startIntent(journal, 'otp-idp', 'account-level onetimepin')
            const created = await api.createOtpIdentityProvider(journal.target.accountId)
            journal.resources.otpIdp = { id: created.id, name: created.name, ownership: 'retained' }
            await this.#persistJournal(journal)
            await this.#clearIntent(journal, 'otp-idp')
          }
        }
        const otp = journal.resources.otpIdp
        if (otp === undefined) throw new Error('OTP journal invariant failed')

        if (journal.resources.app === undefined) {
          await this.#startIntent(journal, 'app', journal.target.appName)
          const app = await api.createAccessApplication(journal.target.accountId, accessAppPayload(journal.target, otp.id))
          journal.resources.app = { id: app.id, name: app.name ?? journal.target.appName, ownership: 'wizard-created' }
          await this.#persistJournal(journal)
          await this.#clearIntent(journal, 'app')
        }

        if (journal.resources.policy === undefined) {
          await this.#startIntent(journal, 'policy', journal.target.policyName, sha256(JSON.stringify(accessPolicyPayload(journal.target, otp.id))))
          const policy = await api.createAccessPolicy(journal.target.accountId, accessPolicyPayload(journal.target, otp.id))
          journal.resources.policy = { id: policy.id, name: policy.name, ownership: 'wizard-created' }
          await this.#persistJournal(journal)
          await this.#clearIntent(journal, 'policy')
        }
        const app = journal.resources.app
        const policy = journal.resources.policy
        if (app === undefined || policy === undefined) throw new Error('Access journal invariant failed')
        if (app.ownership === 'wizard-created') {
          await api.updateAccessApplication(
            journal.target.accountId,
            app.id,
            accessAppPayload(journal.target, otp.id, policy.id),
          )
        }

        const configPath = join(this.#config.stateDir, 'cloudflare', `config-${tunnel.id}.yml`)
        const configText = stringifyYaml({
          tunnel: tunnel.id,
          'credentials-file': credentialsPath,
          ingress: [
            {
              hostname: journal.target.hostname,
              path: '^/m(?:/.*)?$',
              service: this.#config.localDshOrigin.origin,
            },
            { service: 'http_status:404' },
          ],
        })
        await this.#writeOwnedFile(journal, configPath, configText)

        if (this.#platform === 'darwin') {
          const label = `com.ruby1304.dsh-remote.${sha256(journal.target.hostname).slice(0, 12)}`
          const plistPath = join(this.#homeDir, 'Library', 'LaunchAgents', `${label}.plist`)
          const logsDir = join(this.#config.stateDir, 'logs')
          await mkdir(logsDir, { recursive: true, mode: 0o700 })
          await chmod(logsDir, 0o700)
          const args = launchdArguments(cloudflared.path, configPath, tunnel.id)
          await this.#writeOwnedFile(journal, plistPath, launchdPlist(label, args, logsDir))
          journal.resources.service = {
            label,
            plistPath,
            cloudflaredPath: cloudflared.path,
            arguments: args,
            loaded: journal.resources.service?.loaded ?? false,
          }
          await this.#persistJournal(journal)
          const currentArgs = await this.#loadedArguments(label)
          if (currentArgs !== null && !equalJson(currentArgs, args)) {
            throw new HttpError(409, 'launchd-drift', 'A different launchd job already uses the generated service label')
          }
          if (currentArgs === null) {
            await this.#run('/bin/launchctl', ['bootstrap', `gui/${this.#uid}`, plistPath])
          }
          journal.resources.service.loaded = true
          await this.#persistJournal(journal)
        }

        await this.#settings.setPublicBaseUrl(`https://${journal.target.hostname}`)
        journal.publicBaseUrlSaved = true
        journal.phase = 'completed'
        delete journal.lastError
        await this.#persistJournal(journal)
        await this.#removeOwnedFile(journal, secretPath)
        return {
          phase: journal.phase,
          target: journal.target,
          publicUrl: `https://${journal.target.hostname}/m/`,
          automaticService: this.#platform === 'darwin',
          ...(this.#platform === 'darwin' ? {} : {
            manualCommand: launchdArguments(cloudflared.path, configPath, tunnel.id),
          }),
        }
      } catch (error) {
        journal.phase = 'recovery'
        journal.lastError = errorMessage(error)
        await this.#persistJournal(journal).catch(() => undefined)
        throw error
      }
    })
  }

  async verify(): Promise<Record<string, unknown>> {
    const journal = await this.#requireJournal()
    if (journal.phase !== 'completed') throw new HttpError(409, 'setup-incomplete', 'Finish or recover setup before verification')
    const local = await this.#probeLocal()
    const service = journal.resources.service === undefined
      ? { ok: false, detail: 'Start cloudflared with the generated command on this platform' }
      : await this.#verifyService(journal.resources.service)
    const access = await this.#probeAccessWithPropagation(journal.target.hostname)
    return {
      ready: local.ok && service.ok && access.ok,
      checks: { local, service, access },
      phoneUrl: `https://${journal.target.hostname}/m/`,
      next: access.ok
        ? 'Open the phone URL, complete the email one-time PIN login, then pair the device from this local page.'
        : 'Keep this page open while Cloudflare propagates, then retry verification.',
    }
  }

  async rollback(input: SetupCredential): Promise<Record<string, unknown>> {
    return this.#exclusive(async () => {
      const token = await this.#token(input)
      const api = this.#apiFactory(token)
      const journal = await this.#requireJournal()
      if (journal.phase === 'rolled-back') return { phase: journal.phase, retained: ['OTP identity provider', 'log files', 'journal'] }
      journal.phase = 'rolling-back'
      delete journal.lastError
      await this.#persistJournal(journal)
      try {
        await api.verifyToken()
        await this.#recoverSafeIntents(journal, api)
        if (journal.intents.length > 0) {
          throw new HttpError(409, 'rollback-ambiguous', 'An external create has no persisted resource ID. Safe rollback will not guess ownership or delete anything.')
        }
        const failures = await this.#rollbackPreflight(journal, api)
        if (failures.length > 0) {
          throw new HttpError(409, 'rollback-drift', `Nothing was deleted because ownership or configuration drifted: ${failures.join('; ')}`)
        }

        const service = journal.resources.service
        if (service?.loaded) {
          await this.#run('/bin/launchctl', ['bootout', `gui/${this.#uid}/${service.label}`])
          service.loaded = false
          await this.#persistJournal(journal)
        }
        const app = journal.resources.app
        if (app?.ownership === 'wizard-created') {
          await api.deleteAccessApplication(journal.target.accountId, app.id)
          delete journal.resources.app
          await this.#persistJournal(journal)
        }
        const policy = journal.resources.policy
        if (policy?.ownership === 'wizard-created') {
          await api.deleteAccessPolicy(journal.target.accountId, policy.id)
          delete journal.resources.policy
          await this.#persistJournal(journal)
        }
        const dns = journal.resources.dns
        if (dns?.ownership === 'wizard-created') {
          await api.deleteDnsRecord(dns.zoneId, dns.id)
          delete journal.resources.dns
          await this.#persistJournal(journal)
        }
        const tunnel = journal.resources.tunnel
        if (tunnel?.ownership === 'wizard-created') {
          await api.deleteTunnel(journal.target.accountId, tunnel.id)
          delete journal.resources.tunnel
          await this.#persistJournal(journal)
        }
        for (const file of [...journal.resources.files]) await this.#removeOwnedFile(journal, file.path)
        await this.#settings.clearPublicBaseUrlIf(`https://${journal.target.hostname}`)
        journal.publicBaseUrlSaved = false
        journal.phase = 'rolled-back'
        await this.#persistJournal(journal)
        return {
          phase: journal.phase,
          retained: ['OTP identity provider', 'cloudflared log files', 'setup journal'],
        }
      } catch (error) {
        journal.phase = 'rollback-failed'
        journal.lastError = errorMessage(error)
        await this.#persistJournal(journal).catch(() => undefined)
        throw error
      }
    })
  }

  async #buildPlan(input: SetupPlanRequest, api: CloudflareClient): Promise<SetupPlanResult> {
    const cloudflared = await this.#findCloudflared()
    await this.#ensureLocalOrigin()
    await this.#ensureLoopbackBinding()
    await api.verifyToken()
    const zones = await api.listZones()
    const matchingZones = zones
      .filter(candidate => input.hostname === candidate.name || input.hostname.endsWith(`.${candidate.name}`))
    if (matchingZones.length === 0) {
      throw new HttpError(412, 'cloudflare-zone-missing', 'The hostname is not inside an active zone visible to this token')
    }
    const accounts = uniqueZoneAccounts(matchingZones)
    if (accounts.length === 0) {
      throw new HttpError(502, 'cloudflare-response-invalid', 'Cloudflare returned matching zones without account ownership details')
    }
    const selected = input.accountId === undefined
      ? (accounts.length === 1 ? accounts[0] : undefined)
      : accounts.find(account => account.id === input.accountId)
    if (selected === undefined) {
      return {
        ready: false,
        accounts,
        conflicts: input.accountId === undefined ? ['Choose a Cloudflare account'] : ['The selected account is not visible to this token'],
        actions: [],
        permissions: CLOUDFLARE_TOKEN_PERMISSIONS,
        automaticService: this.#platform === 'darwin',
        cloudflared,
      }
    }
    const zone = matchingZones
      .filter(candidate => zoneAccount(candidate)?.id === selected.id)
      .filter(candidate => input.hostname === candidate.name || input.hostname.endsWith(`.${candidate.name}`))
      .sort((left, right) => right.name.length - left.name.length)[0]
    if (zone === undefined) throw new HttpError(412, 'cloudflare-zone-missing', 'The hostname is not inside an active zone visible to this token')
    const suffix = sha256(`${input.hostname}\0${input.email}`).slice(0, 10)
    const target: ResolvedTarget = {
      accountId: selected.id,
      accountName: selected.name,
      zoneId: zone.id,
      zoneName: zone.name,
      hostname: input.hostname,
      email: input.email,
      tunnelName: `dsh-remote-${input.hostname.replaceAll('.', '-')}-${suffix}`.slice(0, 100),
      appName: `DSH Remote — ${input.hostname} — ${suffix}`,
      policyName: `DSH Remote OTP — ${input.hostname} — ${suffix}`,
    }
    const [tunnels, dns, providers, apps, policies] = await Promise.all([
      api.listTunnels(selected.id),
      api.listDnsRecords(zone.id, input.hostname),
      api.listIdentityProviders(selected.id),
      api.listAccessApplications(selected.id),
      api.listAccessPolicies(selected.id),
    ])
    const conflicts: string[] = []
    if (!isDirectZoneChild(input.hostname, zone.name)) {
      conflicts.push('The one-click wizard requires a hostname exactly one label below the active zone so default Cloudflare TLS covers it')
    }
    if (tunnels.some(tunnel => tunnel.name === target.tunnelName)) conflicts.push('A tunnel already uses the generated wizard name')
    if (dns.length > 0) conflicts.push(`DNS already has ${dns.length} record(s) at ${input.hostname}`)
    if (apps.some(app => app.domain === input.hostname || app.name === target.appName)) conflicts.push('An Access application already uses this hostname or wizard name')
    if (policies.some(policy => policy.name === target.policyName)) conflicts.push('An Access policy already uses the generated wizard name')
    return {
      ready: conflicts.length === 0,
      accounts,
      target,
      conflicts,
      actions: [
        `Create one locally-managed named tunnel for ${input.hostname}`,
        `Create a proxied CNAME exposing only /m to ${this.#config.localDshOrigin.origin}`,
        providers.some(provider => provider.type === 'onetimepin')
          ? 'Reuse the account-level one-time PIN identity provider and always retain it'
          : 'Create an account-level one-time PIN identity provider and always retain it on rollback',
        `Create an Access application plus exact-email OTP policy for ${input.email}`,
        this.#platform === 'darwin'
          ? 'Install and start an exact launchd job using the existing cloudflared binary'
          : 'Write local tunnel files and show the exact cloudflared command for this platform',
        'Save the HTTPS origin for phone pairing',
      ],
      permissions: CLOUDFLARE_TOKEN_PERMISSIONS,
      automaticService: this.#platform === 'darwin',
      cloudflared,
    }
  }

  async #rollbackPreflight(journal: Journal, api: CloudflareClient): Promise<string[]> {
    const failures: string[] = []
    const { target, resources } = journal
    const [tunnels, dnsRecords, apps, policies] = await Promise.all([
      api.listTunnels(target.accountId),
      api.listDnsRecords(target.zoneId, target.hostname),
      api.listAccessApplications(target.accountId),
      api.listAccessPolicies(target.accountId),
    ])
    if (resources.tunnel?.ownership === 'wizard-created') {
      const tunnel = tunnels.find(value => value.id === resources.tunnel!.id)
      if (tunnel === undefined || tunnel.name !== target.tunnelName || tunnel.config_src !== 'local') failures.push('tunnel')
    }
    if (resources.dns?.ownership === 'wizard-created') {
      const dns = dnsRecords.find(value => value.id === resources.dns!.id)
      if (dns === undefined || dns.type !== 'CNAME' || dns.name !== target.hostname ||
        dns.content !== resources.dns.content || dns.proxied !== true) failures.push('DNS record')
    }
    if (resources.app?.ownership === 'wizard-created') {
      const app = apps.find(value => value.id === resources.app!.id)
      const otp = resources.otpIdp
      const policy = resources.policy
      const policyIds = app?.policies?.map(value => value.id).filter((value): value is string => value !== undefined) ?? []
      if (app === undefined || otp === undefined || policy === undefined || app.name !== target.appName ||
        app.type !== 'self_hosted' || app.domain !== target.hostname || app.auto_redirect_to_identity !== true ||
        !equalJson(app.allowed_idps, [otp.id]) || !equalJson(app.destinations, [{ type: 'public', uri: target.hostname }]) ||
        !equalJson(policyIds, [policy.id])) failures.push('Access application or child policy binding')
    }
    if (resources.policy?.ownership === 'wizard-created') {
      const policy = policies.find(value => value.id === resources.policy!.id)
      const otp = resources.otpIdp
      if (policy === undefined || otp === undefined || policy.name !== target.policyName || policy.decision !== 'allow' ||
        !equalJson(policy.include, [{ email: { email: target.email } }]) ||
        !equalJson(policy.require, [{ login_method: { id: otp.id } }])) failures.push('Access policy')
    }
    for (const file of resources.files) {
      try {
        if (sha256(await readFile(file.path)) !== file.sha256) failures.push(`local file ${file.path}`)
      } catch {
        failures.push(`local file ${file.path}`)
      }
    }
    if (resources.service?.loaded) {
      const actual = await this.#loadedArguments(resources.service.label)
      if (actual === null || !equalJson(actual, resources.service.arguments) ||
        resources.service.arguments[0] !== resources.service.cloudflaredPath) failures.push('launchd service')
    }
    return failures
  }

  async #verifyService(service: NonNullable<Journal['resources']['service']>): Promise<{ ok: boolean; detail: string }> {
    const actual = await this.#loadedArguments(service.label)
    const ok = actual !== null && equalJson(actual, service.arguments)
    return { ok, detail: ok ? 'Exact launchd arguments are loaded' : 'The launchd job is missing or drifted' }
  }

  async #probeLocal(): Promise<{ ok: boolean; detail: string }> {
    try {
      const response = await this.#fetch(new URL('/m/', this.#config.localDshOrigin), { redirect: 'manual' })
      return { ok: response.status === 200, detail: `Local /m returned HTTP ${response.status}` }
    } catch {
      return { ok: false, detail: 'Local DSH /m is unreachable' }
    }
  }

  async #probeAccessWithPropagation(hostname: string): Promise<{ ok: boolean; detail: string }> {
    const deadline = this.#monotonicNow() + 95_000
    await this.#sleep(Math.min(5_000, Math.max(0, deadline - this.#monotonicNow())))
    let probes = 0
    let last = 'Cloudflare is still propagating'
    while (this.#monotonicNow() < deadline && probes < 100) {
      probes += 1
      const remaining = deadline - this.#monotonicNow()
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), Math.min(5_000, Math.max(1, remaining)))
      timeout.unref()
      try {
        const response = await this.#fetch(`https://${hostname}/m/`, { redirect: 'manual', signal: controller.signal })
        const location = response.headers.get('location') ?? ''
        if ([301, 302, 303, 307, 308].includes(response.status) &&
          (location.includes('/cdn-cgi/access/') || location.includes('cloudflareaccess.com'))) {
          return { ok: true, detail: `Cloudflare Access challenged the unauthenticated request after ${probes} probe(s)` }
        }
        if (response.status === 200) {
          return { ok: false, detail: 'Public /m returned 200 without an Access challenge; do not pair a phone' }
        }
        last = `Public /m returned HTTP ${response.status}`
      } catch {
        last = 'Public hostname is not reachable yet'
      } finally {
        clearTimeout(timeout)
      }
      const wait = Math.min(1_000, Math.max(0, deadline - this.#monotonicNow()))
      if (wait > 0) await this.#sleep(wait)
    }
    return { ok: false, detail: `${last} after ${probes} probe(s)` }
  }

  async #ensureLocalOrigin(): Promise<void> {
    const result = await this.#probeLocal()
    if (!result.ok) throw new HttpError(412, 'local-dsh-unreachable', result.detail)
  }

  async #ensureLoopbackBinding(): Promise<void> {
    if (this.#platform !== 'darwin') return
    const port = this.#config.localDshOrigin.port || '80'
    const result = await this.#run('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'])
    const listeners = result.stdout.split(/\r?\n/).slice(1).filter(line => line.trim().length > 0)
    if (listeners.length === 0) throw new HttpError(412, 'dsh-listener-missing', `No DSH listener was found on local port ${port}`)
    const unsafe = listeners.some(line =>
      !line.includes(`127.0.0.1:${port}`) && !line.includes(`[::1]:${port}`) && !line.includes(`localhost:${port}`))
    if (unsafe) {
      throw new HttpError(412, 'dsh-not-loopback', 'DSH is listening beyond loopback. Bind it to 127.0.0.1 before creating a tunnel.')
    }
  }

  async #findCloudflared(): Promise<{ path: string; version: string }> {
    const pathCandidates = (process.env.PATH ?? '').split(':').filter(Boolean).map(directory => resolve(directory, 'cloudflared'))
    const candidates = this.#cloudflaredCandidates ?? [...new Set(['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', '/usr/bin/cloudflared', ...pathCandidates])]
    for (const candidate of candidates) {
      try {
        await access(candidate, constants.X_OK)
        const path = await realpath(candidate)
        const result = await this.#run(path, ['--version'])
        const version = result.stdout.trim().slice(0, 200)
        if (version.length > 0) return { path, version }
      } catch {
        // Try the next existing binary without invoking a shell or package manager.
      }
    }
    throw new HttpError(412, 'cloudflared-missing', 'Install cloudflared first; the wizard never downloads or installs binaries')
  }

  async #keychainAvailable(): Promise<boolean> {
    if (this.#platform !== 'darwin' || this.#config.cloudflareApiTokenKeychainService === undefined) return false
    const args = ['find-generic-password', '-s', this.#config.cloudflareApiTokenKeychainService]
    if (this.#config.cloudflareApiTokenKeychainAccount !== undefined) args.push('-a', this.#config.cloudflareApiTokenKeychainAccount)
    try {
      await this.#run('/usr/bin/security', args)
      return true
    } catch {
      return false
    }
  }

  async #token(input: SetupCredential): Promise<string> {
    if (input.credentialSource === 'request') return input.token
    const service = this.#config.cloudflareApiTokenKeychainService
    if (this.#platform !== 'darwin' || service === undefined) {
      throw new HttpError(412, 'keychain-unavailable', 'This plugin has no configured macOS Keychain API Token')
    }
    const args = ['find-generic-password', '-s', service]
    if (this.#config.cloudflareApiTokenKeychainAccount !== undefined) args.push('-a', this.#config.cloudflareApiTokenKeychainAccount)
    args.push('-w')
    const result = await this.#run('/usr/bin/security', args)
    const token = result.stdout.trim()
    if (token.length < 20) throw new HttpError(412, 'keychain-token-invalid', 'The configured Keychain item does not contain an API Token')
    return token
  }

  async #loadedArguments(label: string): Promise<string[] | null> {
    if (this.#platform !== 'darwin') return null
    try {
      const result = await this.#run('/bin/launchctl', ['print', `gui/${this.#uid}/${label}`])
      return parseLaunchdArguments(result.stdout)
    } catch {
      return null
    }
  }

  async #writeOwnedFile(journal: Journal, path: string, content: string): Promise<void> {
    const fingerprint = sha256(content)
    const recorded = journal.resources.files.find(file => file.path === path)
    if (recorded !== undefined) {
      if (recorded.sha256 !== fingerprint || sha256(await readFile(path)) !== fingerprint) {
        throw new HttpError(409, 'owned-file-drift', `Wizard-owned file drifted: ${path}`)
      }
      return
    }
    const existing = await readFile(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (existing !== undefined && sha256(existing) !== fingerprint) {
      throw new HttpError(409, 'file-conflict', `The wizard will not overwrite an existing file: ${path}`)
    }
    await this.#startIntent(journal, 'file', path, fingerprint)
    if (existing === undefined) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const temporary = join(dirname(path), `.dsh-remote-${randomUUID()}.tmp`)
      await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await rename(temporary, path)
      await chmod(path, 0o600)
    }
    journal.resources.files.push({ path, sha256: fingerprint })
    await this.#persistJournal(journal)
    await this.#clearIntent(journal, 'file', path)
  }

  async #removeOwnedFile(journal: Journal, path: string): Promise<void> {
    const index = journal.resources.files.findIndex(file => file.path === path)
    if (index < 0) return
    const file = journal.resources.files[index]!
    try {
      if (sha256(await readFile(path)) !== file.sha256) {
        throw new HttpError(409, 'owned-file-drift', `Wizard-owned file drifted: ${path}`)
      }
      await rm(path, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    journal.resources.files.splice(index, 1)
    await this.#persistJournal(journal)
  }

  async #recoverSafeIntents(journal: Journal, api: CloudflareClient): Promise<void> {
    for (const intent of [...journal.intents]) {
      if (this.#intentHasRecordedResource(journal, intent) || intent.kind === 'otp-idp') {
        journal.intents.splice(journal.intents.indexOf(intent), 1)
        continue
      }
      if (intent.kind === 'file') {
        let existing: Buffer | undefined
        try {
          existing = await readFile(intent.target)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (existing === undefined) {
          journal.intents.splice(journal.intents.indexOf(intent), 1)
        } else if (intent.fingerprint !== undefined && sha256(existing) === intent.fingerprint) {
          if (!journal.resources.files.some(file => file.path === intent.target)) {
            journal.resources.files.push({ path: intent.target, sha256: intent.fingerprint })
          }
          journal.intents.splice(journal.intents.indexOf(intent), 1)
        } else {
          throw new HttpError(409, 'file-intent-drift', `A pending wizard file is ambiguous: ${intent.target}`)
        }
        continue
      }

      let candidates = 0
      if (intent.kind === 'tunnel') {
        candidates = (await api.listTunnels(journal.target.accountId))
          .filter(resource => resource.name === intent.target).length
      } else if (intent.kind === 'dns') {
        candidates = (await api.listDnsRecords(journal.target.zoneId, journal.target.hostname))
          .filter(resource => resource.name === intent.target).length
      } else if (intent.kind === 'app') {
        candidates = (await api.listAccessApplications(journal.target.accountId))
          .filter(resource => resource.name === intent.target && resource.domain === journal.target.hostname).length
      } else if (intent.kind === 'policy') {
        candidates = (await api.listAccessPolicies(journal.target.accountId))
          .filter(resource => resource.name === intent.target).length
      }
      if (candidates === 0) journal.intents.splice(journal.intents.indexOf(intent), 1)
    }
    await this.#persistJournal(journal)
  }

  #intentHasRecordedResource(journal: Journal, intent: Intent): boolean {
    if (intent.kind === 'tunnel') return journal.resources.tunnel !== undefined
    if (intent.kind === 'dns') return journal.resources.dns !== undefined
    if (intent.kind === 'otp-idp') return journal.resources.otpIdp !== undefined
    if (intent.kind === 'app') return journal.resources.app !== undefined
    if (intent.kind === 'policy') return journal.resources.policy !== undefined
    return journal.resources.files.some(file => file.path === intent.target)
  }

  async #startIntent(journal: Journal, kind: Intent['kind'], target: string, fingerprint?: string): Promise<void> {
    if (journal.intents.some(intent => intent.kind === kind && intent.target === target)) return
    journal.intents.push({ kind, target, startedAt: this.#now(), ...(fingerprint === undefined ? {} : { fingerprint }) })
    await this.#persistJournal(journal)
  }

  async #clearIntent(journal: Journal, kind: Intent['kind'], target?: string): Promise<void> {
    journal.intents = journal.intents.filter(intent => intent.kind !== kind || (target !== undefined && intent.target !== target))
    await this.#persistJournal(journal)
  }

  async #loadJournal(): Promise<Journal | null> {
    try {
      return journalSchema.parse(JSON.parse(await readFile(this.#config.setupJournalPath, 'utf8')) as unknown)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async #requireJournal(): Promise<Journal> {
    const journal = await this.#loadJournal()
    if (journal === null) throw new HttpError(409, 'setup-missing', 'There is no Cloudflare setup journal')
    return journal
  }

  async #persistJournal(journal: Journal): Promise<void> {
    journal.updatedAt = this.#now()
    journalSchema.parse(journal)
    const directory = dirname(this.#config.setupJournalPath)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await chmod(directory, 0o700)
    const temporary = join(directory, `.setup-${randomUUID()}.tmp`)
    await writeFile(temporary, JSON.stringify(journal, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await rename(temporary, this.#config.setupJournalPath)
    await chmod(this.#config.setupJournalPath, 0o600)
  }

  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#busy) throw new HttpError(409, 'setup-busy', 'Another setup operation is already running')
    this.#busy = true
    try {
      return await operation()
    } finally {
      this.#busy = false
    }
  }
}
