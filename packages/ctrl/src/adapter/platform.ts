// Platform-agnostic types for the PlatformAdapter contract.
// CRITICAL: No imports from playwright-core, webdriverio, or any platform package.

import type {
  Action as SchemaAction,
  ActionsFor as SchemaActionsFor,
  BoundingBox,
  BrowserConfig as FileBrowserConfig,
  DeviceConfig as FileDeviceConfig,
  InfrastructureOutcome,
  LiveFrame,
  LiveStreamKind,
  ObservedNode,
  Platform,
  PlatformBase,
  Point,
  RecordingContentType,
  RecordingAnnotationWitness,
  ScreenState,
  Viewport,
} from '@vostride/agent-qa-schema'
import type { ActionResult } from '../action-result.js'
import type { BindingLane } from '../grounding/binding-proposal.js'
import type { ConsoleLogEntry, NetworkLogEntry } from '../log-entries.js'
import type {
  RemoteBrowserConfig,
  RemoteDeviceConfig,
  RemotePluginBrowserConfig,
  RemotePluginDeviceConfig,
} from './remote.js'

export type { TimeoutConfig } from '@vostride/agent-qa-schema'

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

// The parts a live browser refused to undo, such as `'routes'` or `'offline'`.
export interface MemberLeakUndo {
  readonly notUndone: readonly string[]
}

export interface FreshAttemptHooks {
  // Awaited just before the adapter gives up a session it is about to replace.
  beforeSessionReplaced?(): Promise<void>
}

export type FreshAttemptResult =
  | { readonly ok: true; readonly sessionReplaced: boolean }
  | { readonly ok: false; readonly outcome: InfrastructureOutcome }

export type FrameReadStatus =
  | 'read' // The frame's page read returned.
  | 'failed' // The frame's page read failed.
  | 'unreachable' // No ref reaches the frame and its iframe has a size.
  | 'not-shown' // No ref reaches the frame and its iframe has no size.

export interface ObservedFrameFacts {
  readonly key: string
  readonly read: FrameReadStatus
  readonly generation?: number
  readonly elementCount?: number
  readonly busyRegions?: number
}

export interface WindowMeasurements {
  scrollX?: number
  scrollY?: number
  viewportWidth?: number
  viewportHeight?: number
}

export interface ObservationFacts {
  readonly reader: string
  // Main frame first.
  readonly frames: readonly ObservedFrameFacts[]
  readonly measured?: WindowMeasurements
}

// The session supplies maxSide in whole pixels, at least one.
export type ShotCaptureRequest =
  | { target: 'viewport'; maxSide: number }
  | { target: 'full-page'; maxSide: number }
  | {
      target: 'element'
      maxSide: number
      // The box is in its own frame. Offsets include each iframe's inset, outermost first.
      box: BoundingBox
      frameOffsets: readonly Point[]
      scroll: Point
      viewport: Viewport
    }

export interface ShotCapture {
  image: Buffer
  // Document CSS pixels. Omitted for a viewport clip if either scroll offset is unread after it.
  covers?: BoundingBox
  // The size before clipping. Omitted when a side at the bound could not be measured.
  whole?: Viewport
  // True for one or more resize events, false for none, omitted when the adapter cannot tell.
  resizeEventSent?: boolean
  // A read can succeed while an individual page value is missing or not finite.
  after?: WindowMeasurements & {
    generation?: number
    contentWidth?: number
    contentHeight?: number
  }
}

// `remainingStepMs` is set only when a step deadline is armed.
export interface ExecuteOptions {
  remainingStepMs?: number
  abortSignal?: AbortSignal
  // Set only for a lane whose stated row words name exactly one row of the planned screen.
  statedRowWords?: Partial<Record<BindingLane, string>>
}

export interface PlatformAdapter<P extends Platform = Platform> {
  readonly platform: P

  setup(config: PlatformConfig): Promise<void>
  cleanup(): Promise<void>
  observe(): Promise<ScreenState>
  // The whole tree read for a state this adapter returned; absent means it keeps none.
  fullTreeOf?(state: ScreenState): readonly ObservedNode[] | undefined
  // Absent means the adapter reports no reader, frame facts or window measurements.
  observationFactsOf?(state: ScreenState): ObservationFacts | undefined
  execute(action: ActionsFor<P>, options?: ExecuteOptions): Promise<ActionResult>
  screenshot?(): Promise<Buffer | undefined>
  // Absent means only a viewport screenshot is supported.
  captureShot?(request: ShotCaptureRequest): Promise<ShotCapture | undefined>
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
  // Absent means the adapter has nothing a later test of the same session could inherit.
  undoMemberLeaks?(): Promise<MemberLeakUndo>
  // Absent means a later attempt runs on the session the earlier one left.
  startFreshAttempt?(hooks?: FreshAttemptHooks): Promise<FreshAttemptResult>
}

export function assertNever(value: never): never {
  const type = (value as { type?: string }).type
  throw new Error(`Unhandled action type: ${type ?? String(value)}`)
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
