import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'

const storedSettingsSchema = z.object({
  schemaVersion: z.literal(1),
  publicBaseUrl: z.string().url().optional(),
}).strict()

export class RuntimeSettings {
  readonly #path: string
  readonly #configuredPublicBaseUrl: URL | undefined
  #storedPublicBaseUrl: URL | undefined

  constructor(path: string, configuredPublicBaseUrl: URL | undefined) {
    this.#path = path
    this.#configuredPublicBaseUrl = configuredPublicBaseUrl
  }

  get publicBaseUrl(): URL | undefined {
    return this.#storedPublicBaseUrl ?? this.#configuredPublicBaseUrl
  }

  async start(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.#path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const value = storedSettingsSchema.parse(JSON.parse(text) as unknown)
    this.#storedPublicBaseUrl = value.publicBaseUrl === undefined ? undefined : this.#normalize(value.publicBaseUrl)
  }

  async setPublicBaseUrl(value: string): Promise<void> {
    this.#storedPublicBaseUrl = this.#normalize(value)
    await this.#persist()
  }

  async clearPublicBaseUrlIf(origin: string): Promise<boolean> {
    if (this.#storedPublicBaseUrl?.origin !== origin) return false
    this.#storedPublicBaseUrl = undefined
    await this.#persist()
    return true
  }

  #normalize(value: string): URL {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('Stored publicBaseUrl is not a safe HTTPS origin')
    }
    if (url.pathname !== '/' && url.pathname !== '') throw new Error('Stored publicBaseUrl must not contain a path')
    url.pathname = '/'
    return url
  }

  async #persist(): Promise<void> {
    const directory = dirname(this.#path)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await chmod(directory, 0o700)
    const temporary = join(directory, `.runtime-${randomUUID()}.tmp`)
    const body = JSON.stringify({
      schemaVersion: 1,
      ...(this.#storedPublicBaseUrl === undefined ? {} : { publicBaseUrl: this.#storedPublicBaseUrl.origin }),
    }, null, 2) + '\n'
    await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await rename(temporary, this.#path)
    await chmod(this.#path, 0o600)
  }
}
