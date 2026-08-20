import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseConfig } from '../src/config.js'
import { RuntimeSettings } from '../src/settings.js'
import type {
  CloudflareAccessApplication,
  CloudflareAccessPolicy,
  CloudflareClient,
  CloudflareDnsRecord,
  CloudflareIdentityProvider,
  CloudflareTunnel,
} from '../src/setup/cloudflare.js'
import { CloudflareSetupService } from '../src/setup/service.js'

const roots: string[] = []
const ACCOUNT_ID = 'a'.repeat(32)
const ZONE_ID = 'b'.repeat(32)
const TOKEN = 'test-token-that-is-never-persisted-123456'

class FakeCloudflare implements CloudflareClient {
  readonly calls: string[] = []
  readonly zones = [{
    id: ZONE_ID,
    name: 'example.test',
    status: 'active',
    account: { id: ACCOUNT_ID, name: 'Test account' },
  }]
  readonly tunnels: CloudflareTunnel[] = []
  readonly dns: CloudflareDnsRecord[] = []
  readonly idps: CloudflareIdentityProvider[] = []
  readonly apps: CloudflareAccessApplication[] = []
  readonly policies: CloudflareAccessPolicy[] = []
  failNextAppUpdate = false
  failNextTunnelCreate: 'before' | 'after' | null = null

  async verifyToken() { this.calls.push('verify') }
  async listZones() { this.calls.push('list-zones'); return [...this.zones] }
  async listTunnels() { this.calls.push('list-tunnels'); return [...this.tunnels] }
  async getTunnel(_accountId: string, tunnelId: string) { return this.tunnels.find(item => item.id === tunnelId)! }
  async createTunnel(_accountId: string, body: { name: string }) {
    this.calls.push('create-tunnel')
    if (this.failNextTunnelCreate === 'before') {
      this.failNextTunnelCreate = null
      throw new Error('simulated failure before tunnel create')
    }
    const tunnel = { id: 'tunnel-id', name: body.name, config_src: 'local', status: 'inactive' }
    this.tunnels.push(tunnel)
    if (this.failNextTunnelCreate === 'after') {
      this.failNextTunnelCreate = null
      throw new Error('simulated lost tunnel create response')
    }
    return tunnel
  }
  async deleteTunnel(_accountId: string, tunnelId: string) {
    this.calls.push('delete-tunnel')
    this.tunnels.splice(this.tunnels.findIndex(item => item.id === tunnelId), 1)
  }
  async listDnsRecords() { this.calls.push('list-dns'); return [...this.dns] }
  async getDnsRecord(_zoneId: string, recordId: string) { return this.dns.find(item => item.id === recordId)! }
  async createDnsRecord(_zoneId: string, body: { hostname: string; tunnelId: string }) {
    this.calls.push('create-dns')
    const record = {
      id: 'dns-id',
      type: 'CNAME',
      name: body.hostname,
      content: `${body.tunnelId}.cfargotunnel.com`,
      proxied: true,
    }
    this.dns.push(record)
    return record
  }
  async deleteDnsRecord(_zoneId: string, recordId: string) {
    this.calls.push('delete-dns')
    this.dns.splice(this.dns.findIndex(item => item.id === recordId), 1)
  }
  async listIdentityProviders() { this.calls.push('list-idps'); return [...this.idps] }
  async createOtpIdentityProvider() {
    this.calls.push('create-idp')
    const idp = { id: 'otp-id', type: 'onetimepin', name: 'DSH Remote One-time PIN' }
    this.idps.push(idp)
    return idp
  }
  async listAccessApplications() { this.calls.push('list-apps'); return [...this.apps] }
  async getAccessApplication(_accountId: string, appId: string) { return this.apps.find(item => item.id === appId)! }
  async createAccessApplication(_accountId: string, body: Record<string, unknown>) {
    this.calls.push('create-app')
    const app = { id: 'app-id', ...body } as CloudflareAccessApplication
    this.apps.push(app)
    return app
  }
  async updateAccessApplication(_accountId: string, appId: string, body: Record<string, unknown>) {
    this.calls.push('update-app')
    if (this.failNextAppUpdate) {
      this.failNextAppUpdate = false
      throw new Error('simulated link failure')
    }
    const index = this.apps.findIndex(item => item.id === appId)
    const app = { id: appId, ...body } as CloudflareAccessApplication
    this.apps[index] = app
    return app
  }
  async deleteAccessApplication(_accountId: string, appId: string) {
    this.calls.push('delete-app')
    this.apps.splice(this.apps.findIndex(item => item.id === appId), 1)
  }
  async listAccessPolicies() { this.calls.push('list-policies'); return [...this.policies] }
  async getAccessPolicy(_accountId: string, policyId: string) { return this.policies.find(item => item.id === policyId)! }
  async createAccessPolicy(_accountId: string, body: Record<string, unknown>) {
    this.calls.push('create-policy')
    const policy = { id: 'policy-id', ...body } as CloudflareAccessPolicy
    this.policies.push(policy)
    return policy
  }
  async deleteAccessPolicy(_accountId: string, policyId: string) {
    this.calls.push('delete-policy')
    this.policies.splice(this.policies.findIndex(item => item.id === policyId), 1)
  }
}

async function harness(options: {
  cloudflare?: FakeCloudflare
  platform?: NodeJS.Platform
  keychain?: boolean
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-remote-setup-'))
  roots.push(root)
  const cloudflaredCandidate = join(root, 'cloudflared')
  await writeFile(cloudflaredCandidate, '#!/bin/sh\n', 'utf8')
  await chmod(cloudflaredCandidate, 0o755)
  const cloudflared = await realpath(cloudflaredCandidate)
  const config = parseConfig({
    stateDir: join(root, 'state'),
    localDshOrigin: 'http://127.0.0.1:3080',
    ...(options.keychain ? {
      cloudflareApiTokenKeychainService: 'cloudflare-api-token-test',
      cloudflareApiTokenKeychainAccount: 'ruby-test',
    } : {}),
  })
  const settings = new RuntimeSettings(config.runtimeSettingsPath, config.publicBaseUrl)
  await settings.start()
  const cloudflare = options.cloudflare ?? new FakeCloudflare()
  const commands: Array<{ file: string; args: string[] }> = []
  let loadedArguments: string[] | null = null
  const runCommand = vi.fn(async (file: string, args: string[]) => {
    commands.push({ file, args })
    if (file === cloudflared) return { stdout: 'cloudflared version 2026.8.0', stderr: '' }
    if (file === '/usr/bin/security') {
      return { stdout: args.includes('-w') ? `${TOKEN}\n` : '', stderr: '' }
    }
    if (file === '/usr/sbin/lsof') {
      return { stdout: 'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nnode 123 ruby 21u IPv4 0x0 0t0 TCP 127.0.0.1:3080 (LISTEN)\n', stderr: '' }
    }
    if (file === '/bin/launchctl' && args[0] === 'bootstrap') {
      const journal = JSON.parse(await readFile(config.setupJournalPath, 'utf8')) as {
        resources: { service: { arguments: string[] } }
      }
      loadedArguments = journal.resources.service.arguments
      return { stdout: '', stderr: '' }
    }
    if (file === '/bin/launchctl' && args[0] === 'print') {
      if (loadedArguments === null) throw new Error('not loaded')
      return { stdout: `arguments = {\n${loadedArguments.map(value => `\t${value}`).join('\n')}\n}\n`, stderr: '' }
    }
    if (file === '/bin/launchctl' && args[0] === 'bootout') {
      loadedArguments = null
      return { stdout: '', stderr: '' }
    }
    throw new Error(`unexpected command ${file} ${args.join(' ')}`)
  })
  const fakeFetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.origin === config.localDshOrigin.origin) return new Response('<!doctype html>', { status: 200 })
    return new Response('', { status: 302, headers: { location: `https://${url.hostname}/cdn-cgi/access/login` } })
  }) as unknown as typeof fetch
  const service = new CloudflareSetupService({
    config,
    settings,
    apiFactory: () => cloudflare,
    runCommand,
    fetch: fakeFetch,
    platform: options.platform ?? 'linux',
    homeDir: root,
    uid: 501,
    cloudflaredCandidates: [cloudflared],
  })
  return { root, config, settings, cloudflare, service, commands, runCommand, cloudflared }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const requestCredential = { credentialSource: 'request' as const, token: TOKEN }
const target = { hostname: 'remote.example.test', email: 'ruby@example.test' }

describe('Cloudflare setup wizard', () => {
  it('retries a pending external create only when an exact read-back finds no candidate', async () => {
    const cloudflare = new FakeCloudflare()
    cloudflare.failNextTunnelCreate = 'before'
    const test = await harness({ cloudflare })

    await expect(test.service.apply({ ...target, ...requestCredential, confirmation: target.hostname }))
      .rejects.toThrow('simulated failure before tunnel create')
    await expect(test.service.apply({ ...target, ...requestCredential, confirmation: target.hostname }))
      .resolves.toMatchObject({ phase: 'completed' })
    expect(cloudflare.calls.filter(call => call === 'create-tunnel')).toHaveLength(2)
  })

  it('keeps a pending external create ambiguous when exact read-back finds a candidate', async () => {
    const cloudflare = new FakeCloudflare()
    cloudflare.failNextTunnelCreate = 'after'
    const test = await harness({ cloudflare })

    await expect(test.service.apply({ ...target, ...requestCredential, confirmation: target.hostname }))
      .rejects.toThrow('simulated lost tunnel create response')
    await expect(test.service.apply({ ...target, ...requestCredential, confirmation: target.hostname }))
      .rejects.toMatchObject({ code: 'ambiguous-create' })
    expect(cloudflare.calls.filter(call => call === 'create-tunnel')).toHaveLength(1)
  })

  it('asks for an account only when matching zones belong to more than one account', async () => {
    const cloudflare = new FakeCloudflare()
    cloudflare.zones.push({
      id: 'c'.repeat(32),
      name: 'example.test',
      status: 'active',
      account: { id: 'd'.repeat(32), name: 'Second account' },
    })
    const test = await harness({ cloudflare })

    const unresolved = await test.service.plan({ ...target, ...requestCredential })
    expect(unresolved).toMatchObject({
      ready: false,
      conflicts: ['Choose a Cloudflare account'],
      accounts: [
        { id: 'd'.repeat(32), name: 'Second account' },
        { id: ACCOUNT_ID, name: 'Test account' },
      ],
    })

    const selected = await test.service.plan({ ...target, ...requestCredential, accountId: ACCOUNT_ID })
    expect(selected).toMatchObject({
      ready: true,
      target: { accountId: ACCOUNT_ID, zoneId: ZONE_ID },
    })
  })

  it('rejects a deeper hostname that default Cloudflare Universal SSL cannot cover', async () => {
    const test = await harness()
    const plan = await test.service.plan({
      ...requestCredential,
      hostname: 'remote.tools.example.test',
      email: target.email,
    })
    expect(plan.ready).toBe(false)
    expect(plan.conflicts).toContain(
      'The one-click wizard requires a hostname exactly one label below the active zone so default Cloudflare TLS covers it',
    )
  })

  it('plans and applies a least-exposure tunnel, exact-email OTP Access policy, and private files', async () => {
    const test = await harness()
    const plan = await test.service.plan({ ...target, ...requestCredential })
    expect(plan.ready).toBe(true)
    expect(plan.actions).toEqual(expect.arrayContaining([
      expect.stringContaining('only /m'),
      expect.stringContaining('exact-email OTP'),
    ]))

    const applied = await test.service.apply({ ...target, ...requestCredential, confirmation: target.hostname })
    expect(applied).toMatchObject({ phase: 'completed', publicUrl: 'https://remote.example.test/m/' })
    expect(test.cloudflare.calls.filter(call => call.startsWith('create-'))).toEqual([
      'create-tunnel', 'create-dns', 'create-idp', 'create-app', 'create-policy',
    ])
    expect(test.cloudflare.calls.indexOf('update-app')).toBeGreaterThan(test.cloudflare.calls.indexOf('create-policy'))
    expect(test.cloudflare.policies[0]).toMatchObject({
      decision: 'allow',
      include: [{ email: { email: target.email } }],
      require: [{ login_method: { id: 'otp-id' } }],
    })
    expect(test.cloudflare.apps[0]).toMatchObject({
      domain: target.hostname,
      destinations: [{ type: 'public', uri: target.hostname }],
      allowed_idps: ['otp-id'],
      auto_redirect_to_identity: true,
      policies: [{ id: 'policy-id', precedence: 1 }],
    })

    const journalText = await readFile(test.config.setupJournalPath, 'utf8')
    expect(journalText).not.toContain(TOKEN)
    expect(test.settings.publicBaseUrl?.origin).toBe('https://remote.example.test')
    const journal = JSON.parse(journalText) as { resources: { files: Array<{ path: string }> } }
    const configPath = journal.resources.files.map(file => file.path).find(path => path.endsWith('.yml'))!
    const tunnelConfig = await readFile(configPath, 'utf8')
    expect(tunnelConfig).toContain('^/m(?:/.*)?$')
    expect(tunnelConfig).toContain('http_status:404')
    expect(tunnelConfig).not.toContain('httpHostHeader')
  })

  it('persists app and policy ownership before activation and retries without duplicates', async () => {
    const cloudflare = new FakeCloudflare()
    cloudflare.failNextAppUpdate = true
    const test = await harness({ cloudflare })
    await expect(test.service.apply({ ...target, ...requestCredential, confirmation: target.hostname })).rejects.toThrow()
    const failed = JSON.parse(await readFile(test.config.setupJournalPath, 'utf8')) as {
      phase: string
      resources: { app?: { id: string }; policy?: { id: string } }
    }
    expect(failed).toMatchObject({
      phase: 'recovery',
      resources: { app: { id: 'app-id' }, policy: { id: 'policy-id' } },
    })
    await test.service.apply({ ...target, ...requestCredential, confirmation: target.hostname })
    expect(cloudflare.calls.filter(call => call === 'create-app')).toHaveLength(1)
    expect(cloudflare.calls.filter(call => call === 'create-policy')).toHaveLength(1)
    expect(cloudflare.calls.filter(call => call === 'update-app')).toHaveLength(2)
  })

  it('does zero deletion when a wizard-owned cloud resource drifts', async () => {
    const test = await harness()
    await test.service.apply({ ...target, ...requestCredential, confirmation: target.hostname })
    test.cloudflare.dns[0]!.content = 'changed.example.test'
    await expect(test.service.rollback(requestCredential)).rejects.toMatchObject({ code: 'rollback-drift' })
    expect(test.cloudflare.calls.filter(call => call.startsWith('delete-'))).toEqual([])
    const journal = JSON.parse(await readFile(test.config.setupJournalPath, 'utf8')) as { phase: string }
    expect(journal.phase).toBe('rollback-failed')
  })

  it('refuses rollback when a create intent has no persisted ID but exact read-back finds a candidate', async () => {
    const test = await harness()
    await test.service.apply({ ...target, ...requestCredential, confirmation: target.hostname })
    const journal = JSON.parse(await readFile(test.config.setupJournalPath, 'utf8')) as {
      phase: string
      intents: unknown[]
      resources: { app?: unknown }
    }
    journal.phase = 'recovery'
    delete journal.resources.app
    journal.intents.push({ kind: 'app', target: test.cloudflare.apps[0]!.name!, startedAt: Date.now() })
    await writeFile(test.config.setupJournalPath, JSON.stringify(journal, null, 2) + '\n', { mode: 0o600 })
    await expect(test.service.rollback(requestCredential)).rejects.toMatchObject({ code: 'rollback-ambiguous' })
    expect(test.cloudflare.calls.filter(call => call.startsWith('delete-'))).toEqual([])
  })

  it('uses metadata-only Keychain status and adds -w only for an actual plan', async () => {
    const test = await harness({ platform: 'darwin', keychain: true })
    const status = await test.service.status()
    expect(status).toMatchObject({
      credentialSources: { keychain: { available: true } },
    })
    const statusSecurity = test.commands.filter(command => command.file === '/usr/bin/security')
    expect(statusSecurity).toHaveLength(1)
    expect(statusSecurity[0]!.args).not.toContain('-w')

    await test.service.plan({ ...target, credentialSource: 'keychain' })
    const actualRead = test.commands.filter(command => command.file === '/usr/bin/security').at(-1)!
    expect(actualRead.args).toEqual([
      'find-generic-password', '-s', 'cloudflare-api-token-test', '-a', 'ruby-test', '-w',
    ])
    expect(JSON.stringify(await test.service.status())).not.toContain(TOKEN)
  })

  it('loads and removes an exact launchd job while always retaining OTP', async () => {
    const test = await harness({ platform: 'darwin' })
    await test.service.apply({ ...target, ...requestCredential, confirmation: target.hostname })
    const bootstrap = test.commands.find(command => command.file === '/bin/launchctl' && command.args[0] === 'bootstrap')
    expect(bootstrap).toBeDefined()
    const journal = JSON.parse(await readFile(test.config.setupJournalPath, 'utf8')) as {
      resources: { service: { arguments: string[]; cloudflaredPath: string } }
    }
    expect(journal.resources.service.arguments).toEqual([
      test.cloudflared,
      'tunnel',
      '--no-autoupdate',
      '--config',
      expect.stringContaining('config-tunnel-id.yml'),
      'run',
      'tunnel-id',
    ])
    expect(journal.resources.service.arguments[0]).toBe(journal.resources.service.cloudflaredPath)

    const result = await test.service.rollback(requestCredential)
    expect(result).toMatchObject({ phase: 'rolled-back', retained: expect.arrayContaining(['OTP identity provider']) })
    expect(test.cloudflare.idps).toHaveLength(1)
    expect(test.cloudflare.apps).toHaveLength(0)
    expect(test.cloudflare.policies).toHaveLength(0)
    expect(test.cloudflare.dns).toHaveLength(0)
    expect(test.cloudflare.tunnels).toHaveLength(0)
    expect(test.settings.publicBaseUrl).toBeUndefined()
  })
})
