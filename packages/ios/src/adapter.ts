import type { AppiumServer } from '@vostride/agent-qa-appium-runtime'
import { startAppiumServer } from '@vostride/agent-qa-appium-runtime'
import type {
  ActionsFor,
  ActionResult,
  ConsoleLogEntry,
  FreshAttemptHooks,
  FreshAttemptResult,
  IOSDeviceType,
  LiveStreamCapability,
  PlatformAdapter,
  PlatformConfig,
  RemoteDeviceConfig,
  RemoteHeartbeat,
  RemoteLease,
  RemoteLeaseEnded,
  RemotePlaceEvidence,
} from '@vostride/agent-qa-ctrl/adapter'
import {
  assertNever,
  createRemoteHeartbeat,
  createSnapshotLiveStream,
  isPluginRemote,
  REMOTE_RELEASE_BOUND_MS,
  RemoteRefusalError,
} from '@vostride/agent-qa-ctrl/adapter'
import type {
  AppRegistryEntry,
  FillRefusalMeta,
  FillSubmitMeta,
  FillVerdictMeta,
  Direction,
  InterimNode,
  ScrollPrimitives,
  SwipeSignal,
} from '@vostride/agent-qa-ctrl'
import {
  buildScreenState,
  compareFillReread,
  resolveAppName,
  runDirectionScroll,
  runToEndScroll,
  runUntilVisibleLoop,
} from '@vostride/agent-qa-ctrl'
import type { Ref, ScreenState } from '@vostride/agent-qa-schema'
import { formatRemoteOrigin, remoteOrigin } from '@vostride/agent-qa-schema'
import {
  KEY_MAP,
  MobileElementResolver,
  MobileSetupError,
  buildRefEntries,
  capabilityValue,
  classifyCommandFailure,
  computeFingerPositions,
  computePinch,
  computeSwipe,
  deriveMobileScroll,
  IOS_EDITABLE_TYPES,
  iosDeviceTypeFromInfo,
  isUnknownCommandError,
  parseMobileSource,
  printRunText,
  remoteDeviceLostSentence,
  scrubDeviceEndpoint,
  warnIfOutOfBounds,
} from '@vostride/agent-qa-core'
import type { MobileRefMap } from '@vostride/agent-qa-core'
import { alignToWindow } from '@vostride/agent-qa-runner-local'
import {
  IOS_SNAPSHOT_FALLBACK_DEPTH,
  IOS_SNAPSHOT_MAX_DEPTH,
  browserModeName,
  createIOSSession,
  createPluginIOSSession,
  resolveIOSSnapshotDepth,
} from './session.js'
import type { IOSAdapterConfig, IOSAdapterOptions } from './types.js'

const IOS_NATIVE_SELECT_TYPES = new Set([
  'XCUIElementTypePickerWheel',
  'XCUIElementTypePicker',
  'XCUIElementTypeDatePicker',
  'XCUIElementTypePopUpButton',
  'XCUIElementTypeComboBox',
])
const IOS_NATIVE_SELECT_ROLES = new Set(['pickerwheel', 'spinbutton', 'combobox'])

const W3C_ELEMENT_KEY = 'element-6066-11e4-a52e-4f735a1b0f2d'

const IOS_SNAPSHOT_PROBE_INTERVAL = 20

function errorNameAndMessage(err: unknown): string {
  return err instanceof Error ? `${err.name} ${err.message}` : String(err)
}

function isIOSSnapshotDepthError(err: unknown): boolean {
  return /kAXErrorIllegalArgument/i.test(errorNameAndMessage(err))
}

// getPageSource takes no element, so a stale-element error there is about the Application snapshot.
function isIOSSnapshotReadError(err: unknown): boolean {
  return /getting snapshot|stale element/i.test(errorNameAndMessage(err))
}
const FOCUS_POLLS = 3
const FOCUS_POLL_PAUSE_MS = 300
const RECT_TOLERANCE = 1

type Rect = { x: number; y: number; width: number; height: number }
type IOSTextElement = {
  elementId: string
  getAttribute: (name: string) => Promise<string | null>
  setValue: (value: string) => Promise<void>
  addValue: (value: string) => Promise<void>
  clearValue: () => Promise<void>
}
type IOSTextTarget = { el: IOSTextElement; rect: Rect }
type FocusOutcome = 'focused' | 'elsewhere' | 'none'
type TextBox = { coordinates: { x: number; y: number }; boundingBox: Rect }

const MULTI_LINE_SUBMIT_NOTICE =
  'submit not sent: Return would add a new line in this multi-line field; tap its send or submit control'

// pressButton: schema button → XCUITest hardware name. A simulator has no volume buttons.
const IOS_BUTTON_NAME: Record<'home' | 'volumeUp' | 'action', string> = {
  home: 'home',
  volumeUp: 'volumeup',
  action: 'action',
}
const VOLUME_BUTTONS = new Set<string>(['volumeUp'])

// Cap on relative stepping in the picker index lane; a larger index is a range error.
const MAX_PICKER_INDEX = 20
const IOS_SAFARI_BUNDLE_ID = 'com.apple.mobilesafari'
const IOS_SPRINGBOARD_BUNDLE_ID = 'com.apple.springboard'
const IOS_LINK_HANDOFF_POLLS = 12
const IOS_LINK_HANDOFF_PAUSE_MS = 500

type TouchDriver = Pick<WebdriverIO.Browser, 'releaseActions'>

// The touch has run once perform resolves; a server that does not know the release has none to do.
async function releaseTouch(driver: TouchDriver): Promise<void> {
  try {
    await driver.releaseActions()
  } catch (error) {
    if (!isUnknownCommandError(error)) throw error
  }
}

async function performTouch(
  driver: TouchDriver,
  chain: { perform: (skipRelease?: boolean) => Promise<void> },
): Promise<void> {
  await chain.perform(true)
  await releaseTouch(driver)
}

async function performTouches(
  driver: TouchDriver & Pick<WebdriverIO.Browser, 'performActions'>,
  chains: ReadonlyArray<{ toJSON: () => unknown }>,
): Promise<void> {
  await driver.performActions(
    chains.map((chain) => chain.toJSON()) as Parameters<WebdriverIO.Browser['performActions']>[0],
  )
  await releaseTouch(driver)
}

// XCUITest's own refusals name the device type a command needs; a server's unknown verb names none.
function unsupportedOn(err: unknown, deviceType: IOSDeviceType | undefined): string | undefined {
  const text = errorNameAndMessage(err)
  if (/can only be performed on Simulator/i.test(text)) return 'real device'
  if (/can only be performed on a real device/i.test(text)) return 'simulator'
  const name = err instanceof Error ? err.name : ''
  if (!isUnknownCommandError(err) && name !== 'unsupported operation') return undefined
  return deviceType === 'simulator' || deviceType === 'real device' ? deviceType : 'device'
}

function actionVerb(action: ActionsFor<'ios'>): string {
  if (action.type === 'pressButton') return `pressButton "${action.button}"`
  if (action.type === 'executeScript') return `executeScript "${action.command}"`
  return action.type
}

function remoteOriginText(url: string): string {
  const origin = remoteOrigin(url)
  return origin ? formatRemoteOrigin(origin) : 'invalid url'
}

// A healthy server's delete may take longer than a signal's release, but far less than a command.
const CLEANUP_RELEASE_BOUND_MS = 10 * REMOTE_RELEASE_BOUND_MS

type FreshAttemptOutcome = Extract<FreshAttemptResult, { ok: false }>['outcome']

function appSessionUnavailable(
  reason: string,
  remote?: FreshAttemptOutcome['remote'],
): FreshAttemptResult {
  return {
    ok: false,
    outcome: {
      cause: 'session-unavailable',
      message: `No app session could be started for this attempt. ${reason}`,
      ...(remote === undefined ? {} : { remote }),
    },
  }
}

function withinBound(work: Promise<unknown>, boundMs: number): Promise<void> {
  return new Promise<void>((settled) => {
    const timer = setTimeout(settled, boundMs)
    timer.unref?.()
    const done = (): void => {
      clearTimeout(timer)
      settled()
    }
    work.then(done, done)
  })
}

function firstErrorLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0]
}

// A zero-duration touch does not reliably flip an iOS 27 switch knob; a held one does.
const IOS_TAP_HOLD_MS = 100

const IOS_SYSLOG_REGEX = /^.*?\s+(\S+)\[(\d+)\].*?:\s+(.*)/
const IOS_APPIUM_LOG_REGEX = /^\S+\s+\S+\s+\[(\w+)\]\s+\[(\S+)\]\s+(.*)/

const IOS_LEVEL_MAP: Record<string, string> = {
  Debug: 'debug',
  Info: 'info',
  Warning: 'warn',
  Warn: 'warn',
  Error: 'error',
  Fault: 'error',
  Notice: 'info',
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (trimmed) return trimmed
  }
  return undefined
}

function isIOSNativeSelectTarget(refData: MobileRefMap[string] | undefined): boolean {
  const role = refData?.role?.toLowerCase()
  return Boolean(
    (role && IOS_NATIVE_SELECT_ROLES.has(role))
    || (refData?.nativeType && IOS_NATIVE_SELECT_TYPES.has(refData.nativeType))
  )
}

function rectMatches(a: Rect, b: Rect): boolean {
  return Math.abs(a.x - b.x) <= RECT_TOLERANCE
    && Math.abs(a.y - b.y) <= RECT_TOLERANCE
    && Math.abs(a.width - b.width) <= RECT_TOLERANCE
    && Math.abs(a.height - b.height) <= RECT_TOLERANCE
}

function rectWithin(inner: Rect, outer: Rect): boolean {
  return inner.x >= outer.x - RECT_TOLERANCE
    && inner.y >= outer.y - RECT_TOLERANCE
    && inner.x + inner.width <= outer.x + outer.width + RECT_TOLERANCE
    && inner.y + inner.height <= outer.y + outer.height + RECT_TOLERANCE
}

function elementIdOf(ref: unknown): string | undefined {
  if (!ref || typeof ref !== 'object') return undefined
  const record = ref as Record<string, unknown>
  const id = record[W3C_ELEMENT_KEY] ?? record.ELEMENT
  return typeof id === 'string' && id ? id : undefined
}

function normalizePickerValue(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

async function getElementValue(el: any): Promise<string | undefined> {
  for (const getter of [
    () => el.getValue?.(),
    () => el.getText?.(),
    () => el.getAttribute?.('value'),
  ]) {
    try {
      const value = await getter()
      if (typeof value === 'string' && value.trim()) return value
    } catch {
      // Try the next value source.
    }
  }
  return undefined
}

async function findIOSPickerWheels(
  driver: WebdriverIO.Browser,
  refs: MobileRefMap,
  targetRef: string,
  refData: MobileRefMap[string] | undefined,
): Promise<any[]> {
  const wheelSelector = '-ios class chain:**/XCUIElementTypePickerWheel'
  if (refData?.nativeType === 'XCUIElementTypePickerWheel') {
    try {
      const observedWheelRefs = Object.entries(refs)
        .filter(([, data]) => data.nativeType === 'XCUIElementTypePickerWheel')
        .map(([ref]) => ref)
      const targetIndex = observedWheelRefs.indexOf(targetRef)
      const wheels = Array.from(await driver.$$(wheelSelector) as unknown as any[])
      if (targetIndex >= 0 && wheels[targetIndex]) return [wheels[targetIndex]]
      if (targetIndex <= 0 && wheels.length === 1) return [wheels[0]]
    } catch {
      // Fall back to a direct lookup below for drivers/tests without $$ support.
    }
    try {
      const wheel = await driver.$(wheelSelector)
      return await wheel.isExisting() ? [wheel] : []
    } catch {
      return []
    }
  }

  try {
    const wheels = await driver.$$(wheelSelector)
    return Array.from(wheels as unknown as any[])
  } catch {
    return []
  }
}

function matchesIOSApp(processName: string, bundleId: string): boolean {
  const appName = bundleId.split('.').pop() ?? bundleId
  return processName === appName || processName.includes(appName)
}

// Backslashes escape first, then quotes, so text never leaves the quoted `CONTAINS` literal.
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
function escapeIOSPredicateText(value: string): string {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(
      `scroll target contains a control character and cannot be used as an XCUITest predicate — provide a plain-text target for untilVisible.`,
    )
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** NSPredicate matching the target across the accessible label, name and value fields. */
function buildIOSPredicate(target: string): string {
  const escaped = escapeIOSPredicateText(target)
  return `label CONTAINS "${escaped}" OR name CONTAINS "${escaped}" OR value CONTAINS "${escaped}"`
}

/** Scroll intent (reveal content toward `direction`) maps to the OPPOSITE finger swipe. */
function fingerDirectionFor(scroll: Direction): 'up' | 'down' | 'left' | 'right' {
  switch (scroll) {
    case 'up':
      return 'down'
    case 'down':
      return 'up'
    case 'left':
      return 'right'
    case 'right':
      return 'left'
  }
}

function parseIOSSyslogLine(message: string, timestamp: number, bundleId: string | null): ConsoleLogEntry | null {
  const appiumMatch = message.match(IOS_APPIUM_LOG_REGEX)
  if (appiumMatch) {
    const [, levelStr, processName, text] = appiumMatch
    if (bundleId && !matchesIOSApp(processName, bundleId)) return null
    return {
      level: IOS_LEVEL_MAP[levelStr] ?? 'info',
      text: text.trim(),
      timestamp,
    }
  }

  const syslogMatch = message.match(IOS_SYSLOG_REGEX)
  if (syslogMatch) {
    const [, processName, , text] = syslogMatch
    if (bundleId && !matchesIOSApp(processName, bundleId)) return null
    return {
      level: 'info',
      text: text.trim(),
      timestamp,
    }
  }

  return null
}

export class IOSPlatformAdapter implements PlatformAdapter<'ios'> {
  readonly platform = 'ios' as const

  constructor(private readonly options: IOSAdapterOptions = {}) {}

  private driver: WebdriverIO.Browser | null = null
  private lastRefs: MobileRefMap = {}
  private config: IOSAdapterConfig | null = null
  // Web context detected from getContexts() (e.g. 'WEBVIEW_12345').
  // Used for URL extraction in observe() and JS scroll in execute().
  private activeWebContext: string | null = null
  private webContextChecked = false
  private currentContext: string | null = null
  private liveStreamCapability: LiveStreamCapability | undefined
  private consoleLogs: ConsoleLogEntry[] = []
  private consoleDrainIndex = 0
  private captureConsole = true
  private bundleId: string | null = null
  // `null` means not yet enumerated, or unavailable: a simulator has no `listApps`.
  private appRegistry: AppRegistryEntry[] | null = null
  // Read once per session from `mobile: deviceInfo`; undefined before setup.
  private deviceType: IOSDeviceType | undefined
  private sessionSnapshotDepth = IOS_SNAPSHOT_MAX_DEPTH
  private snapshotDepth = IOS_SNAPSHOT_MAX_DEPTH
  private readsAtLoweredDepth = 0
  private snapshotDepthWarned = false
  private remote: RemoteDeviceConfig | undefined
  private startedAppium: AppiumServer | undefined
  private deviceName = 'ios'
  private place: RemotePlaceEvidence | undefined
  private heartbeat: RemoteHeartbeat | undefined
  private unregisterRelease: (() => void) | undefined
  private released: Promise<void> | undefined
  // Set by the first command a remote leaves unanswered or ends; nothing is sent again after it.
  private disconnectKind: 'lost' | 'ended' | undefined
  private disconnectError: unknown
  private lease: RemoteLease | undefined
  private releaseLease: (() => Promise<void>) | undefined
  private unwatchLease: (() => void) | undefined
  // Set when the plugin that leased this session stopped under the test.
  private leaseEnded: RemoteLeaseEnded | undefined
  private link: string | undefined

  async setup(config: PlatformConfig): Promise<void> {
    try {
      await this.openSession(config)
    } catch (error) {
      await this.stopStartedAppium()
      throw error
    }
  }

  private async openSession(config: PlatformConfig): Promise<void> {
    this.config = config as IOSAdapterConfig
    this.captureConsole = config.logCapture?.console !== false
    this.bundleId = this.config.bundleId ?? null
    this.sessionSnapshotDepth = resolveIOSSnapshotDepth()
    this.snapshotDepth = this.sessionSnapshotDepth
    this.readsAtLoweredDepth = 0
    this.snapshotDepthWarned = false
    this.deviceName = config.device?.name ?? 'ios'
    this.disconnectKind = undefined
    this.disconnectError = undefined
    this.released = undefined
    this.deviceType = undefined
    this.leaseEnded = undefined
    this.link = undefined
    this.remote = undefined

    const sessionOptions = {
      connectionSecrets: this.options.connectionSecrets,
      secretsFile: this.options.secretsFile,
      refusalMemory: this.options.refusalMemory,
      mask: this.options.mask,
      commandBoundMs: this.options.timing?.commandBoundMs,
    }
    const configured = config.device?.remote
    if (configured !== undefined && isPluginRemote(configured)) {
      const leased = await createPluginIOSSession(this.config, configured, {
        ...sessionOptions,
        pluginSessions: this.options.pluginSessions,
      })
      this.driver = leased.driver
      this.remote = leased.remote
      this.lease = leased.lease
      this.releaseLease = leased.release
    } else if (configured === undefined && this.config.appiumUrl === undefined) {
      this.startedAppium = await this.startAppium(config.device?.name)
      this.driver = await createIOSSession(
        { ...this.config, appiumUrl: this.startedAppium.url },
        sessionOptions,
      )
    } else {
      this.remote = configured
      this.driver = await createIOSSession(this.config, sessionOptions)
    }
    const remote = this.remote
    if (remote === undefined) {
      this.place = { place: 'here' }
      this.deviceType = await this.probeDeviceType(this.driver)
      return this.prepareSession(config)
    }
    await this.openedRemote(this.driver, remote)
    this.deviceType = await this.probeDeviceType(this.driver)
    this.refuseAfterDisconnect()
    try {
      await this.prepareSession(config)
    } catch (error) {
      throw this.withoutEndpoint(error)
    }
    this.heartbeat?.start()
  }

  // One probe per session; a failed call or an unreadable reply is unknown, never a guess.
  private async probeDeviceType(driver: WebdriverIO.Browser): Promise<IOSDeviceType> {
    try {
      return iosDeviceTypeFromInfo(
        await this.holdingHeartbeat(() => driver.execute('mobile: deviceInfo')),
      )
    } catch {
      return 'unknown'
    }
  }

  // A real iPhone keeps its app data unless the session reinstalls the app.
  private appDataNotes(): string[] {
    const config = this.config
    if (config?.appState !== 'reset' || this.deviceType !== 'real device') return []
    const requested = (this.driver as { requestedCapabilities?: unknown } | null)
      ?.requestedCapabilities
    const capabilities =
      typeof requested === 'object' && requested !== null
        ? ((requested as { alwaysMatch?: Record<string, unknown> }).alwaysMatch ??
          (requested as Record<string, unknown>))
        : {}
    if (capabilityValue(capabilities, 'app') !== undefined) return []
    const target = config.targetName ?? 'ios'
    return [
      `App data was not cleared: device ${this.deviceName} is a real iPhone, and target ${target} has no app.ref to reinstall from.`,
    ]
  }

  private async prepareSession(config: PlatformConfig): Promise<void> {
    const driver = this.driver
    const bundleId = this.bundleId
    if (!driver || !bundleId) return
    try {
      await this.holdingHeartbeat(() => driver.activateApp(bundleId))
    } catch (err) {
      throw new MobileSetupError({
        category: 'app-launch',
        message: `Failed to launch iOS app "${bundleId}": ${err instanceof Error ? err.message : String(err)}`,
        platform: 'ios',
        deviceName: config.device?.name,
        appId: bundleId,
        cause: err,
      })
    }
  }

  private async startAppium(deviceName: string | undefined): Promise<AppiumServer> {
    try {
      return await (this.options.startAppium ?? startAppiumServer)()
    } catch (error) {
      throw new MobileSetupError({
        category: 'appium-startup',
        message: `Could not start Appium: ${error instanceof Error ? error.message : String(error)}`,
        platform: 'ios',
        deviceName,
        cause: error,
      })
    }
  }

  private async stopStartedAppium(): Promise<void> {
    const appium = this.startedAppium
    this.startedAppium = undefined
    await appium?.stop()
  }

  async cleanup(): Promise<void> {
    try { await this.liveStreamCapability?.stop() } catch { /* best-effort */ }
    this.liveStreamCapability = undefined

    this.heartbeat?.stop()
    this.unregisterRelease?.()
    this.unregisterRelease = undefined
    this.unwatchLease?.()
    this.unwatchLease = undefined
    const driver = this.driver
    if (driver && this.remote !== undefined) {
      // An ended session has nothing to delete; a lost one gets only the release bound.
      if (this.disconnectKind === 'lost') {
        await withinBound(this.releaseRemote(driver), REMOTE_RELEASE_BOUND_MS)
      } else if (this.disconnectKind === undefined) {
        const boundMs = this.options.timing?.cleanupReleaseBoundMs ?? CLEANUP_RELEASE_BOUND_MS
        await withinBound(this.releaseRemote(driver), boundMs)
      }
    } else {
      try {
        if (driver) {
          await driver.deleteSession()
        }
      } catch {
        // session may already be closed
      }
    }
    await this.stopStartedAppium()
    // A leased device goes back to its plugin after its session is deleted.
    const releaseLease = this.releaseLease
    this.lease = undefined
    this.releaseLease = undefined
    this.link = undefined
    this.leaseEnded = undefined
    await releaseLease?.()
    this.driver = null
    this.heartbeat = undefined
    this.place = undefined
    this.remote = undefined
    this.deviceType = undefined
    this.lastRefs = {}
    this.config = null
    this.consoleLogs = []
    this.consoleDrainIndex = 0
    this.bundleId = null
    this.appRegistry = null
    this.activeWebContext = null
    this.webContextChecked = false
    this.currentContext = null
    this.sessionSnapshotDepth = IOS_SNAPSHOT_MAX_DEPTH
    this.snapshotDepth = IOS_SNAPSHOT_MAX_DEPTH
    this.readsAtLoweredDepth = 0
    this.snapshotDepthWarned = false
  }

  // Starts the next attempt on a new app session, opened as setup opened the first and with the
  // config it kept, so `appState` again decides whether the app's data is cleared. The session is
  // deleted and a leased device goes back to its plugin before another is leased. It throws
  // nothing: a session that cannot be had answers a typed failure and leaves nothing open.
  async startFreshAttempt(hooks?: FreshAttemptHooks): Promise<FreshAttemptResult> {
    const config = this.config
    if (config === null) return appSessionUnavailable('The adapter was never set up.')
    const previous = this.remote
    const place = this.place
    if (this.lease !== undefined && hooks?.beforeSessionReplaced !== undefined) {
      const boundMs = this.options.timing?.cleanupReleaseBoundMs ?? CLEANUP_RELEASE_BOUND_MS
      await withinBound(Promise.resolve().then(() => hooks.beforeSessionReplaced?.()), boundMs)
    }
    await this.cleanup()
    try {
      await this.setup(config)
      return { ok: true, sessionReplaced: true }
    } catch (error) {
      const failed = this.freshAttemptFailed(error, previous, place)
      await this.cleanup()
      return failed
    }
  }

  private freshAttemptFailed(
    error: unknown,
    previous: RemoteDeviceConfig | undefined,
    place: RemotePlaceEvidence | undefined,
  ): FreshAttemptResult {
    const remotes = [this.remote, previous].filter((remote) => remote !== undefined)
    const scrub = (text: string) =>
      remotes.reduce((scrubbed, remote) => scrubDeviceEndpoint(scrubbed, remote), text)
    const remote =
      place?.place === 'remote'
        ? { name: place.name, protocol: place.protocol, origin: place.origin }
        : undefined
    if (error instanceof RemoteRefusalError) {
      const message = scrub(error.message)
      return {
        ok: false,
        outcome: { cause: 'remote-refused', message, ...(remote === undefined ? {} : { remote }) },
      }
    }
    const text = error instanceof Error ? error.message : String(error)
    return appSessionUnavailable(scrub(text), remote)
  }

  // `takeScreenshot()` only: `screenshot()` switches the Appium context mid-step.
  get liveStream(): LiveStreamCapability {
    this.liveStreamCapability ??= createSnapshotLiveStream({
      capture: () => this.holdingHeartbeat(() => this.captureScreenshot()),
    })
    return this.liveStreamCapability
  }

  async observe(): Promise<ScreenState> {
    if (!this.driver) {
      throw new Error('IOSPlatformAdapter not initialized — call setup() first')
    }
    this.refuseAfterDisconnect()
    try {
      return await this.holdingHeartbeat(() => this.observeScreen())
    } catch (error) {
      throw this.withoutEndpoint(error)
    }
  }

  private async observeScreen(): Promise<ScreenState> {
    if (!this.driver) {
      throw new Error('IOSPlatformAdapter not initialized — call setup() first')
    }

    // Ensure native context for XCUITest observation (which CAN see into WebViews on iOS)
    await this.ensureContext('NATIVE_APP')

    const [xml, viewport] = await Promise.all([
      this.readIOSPageSource(),
      this.driver.getWindowSize(),
    ])

    // The parser lifts XCUITest attributes; the runner builder mints refs and the ScreenState.
    const { nodes } = parseMobileSource(xml, 'ios', viewport)
    const scroll = deriveMobileScroll(nodes, viewport)

    // Try to get the current URL from web context (if available).
    // This gives the LLM verifier critical evidence about which page we're on.
    let url: string | undefined
    const webCtx = await this.getWebContext()
    if (webCtx) {
      try {
        await this.ensureContext(webCtx)
        url = await this.driver.getUrl()
        await this.ensureContext('NATIVE_APP')
      } catch {
        try { await this.ensureContext('NATIVE_APP') } catch { /* best-effort */ }
      }
    }

    const { state, binding } = buildScreenState({
      platform: 'ios',
      nodes,
      viewport,
      scroll,
      coordSpace: 'viewport',
      timestamp: Date.now(),
      ...(url !== undefined ? { url } : {}),
    })
    this.lastRefs = buildRefEntries(nodes, binding)
    return state
  }

  async execute(action: ActionsFor<'ios'>): Promise<ActionResult> {
    if (!this.driver) {
      throw new Error('IOSPlatformAdapter not initialized — call setup() first')
    }
    const lost = this.disconnectSummary
    if (lost !== undefined) return { success: false, error: lost }
    const result = await this.holdingHeartbeat(() => this.executeOnDevice(action))
    if (this.remote === undefined || result.error === undefined) return result
    return { ...result, error: scrubDeviceEndpoint(result.error, this.remote) }
  }

  private async executeOnDevice(action: ActionsFor<'ios'>): Promise<ActionResult> {
    try {
      return await this.executeAction(action)
    } catch (err) {
      this.remoteCommandFailed(err)
      const unsupported =
        this.disconnectKind === undefined ? unsupportedOn(err, this.deviceType) : undefined
      if (unsupported !== undefined) {
        const error = `${actionVerb(action)} is not supported on this iOS ${unsupported}.`
        return { success: false, error }
      }
      let screenshot: Buffer | undefined
      if (this.disconnectKind === undefined) {
        try {
          screenshot = await this.captureScreenshot()
        } catch {
          // ignore screenshot failure
        }
      }
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
        screenshot,
      }
    }
  }

  async screenshot(): Promise<Buffer | undefined> {
    this.refuseAfterDisconnect()
    try {
      return await this.holdingHeartbeat(() => this.screenshotScreen())
    } catch (error) {
      throw this.withoutEndpoint(error)
    }
  }

  private async screenshotScreen(): Promise<Buffer | undefined> {
    try { await this.ensureContext('NATIVE_APP') } catch { /* best-effort */ }
    const raw = await this.captureScreenshot()
    if (!raw || !this.driver) return raw

    // Screenshots are physical pixels, the rest logical points; window size is read on every call.
    try {
      const { width, height } = await this.driver.getWindowSize()
      return await alignToWindow(raw, { width, height })
    } catch {
      // Alignment failure is best-effort — return raw buffer rather than crashing capture.
      return raw
    }
  }

  // Where this test ran; undefined before setup and after cleanup.
  get placeEvidence(): RemotePlaceEvidence | undefined {
    const place = this.place
    const deviceType = this.deviceType
    if (place === undefined) return undefined
    if (place.place === 'here') return deviceType === undefined ? place : { ...place, deviceType }
    if (place.protocol !== 'appium') return place
    const notes = this.appDataNotes()
    const plugin = this.lease?.plugin
    const failureKind = this.leaseEnded?.kind ?? this.disconnectKind
    return {
      ...place,
      ...(deviceType !== undefined ? { deviceType } : {}),
      ...(plugin !== undefined ? { plugin } : {}),
      ...(plugin !== undefined && this.link !== undefined ? { link: this.link } : {}),
      ...(this.heartbeat !== undefined ? { heartbeat: this.heartbeat.counts() } : {}),
      ...(failureKind !== undefined ? { failureKind } : {}),
      ...(notes.length > 0 ? { notes } : {}),
    }
  }

  // The device a plugin leased for this test; undefined on a url remote, here, and after cleanup.
  get remoteLease(): RemoteLease | undefined {
    return this.lease
  }

  // The session's page at the plugin's vendor, from started or else the acquire's answer.
  get remoteLink(): string | undefined {
    return this.link
  }

  get isBrowserDisconnected(): boolean {
    return this.disconnectKind !== undefined
  }

  // The sentence a test whose remote session was lost or ended fails with.
  get disconnectSummary(): string | undefined {
    const remote = this.remote
    const kind = this.disconnectKind
    if (remote === undefined || kind === undefined) return undefined
    if (this.leaseEnded !== undefined) return this.leaseEnded.message
    return remoteDeviceLostSentence(kind, {
      remote,
      device: this.deviceName,
      ...(this.disconnectError !== undefined ? { error: this.disconnectError } : {}),
    })
  }

  private async openedRemote(
    driver: WebdriverIO.Browser,
    remote: RemoteDeviceConfig,
  ): Promise<void> {
    // Registered before any further request, so a signal releases a session that just opened;
    // a leased device goes back to its plugin after its session is deleted.
    const sessions = this.options.sessions
    const releaseLease = this.releaseLease
    if (sessions !== undefined) {
      this.unregisterRelease = sessions.register(() =>
        releaseLease === undefined
          ? this.releaseRemote(driver)
          : this.releaseRemote(driver).then(releaseLease, releaseLease),
      )
    }
    // The plugin host registers the lease's release too, so the lease itself waits for the delete
    // whichever path releases it first. An ended session has nothing to delete.
    this.lease?.beforeRelease(() =>
      this.disconnectKind === 'ended' ? Promise.resolve() : this.releaseRemote(driver),
    )
    driver.on('result', (event: { command?: string; result?: unknown }) => {
      if (this.driver !== driver) return
      if (event.command === 'deleteSession' || event.command === 'status') return
      const result = event.result
      if (typeof result === 'object' && result !== null && 'error' in result) {
        this.remoteCommandFailed((result as { error: unknown }).error)
      }
    })
    // A server's status describes the server, which may be a hub in front of the session's Appium,
    // so only a plugin's started answer names the session's version.
    const lease = this.lease
    let appiumVersion: string | undefined
    if (lease !== undefined) {
      this.watchLease(lease, driver)
      let started: { link?: string; appiumVersion?: string } = {}
      try {
        started = await lease.started(driver.sessionId ? { sessionId: driver.sessionId } : {})
      } catch {
        // A plugin's started is a courtesy; the session it leased is already open.
      }
      this.link = started.link ?? lease.link
      appiumVersion = started.appiumVersion
    }
    this.place = {
      place: 'remote',
      name: remote.name,
      protocol: 'appium',
      origin: remoteOriginText(remote.url),
      device: this.deviceName,
      ...(appiumVersion !== undefined ? { appiumVersion } : {}),
      ...(driver.sessionId ? { sessionId: driver.sessionId } : {}),
    }
    const intervalMs = this.options.timing?.heartbeatIntervalMs
    // Appium answers the timeouts from memory: it touches neither the device nor the app.
    this.heartbeat = createRemoteHeartbeat({
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      beat: () => driver.getTimeouts(),
    })
  }

  // A plugin that stopped took its device with it, so the test ends as if the session was lost.
  private watchLease(lease: RemoteLease, driver: WebdriverIO.Browser): void {
    this.unwatchLease?.()
    this.unwatchLease = lease.onEnded((ended) => {
      if (this.driver !== driver || this.leaseEnded !== undefined) return
      this.leaseEnded = ended
      this.disconnectKind = 'lost'
      this.heartbeat?.stop()
    })
  }

  // Deletes the session once, whether a signal or cleanup asks first; the server keeps running.
  private releaseRemote(driver: WebdriverIO.Browser): Promise<void> {
    this.heartbeat?.stop()
    this.released ??= driver.deleteSession()
    return this.released
  }

  private remoteCommandFailed(error: unknown): void {
    if (this.remote === undefined || this.disconnectKind !== undefined) return
    const kind = classifyCommandFailure(error)
    if (kind === undefined) return
    this.disconnectKind = kind
    this.disconnectError = error
    this.heartbeat?.stop()
  }

  private refuseAfterDisconnect(): void {
    const lost = this.disconnectSummary
    if (lost !== undefined) throw new Error(lost)
  }

  // Every device operation holds the heartbeat off, so a beat never overlaps it.
  private async holdingHeartbeat<T>(work: () => Promise<T>): Promise<T> {
    const heartbeat = this.heartbeat
    if (heartbeat === undefined) return work()
    await heartbeat.enter()
    try {
      return await work()
    } finally {
      heartbeat.leave()
    }
  }

  // WebdriverIO's errors repeat the full request url, with its path and session id.
  private withoutEndpoint(error: unknown): unknown {
    const remote = this.remote
    if (remote === undefined) return error
    if (typeof error === 'string') return scrubDeviceEndpoint(error, remote)
    let current: unknown = error
    for (let depth = 0; current instanceof Error && depth < 8; depth += 1) {
      current.message = scrubDeviceEndpoint(current.message, remote)
      if (typeof current.stack === 'string') {
        current.stack = scrubDeviceEndpoint(current.stack, remote)
      }
      current = current.cause
    }
    return error
  }

  // ---------------------------------------------------------------------------
  // Device log capture
  // ---------------------------------------------------------------------------

  async pollDeviceLogs(): Promise<void> {
    if (!this.captureConsole) return
    if (!this.driver || this.disconnectKind !== undefined) return
    const driver = this.driver
    try {
      const logs = await this.holdingHeartbeat(
        () => driver.getLogs('syslog') as Promise<{ message: string; timestamp?: number; level?: string }[]>,
      )
      for (const entry of logs) {
        const parsed = parseIOSSyslogLine(entry.message, entry.timestamp ?? Date.now(), this.bundleId)
        if (parsed) {
          this.consoleLogs.push(parsed)
          continue
        }
        // Fallback: if regex didn't match, use the raw message with Appium-provided level
        if (entry.message?.trim()) {
          this.consoleLogs.push({
            level: IOS_LEVEL_MAP[entry.level ?? ''] ?? 'info',
            text: entry.message.trim(),
            timestamp: entry.timestamp ?? Date.now(),
          })
        }
      }
      if (this.consoleLogs.length > 1000) {
        this.consoleLogs = this.consoleLogs.slice(-500)
      }
    } catch {
      // getLogs may fail in some Appium configurations
    }
  }

  drainConsoleLogs(level?: string): ConsoleLogEntry[] {
    const newLogs = this.consoleLogs.slice(this.consoleDrainIndex)
    this.consoleDrainIndex = this.consoleLogs.length
    if (!level) return newLogs
    return newLogs.filter(e => e.level === level)
  }

  // ---------------------------------------------------------------------------
  // Web context helpers
  // ---------------------------------------------------------------------------

  /** Lazily detect the WEBVIEW context.  Cached after first lookup. */
  private async getWebContext(): Promise<string | null> {
    if (!this.webContextChecked) {
      this.webContextChecked = true
      try {
        const contexts = await this.driver!.getContexts() as string[]
        this.activeWebContext = contexts.find(c =>
          typeof c === 'string' && c.includes('WEBVIEW')
        ) ?? null
      } catch {
        this.activeWebContext = null
      }
    }
    return this.activeWebContext
  }

  /** Invalidate the cached web context so next getWebContext() re-queries. */
  private invalidateWebContext(): void {
    this.webContextChecked = false
    this.activeWebContext = null
  }

  private async readForegroundBundleId(): Promise<string | undefined> {
    try {
      const info = await this.driver!.execute('mobile: activeAppInfo')
      if (!info || typeof info !== 'object') return undefined
      const bundleId = (info as { bundleId?: unknown }).bundleId
      return firstNonEmpty(typeof bundleId === 'string' ? bundleId : undefined)
    } catch {
      return undefined
    }
  }

  private isBrowserSession(): boolean {
    return this.config !== null && browserModeName(this.config) !== undefined
  }

  private async ensureContext(target: string): Promise<void> {
    if (this.currentContext === target) return
    try {
      await this.driver!.switchContext(target)
      this.currentContext = target
    } catch {
      this.currentContext = null
    }
  }

  // ---------------------------------------------------------------------------
  // Screenshots
  // ---------------------------------------------------------------------------

  private async captureScreenshot(): Promise<Buffer | undefined> {
    try {
      if (this.driver) {
        const base64 = await this.driver.takeScreenshot()
        return Buffer.from(base64, 'base64')
      }
      return undefined
    } catch {
      return undefined
    }
  }

  private async readIOSPageSource(): Promise<string> {
    const driver = this.driver!
    if (
      this.snapshotDepth < this.sessionSnapshotDepth
      && this.readsAtLoweredDepth >= IOS_SNAPSHOT_PROBE_INTERVAL
    ) {
      this.readsAtLoweredDepth = 0
      try {
        await driver.updateSettings({ snapshotMaxDepth: this.sessionSnapshotDepth })
        this.snapshotDepth = this.sessionSnapshotDepth
      } catch {
        // the read proceeds at the lowered depth
      }
    }
    try {
      return this.countLoweredRead(await driver.getPageSource())
    } catch (readErr) {
      const depthError = isIOSSnapshotDepthError(readErr)
      if (!depthError && !isIOSSnapshotReadError(readErr)) throw readErr
      if (depthError && this.snapshotDepth > IOS_SNAPSHOT_FALLBACK_DEPTH) {
        try {
          await driver.updateSettings({ snapshotMaxDepth: IOS_SNAPSHOT_FALLBACK_DEPTH })
        } catch {
          throw readErr
        }
        const failedDepth = this.snapshotDepth
        this.snapshotDepth = IOS_SNAPSHOT_FALLBACK_DEPTH
        this.readsAtLoweredDepth = 0
        if (!this.snapshotDepthWarned) {
          this.snapshotDepthWarned = true
          const detail = (readErr instanceof Error ? readErr.message : String(readErr))
            .split('\n')[0]
            .slice(0, 160)
          printRunText(
            `[ios-adapter] page source failed at snapshotMaxDepth ${failedDepth}; later reads stay at ${IOS_SNAPSHOT_FALLBACK_DEPTH} and retry ${this.sessionSnapshotDepth} every ${IOS_SNAPSHOT_PROBE_INTERVAL} reads (${detail})`,
            (text) => console.warn(text),
          )
        }
      }
      return this.countLoweredRead(await driver.getPageSource())
    }
  }

  private countLoweredRead(xml: string): string {
    if (this.snapshotDepth < this.sessionSnapshotDepth) this.readsAtLoweredDepth++
    return xml
  }

  private async tapAt(point: { x: number; y: number }): Promise<void> {
    const driver = this.driver!
    await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
      .move({ x: Math.round(point.x), y: Math.round(point.y) })
      .down({ button: 0 })
      .pause(IOS_TAP_HOLD_MS)
      .up({ button: 0 }))
  }

  private async readRect(elementId: string): Promise<Rect | undefined> {
    try {
      const rect = await this.driver!.getElementRect(elementId)
      return rect && typeof rect.x === 'number' ? rect : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The ref's own text-entry element: candidates of its XCUI type (selector built from the fixed
   * type list only, never from app-supplied text) whose rect matches the observed bounds. Only a
   * unique match is used; two or more matches, or none, ⇒ undefined. Position never selects.
   */
  private async locateIOSTextTarget(ref: string): Promise<IOSTextTarget | undefined> {
    const refData = this.lastRefs[ref]
    const nativeType = refData?.nativeType
    const bounds = refData?.bounds
    if (!nativeType || !IOS_EDITABLE_TYPES.has(nativeType) || !bounds) return undefined
    let candidates: IOSTextElement[]
    try {
      candidates = Array.from(await this.driver!.$$(`-ios class chain:**/${nativeType}`) as unknown as IOSTextElement[])
    } catch {
      return undefined
    }
    const matches: IOSTextTarget[] = []
    for (const el of candidates) {
      if (!el?.elementId) continue
      const rect = await this.readRect(el.elementId)
      if (!rect || !rectMatches(rect, bounds)) continue
      matches.push({ el, rect })
    }
    return matches.length === 1 ? matches[0] : undefined
  }

  private async readIOSFocusedIds(): Promise<string[]> {
    const driver = this.driver!
    try {
      const id = elementIdOf(await driver.getActiveElement())
      if (id) return [id]
    } catch {
      // No element reports keyboard focus; fall through to the focus-engine flag.
    }
    const ids: string[] = []
    for (const type of IOS_EDITABLE_TYPES) {
      try {
        const focused = Array.from(await driver.$$(`-ios class chain:**/${type}[\`hasFocus == 1\`]`) as unknown as IOSTextElement[])
        for (const el of focused) if (el?.elementId) ids.push(el.elementId)
      } catch {
        // Try the next type.
      }
    }
    return ids
  }

  /**
   * WDA's typing taps an element that lacks keyboard focus and then sends keystrokes without
   * re-checking focus, so they land wherever focus is. Text is typed only once the target (or
   * a descendant) holds keyboard focus.
   */
  private async confirmIOSKeyboardFocus(target: IOSTextTarget): Promise<FocusOutcome> {
    let outcome: FocusOutcome = 'none'
    for (let poll = 0; poll < FOCUS_POLLS; poll++) {
      if (poll > 0) await this.driver!.pause(FOCUS_POLL_PAUSE_MS)
      const ids = await this.readIOSFocusedIds()
      if (ids.length === 0) {
        outcome = 'none'
        continue
      }
      for (const id of ids) {
        if (id === target.el.elementId) return 'focused'
        const rect = await this.readRect(id)
        if (rect && rectWithin(rect, target.rect)) return 'focused'
      }
      outcome = 'elsewhere'
    }
    return outcome
  }

  private textInputRefusal(
    verb: FillRefusalMeta['verb'],
    ref: string,
    evidence: Exclude<FillRefusalMeta['evidence'], 'text-has-line-breaks'>,
    box?: TextBox,
  ): ActionResult {
    const nothing = verb === 'fill' ? 'Nothing was typed.' : 'Nothing was cleared.'
    let error: string
    switch (evidence) {
      case 'no-editable-signal': {
        const picker = isIOSNativeSelectTarget(this.lastRefs[ref]) ? ' Use nativeSelect for native pickers.' : ''
        error = `Element ${ref} is not editable: the observation carries no editable signal for it.${picker} ${nothing}`
        break
      }
      case 'no-keyboard-focus':
        error = `Element ${ref} is not editable: it did not take keyboard focus when tapped. ${nothing}`
        break
      case 'focus-elsewhere':
        error = `Element ${ref} is not editable here: after tapping it, keyboard focus is on another element. Input is never sent to an element other than the target. ${nothing}`
        break
      case 'stale-target':
        error = `Element ${ref} was not found at its observed position; the screen changed. Re-observe before typing. ${nothing}`
        break
      default:
        return assertNever(evidence)
    }
    const cause: FillRefusalMeta['cause'] = evidence === 'stale-target' ? 'target-not-found' : 'not-editable'
    const fillRefusal: FillRefusalMeta = { verb, cause, evidence }
    return { success: false, error, ...(box ?? {}), metadata: { fillRefusal } }
  }

  /** Gate → own-element lookup → tap → keyboard-focus check shared by fill and clearText. */
  private async focusIOSTextTarget(
    verb: FillRefusalMeta['verb'],
    ref: string,
    box: TextBox,
  ): Promise<{ target: IOSTextTarget } | { refusal: ActionResult }> {
    if (this.lastRefs[ref]?.editable !== true) {
      return { refusal: this.textInputRefusal(verb, ref, 'no-editable-signal') }
    }
    const target = await this.locateIOSTextTarget(ref)
    if (!target) return { refusal: this.textInputRefusal(verb, ref, 'stale-target') }
    await this.tapAt(box.coordinates)
    const focus = await this.confirmIOSKeyboardFocus(target)
    if (focus === 'focused') return { target }
    return {
      refusal: this.textInputRefusal(verb, ref, focus === 'elsewhere' ? 'focus-elsewhere' : 'no-keyboard-focus', box),
    }
  }

  /** A non-empty empty-field hint (XCUITest placeholderValue); undefined when absent. */
  private async readIOSPlaceholder(el: { getAttribute: (name: string) => Promise<string | null> }): Promise<string | undefined> {
    try {
      const hint = await el.getAttribute('placeholderValue')
      return typeof hint === 'string' && hint !== '' ? hint : undefined
    } catch {
      return undefined
    }
  }

  /** Read a focused element's `value` attribute; undefined when nothing is readable. */
  private async readIOSValue(el: { getAttribute: (name: string) => Promise<string | null> }): Promise<string | undefined> {
    try {
      const value = await el.getAttribute('value')
      return typeof value === 'string' ? value : undefined
    } catch {
      return undefined
    }
  }

  // XCUITest `value` lags after `addValue`, so an append read back as the prior is unverified.
  private async fillIOSCompound(
    el: {
      getAttribute: (name: string) => Promise<string | null>
      setValue: (value: string) => Promise<void>
      addValue: (value: string) => Promise<void>
    },
    action: { text: string; clearMode: 'replace' | 'append'; submit: boolean },
    box: TextBox,
    secure: boolean,
    multiline: boolean,
    target: IOSTextTarget,
  ): Promise<ActionResult> {
    const driver = this.driver!
    const isAppend = action.clearMode === 'append'
    // Prior value first for append, before any typing.
    let prior = isAppend ? (await this.readIOSValue(el)) ?? '' : ''
    if (prior !== '' && prior === await this.readIOSPlaceholder(el)) prior = ''

    if (isAppend) {
      await el.addValue(action.text)
    } else {
      await el.setValue(action.text)
    }

    const expected = isAppend ? prior + action.text : action.text
    const raw = await this.readIOSValue(el)
    // A lagged append re-read equal to the prior shows nothing of the appended text: unverified.
    const actual = isAppend && raw === prior ? undefined : raw
    const verdict = compareFillReread({ expected, actual, secure })
    const fillVerdict: FillVerdictMeta = {
      verb: 'fill',
      verdict: verdict.verdict,
      ...(verdict.secure ? { secure: true as const } : {}),
    }
    const unsent: FillSubmitMeta = multiline ? { sent: false, reason: 'multi-line-field' } : { sent: false }
    const notice = action.submit && multiline ? { data: MULTI_LINE_SUBMIT_NOTICE } : {}

    // Return/newline AFTER the re-read, only when the fill is not a failure, in a single-line field.
    let fillSubmit: FillSubmitMeta = unsent
    if (verdict.ok && action.submit && !multiline) {
      if (raw === undefined && (await this.confirmIOSKeyboardFocus(target)) !== 'focused') {
        fillSubmit = { sent: false, reason: 'focus-lost' }
      } else {
        await driver.keys(['\n'])
        fillSubmit = { sent: true }
      }
    }
    const metadata = {
      ...(verdict.meta ? { fillReread: verdict.meta } : {}),
      fillVerdict,
      ...(action.submit ? { fillSubmit } : {}),
    }
    return verdict.ok
      ? { success: true, ...box, ...notice, metadata }
      : { success: false, error: verdict.selfCorrectingError, ...box, ...notice, metadata }
  }

  // iOS swipes report unknown movement; `readInterimTree` mints no refs and takes no screenshot.
  private async buildIOSScrollPrimitives(
    scrollDirection: Direction,
    maxSwipes: number,
    factor = 1,
  ): Promise<ScrollPrimitives> {
    const driver = this.driver!
    const viewport = await driver.getWindowSize()
    const axisLength = scrollDirection === 'left' || scrollDirection === 'right' ? viewport.width : viewport.height
    const distance = Math.max(1, Math.round(axisLength * 0.6 * factor))

    return {
      swipeOnce: async (direction: Direction, ref?: Ref): Promise<SwipeSignal> => {
        let sx = Math.round(viewport.width / 2)
        let sy = Math.round(viewport.height / 2)
        if (ref) {
          const { center } = new MobileElementResolver(this.lastRefs).resolve(ref)
          sx = Math.round(center.x)
          sy = Math.round(center.y)
        }
        const pts = computeSwipe(sx, sy, fingerDirectionFor(direction), distance)
        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x: pts.startX, y: pts.startY })
          .down({ button: 0 })
          .move({ x: pts.endX, y: pts.endY, duration: 300 })
          .up({ button: 0 }))
        // XCUITest/WDA report no movement or boundary for a swipe or a direction scroll.
        return 'unknown'
      },
      nativeSearchScroll: async (target: string, ref?: Ref): Promise<boolean> => {
        // The search ignores the container, so an unknown ref must fail before it scrolls.
        if (ref) new MobileElementResolver(this.lastRefs).resolve(ref)
        // buildIOSPredicate re-validates + escapes; a control char throws (the case already rejected
        // control chars up front, so this is escaping only). Native-rung failure is a soft fallback.
        const predicateString = buildIOSPredicate(target)
        try {
          // direction outranks predicateString in XCUITest's strategy order, so it is never sent here.
          await driver.execute('mobile: scroll', { predicateString })
          return true
        } catch {
          return false
        }
      },
      readInterimTree: async (): Promise<InterimNode[]> => {
        const xml = await this.readIOSPageSource()
        const { nodes } = parseMobileSource(xml, 'ios', viewport)
        return nodes
      },
    }
  }

  // A simulator has no `listApps`, so `appName` needs a real device; `bundleId` works without it.
  private async openApp(action: { appName: string } | { bundleId: string }): Promise<ActionResult> {
    const driver = this.driver!
    const registry = await this.ensureAppRegistry()

    if ('bundleId' in action) {
      return await this.openByBundleId(action.bundleId, registry)
    }

    // Registry unavailable on a simulator: the `appName` lane answers with the degradation error.
    if (registry === null) {
      return {
        success: false,
        error:
          `openApp could not enumerate installed apps by name: "mobile: listApps" is unavailable on `
          + `iOS simulators. Retry with an explicit openApp {bundleId} using the app's exact bundle identifier.`,
      }
    }

    let reg = registry
    let resolution = resolveAppName(action.appName, reg)
    if (resolution.kind === 'unknown' || resolution.kind === 'ambiguous') {
      const fresh = await this.enumerateApps()
      if (fresh !== null) {
        this.appRegistry = fresh
        reg = fresh
        resolution = resolveAppName(action.appName, reg)
      }
    }

    switch (resolution.kind) {
      case 'exact':
      case 'fuzzy':
        await driver.activateApp(resolution.id)
        return { success: true, metadata: { openApp: { resolvedId: resolution.id, matchKind: resolution.kind } } }
      case 'ambiguous':
      case 'unknown': {
        const ids = resolution.candidates.map((c) => c.id).join(', ')
        const lead =
          resolution.kind === 'ambiguous' ? 'is ambiguous between installed apps' : 'did not match an installed app'
        return {
          success: false,
          error: `openApp: "${action.appName}" ${lead}. Closest candidates: ${ids || '(none)'}. Retry openApp {bundleId} with the exact bundle identifier.`,
        }
      }
    }
  }

  // Without a registry, validate via `isAppInstalled` or convert an `activateApp` rejection.
  private async openByBundleId(bundleId: string, registry: AppRegistryEntry[] | null): Promise<ActionResult> {
    const driver = this.driver!
    if (registry !== null) {
      if (!registry.some((entry) => entry.id === bundleId)) {
        return {
          success: false,
          error: `openApp: bundleId "${bundleId}" is not installed (not in the app registry). Verify the bundle identifier or use openApp {appName}.`,
        }
      }
      await driver.activateApp(bundleId)
      return { success: true, metadata: { openApp: { resolvedId: bundleId, matchKind: 'explicit' } } }
    }

    // Registry unavailable (simulator): validate via isAppInstalled when the driver exposes it.
    const isAppInstalled = (driver as { isAppInstalled?: (id: string) => Promise<boolean> }).isAppInstalled
    if (typeof isAppInstalled === 'function') {
      let installed = false
      try {
        installed = await isAppInstalled.call(driver, bundleId)
      } catch {
        installed = false
      }
      if (!installed) {
        return {
          success: false,
          error: `openApp: bundleId "${bundleId}" is not installed on this device. Verify the bundle identifier.`,
        }
      }
      await driver.activateApp(bundleId)
      return { success: true, metadata: { openApp: { resolvedId: bundleId, matchKind: 'explicit' } } }
    }

    // Last resort — attempt activateApp and convert a rejection into the §7.1 form (never a false success).
    try {
      await driver.activateApp(bundleId)
      return { success: true, metadata: { openApp: { resolvedId: bundleId, matchKind: 'explicit' } } }
    } catch (err) {
      return {
        success: false,
        error: `openApp: could not launch bundleId "${bundleId}": ${err instanceof Error ? err.message : String(err)}. Verify the bundle identifier.`,
      }
    }
  }

  /** Return the cached registry, enumerating once on first use. Failed enumeration returns null (uncached). */
  private async ensureAppRegistry(): Promise<AppRegistryEntry[] | null> {
    if (this.appRegistry !== null) return this.appRegistry
    if (this.deviceType === 'simulator') return null
    const enumerated = await this.enumerateApps()
    if (enumerated !== null) this.appRegistry = enumerated
    return enumerated
  }

  // Driver only, no simctl; a device of unknown type that refuses `listApps` leaves it unavailable.
  private async enumerateApps(): Promise<AppRegistryEntry[] | null> {
    const driver = this.driver!
    if (this.deviceType === 'simulator') return null
    try {
      const raw = await driver.execute('mobile: listApps')
      return this.mapListApps(raw)
    } catch {
      return null
    }
  }

  /** Coerce a `mobile: listApps` result (bundle-id-keyed map, or an array of entries) into the registry. */
  private mapListApps(raw: unknown): AppRegistryEntry[] {
    const labelOf = (value: unknown): string | undefined => {
      if (!value || typeof value !== 'object') return undefined
      const v = value as Record<string, unknown>
      for (const key of ['CFBundleName', 'CFBundleDisplayName', 'label', 'name']) {
        const candidate = v[key]
        if (typeof candidate === 'string' && candidate.length > 0) return candidate
      }
      return undefined
    }
    const entries: AppRegistryEntry[] = []
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue
        const v = item as Record<string, unknown>
        const id = v.bundleId ?? v.CFBundleIdentifier ?? v.id
        if (typeof id !== 'string' || id.length === 0) continue
        const label = labelOf(item)
        entries.push(label !== undefined ? { id, label } : { id })
      }
    } else if (raw && typeof raw === 'object') {
      for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!id) continue
        const label = labelOf(value)
        entries.push(label !== undefined ? { id, label } : { id })
      }
    }
    return entries
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  private async executeAction(action: ActionsFor<'ios'>): Promise<ActionResult> {
    const driver = this.driver!
    const resolver = new MobileElementResolver(this.lastRefs)

    // Ensure we're in native context for touch gestures
    await this.ensureContext('NATIVE_APP')

    switch (action.type) {
      case 'tap': {
        const { center, bounds } = resolver.resolve(action.ref)
        await this.tapAt(center)
        return { success: true, coordinates: center, boundingBox: bounds }
      }

      case 'fill': {
        // Gated on the observed editable signal; located by XCUI type and bounds, focus confirmed.
        const { center, bounds } = resolver.resolve(action.ref)
        const box = { coordinates: center, boundingBox: bounds }
        const focused = await this.focusIOSTextTarget('fill', action.ref, box)
        if ('refusal' in focused) return focused.refusal
        const nativeType = this.lastRefs[action.ref]?.nativeType
        return await this.fillIOSCompound(
          focused.target.el,
          action,
          box,
          nativeType === 'XCUIElementTypeSecureTextField',
          nativeType === 'XCUIElementTypeTextView',
          focused.target,
        )
      }

      case 'nativeSelect': {
        const { center, bounds } = resolver.resolve(action.ref)
        const refData = this.lastRefs[action.ref]
        if (!isIOSNativeSelectTarget(refData)) {
          return {
            success: false,
            error: 'nativeSelect only supports native iOS picker wheels and picker controls. Use tap, swipe, or tapCoordinate for custom controls.',
            coordinates: center,
            boundingBox: bounds,
          }
        }

        const wheels = await findIOSPickerWheels(driver, this.lastRefs, action.ref, refData)
        if (wheels.length === 0) {
          return {
            success: false,
            error: 'Could not find an iOS picker wheel for nativeSelect. Use tap, swipe, or tapCoordinate for custom controls.',
            coordinates: center,
            boundingBox: bounds,
          }
        }
        if (wheels.length > 1) {
          return {
            success: false,
            error: 'Found multiple iOS picker wheels for nativeSelect. Do not guess which wheel to change; target a specific picker wheel or use tap/swipe/tapCoordinate.',
            coordinates: center,
            boundingBox: bounds,
          }
        }

        const wheel = wheels[0]
        await wheel.setValue(action.value)
        const selectedValue = await getElementValue(wheel)
        let matchStrategy: 'exact' | 'normalized' | 'setValue-accepted' = 'setValue-accepted'
        if (selectedValue === action.value) {
          matchStrategy = 'exact'
        } else if (selectedValue && normalizePickerValue(selectedValue) === normalizePickerValue(action.value)) {
          matchStrategy = 'normalized'
        } else if (selectedValue) {
          return {
            success: false,
            error: `iOS picker wheel value is "${selectedValue}" after nativeSelect, expected "${action.value}".`,
            coordinates: center,
            boundingBox: bounds,
            data: { requestedValue: action.value, matchedValue: selectedValue },
          }
        }

        return {
          success: true,
          coordinates: center,
          boundingBox: bounds,
          data: {
            requestedValue: action.value,
            matchedValue: selectedValue ?? action.value,
            matchStrategy,
          },
        }
      }

      case 'scroll': {
        // iOS swipes report unknown movement, so only a visible target ends a search early.
        if (action.mode === 'untilVisible') {
          // Reject a hostile or control-char target up front, never interpolating it.
          try {
            escapeIOSPredicateText(action.text)
          } catch (err) {
            return { success: false, error: err instanceof Error ? err.message : String(err) }
          }
          const primitives = await this.buildIOSScrollPrimitives(action.direction, action.maxSwipes)
          const { meta } = await runUntilVisibleLoop(primitives, {
            target: action.text,
            direction: action.direction,
            maxSwipes: action.maxSwipes,
            retryOpposite: action.retryOpposite,
            ...(action.ref ? { ref: action.ref } : {}),
          })
          return { success: true, metadata: { scrollUntilVisible: meta } }
        }

        // direction mode: page / halfPage / toEnd.
        const factor = action.amount === 'halfPage' ? 0.5 : 1
        const primitives = await this.buildIOSScrollPrimitives(action.direction, 0, factor)
        if (action.amount === 'toEnd') {
          const { meta } = await runToEndScroll(primitives, action.direction, action.ref)
          return { success: true, metadata: { scrollUntilVisible: meta } }
        }
        const { meta } = await runDirectionScroll(primitives, {
          direction: action.direction,
          ...(action.ref ? { ref: action.ref } : {}),
        })
        return { success: true, metadata: { scrollUntilVisible: meta } }
      }

      case 'swipe': {
        const { width, height } = await driver.getWindowSize()

        // `path` drives explicit points; a direction swipes a page from the ref or screen center.
        let pts: { startX: number; startY: number; endX: number; endY: number }
        if (action.mode === 'path') {
          pts = {
            startX: Math.round(action.from.x),
            startY: Math.round(action.from.y),
            endX: Math.round(action.to.x),
            endY: Math.round(action.to.y),
          }
        } else {
          let sx = Math.round(width / 2)
          let sy = Math.round(height / 2)
          if (action.ref) {
            const { center } = resolver.resolve(action.ref)
            sx = Math.round(center.x)
            sy = Math.round(center.y)
          }
          const distance = Math.round(height * 0.6)
          pts = computeSwipe(sx, sy, action.direction, distance)
        }
        warnIfOutOfBounds({ x: pts.startX, y: pts.startY }, { width, height }, 'swipe')
        warnIfOutOfBounds({ x: pts.endX, y: pts.endY }, { width, height }, 'swipe')
        const swipeDuration = action.durationMs

        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x: pts.startX, y: pts.startY })
          .down({ button: 0 })
          .move({ x: pts.endX, y: pts.endY, duration: swipeDuration })
          .up({ button: 0 }))
        return {
          success: true,
          startCoordinates: { x: pts.startX, y: pts.startY },
          endCoordinates: { x: pts.endX, y: pts.endY },
        }
      }

      case 'pinch': {
        const { width: pinchW, height: pinchH } = await driver.getWindowSize()
        let pcx = Math.round(pinchW / 2)
        let pcy = Math.round(pinchH / 2)

        if ('ref' in action) {
          const { center } = resolver.resolve(action.ref)
          pcx = Math.round(center.x)
          pcy = Math.round(center.y)
        } else {
          pcx = action.x
          pcy = action.y
        }
        warnIfOutOfBounds({ x: pcx, y: pcy }, { width: pinchW, height: pinchH }, 'pinch')

        const { finger1Start, finger1End, finger2Start, finger2End } = computePinch(pcx, pcy, action.scale)
        const pinchDuration = 500

        await performTouches(driver, [
          driver.action('pointer', { parameters: { pointerType: 'touch' } })
            .move({ x: Math.round(finger1Start.x), y: Math.round(finger1Start.y) })
            .down({ button: 0 })
            .move({ x: Math.round(finger1End.x), y: Math.round(finger1End.y), duration: pinchDuration })
            .up({ button: 0 }),
          driver.action('pointer', { parameters: { pointerType: 'touch' } })
            .move({ x: Math.round(finger2Start.x), y: Math.round(finger2Start.y) })
            .down({ button: 0 })
            .move({ x: Math.round(finger2End.x), y: Math.round(finger2End.y), duration: pinchDuration })
            .up({ button: 0 }),
        ])
        return { success: true, coordinates: { x: pcx, y: pcy } }
      }

      case 'multiTap': {
        const { width: mtW, height: mtH } = await driver.getWindowSize()
        let mtcx = Math.round(mtW / 2)
        let mtcy = Math.round(mtH / 2)

        if ('ref' in action) {
          const { center } = resolver.resolve(action.ref)
          mtcx = Math.round(center.x)
          mtcy = Math.round(center.y)
        } else {
          mtcx = action.x
          mtcy = action.y
        }
        warnIfOutOfBounds({ x: mtcx, y: mtcy }, { width: mtW, height: mtH }, 'multiTap')

        const positions = computeFingerPositions(mtcx, mtcy, action.fingers)
        await performTouches(
          driver,
          positions.map(pos =>
            driver.action('pointer', { parameters: { pointerType: 'touch' } })
              .move({ x: Math.round(pos.x), y: Math.round(pos.y) })
              .down({ button: 0 })
              .pause(100)
              .up({ button: 0 })
          )
        )
        return { success: true }
      }

      case 'longpress': {
        const { center } = resolver.resolve(action.ref)
        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x: Math.round(center.x), y: Math.round(center.y) })
          .down({ button: 0 })
          .pause(action.duration ?? 1000)
          .up({ button: 0 }))
        return { success: true }
      }

      case 'waitFor': {
        // `text` and `gone` poll the native accessibility tree; `selector` is a web-only mode.
        if (action.on === 'selector') {
          return {
            success: false,
            error: 'waitFor {on:"selector"} (CSS/XPath) is a web-only mode. On native iOS, wait on visible text with waitFor {on:"text"} or {on:"gone"}.',
          }
        }
        const wantPresent = action.on === 'text'
        const needle = action.text
        const deadline = Date.now() + action.timeoutMs
        for (;;) {
          let source = ''
          try {
            source = await this.readIOSPageSource()
          } catch {
            source = ''
          }
          if (source.includes(needle) === wantPresent) return { success: true }
          if (Date.now() >= deadline) break
          await driver.pause(Math.min(250, Math.max(1, deadline - Date.now())))
        }
        return {
          success: false,
          error: wantPresent
            ? `waitFor: text "${needle}" did not appear within ${action.timeoutMs}ms.`
            : `waitFor: text "${needle}" was still present after ${action.timeoutMs}ms.`,
        }
      }

      case 'delay': {
        await driver.pause(action.ms)
        return { success: true }
      }

      case 'keypress': {
        // Only `press` is meaningful on mobile; key hold and release are web-only.
        if (action.mode !== 'press') {
          return {
            success: false,
            error: `keypress {mode:"${action.mode}"} (key hold/release) is web-only. On mobile, emit keypress {mode:"press"} to send the key.`,
          }
        }
        for (const rawKey of action.keys) {
          const mapped = KEY_MAP[rawKey] ?? rawKey
          await driver.keys([mapped])
        }
        return { success: true }
      }

      // --- New actions ---

      case 'hideKeyboard': {
        try {
          await driver.hideKeyboard()
        } catch {
          // Keyboard may already be hidden
        }
        return { success: true }
      }

      case 'clearText': {
        const { center, bounds } = resolver.resolve(action.ref)
        const box = { coordinates: center, boundingBox: bounds }
        const focused = await this.focusIOSTextTarget('clearText', action.ref, box)
        if ('refusal' in focused) return focused.refusal
        const { el } = focused.target
        await el.clearValue()
        const remaining = (await this.readIOSValue(el)) ?? ''
        if (remaining === '' || remaining === await this.readIOSPlaceholder(el)) {
          return { success: true, ...box }
        }
        const secure = this.lastRefs[action.ref]?.nativeType === 'XCUIElementTypeSecureTextField'
        const residue = secure ? ` (${remaining.length} characters remain)` : ''
        return {
          success: false,
          error: `Element ${action.ref}: the field still has text after clearing${residue} — re-observe and retry.`,
          ...box,
        }
      }

      case 'openUniversalLink': {
        const explicit = firstNonEmpty(action.bundleId)
        const configured = firstNonEmpty(this.bundleId)
        const openInApp = async (appId: string): Promise<void> => {
          await driver.execute('mobile: deepLink', { url: action.url, bundleId: appId })
        }
        const openScoped = async (appId: string): Promise<ActionResult> => {
          try {
            await openInApp(appId)
            this.invalidateWebContext()
            return { success: true }
          } catch (err) {
            return { success: false, error: `Failed to open universal link ${action.url} in iOS app ${appId}: ${err instanceof Error ? err.message : String(err)}` }
          }
        }
        if (!/^https?:\/\//i.test(action.url)) {
          const bundleId = explicit ?? configured
          if (!bundleId) {
            return { success: false, error: `Missing iOS bundle id for native deep link: ${action.url}` }
          }
          return openScoped(bundleId)
        }
        if (explicit) return openScoped(explicit)
        if (this.isBrowserSession()) {
          try {
            await driver.url(action.url)
            this.invalidateWebContext()
            return { success: true }
          } catch (err) {
            return { success: false, error: `Failed to open universal link ${action.url}: ${err instanceof Error ? err.message : String(err)}` }
          }
        }
        let configuredFailure: string | undefined
        if (configured) {
          try {
            await openInApp(configured)
            this.invalidateWebContext()
            return { success: true }
          } catch (err) {
            configuredFailure = `opening it in the configured iOS app ${configured} failed first: ${firstErrorLine(err)}`
          }
        }
        // The system handler hands an http(s) link no installed app claims to Safari; the
        // before/after foreground check turns that hand-off into a failure. The window (~6 s)
        // covers a cold Safari or app launch, which can take 3-4 s to reach the front.
        const before = await this.readForegroundBundleId()
        try {
          await driver.url(action.url)
        } catch (err) {
          return {
            success: false,
            error: `Failed to open universal link ${action.url} through the iOS system handler: ${firstErrorLine(err)}${configuredFailure ? ` (${configuredFailure})` : ''}`,
          }
        }
        this.invalidateWebContext()
        if (!before || before === IOS_SAFARI_BUNDLE_ID) return { success: true }
        let after: string | undefined
        for (let poll = 0; poll < IOS_LINK_HANDOFF_POLLS; poll++) {
          await driver.pause(IOS_LINK_HANDOFF_PAUSE_MS)
          after = await this.readForegroundBundleId()
          if (after && after !== before && after !== IOS_SPRINGBOARD_BUNDLE_ID) break
        }
        if (after !== IOS_SAFARI_BUNDLE_ID) return { success: true }
        let error = `iOS opened ${action.url} in Safari: no installed app claimed the link (the foreground app was ${before}). Pass bundleId to open it in a specific app, or com.apple.mobilesafari to open it in Safari.`
        if (before !== IOS_SPRINGBOARD_BUNDLE_ID) {
          try {
            await driver.activateApp(before)
            error += ` Returned to ${before}.`
          } catch (err) {
            error += ` Could not return to ${before}: ${firstErrorLine(err)}.`
          }
        }
        return { success: false, error }
      }

      case 'assertValue': {
        // The adapter resolves the source to a raw value; the runner-side comparator judges.
        const webCtx = await this.getWebContext()
        const inWeb = webCtx !== null
        if ('expr' in action) {
          if (!inWeb) {
            return {
              success: false,
              error: 'assertValue {expr} evaluates JavaScript and is only available in an iOS WebView/browser context. Assert on a native signal, or run against a web target.',
            }
          }
          await this.ensureContext(webCtx!)
          const value = await driver.execute(`return (${action.expr});`)
          return { success: true, data: value }
        }
        switch (action.source) {
          case 'url': {
            if (!inWeb) {
              return {
                success: false,
                error: 'assertValue {source:"url"} reads the browser URL and is only available in an iOS WebView/browser context; native screens have no URL.',
              }
            }
            await this.ensureContext(webCtx!)
            const value = await driver.execute('return window.location.href;')
            return { success: true, data: value }
          }
          case 'storage': {
            if (!inWeb) {
              return {
                success: false,
                error: 'assertValue {source:"storage"} reads Web Storage and is only available in an iOS WebView/browser context.',
              }
            }
            await this.ensureContext(webCtx!)
            const value = await driver.execute(
              'return Object.fromEntries(Object.keys(localStorage).map(function(k){return [k, localStorage.getItem(k)];}));',
            )
            return { success: true, data: value }
          }
          case 'network':
            return {
              success: false,
              error: 'assertValue {source:"network"} (HTTP log inspection) is not available on the iOS adapter. Use a web target for network assertions, or assert on visible UI text.',
            }
        }
      }

      case 'drag': {
        const from = resolver.resolve(action.fromRef)
        const to = resolver.resolve(action.toRef)
        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x: Math.round(from.center.x), y: Math.round(from.center.y) })
          .down({ button: 0 })
          .pause(300)
          .move({ x: Math.round(to.center.x), y: Math.round(to.center.y), duration: 500 })
          .up({ button: 0 }))
        return { success: true }
      }

      case 'doubleTap': {
        const { center, bounds } = resolver.resolve(action.ref)
        const x = Math.round(center.x)
        const y = Math.round(center.y)
        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x, y })
          .down({ button: 0 })
          .up({ button: 0 })
          .pause(50)
          .down({ button: 0 })
          .up({ button: 0 }))
        return { success: true, coordinates: center, boundingBox: bounds }
      }

      case 'openApp':
        return await this.openApp(action)

      case 'stopApp': {
        await driver.terminateApp(action.bundleId)
        return { success: true }
      }

      case 'setOrientation': {
        await driver.setOrientation(action.orientation === 'landscape' ? 'LANDSCAPE' : 'PORTRAIT')
        return { success: true }
      }

      case 'executeScript': {
        const result = await driver.execute(action.command, action.args ?? {})
        return { success: true, data: result }
      }

      case 'tapCoordinate': {
        const x = action.x
        const y = action.y
        const tcVp = await driver.getWindowSize()
        warnIfOutOfBounds({ x, y }, { width: tcVp.width, height: tcVp.height }, 'tapCoordinate')
        await this.tapAt({ x, y })
        return { success: true, coordinates: { x, y } }
      }

      // --- iOS hardware / native verbs ---

      case 'pressButton': {
        const name = IOS_BUTTON_NAME[action.button]
        if (VOLUME_BUTTONS.has(action.button) && this.deviceType === 'simulator') {
          return {
            success: false,
            error: `pressButton "${action.button}" is not supported on this iOS simulator.`,
          }
        }
        await driver.execute('mobile: pressButton', { name })
        return { success: true }
      }

      case 'pickerSelect': {
        // Locate the picker wheel element (elementId feeds the native driver loop).
        const wheel = await driver.$('-ios class chain:**/XCUIElementTypePickerWheel')
        if (!(await wheel.isExisting())) {
          return { success: false, error: 'pickerSelect: no picker wheel is present on screen.' }
        }
        const elementId = (wheel as unknown as { elementId?: string }).elementId
        if ('value' in action) {
          // Value lane — mobile: selectPickerWheelValue scrolls natively until the target value is
          // reached (never a hand-rolled next/next loop, Don't-Hand-Roll row 3).
          await driver.execute('mobile: selectPickerWheelValue', {
            elementId,
            order: 'next',
            value: action.value,
            maxAttempts: 25,
          })
          return { success: true }
        }
        // No driver API sets an absolute wheel index: reset to the top, then step down.
        if (!Number.isInteger(action.order) || action.order < 0 || action.order > MAX_PICKER_INDEX) {
          return {
            success: false,
            error:
              `pickerSelect: order ${action.order} is out of range (expected a 0-based wheel index in [0, ${MAX_PICKER_INDEX}]). `
              + `Prefer pickerSelect {value} to select by the visible option text.`,
          }
        }
        for (let i = 0; i < MAX_PICKER_INDEX; i++) {
          await driver.execute('mobile: selectPickerWheelValue', { elementId, order: 'previous', offset: 0.15 })
        }
        for (let i = 0; i < action.order; i++) {
          await driver.execute('mobile: selectPickerWheelValue', { elementId, order: 'next', offset: 0.15 })
        }
        return { success: true }
      }

      case 'swipeFromEdge': {
        // W3C pointer sequence from the named screen-edge boundary moving inward. Coordinates are
        // derived from the live window rect (never hardcoded screen sizes).
        const { width, height } = await driver.getWindowSize()
        const midX = Math.round(width / 2)
        const midY = Math.round(height / 2)
        let start: { x: number; y: number }
        let end: { x: number; y: number }
        switch (action.edge) {
          case 'left':
            start = { x: 0, y: midY }; end = { x: Math.round(width * 0.6), y: midY }; break
          case 'right':
            start = { x: width - 1, y: midY }; end = { x: Math.round(width * 0.4), y: midY }; break
          case 'top':
            start = { x: midX, y: 0 }; end = { x: midX, y: Math.round(height * 0.6) }; break
          case 'bottom':
            start = { x: midX, y: height - 1 }; end = { x: midX, y: Math.round(height * 0.4) }; break
        }
        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x: start.x, y: start.y })
          .down({ button: 0 })
          .move({ x: end.x, y: end.y, duration: 300 })
          .up({ button: 0 }))
        return { success: true, startCoordinates: start, endCoordinates: end }
      }

      // Runner-channel verbs never reach the adapter; one arriving here is a routing error.
      case 'reportValue':
      case 'assertAI':
      case 'extractAI':
      case 'setVariable':
        return {
          success: false,
          error: `Action "${action.type}" is handled by the runner dispatch seam and must not reach the iOS adapter (runner-minted/author-channel verb). This indicates a dispatch routing error.`,
        }

      default:
        return assertNever(action)
    }
  }
}
