import type { Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-host-apiproxy'
import '@deepseek-ai/dsh-host-webserver'
import { MobileBridge } from './bridge.js'
import { parseConfig, type RemoteConfigInput } from './config.js'
import { PairingService } from './pairing.js'
import { registerRoutes } from './routes.js'
import { RuntimeSettings } from './settings.js'
import { CloudflareSetupService } from './setup/service.js'
import { VERSION } from './version.js'

export const name = 'dsh-remote'
export const inject = ['apiProxy', 'webServer']

export function apply(ctx: Context, input: RemoteConfigInput = {}): void {
  const config = parseConfig(input)
  ctx.effect(async () => {
    const pairing = new PairingService({
      storePath: config.deviceStorePath,
      pairingTtlMs: config.pairingTtlMs,
      deviceTtlMs: config.deviceTtlMs,
    })
    await pairing.start()
    const settings = new RuntimeSettings(config.runtimeSettingsPath, config.publicBaseUrl)
    await settings.start()
    const setup = new CloudflareSetupService({ config, settings })
    const bridge = new MobileBridge(ctx.apiProxy, config.maxPromptChars)
    const disposeRoutes = registerRoutes({
      webServer: ctx.webServer,
      config,
      pairing,
      bridge,
      settings,
      setup,
      version: VERSION,
    })
    return async () => {
      disposeRoutes()
      await pairing.close()
    }
  }, 'dsh-remote: routes and device state')
}

export { MobileBridge, InteractionRegistry } from './bridge.js'
export { parseConfig } from './config.js'
export type { RemoteConfig, RemoteConfigInput } from './config.js'
export * from './contract.js'
export { DEVICE_COOKIE, PairingService } from './pairing.js'
export { registerRoutes } from './routes.js'
export { RuntimeSettings } from './settings.js'
export { CloudflareApi } from './setup/cloudflare.js'
export * from './setup/contract.js'
export { CloudflareSetupService } from './setup/service.js'
export { VERSION } from './version.js'
