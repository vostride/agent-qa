import type { AppiumServer } from '@vostride/agent-qa-appium-runtime'
import type {
  PlatformConfig,
  RemoteLeaseSource,
  RemoteRefusalMemory,
  RemoteSessionRegistry,
} from '@vostride/agent-qa-ctrl/adapter'
import type { SecretResolver } from '@vostride/agent-qa-ctrl'

export interface AndroidAdapterConfig extends PlatformConfig {
  appiumUrl?: string
  browserName?: string
  appPackage?: string
  appActivity?: string
  avd?: string
}

export interface AndroidAdapterOptions {
  // Every declared secret, so a remote's references resolve at connect and nowhere else.
  readonly connectionSecrets?: SecretResolver
  // The configured secrets file a missing-secret refusal names.
  readonly secretsFile?: string
  // Shared by every adapter of one run, so a remote that refused is not asked again.
  readonly refusalMemory?: RemoteRefusalMemory
  // The host process's open sessions, so a signal can release this one without waiting for cleanup.
  readonly sessions?: RemoteSessionRegistry
  // The run's declared mask, applied to a server's reason before it reaches a refusal.
  readonly mask?: (text: string) => string
  // The run's plugin hosts, which lease a device for a remote that names a plugins entry.
  readonly pluginSessions?: RemoteLeaseSource
  // Starts Appium for a device here that was handed no Appium URL; the bundled server by default.
  readonly startAppium?: () => Promise<AppiumServer>
  // Shorter bounds for tests; the CLI never sets them.
  readonly timing?: {
    readonly heartbeatIntervalMs?: number
    readonly commandBoundMs?: number
    readonly cleanupReleaseBoundMs?: number
  }
}

export interface AndroidSessionOptions {
  readonly connectionSecrets?: SecretResolver | undefined
  readonly secretsFile?: string | undefined
  readonly refusalMemory?: RemoteRefusalMemory | undefined
  readonly mask?: ((text: string) => string) | undefined
  readonly commandBoundMs?: number | undefined
  readonly pluginSessions?: RemoteLeaseSource | undefined
}
