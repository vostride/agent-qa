// Platform-agnostic types for the PlatformAdapter contract.
// CRITICAL: No imports from playwright-core, webdriverio, or any platform package.

import type {
  Action as SchemaAction,
  ActionsFor as SchemaActionsFor,
  BrowserConfig as FileBrowserConfig,
  DeviceConfig as FileDeviceConfig,
  LiveFrame,
  LiveStreamKind,
  Platform,
  PlatformBase,
  RecordingContentType,
  RecordingAnnotationWitness,
  ScreenState,
} from '@vostride/agent-qa-schema'
import type { ConsoleLogEntry, NetworkLogEntry } from './log-entries.js'
import type {
  RemoteBrowserConfig,
  RemoteDeviceConfig,
  RemotePluginBrowserConfig,
  RemotePluginDeviceConfig,
} from './remote.js'

export type { TimeoutConfig } from '@vostride/agent-qa-schema'

// Runtime-owned schema action members outside the planner catalog; they add no union members.
export type RunnerRuntimeVerbs =
  | Extract<SchemaAction, { type: 'executeScript' }>
  | Extract<SchemaAction, { type: 'setVariable' }>
  | Extract<SchemaAction, { type: 'stopApp' }>

// The schema's action union under the port's `Action` name.
export type Action = SchemaAction

export type ActionsFor<P extends Platform = Platform> = SchemaActionsFor<P>

// No `Page` or session handle leaves the adapter; `stop` is idempotent.
export interface LiveStreamCapability {
  readonly kind: LiveStreamKind
  start(onFrame: (frame: LiveFrame) => void): Promise<void>
  ack(frameId: number): Promise<void>
  stop(): Promise<void>
}

export interface RecordingStart {
  zeroMs?: number
}

export interface RecordingStop {
  stagingPath: string
  contentType: RecordingContentType
}

export interface RecordingCapability {
  start(): Promise<RecordingStart>
  stop(): Promise<RecordingStop | undefined>
  /** Bracket one actual execution; completion withholds unsupported or changed scenes. */
  beginAnnotation?(): (() => RecordingAnnotationWitness | undefined) | undefined
}

export interface OperationCaptureSupport {
  download: boolean
  clipboard: boolean
  /** Why a capture is unsupported, e.g. the browser name. */
  reason?: string
}

// `remainingStepMs` is set only when a step deadline is armed.
export interface ExecuteOptions {
  remainingStepMs?: number
  abortSignal?: AbortSignal
}

export interface PlatformAdapter<P extends Platform = Platform> {
  readonly platform: P

  setup(config: PlatformConfig): Promise<void>
  cleanup(): Promise<void>
  observe(): Promise<ScreenState>
  execute(action: ActionsFor<P>, options?: ExecuteOptions): Promise<ActionResult>
  screenshot?(): Promise<Buffer | undefined>
  // Absent means no continuous stream; an adapter whose `screenshot()` mutates state has its own.
  readonly liveStream?: LiveStreamCapability
  readonly recording?: RecordingCapability
  // Absent means none; the loop then records both as unavailable.
  readonly operationCaptureSupport?: OperationCaptureSupport
  drainConsoleLogs?(level?: string): ConsoleLogEntry[]
  drainNetworkLogs?(urlPattern?: string): NetworkLogEntry[]
  // Reads the undrained network log without consuming it; the step-end drain still sees it.
  peekNetworkLogs?(urlPattern?: string): NetworkLogEntry[]
  // Held, bounded download bytes; undefined when over the cap, evicted or disposed.
  readDownloadBytes?(sha256: string): Uint8Array | undefined
}

export function assertNever(value: never): never {
  const type = (value as { type?: string }).type
  throw new Error(`Unhandled action type: ${type ?? String(value)}`)
}

export interface ActionResult {
  recordingAnnotation?: RecordingAnnotationWitness
  success: boolean
  error?: string
  screenshot?: Buffer
  metadata?: Record<string, unknown>
  coordinates?: { x: number; y: number }
  boundingBox?: { x: number; y: number; width: number; height: number }
  startCoordinates?: { x: number; y: number }
  endCoordinates?: { x: number; y: number }
  data?: unknown
}

export interface RuntimeAuthStateConfig {
  version: number
  kind: 'web'
  targetName: string
  stateName: string
  capturedAt: string
  storageStatePath: string
}

export interface PlatformConfig extends PlatformBase {
  platform: 'web' | 'android' | 'ios'
  targetName?: string
  appRef?: string
  browser?: BrowserConfig
  device?: DeviceConfig
  bundleId?: string
  appPackage?: string
  appActivity?: string
  deepLinkAppId?: string
  appState?: 'preserve' | 'reset'
  appPath?: string
  appiumUrl?: string
  authState?: RuntimeAuthStateConfig
  // What a remote's plugin may be told about the run; the host sends only what it declares.
  runFacts?: { testName?: string }
}

// The config file's browser plus the remote it runs on, resolved to its connection.
export interface BrowserConfig extends FileBrowserConfig {
  remote?: RemoteBrowserConfig | RemotePluginBrowserConfig
}

// The config file's device with its remote name replaced by the resolved remote, plus the
// device found here by device preparation.
export interface DeviceConfig extends Omit<FileDeviceConfig, 'remote'> {
  remote?: RemoteDeviceConfig | RemotePluginDeviceConfig
  here?: { udid?: string; avd?: string; name?: string; os?: string }
}
