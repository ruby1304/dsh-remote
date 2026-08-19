import { HttpError } from '../http.js'

interface Envelope<T> {
  success?: boolean
  result?: T
  errors?: Array<{ code?: number; message?: string }>
  result_info?: { page?: number; total_pages?: number }
}

export interface CloudflareAccount { id: string; name: string }
export interface CloudflareZone { id: string; name: string; status?: string; account?: { id?: string } }
export interface CloudflareTunnel { id: string; name: string; config_src?: string; deleted_at?: string | null; status?: string }
export interface CloudflareDnsRecord { id: string; type: string; name: string; content: string; proxied?: boolean }
export interface CloudflareIdentityProvider { id: string; type: string; name: string }
export interface CloudflareAccessPolicy {
  id: string
  name: string
  decision: string
  include?: unknown[]
  require?: unknown[]
  app_count?: number
}
export interface CloudflareAccessApplication {
  id: string
  name?: string
  type: string
  domain?: string
  allowed_idps?: string[]
  auto_redirect_to_identity?: boolean
  destinations?: Array<{ type?: string; uri?: string }>
  policies?: Array<{ id?: string; precedence?: number }>
}

type FetchLike = typeof fetch

export interface CloudflareClient {
  verifyToken(): Promise<void>
  listAccounts(): Promise<CloudflareAccount[]>
  listZones(accountId: string): Promise<CloudflareZone[]>
  listTunnels(accountId: string): Promise<CloudflareTunnel[]>
  getTunnel(accountId: string, tunnelId: string): Promise<CloudflareTunnel>
  createTunnel(accountId: string, body: { name: string; tunnelSecret: string }): Promise<CloudflareTunnel>
  deleteTunnel(accountId: string, tunnelId: string): Promise<void>
  listDnsRecords(zoneId: string, hostname: string): Promise<CloudflareDnsRecord[]>
  getDnsRecord(zoneId: string, recordId: string): Promise<CloudflareDnsRecord>
  createDnsRecord(zoneId: string, body: { hostname: string; tunnelId: string; comment: string }): Promise<CloudflareDnsRecord>
  deleteDnsRecord(zoneId: string, recordId: string): Promise<void>
  listIdentityProviders(accountId: string): Promise<CloudflareIdentityProvider[]>
  createOtpIdentityProvider(accountId: string): Promise<CloudflareIdentityProvider>
  listAccessApplications(accountId: string): Promise<CloudflareAccessApplication[]>
  getAccessApplication(accountId: string, appId: string): Promise<CloudflareAccessApplication>
  createAccessApplication(accountId: string, body: Record<string, unknown>): Promise<CloudflareAccessApplication>
  updateAccessApplication(accountId: string, appId: string, body: Record<string, unknown>): Promise<CloudflareAccessApplication>
  deleteAccessApplication(accountId: string, appId: string): Promise<void>
  listAccessPolicies(accountId: string): Promise<CloudflareAccessPolicy[]>
  getAccessPolicy(accountId: string, policyId: string): Promise<CloudflareAccessPolicy>
  createAccessPolicy(accountId: string, body: Record<string, unknown>): Promise<CloudflareAccessPolicy>
  deleteAccessPolicy(accountId: string, policyId: string): Promise<void>
}

function id(value: string): string {
  return encodeURIComponent(value)
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : []
}

export class CloudflareApi implements CloudflareClient {
  readonly #token: string
  readonly #fetch: FetchLike
  readonly #baseUrl: string

  constructor(token: string, options: { fetch?: FetchLike; baseUrl?: string } = {}) {
    this.#token = token
    this.#fetch = options.fetch ?? fetch
    this.#baseUrl = options.baseUrl ?? 'https://api.cloudflare.com/client/v4'
  }

  async verifyToken(): Promise<void> {
    await this.#request('GET', '/user/tokens/verify')
  }

  async listAccounts(): Promise<CloudflareAccount[]> {
    return this.#list<CloudflareAccount>('/accounts')
  }

  async listZones(accountId: string): Promise<CloudflareZone[]> {
    return this.#list<CloudflareZone>(`/zones?account.id=${id(accountId)}&status=active`)
  }

  async listTunnels(accountId: string): Promise<CloudflareTunnel[]> {
    return this.#list<CloudflareTunnel>(`/accounts/${id(accountId)}/cfd_tunnel?is_deleted=false`)
  }

  async getTunnel(accountId: string, tunnelId: string): Promise<CloudflareTunnel> {
    return this.#request('GET', `/accounts/${id(accountId)}/cfd_tunnel/${id(tunnelId)}`)
  }

  async createTunnel(accountId: string, body: { name: string; tunnelSecret: string }): Promise<CloudflareTunnel> {
    return this.#request('POST', `/accounts/${id(accountId)}/cfd_tunnel`, {
      name: body.name,
      config_src: 'local',
      tunnel_secret: body.tunnelSecret,
    })
  }

  async deleteTunnel(accountId: string, tunnelId: string): Promise<void> {
    await this.#request('DELETE', `/accounts/${id(accountId)}/cfd_tunnel/${id(tunnelId)}`)
  }

  async listDnsRecords(zoneId: string, hostname: string): Promise<CloudflareDnsRecord[]> {
    return this.#list<CloudflareDnsRecord>(`/zones/${id(zoneId)}/dns_records?name.exact=${id(hostname)}`)
  }

  async getDnsRecord(zoneId: string, recordId: string): Promise<CloudflareDnsRecord> {
    return this.#request('GET', `/zones/${id(zoneId)}/dns_records/${id(recordId)}`)
  }

  async createDnsRecord(zoneId: string, body: { hostname: string; tunnelId: string; comment: string }): Promise<CloudflareDnsRecord> {
    return this.#request('POST', `/zones/${id(zoneId)}/dns_records`, {
      type: 'CNAME',
      name: body.hostname,
      content: `${body.tunnelId}.cfargotunnel.com`,
      proxied: true,
      ttl: 1,
      comment: body.comment,
    })
  }

  async deleteDnsRecord(zoneId: string, recordId: string): Promise<void> {
    await this.#request('DELETE', `/zones/${id(zoneId)}/dns_records/${id(recordId)}`)
  }

  async listIdentityProviders(accountId: string): Promise<CloudflareIdentityProvider[]> {
    const providers = await this.#list<Partial<CloudflareIdentityProvider>>(`/accounts/${id(accountId)}/access/identity_providers`)
    return providers.flatMap(provider => {
      if (typeof provider.id !== 'string' || typeof provider.type !== 'string') return []
      const supplied = typeof provider.name === 'string' ? provider.name.trim() : ''
      return [{
        id: provider.id,
        type: provider.type,
        name: supplied || (provider.type === 'onetimepin' ? 'DSH Remote One-time PIN' : `${provider.type} identity provider`),
      }]
    })
  }

  async createOtpIdentityProvider(accountId: string): Promise<CloudflareIdentityProvider> {
    const provider = await this.#request<Partial<CloudflareIdentityProvider>>('POST', `/accounts/${id(accountId)}/access/identity_providers`, {
      type: 'onetimepin',
      name: 'DSH Remote One-time PIN',
      config: {},
    })
    if (typeof provider.id !== 'string' || provider.type !== 'onetimepin') {
      throw new HttpError(502, 'cloudflare-response-invalid', 'Cloudflare returned an invalid one-time PIN identity provider')
    }
    return { id: provider.id, type: provider.type, name: provider.name?.trim() || 'DSH Remote One-time PIN' }
  }

  async listAccessApplications(accountId: string): Promise<CloudflareAccessApplication[]> {
    return this.#list<CloudflareAccessApplication>(`/accounts/${id(accountId)}/access/apps`)
  }

  async getAccessApplication(accountId: string, appId: string): Promise<CloudflareAccessApplication> {
    return this.#request('GET', `/accounts/${id(accountId)}/access/apps/${id(appId)}`)
  }

  async createAccessApplication(accountId: string, body: Record<string, unknown>): Promise<CloudflareAccessApplication> {
    return this.#request('POST', `/accounts/${id(accountId)}/access/apps`, body)
  }

  async updateAccessApplication(accountId: string, appId: string, body: Record<string, unknown>): Promise<CloudflareAccessApplication> {
    return this.#request('PUT', `/accounts/${id(accountId)}/access/apps/${id(appId)}`, body)
  }

  async deleteAccessApplication(accountId: string, appId: string): Promise<void> {
    await this.#request('DELETE', `/accounts/${id(accountId)}/access/apps/${id(appId)}`)
  }

  async listAccessPolicies(accountId: string): Promise<CloudflareAccessPolicy[]> {
    return this.#list<CloudflareAccessPolicy>(`/accounts/${id(accountId)}/access/policies`)
  }

  async getAccessPolicy(accountId: string, policyId: string): Promise<CloudflareAccessPolicy> {
    return this.#request('GET', `/accounts/${id(accountId)}/access/policies/${id(policyId)}`)
  }

  async createAccessPolicy(accountId: string, body: Record<string, unknown>): Promise<CloudflareAccessPolicy> {
    return this.#request('POST', `/accounts/${id(accountId)}/access/policies`, body)
  }

  async deleteAccessPolicy(accountId: string, policyId: string): Promise<void> {
    await this.#request('DELETE', `/accounts/${id(accountId)}/access/policies/${id(policyId)}`)
  }

  async #list<T>(path: string): Promise<T[]> {
    const separator = path.includes('?') ? '&' : '?'
    const items: T[] = []
    for (let page = 1; page <= 10; page += 1) {
      const envelope = await this.#envelope<T[]>('GET', `${path}${separator}page=${page}&per_page=50`)
      items.push(...asArray<T>(envelope.result))
      const totalPages = envelope.result_info?.total_pages ?? page
      if (page >= totalPages) return items
    }
    throw new HttpError(502, 'cloudflare-pagination-limit', 'Cloudflare returned too many pages for the setup wizard')
  }

  async #request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const envelope = await this.#envelope<T>(method, path, body)
    if (envelope.result === undefined) {
      throw new HttpError(502, 'cloudflare-response-invalid', 'Cloudflare returned no result')
    }
    return envelope.result
  }

  async #envelope<T>(method: string, path: string, body?: unknown): Promise<Envelope<T>> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15_000)
    timeout.unref()
    let response: Response
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.#token}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      })
    } catch (error) {
      const message = error instanceof Error && error.name === 'AbortError'
        ? 'Cloudflare API request timed out'
        : 'Cloudflare API request failed'
      throw new HttpError(502, 'cloudflare-unreachable', message)
    } finally {
      clearTimeout(timeout)
    }
    let envelope: Envelope<T>
    try {
      envelope = await response.json() as Envelope<T>
    } catch {
      throw new HttpError(502, 'cloudflare-response-invalid', 'Cloudflare returned a non-JSON response')
    }
    if (!response.ok || envelope.success !== true) {
      const raw = envelope.errors?.map(error => error.message).filter((value): value is string => Boolean(value)).join('; ')
      const safe = (raw || `Cloudflare API rejected the request with HTTP ${response.status}`)
        .split(this.#token).join('[redacted]').slice(0, 500)
      const status = response.status === 401 || response.status === 403 ? 412 : 502
      throw new HttpError(status, 'cloudflare-rejected', safe)
    }
    return envelope
  }
}
