import type { Browser, BrowserContext, CDPSession, Dialog, Disposable, Locator, Page } from 'playwright-core'
import type {
  ActionsFor,
  ActionResult,
  ConsoleLogEntry,
  ExecuteOptions,
  FrameReadStatus,
  FreshAttemptHooks,
  FreshAttemptResult,
  LiveStreamCapability,
  MemberLeakUndo,
  NetworkLogEntry,
  ObservationFacts,
  OperationCaptureSupport,
  PlatformAdapter,
  PlatformConfig,
  RecordingCapability,
  RemoteBrowserConfig,
  RemoteLease,
  RemoteLeaseEnded,
  RemoteLeaseSource,
  RemotePlaceEvidence,
  RemotePluginBrowserConfig,
  RemoteHeartbeat,
  RemoteRefusalMemory,
  RemoteSessionRegistry,
  RemoteUnsupported,
  ShotCapture,
  ShotCaptureRequest,
} from '@vostride/agent-qa-ctrl/adapter'
import type { SecretResolver } from '@vostride/agent-qa-ctrl'
import type { InfrastructureOutcome, LiveFrame } from '@vostride/agent-qa-schema'
import {
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  formatRemoteOrigin,
  remoteLabel,
  remoteOrigin,
} from '@vostride/agent-qa-schema'
import {
  assertNever,
  createRemoteHeartbeat,
  createSnapshotLiveStream,
  isPluginRemote,
  LIVE_KEEPALIVE_QUIET_MS,
  MIN_PLUGIN_CONNECT_MS,
  releasingOnce,
  RemoteRefusalError,
} from '@vostride/agent-qa-ctrl/adapter'
import { buildScreenState } from '@vostride/agent-qa-ctrl'
import type { CutShortMeta, ObservedNode, ScreenState, ScreenTab } from '@vostride/agent-qa-schema'
import { convertKeysForPlatform, isMacPlatform } from '@vostride/agent-qa-ctrl'
import { captureWebShot } from './capture.js'
import { captureWebScroll, observeTree } from './observation.js'
import type { SnapshotOptions } from './observation.js'
import { boundingBoxOf, locatorOf } from './element-resolver.js'
import { bindingRefusal, checkRef, comparedElementsOf, laneRefs } from './binding.js'
import type { BindingLane } from './binding.js'
import { lookupTimeoutMs } from './enrichment.js'
import {
  abortedBy,
  ActionBudgetSpentError,
  budgetSpentResult,
  createActionBudget,
  cutShortResult,
  spent,
} from './action-budget.js'
import { finiteNumber } from './coerce.js'
import type { ActionBudget } from './action-budget.js'
import {
  blockedRefusal,
  checkParentFrames,
  checkTarget,
  scrolledMetadata,
  targetKindOf,
} from './target-check.js'
import type { TargetCheck } from './target-check.js'
import { validateAction } from './action-validator.js'
import { waitForPageReady } from './smart-wait.js'
import { runWebFillCompound, runWebScrollCompound, webOpenAppError } from './compound-web.js'
import type { RefEntry } from './types.js'
import { createSessionRefs } from './session-refs.js'
import { captureAuthState, readAuthStateFile, restoreSessionStorage } from './auth-state.js'
import type { CapturedAuthState, SessionStorageByOrigin } from './auth-state.js'
import { formatMissingBrowserError, isPlaywrightMissingBrowserError } from './browser-install-error.js'
import {
  classifyDisconnect,
  debugEnablesPlaywright,
  disconnectSentence,
  resolveRemoteConnection,
  rewriteConnectError,
  scrubRemoteEndpoint,
  withinConnectTimeout,
} from './remote-connection.js'
import { createScreencastRecording, type ScreencastRecording } from './recording.js'
import { isHeadlessLaunch, OperationCapture } from './operation-capture.js'
import type { PluginConnect, RemoteDisconnectKind } from './remote-connection.js'
import type { CapturedOperations } from './operation-capture.js'
import { dispatchPaste, writeClipboardText } from './page/clipboard.js'
import { readInputWitness } from './page/input-witness.js'
import { hideWebdriverFlag, readPlatform } from './page/navigator.js'
import { readLocalStorage, readLocalStorageItem, writeLocalStorage } from './page/web-storage.js'

interface PageLogBuffers {
  consoleLogs: ConsoleLogEntry[]
  networkLogs: NetworkLogEntry[]
  consoleDrainIndex: number
  networkDrainIndex: number
  pendingRequests: Map<string, { url: string; method: string; headers: Record<string, string>; startTime: number; postData?: string }>
}

// What the check before input leaves for the failure path: its decision on the action's target, and
// the entry of a target whose live read armed the input witness.
type LiveCheck = { target?: TargetCheck; witness?: RefEntry }

// A hung iframe keeps the snapshot and `document.fonts.ready` pending, so both are bounded.
/** The longest observe's first ai-mode snapshot waits; a child frame that has not answered by then is left empty. */
export const OBSERVE_SNAPSHOT_TIMEOUT_MS = 5_000
/** The bound a main-frame snapshot gets after it outlasts the short one: Playwright's default. */
export const OBSERVE_SNAPSHOT_RETRY_TIMEOUT_MS = 30_000
const OBSERVE_SNAPSHOT: SnapshotOptions = {
  timeoutMs: OBSERVE_SNAPSHOT_TIMEOUT_MS,
  retryTimeoutMs: OBSERVE_SNAPSHOT_RETRY_TIMEOUT_MS,
}
/** The longest screenshot() waits before it gives up and returns undefined. */
export const SCREENSHOT_TIMEOUT_MS = 5_000
// The most one Playwright call of an action is given: Playwright's default.
export const ACTION_TIMEOUT_MS = 30_000
export const WITNESS_READ_TIMEOUT_MS = 1_000
// `page.title()` takes no timeout, and one tab that never answers must not hold an observe.
const TAB_TITLE_READ_TIMEOUT_MS = 1_000
/** The longest a remote cleanup waits on the remote before it disconnects anyway. */
export const REMOTE_CLEANUP_BOUND_MS = 2_000
// The disconnect's grace: a silent remote never answers its close, and what waited on it rejects.
const REMOTE_CLEANUP_SETTLE_MS = 250

// Waits for `work` or `ms`, whichever comes first; a step still running then is abandoned.
async function withinBound(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
  try {
    await Promise.race([work.then(() => undefined, () => undefined), bound])
  } finally {
    clearTimeout(timer)
  }
}

// The page's title, or undefined when the read rejects or `ms` passes first.
async function titleWithin(page: Page, ms: number): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
    timer.unref?.()
  })
  const read = Promise.resolve()
    .then(() => page.title())
    .catch(() => undefined)
  try {
    return await Promise.race([read, bound])
  } finally {
    clearTimeout(timer)
  }
}

// True when `step` resolved, false when it threw, rejected or `ms` passed first; a late step is
// abandoned.
async function settlesWithin(step: () => unknown, ms: number | undefined): Promise<boolean> {
  const settled = Promise.resolve().then(step).then(() => true, () => false)
  if (ms === undefined) return settled
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([settled, bound])
  } finally {
    clearTimeout(timer)
  }
}

// What a reused context is reset to when no saved login is configured: no cookies, no storage.
const EMPTY_STORAGE_STATE = { cookies: [], origins: [] }

// The reset that removes a throttle set through a page's CDP session.
const NO_THROTTLE = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }

type InfrastructureRemote = NonNullable<InfrastructureOutcome['remote']>

function attemptUnavailable(reason: string, remote?: InfrastructureRemote): FreshAttemptResult {
  return {
    ok: false,
    outcome: {
      cause: 'session-unavailable',
      message: `No browser could be started for this attempt. ${reason}`,
      ...(remote === undefined ? {} : { remote }),
    },
  }
}

// The loop masks this metadata, moves it onto `operationEvidence` and drops both keys.
function withOperationMetadata(result: ActionResult, captured: CapturedOperations | undefined): ActionResult {
  const download = captured?.downloads?.length ? captured.downloads : undefined
  const clipboard = captured?.clipboard?.length ? captured.clipboard : undefined
  if (!download && !clipboard) return result
  return {
    ...result,
    metadata: { ...result.metadata, ...(download ? { download } : {}), ...(clipboard ? { clipboard } : {}) },
  }
}

// A direct caller's options are read field by field: a value that is no string is no words.
function statedRowWordsOf(
  options: ExecuteOptions | undefined,
  lane: BindingLane,
): string | undefined {
  const all: unknown = options?.statedRowWords
  if (typeof all !== 'object' || all === null) return undefined
  const words: unknown = Reflect.get(all, lane)
  return typeof words === 'string' ? words : undefined
}

function clickDelayOption(clickDelay?: number): { delay?: number } {
  return clickDelay !== undefined && clickDelay > 0 ? { delay: clickDelay } : {}
}

// The dispatch seam injects the stored storage-state blob; the adapter never reads it off disk.
function readSeamStorageState(action: unknown): Parameters<BrowserContext['setStorageState']>[0] {
  return (action as { state: Parameters<BrowserContext['setStorageState']>[0] }).state
}

// The ack, not a parameter, makes the stream change-driven: CDP stalls until a frame is acked.
export const SCREENCAST_PARAMS = {
  format: 'jpeg',
  quality: 60,
  maxWidth: 1280,
  maxHeight: 720,
  everyNthFrame: 1,
} as const

/**
 * How many un-acked CDP ack tokens the producer will remember.
 *
 * Chromium keeps only a couple of frames in flight, so this is generous by two orders of magnitude;
 * it exists so a viewer that stops acking cannot grow the map without bound. An evicted token is
 * ACKED on its way out rather than dropped, because a token nobody acks is a producer that stalls
 * forever — the failure this whole ack path exists to avoid.
 */
const SCREENCAST_ACK_WINDOW = 64

/**
 * How long after a keepalive frame one screencast frame is treated as that capture's echo.
 *
 * `Page.captureScreenshot` makes the compositor paint once, and the screencast delivers that paint
 * as a frame within a millisecond of the capture (measured: same-millisecond stamps on every
 * keepalive of a static page). It is the same picture the keepalive just emitted, so it is acked at
 * once and not emitted; a page that really starts moving is only one frame later.
 */
const KEEPALIVE_ECHO_WINDOW_MS = 250

// A withdrawal is not always permanent, so the snapshot fallback retries the screencast.
export const SCREENCAST_RECOVERY_MS = 10_000

/** Decode a CDP base64 frame payload to bytes without a `Buffer` round-trip in the hot path. */
function decodeBase64(data: string): Uint8Array {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

// Refused before Playwright loads: its own logging prints a remote's address and requests, and
// SELENIUM_REMOTE_URL sends a local launch to another machine.
function refuseLeakingEnvironment(
  remote: RemoteBrowserConfig | RemotePluginBrowserConfig | undefined,
): void {
  if (remote !== undefined) {
    if (!debugEnablesPlaywright(process.env.DEBUG)) return
    const label = isPluginRemote(remote)
      ? remoteLabel({ name: remote.name, plugin: remote.plugin.entry })
      : remoteLabel(remote)
    throw new RemoteRefusalError(
      `Remote ${label} cannot be used while DEBUG turns on Playwright's own logging, which would print its address and requests. Unset DEBUG to run this test.`,
      { remote: label },
    )
  }
  if ((process.env.SELENIUM_REMOTE_URL ?? '') !== '') {
    throw new RemoteRefusalError(
      "SELENIUM_REMOTE_URL would send this test's local browser to another machine. Unset it, or list that service under registry.remotes.",
    )
  }
}

const NO_DOWNLOAD_BYTES = 'a cdp remote returns no download bytes'
const REMOTE_DECIDES_WINDOW = 'the remote decides whether its browser shows a window'
const SHARED_CONTEXT = "the browser's own context is shared with other sessions"

// What a connected browser cannot give, each with why, so evidence never reads it as an empty success.
function remoteUnsupported(
  remote: RemoteBrowserConfig,
  browserName: 'chromium' | 'firefox' | 'webkit',
): RemoteUnsupported[] {
  const unsupported: RemoteUnsupported[] = [
    { capability: 'launch flags', reason: "a remote browser starts with the service's own flags" },
  ]
  if (remote.protocol === 'cdp') unsupported.push({ capability: 'downloads', reason: NO_DOWNLOAD_BYTES })
  unsupported.push({ capability: 'clipboard read-back', reason: REMOTE_DECIDES_WINDOW })
  if (remote.protocol === 'cdp' && remote.context === 'reuse') {
    unsupported.push({ capability: 'clipboard probe', reason: SHARED_CONTEXT })
  }
  if (browserName !== 'chromium') {
    unsupported.push({
      capability: 'live screencast',
      reason: 'Firefox and WebKit show a one-second snapshot preview',
    })
  }
  return unsupported
}

function remoteCaptureReason(remote: RemoteBrowserConfig): string {
  const parts: string[] = []
  if (remote.protocol === 'cdp') parts.push(NO_DOWNLOAD_BYTES)
  parts.push(`clipboard read-back is off because ${REMOTE_DECIDES_WINDOW}`)
  if (remote.protocol === 'cdp' && remote.context === 'reuse') {
    parts.push(`the clipboard probe is off because ${SHARED_CONTEXT}`)
  }
  return parts.join('; ')
}

function remoteOriginText(url: string): string {
  const origin = remoteOrigin(url)
  return origin ? formatRemoteOrigin(origin) : 'invalid url'
}

export interface WebPlatformAdapterOptions {
  // Set only by a host with its own SIGINT, SIGTERM and SIGHUP handling, such as `agent-qa run`.
  readonly hostOwnsSignals?: true
  // Shared by every adapter of one run, so a remote that refused is not asked again.
  readonly refusalMemory?: RemoteRefusalMemory
  // The configured secrets file a credential refusal names.
  readonly secretsFile?: string
  // Every declared secret, so a remote's references resolve at connect and nowhere else.
  readonly connectionSecrets?: SecretResolver
  // The host process's open sessions, so a signal can release this one without waiting for cleanup.
  readonly sessions?: RemoteSessionRegistry
  // Tests only: a shorter heartbeat interval than the fixed one hosts get.
  readonly heartbeatIntervalMs?: number
  // The run's plugin hosts, which lease a session for a remote that names a plugins entry.
  readonly pluginSessions?: RemoteLeaseSource
}

export class WebPlatformAdapter implements PlatformAdapter<'web'> {
  readonly platform = 'web' as const

  constructor(private readonly options: WebPlatformAdapterOptions = {}) {}

  // What setup was handed, so the browser and the context can be opened again from it.
  private setupConfig: PlatformConfig | undefined
  private browser: Browser | null = null
  private context: BrowserContext | null = null
  private page: Page | null = null
  private remote: RemoteBrowserConfig | undefined
  // The plugin entry a leased remote came from, which a connect refusal names.
  private pluginConnect: PluginConnect | undefined
  // The navigator.webdriver override, kept so a context reset in place can remove it.
  private webdriverScript: Disposable | undefined
  private ownsContext = true
  // Pages a reused context already had; cleanup leaves them open.
  private borrowedPages = new Set<Page>()
  // Read once from a remote browser at setup; a launch here asks this machine at each keypress.
  private remoteIsMac: boolean | undefined
  private place: RemotePlaceEvidence | undefined
  private heartbeat: RemoteHeartbeat | undefined
  private heartbeatSession: { browser: Browser; session: CDPSession } | undefined
  private unregisterRelease: (() => void) | undefined
  private lease: RemoteLease | undefined
  private link: string | undefined
  private releaseLease: (() => Promise<void>) | undefined
  private unwatchLease: (() => void) | undefined
  // Set when the plugin that leased this session stopped under the test.
  private leaseEnded: RemoteLeaseEnded | undefined
  // From setup to cleanup: every ref this session hands out, and what each was issued for. Every
  // ref an action names resolves through its entry; observe returns only the `ScreenState`.
  private sessionRefs = createSessionRefs()
  private readonly fullTrees = new WeakMap<ScreenState, readonly ObservedNode[]>()
  private readonly observationFacts = new WeakMap<ScreenState, ObservationFacts>()
  private pageLogBuffers = new Map<Page, PageLogBuffers>()
  private logCaptureConfig: { console: boolean; network: boolean } = { console: true, network: true }
  private navigationTimeoutMs = DEFAULT_NAVIGATION_TIMEOUT_MS
  private sessionStorageEntries: SessionStorageByOrigin = new Map()
  private disconnected = false
  private intentionalClose = false
  // Set the moment a remote session drops; the probe may turn `lost` into `ended`.
  private disconnectKind: RemoteDisconnectKind | undefined
  private disconnectSettled: Promise<void> | undefined
  // Counted at each cleanup, so a fresh attempt one overtook gives up the browser it launched.
  private cleanups = 0
  // Routes, a throttle and a dialog arm last until they are undone, at a member boundary or at the
  // release. A throttle's CDP session and a dialog arm are kept with the page they were put on.
  private armedRoutes = new Set<string>()
  private throttleSessions = new Map<Page, CDPSession>()
  private dialogArm: { page: Page; handler: (dialog: Dialog) => void } | null = null
  private browserName: 'chromium' | 'firefox' | 'webkit' = 'chromium'
  private screencast: CDPSession | null = null
  private screencastCapability: LiveStreamCapability | null = null
  private recordingCapability: ScreencastRecording | undefined
  private recordingPageRevision = 0
  private recordingConfig: PlatformConfig['recording']
  private screencastFrameSeq = 0
  private screencastAckTokens = new Map<number, number>()
  private screencastOnFrame: ((frame: LiveFrame) => void) | null = null
  private keepaliveTimer: ReturnType<typeof setTimeout> | null = null
  private lastScreencastSize: { width: number; height: number } | null = null
  private keepaliveEchoDeadline: number | null = null
  private screencastChain: Promise<void> = Promise.resolve()
  private withdrawnSnapshot: LiveStreamCapability | null = null
  private screencastRecoveryTimer: ReturnType<typeof setTimeout> | null = null
  private operationCapture: OperationCapture | null = null
  // Firefox and WebKit run no capture and name themselves as the reason.
  operationCaptureSupport: OperationCaptureSupport | undefined

  async setup(config: PlatformConfig): Promise<void> {
    this.setupConfig = config
    this.recordingConfig = config.recording
    await this.openBrowser()
    const remote = this.remote
    if (remote === undefined) return this.openSession()
    try {
      await withinConnectTimeout(this.openSession(), remote, this.pluginConnect)
    } catch (error) {
      const scrubbed = this.withoutEndpoint(error)
      if (!(scrubbed instanceof RemoteRefusalError)) throw scrubbed
      throw this.options.refusalMemory?.remember(remote.name, scrubbed) ?? scrubbed
    }
    await this.takeLeaseLink()
  }

  private keptConfig(): PlatformConfig {
    if (this.setupConfig === undefined) throw new Error('WebPlatformAdapter has not been set up')
    return this.setupConfig
  }

  // Leases or resolves the remote, then connects or launches, and binds the flags and listeners
  // to the browser it got, which it answers.
  private async openBrowser(): Promise<Browser> {
    const config = this.keptConfig()
    const configured = config.browser?.remote
    refuseLeakingEnvironment(configured)
    const browserName = config.browser?.name ?? 'chromium'
    let remote: RemoteBrowserConfig | undefined
    let releaseLease: (() => Promise<void>) | undefined
    let plugin: PluginConnect | undefined
    if (configured !== undefined && isPluginRemote(configured)) {
      const leased = await this.leaseSession(configured, browserName, config.runFacts?.testName)
      remote = leased.remote
      plugin = { entry: configured.plugin.entry, connectTimeoutMs: configured.connectTimeoutMs }
      releaseLease = releasingOnce(leased.lease)
      this.lease = leased.lease
      this.releaseLease = releaseLease
    } else {
      remote = configured
    }
    this.pluginConnect = plugin
    const { chromium, firefox, webkit } = await import('playwright-core')
    const launchers = { chromium, firefox, webkit } as const
    this.browserName = browserName
    const launcher = launchers[browserName]
    const headless = config.browser?.headless ?? true

    this.remote = remote
    if (remote !== undefined) {
      // A leased remote was checked before its acquire, and its lease must not be dropped here.
      const remembered =
        releaseLease === undefined ? this.options.refusalMemory?.refusalFor(remote.name) : undefined
      if (remembered !== undefined) throw remembered
      // A plugin's answer is already resolved: it carries values, not references.
      const { url, headers } =
        releaseLease !== undefined
          ? { url: remote.url, headers: remote.headers ?? {} }
          : resolveRemoteConnection(remote, {
              secrets: this.options.connectionSecrets,
              secretsFile: this.options.secretsFile,
            })
      try {
        // Headless, launch args and signal handling belong to a browser launched here.
        this.browser =
          remote.protocol === 'cdp'
            ? await chromium.connectOverCDP(url, { headers, timeout: remote.connectTimeoutMs })
            : await launcher.connect(url, { headers, timeout: remote.connectTimeoutMs })
      } catch (error) {
        const refused = rewriteConnectError(error, remote, {
          ...(this.options.secretsFile !== undefined
            ? { secretsFile: this.options.secretsFile }
            : {}),
          ...(plugin === undefined ? {} : { plugin }),
        })
        if (releaseLease !== undefined) {
          this.lease = undefined
          this.releaseLease = undefined
          await releaseLease()
        }
        throw this.options.refusalMemory?.remember(remote.name, refused) ?? refused
      }
    } else {
      try {
        this.browser = await launcher.launch({
          headless,
          ...(browserName === 'chromium' ? { args: ['--disable-blink-features=AutomationControlled'] } : {}),
          ...(this.options.hostOwnsSignals === true
            ? { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }
            : {}),
        })
      } catch (error) {
        if (isPlaywrightMissingBrowserError(error)) {
          throw new Error(formatMissingBrowserError(browserName))
        }
        throw error
      }
    }

    this.disconnected = false
    this.intentionalClose = false
    this.disconnectKind = undefined
    this.disconnectSettled = undefined
    this.leaseEnded = undefined
    const browser = this.browser
    // An earlier session's late event must not mark this adapter's next session. The one listener
    // per browser stops whichever heartbeat is current, so a restarted heartbeat adds none.
    browser.on('disconnected', () => {
      if (this.browser === browser) this.heartbeat?.stop()
      if (this.browser !== browser || this.intentionalClose || this.leaseEnded !== undefined) return
      this.disconnected = true
      if (remote !== undefined) this.remoteDropped(remote)
    })
    if (remote !== undefined) this.registerRelease(browser, releaseLease)
    const lease = this.lease
    if (remote !== undefined && lease !== undefined) this.watchLease(lease, browser, remote)
    return browser
  }

  // The plugin's answer becomes a url remote; the acquire's time comes out of its connect budget.
  private async leaseSession(
    configured: RemotePluginBrowserConfig,
    engine: 'chromium' | 'firefox' | 'webkit',
    testName: string | undefined,
  ): Promise<{ lease: RemoteLease; remote: RemoteBrowserConfig }> {
    const { name } = configured
    const sessions = this.options.pluginSessions
    if (sessions === undefined) {
      throw new RemoteRefusalError(
        `Remote ${name} names plugin entry ${configured.plugin.entry}, and this host started no plugin host for it.`,
        { remote: name, kind: 'refused' },
      )
    }
    const memory = this.options.refusalMemory
    const remembered = memory?.refusalFor(name)
    if (remembered !== undefined) throw remembered
    const startedAt = Date.now()
    let lease: RemoteLease
    try {
      lease = await sessions.acquire({
        remote: name,
        plugin: configured.plugin,
        deadlineMs: configured.connectTimeoutMs,
        session: { platform: 'web', engine, context: configured.context ?? 'new' },
        ...(testName === undefined ? {} : { testName }),
      })
    } catch (error) {
      if (!(error instanceof RemoteRefusalError)) throw error
      throw memory?.remember(name, error) ?? error
    }
    const answer = lease.connection
    if (answer.protocol === 'appium') {
      await releasingOnce(lease)()
      const refused = new RemoteRefusalError(
        `Remote ${name}: plugin entry ${configured.plugin.entry} answered a web test with an appium session.`,
        { remote: name, kind: 'refused' },
      )
      throw memory?.remember(name, refused) ?? refused
    }
    const remaining = configured.connectTimeoutMs - (Date.now() - startedAt)
    return {
      lease,
      remote: {
        name,
        protocol: answer.protocol,
        url: answer.url,
        ...(answer.headers === undefined ? {} : { headers: answer.headers }),
        connectTimeoutMs: Math.max(MIN_PLUGIN_CONNECT_MS, remaining),
        ...(configured.context === undefined ? {} : { context: configured.context }),
      },
    }
  }

  // The session a plugin leased for this test; undefined on a url remote, here, and after cleanup.
  get remoteLease(): RemoteLease | undefined {
    return this.lease
  }

  // The session's page at the plugin's vendor, from started or else the acquire's answer.
  get remoteLink(): string | undefined {
    return this.link
  }

  // Opens the context and its first page on the browser openBrowser left, from the kept config.
  private async openSession(): Promise<void> {
    if (this.browser === null) throw new Error('WebPlatformAdapter has no browser to open')
    const config = this.keptConfig()
    const remote = this.remote
    const viewport = config.browser?.viewport ?? { width: 1280, height: 720 }
    const storageStatePath = config.authState?.storageStatePath
    const authState = storageStatePath ? await readAuthStateFile(storageStatePath) : undefined
    this.sessionStorageEntries = authState?.sessionStorage ?? new Map()
    let reused: BrowserContext | undefined
    if (remote?.protocol === 'cdp' && remote.context === 'reuse') {
      reused = this.browser.contexts()[0]
      if (reused === undefined) {
        const label = remoteLabel(remote)
        throw new RemoteRefusalError(
          `Remote ${label} has no browser context to reuse. Set its context to new in registry.remotes, or open a context in the service first.`,
          { remote: label },
        )
      }
    }
    if (reused !== undefined) {
      this.context = reused
      this.ownsContext = false
      this.borrowedPages = new Set(reused.pages())
      if (authState) await reused.setStorageState(authState.playwright)
    } else {
      const contextOptions: Record<string, unknown> = { viewport }
      if (authState) contextOptions.storageState = authState.playwright
      this.context = await this.browser.newContext(contextOptions)
      this.ownsContext = true
      this.borrowedPages = new Set()
    }
    await this.readySession()
  }

  // What the context gets once it is agent-qa's to use: the timeout, the clipboard grant on a
  // context of its own, the init script, a first page, the listeners, the capture and the place,
  // and on a remote the heartbeat.
  private async readySession(): Promise<void> {
    if (this.browser === null || this.context === null) {
      throw new Error('WebPlatformAdapter has no context to ready')
    }
    const config = this.keptConfig()
    const remote = this.remote
    const browserName = this.browserName
    const headless = config.browser?.headless ?? true
    const viewport = config.browser?.viewport ?? { width: 1280, height: 720 }
    const reused = !this.ownsContext
    this.navigationTimeoutMs = config.timeouts?.navigation ?? DEFAULT_NAVIGATION_TIMEOUT_MS
    this.context.setDefaultNavigationTimeout(this.navigationTimeoutMs)

    // Chromium only: Firefox and WebKit reject it. A borrowed context keeps no grant of ours.
    if (browserName === 'chromium' && !reused) {
      await this.context.grantPermissions(['clipboard-write'])
    }

    this.logCaptureConfig = { console: config.logCapture?.console !== false, network: config.logCapture?.network !== false }

    // Hide automation signals so bot-protected sites don't redirect
    this.webdriverScript = await this.context.addInitScript(hideWebdriverFlag)

    const page = await this.newRestoredPage(reused ? viewport : undefined)
    this.setActivePage(page)
    if (remote !== undefined) {
      const platform: unknown = await page.evaluate(readPlatform)
      this.remoteIsMac = typeof platform === 'string' && /^Mac/.test(platform)
    }
    this.attachLogListeners(page)

    if (remote !== undefined) {
      // Headedness is the remote's, so the clipboard is never read back there.
      if (browserName === 'chromium') {
        // A reused context reset in place keeps its capture: a context exposes a binding once.
        if (this.operationCapture === null) {
          this.operationCapture = new OperationCapture({
            headless: false,
            downloads: remote.protocol === 'playwright',
          })
          await this.operationCapture.attach(this.context)
        }
        this.operationCaptureSupport = {
          download: remote.protocol === 'playwright',
          clipboard: false,
          reason: remoteCaptureReason(remote),
        }
      } else {
        this.operationCaptureSupport = { download: false, clipboard: false, reason: browserName }
      }
      this.place = {
        place: 'remote',
        name: remote.name,
        protocol: remote.protocol,
        origin: remoteOriginText(remote.url),
        browserVersion: this.browser.version(),
        headless: 'decided by the remote',
        unsupported: remoteUnsupported(remote, browserName),
      }
      await this.startHeartbeat(remote, this.browser, this.context)
    } else {
      if (browserName === 'chromium') {
        // A headed or undetermined launch never reads the clipboard.
        this.operationCapture = new OperationCapture({ headless: isHeadlessLaunch({ headless }, process.env) })
        await this.operationCapture.attach(this.context)
        this.operationCaptureSupport = { download: true, clipboard: true }
      } else {
        this.operationCaptureSupport = { download: false, clipboard: false, reason: browserName }
      }
      this.place = { place: 'here' }
    }
  }

  // Keeps the service from closing an idle session; it touches neither the page nor the app.
  private async startHeartbeat(
    remote: RemoteBrowserConfig,
    browser: Browser,
    context: BrowserContext,
  ): Promise<void> {
    let beat: () => Promise<unknown> = () => context.cookies()
    if (remote.protocol === 'cdp') {
      try {
        // One browser-level session per browser, kept across the contexts of fresh attempts.
        const kept = this.heartbeatSession
        const session = kept?.browser === browser ? kept.session : await browser.newBrowserCDPSession()
        this.heartbeatSession = { browser, session }
        beat = () => session.send('Browser.getVersion')
      } catch {
        // A service that refuses a browser-level session still answers the context's cookies.
      }
    }
    const heartbeat = createRemoteHeartbeat({
      ...(this.options.heartbeatIntervalMs !== undefined
        ? { intervalMs: this.options.heartbeatIntervalMs }
        : {}),
      beat,
    })
    this.heartbeat = heartbeat
    if (browser.isConnected() && !this.intentionalClose && !this.disconnected) heartbeat.start()
  }

  // Disconnects only: close() on a connected browser never stops the remote service. A leased
  // session goes back to its plugin after this close; the plugin host registers the lease's own
  // release too, so on a signal that release can run while the browser is still closing.
  private registerRelease(browser: Browser, releaseLease?: () => Promise<void>): void {
    const sessions = this.options.sessions
    if (sessions === undefined) return
    this.unregisterRelease?.()
    let released: Promise<void> | undefined
    this.unregisterRelease = sessions.register(() => {
      released ??= this.releaseRemote(browser).finally(() => releaseLease?.())
      return released
    })
  }

  private async releaseRemote(browser: Browser): Promise<void> {
    if (this.browser === browser) {
      this.intentionalClose = true
      this.heartbeat?.stop()
    }
    await browser.close()
  }

  // Every page operation holds the heartbeat off, so a beat never overlaps it.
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

  // A plugin that stopped took its session with it, so the test ends as if its remote dropped.
  private watchLease(lease: RemoteLease, browser: Browser, remote: RemoteBrowserConfig): void {
    this.unwatchLease?.()
    this.unwatchLease = lease.onEnded((ended) => {
      if (this.browser !== browser || this.intentionalClose || this.leaseEnded !== undefined) return
      this.disconnected = true
      this.remoteDropped(remote, ended)
      void browser.close().catch(() => undefined)
    })
  }

  // Nothing reconnects: the test that held the session fails, naming the remote.
  private remoteDropped(remote: RemoteBrowserConfig, ended?: RemoteLeaseEnded): void {
    this.heartbeat?.stop()
    this.disconnectKind = 'lost'
    if (ended !== undefined) {
      this.leaseEnded = ended
      this.disconnectSettled = undefined
      return
    }
    const settled: Promise<void> = classifyDisconnect(remote).then((kind) => {
      if (this.disconnectSettled === settled) this.disconnectKind = kind
    })
    this.disconnectSettled = settled
  }

  // Where this test ran; undefined before setup and after cleanup.
  get placeEvidence(): RemotePlaceEvidence | undefined {
    const place = this.place
    if (place?.place !== 'remote') return place
    const plugin = this.lease?.plugin
    if (this.heartbeat === undefined && this.disconnectKind === undefined && plugin === undefined) {
      return place
    }
    const failureKind = this.leaseEnded?.kind ?? this.disconnectKind
    return {
      ...place,
      ...(plugin !== undefined ? { plugin } : {}),
      ...(plugin !== undefined && this.link !== undefined ? { link: this.link } : {}),
      ...(this.heartbeat !== undefined ? { heartbeat: this.heartbeat.counts() } : {}),
      ...(failureKind !== undefined ? { failureKind } : {}),
    }
  }

  // The sentence a test whose remote session dropped fails with; undefined when none dropped.
  get disconnectSummary(): string | undefined {
    const remote = this.remote
    const kind = this.disconnectKind
    if (remote === undefined || kind === undefined) return undefined
    return this.leaseEnded?.message ?? disconnectSentence(kind, remote)
  }

  // Resolves once a drop's kind is known, within the probe's bound; at once when nothing dropped.
  settleDisconnect(): Promise<void> {
    return this.disconnectSettled ?? Promise.resolve()
  }

  // Absence means no stream, not no preview: the runner's `liveStreamFor` wraps `screenshot()`.
  get liveStream(): LiveStreamCapability | undefined {
    if (this.browserName !== 'chromium') return undefined
    if (!this.page || !this.context) return undefined
    if (this.screencastCapability) return this.screencastCapability
    const capability: LiveStreamCapability = {
      kind: 'cdp-screencast',
      start: (onFrame: (frame: LiveFrame) => void): Promise<void> =>
        this.holdingHeartbeat(() => this.onScreencastChain(async () => {
          if (this.screencastOnFrame !== null) return
          const page = this.page
          const context = this.context
          if (!page || !context) return
          const cdp = await context.newCDPSession(page)
          this.screencast = cdp
          this.screencastOnFrame = onFrame
          this.screencastAckTokens.clear()
          this.attachScreencast(cdp, onFrame)
          try {
            await cdp.send('Page.startScreencast', { ...SCREENCAST_PARAMS })
          } catch (error) {
            // A start that fails leaves nothing started, so the hub's fallback owns the handle.
            this.screencast = null
            this.screencastOnFrame = null
            try { await cdp.detach() } catch { /* best-effort */ }
            throw error
          }
          if (this.screencast === cdp) this.armKeepalive(cdp)
        })),
      ack: async (frameId: number): Promise<void> => {
        const cdp = this.screencast
        if (!cdp) return
        const sessionId = this.screencastAckTokens.get(frameId)
        this.screencastAckTokens.delete(frameId)
        // An ack for a frame this producer never minted (a stale viewer, a re-started stream, a
        // keepalive, a frame from before a re-bind) is dropped rather than forwarded: acking an
        // arbitrary token is worse than acking nothing.
        if (sessionId === undefined) return
        try {
          await cdp.send('Page.screencastFrameAck', { sessionId })
        } catch {
          // Acking after stop (or after the page navigated away) is expected, never an error.
        }
      },
      stop: (): Promise<void> =>
        this.holdingHeartbeat(() => this.onScreencastChain(async () => {
          this.screencastOnFrame = null
          await this.stopWithdrawnSnapshot()
          await this.detachScreencast()
        })),
    }
    this.screencastCapability = capability
    return capability
  }

  /** Run `step` after every earlier start, stop and re-bind has settled. */
  private onScreencastChain(step: () => Promise<void>): Promise<void> {
    const run = this.screencastChain.then(step)
    this.screencastChain = run.catch(() => undefined)
    return run
  }

  /** Stop and detach the current CDP session, best-effort, and forget its tokens and keepalive. */
  private async detachScreencast(): Promise<void> {
    const cdp = this.screencast
    this.screencast = null
    this.clearKeepalive()
    this.keepaliveEchoDeadline = null
    this.screencastAckTokens.clear()
    if (!cdp) return
    try { await cdp.send('Page.stopScreencast') } catch { /* best-effort */ }
    try { await cdp.detach() } catch { /* best-effort */ }
  }

  /** Wire `cdp`'s screencast frames to `onFrame`; shared by `start` and `rebindScreencast`. */
  private attachScreencast(cdp: CDPSession, onFrame: (frame: LiveFrame) => void): void {
    cdp.on('Page.screencastFrame', (event) => {
      // A session being replaced by a re-bind may still deliver a frame of the old page.
      if (this.screencast !== cdp) return
      const metadata = event.metadata
      this.lastScreencastSize = { width: metadata.deviceWidth, height: metadata.deviceHeight }
      this.armKeepalive(cdp)
      const echoDeadline = this.keepaliveEchoDeadline
      this.keepaliveEchoDeadline = null
      if (echoDeadline !== null && Date.now() <= echoDeadline) {
        void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined)
        return
      }
      // `sessionId` is CDP's ack token, constant per stream; `LiveFrame.id` is unique per frame.
      const id = ++this.screencastFrameSeq
      this.screencastAckTokens.set(id, event.sessionId)
      // Bound the map. An evicted token is acked on its way out: an un-acked token is a
      // producer stalled forever, which is worse than a frame nobody watched.
      while (this.screencastAckTokens.size > SCREENCAST_ACK_WINDOW) {
        const oldest = this.screencastAckTokens.keys().next()
        if (oldest.done === true) break
        const token = this.screencastAckTokens.get(oldest.value)
        this.screencastAckTokens.delete(oldest.value)
        if (token !== undefined) {
          void cdp.send('Page.screencastFrameAck', { sessionId: token }).catch(() => undefined)
        }
      }
      onFrame({
        id,
        bytes: decodeBase64(event.data),
        metadata: {
          width: metadata.deviceWidth,
          height: metadata.deviceHeight,
          // CDP's `TimeSinceEpoch` is in seconds; every other layer uses epoch ms.
          ...(metadata.timestamp === undefined
            ? {}
            : { timestamp: Math.round(metadata.timestamp * 1000) }),
          scrollOffsetX: metadata.scrollOffsetX,
          scrollOffsetY: metadata.scrollOffsetY,
        },
      })
    })
  }

  // Every page switch goes through here so a running screencast re-binds on its chain.
  private setActivePage(page: Page): void {
    this.page = page
    this.recordingPageRevision++
    if (this.screencastOnFrame !== null) {
      void this.onScreencastChain(() => this.rebindScreencast())
    }
  }

  /**
   * Move the running screencast onto `this.page` without its subscribers noticing: the old session
   * is stopped and detached, a new one is started with the stored `onFrame`, and the id sequence
   * continues. Ids still pending in the hub settle through its ack bound and are dropped here as
   * unknown. Best-effort throughout; it never throws into a step.
   */
  private async rebindScreencast(options: { focus?: boolean } = {}): Promise<void> {
    const onFrame = this.screencastOnFrame
    const page = this.page
    const context = this.context
    if (onFrame === null || !page || !context) return
    await this.detachScreencast()
    this.lastScreencastSize = null
    // A headed browser may not paint a background tab; a recovery never steals desktop focus.
    if (options.focus !== false) {
      try { await page.bringToFront() } catch { /* best-effort */ }
    }
    let cdp: CDPSession
    try {
      cdp = await context.newCDPSession(page)
    } catch {
      this.handleScreencastWithdrawn(null)
      return
    }
    this.screencast = cdp
    this.attachScreencast(cdp, onFrame)
    try {
      await cdp.send('Page.startScreencast', { ...SCREENCAST_PARAMS })
    } catch {
      this.handleScreencastWithdrawn(cdp)
      return
    }
    if (this.screencast !== cdp) return
    this.armKeepalive(cdp)
    await this.stopWithdrawnSnapshot()
  }

  // Frames carry `kind: 'snapshot'` until a re-bind; the declared kind stays `cdp-screencast`.
  private handleScreencastWithdrawn(cdp: CDPSession | null): void {
    void this.onScreencastChain(async () => {
      if (this.screencast !== cdp) return
      const onFrame = this.screencastOnFrame
      if (onFrame === null || this.withdrawnSnapshot !== null || !this.browserIsLive()) return
      await this.detachScreencast()
      const snapshot = createSnapshotLiveStream({ capture: () => this.screenshot() })
      this.withdrawnSnapshot = snapshot
      // Re-minted into the capability's own id sequence, so ids stay monotonic for every viewer.
      await snapshot.start((frame) => {
        if (this.withdrawnSnapshot !== snapshot) return
        onFrame({ ...frame, id: ++this.screencastFrameSeq })
      })
      this.armScreencastRecovery()
    })
  }

  private armScreencastRecovery(): void {
    this.clearScreencastRecovery()
    const timer = setTimeout(() => {
      this.screencastRecoveryTimer = null
      void this.onScreencastChain(async () => {
        if (this.withdrawnSnapshot === null || this.screencastOnFrame === null || !this.browserIsLive()) return
        await this.rebindScreencast({ focus: false })
        if (this.withdrawnSnapshot !== null) this.armScreencastRecovery()
      })
    }, SCREENCAST_RECOVERY_MS)
    timer.unref?.()
    this.screencastRecoveryTimer = timer
  }

  private clearScreencastRecovery(): void {
    if (this.screencastRecoveryTimer !== null) clearTimeout(this.screencastRecoveryTimer)
    this.screencastRecoveryTimer = null
  }

  private browserIsLive(): boolean {
    return !this.intentionalClose && !this.disconnected && this.browser?.isConnected() === true
  }

  private async stopWithdrawnSnapshot(): Promise<void> {
    this.clearScreencastRecovery()
    const snapshot = this.withdrawnSnapshot
    this.withdrawnSnapshot = null
    try { await snapshot?.stop() } catch { /* best-effort */ }
  }

  private clearKeepalive(): void {
    if (this.keepaliveTimer !== null) clearTimeout(this.keepaliveTimer)
    this.keepaliveTimer = null
  }

  /** (Re-)arm the quiet-page keepalive for `cdp`; every screencast frame pushes it back. */
  private armKeepalive(cdp: CDPSession): void {
    this.clearKeepalive()
    const timer = setTimeout(() => { void this.fireKeepalive(cdp) }, LIVE_KEEPALIVE_QUIET_MS)
    timer.unref?.()
    this.keepaliveTimer = timer
  }

  // A rejected capture means a withdrawn screencast only if a trivial probe fails too.
  private async fireKeepalive(cdp: CDPSession): Promise<void> {
    this.keepaliveTimer = null
    if (this.screencast !== cdp) return
    const framesBefore = this.screencastFrameSeq
    let data: string
    try {
      const result = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 60 })
      data = result.data
    } catch {
      if (this.screencast !== cdp) return
      const withdrawn = this.screencastOnFrame !== null && this.browserIsLive() && !(await this.sessionAnswers(cdp))
      if (this.screencast !== cdp) return
      if (withdrawn) this.handleScreencastWithdrawn(cdp)
      else this.armKeepalive(cdp)
      return
    }
    if (this.screencast !== cdp) return
    const onFrame = this.screencastOnFrame
    if (onFrame === null) return
    // A screencast frame that landed while the capture was in flight is already a fresh frame.
    if (this.screencastFrameSeq !== framesBefore) return
    const size = this.lastScreencastSize ?? this.page?.viewportSize() ?? { width: 0, height: 0 }
    onFrame({
      id: ++this.screencastFrameSeq,
      bytes: decodeBase64(data),
      metadata: { width: size.width, height: size.height, timestamp: Date.now() },
    })
    this.keepaliveEchoDeadline = Date.now() + KEEPALIVE_ECHO_WINDOW_MS
    this.armKeepalive(cdp)
  }

  /** Whether `cdp` still answers a command that cannot fail on a usable session. */
  private async sessionAnswers(cdp: CDPSession): Promise<boolean> {
    try {
      await cdp.send('Runtime.evaluate', { expression: '1' })
      return true
    } catch {
      return false
    }
  }

  get recording(): RecordingCapability | undefined {
    if (!this.page || !this.context || !this.recordingConfig) return undefined
    return this.recordingCapability ??= createScreencastRecording(
      () => this.page,
      this.recordingConfig,
      () => this.recordingPageRevision,
    )
  }

  async cleanup(): Promise<void> {
    this.unregisterRelease?.()
    this.unregisterRelease = undefined
    this.unwatchLease?.()
    this.unwatchLease = undefined
    this.intentionalClose = true
    this.heartbeat?.stop()
    this.heartbeat = undefined
    this.heartbeatSession = undefined
    if (this.remote === undefined) {
      await this.releaseSession()
      if (this.browser) {
        await this.browser.close()
      }
    } else {
      // A silent remote never answers these steps, so they share one bound and the disconnect
      // always follows; on a connected browser close() only disconnects.
      const release = this.releaseSession()
      await withinBound(release, REMOTE_CLEANUP_BOUND_MS)
      const disconnect = this.browser?.close() ?? Promise.resolve()
      await withinBound(Promise.all([disconnect, release]), REMOTE_CLEANUP_SETTLE_MS)
    }
    const releaseLease = this.releaseLease
    this.lease = undefined
    this.link = undefined
    this.releaseLease = undefined
    await releaseLease?.()
    this.setupConfig = undefined
    this.remote = undefined
    this.pluginConnect = undefined
    this.webdriverScript = undefined
    this.remoteIsMac = undefined
    this.place = undefined
    this.ownsContext = true
    this.borrowedPages = new Set()
    this.browser = null
    this.cleanups += 1
    this.context = null
    this.page = null
    this.operationCapture = null
    this.operationCaptureSupport = undefined
    this.sessionRefs = createSessionRefs()
    this.sessionStorageEntries = new Map()
    this.pageLogBuffers.clear()
    this.disconnected = false
    this.disconnectKind = undefined
    this.disconnectSettled = undefined
    this.leaseEnded = undefined
    this.intentionalClose = false
    this.screencast = null
    this.screencastOnFrame = null
    this.clearKeepalive()
    this.lastScreencastSize = null
    this.screencastAckTokens.clear()
    this.screencastChain = Promise.resolve()
  }

  // Everything before the browser goes. The context's half (releaseContextState) ends what was
  // bound to this context and keeps the recording config; the run's end then drops that config,
  // so no recording is offered after cleanup, and on a remote closes the pages and context
  // agent-qa opened.
  private async releaseSession(): Promise<void> {
    const remote = this.remote
    const context = this.context
    const ownsContext = this.ownsContext
    const borrowedPages = this.borrowedPages
    await this.releaseContextState(context)
    this.recordingConfig = undefined
    // A remote browser is not ours: close only our pages and context; the caller disconnects.
    if (remote !== undefined && context) {
      if (ownsContext) {
        try { await context.close() } catch { /* best-effort */ }
      } else {
        for (const page of context.pages()) {
          if (borrowedPages.has(page)) continue
          try { await page.close() } catch { /* best-effort */ }
        }
      }
    }
  }

  // Ends recording, screencast, capture, the context's routes, offline mode, throttle and dialog
  // arm and the page logs, and starts the session refs' next attempt, so every ref issued before is
  // of an earlier one. Each step is best-effort.
  private async releaseContextState(context: BrowserContext | null): Promise<void> {
    try { await this.recordingCapability?.stop() } catch { /* best-effort */ }
    this.recordingCapability = undefined
    // Clear the consumer first so a queued re-bind no-ops; stop the screencast while CDP is up.
    this.screencastOnFrame = null
    await this.stopWithdrawnSnapshot()
    try { await this.screencastCapability?.stop() } catch { /* best-effort */ }
    this.screencastCapability = null
    // Close the clipboard read-back probe context before the browser goes.
    try { await this.operationCapture?.dispose() } catch { /* best-effort */ }
    // Undo routes, offline mode, the throttle and the dialog arm before closing.
    await this.undoContextLeaks(context, undefined)
    this.sessionRefs.retire()
    this.pageLogBuffers.clear()
  }

  // Undoes routes, offline mode, the throttle and the dialog arm, and nothing else: the page, its
  // address, its tabs, cookies and storage stay as the test left them. It throws nothing.
  async undoMemberLeaks(): Promise<MemberLeakUndo> {
    const context = this.context
    if (context === null || this.disconnected) return { notUndone: [] }
    const bound = this.remote === undefined ? undefined : REMOTE_CLEANUP_BOUND_MS
    try {
      const refused = await this.holdingHeartbeat(() => this.undoContextLeaks(context, bound))
      // A browser that went away has nothing left to undo, and the disconnect fails the next test.
      const live = !this.disconnected && this.browser?.isConnected() === true
      return { notUndone: live ? refused : [] }
    } catch {
      return { notUndone: [] }
    }
  }

  // Each part is tried on its own; answers the parts the context refused or did not answer in time.
  private async undoContextLeaks(
    context: BrowserContext | null,
    bound: number | undefined,
  ): Promise<string[]> {
    const refused: string[] = []
    if (context !== null) {
      if (!(await settlesWithin(() => context.unrouteAll({ behavior: 'ignoreErrors' }), bound))) {
        refused.push('routes')
      }
      if (!(await settlesWithin(() => context.setOffline(false), bound))) refused.push('offline')
    }
    this.armedRoutes.clear()
    // A page that closed or crashed has no throttle left, so a refused reset or detach is ignored.
    const sessions = [...this.throttleSessions.values()]
    this.throttleSessions.clear()
    for (const cdp of sessions) {
      await settlesWithin(() => cdp.send('Network.emulateNetworkConditions', NO_THROTTLE), bound)
      await settlesWithin(() => cdp.detach(), bound)
    }
    this.disarmDialog()
    return refused
  }

  private disarmDialog(): void {
    const arm = this.dialogArm
    this.dialogArm = null
    if (arm === null) return
    try { arm.page.off('dialog', arm.handler) } catch { /* the page is gone */ }
  }

  // Starts the next attempt: the failed attempt's context closes with its pages, storage, routes
  // and arms, and a new one opens from the kept config. A browser launched here stays when it is
  // live; a dead one, or one whose context will not open, is launched again once. A live remote
  // session is kept and only its context is replaced; a remote session that is gone is replaced by
  // one new session. It throws nothing: a browser, context or session that cannot be had answers a
  // typed failure, and a browser launched again for an attempt that then cannot start is closed.
  async startFreshAttempt(hooks?: FreshAttemptHooks): Promise<FreshAttemptResult> {
    if (this.setupConfig === undefined) return attemptUnavailable('The adapter was never set up.')
    const remote = this.remote
    if (remote !== undefined) return this.freshRemoteAttempt(remote, hooks)
    await this.endContext()
    // The latched flag, not isConnected(), which can lag the disconnect.
    if (!this.disconnected && this.browser !== null) {
      try {
        await this.openSession()
        return { ok: true, sessionReplaced: false }
      } catch {
        await this.endContext()
      }
    }
    const cleanups = this.cleanups
    let launched: Browser | undefined
    try {
      launched = await this.relaunchBrowser()
      await this.openSession()
      if (this.cleanups !== cleanups) throw new Error('The adapter was cleaned up meanwhile.')
      return { ok: true, sessionReplaced: false }
    } catch (error) {
      // Held here and not read back from the adapter, which a cleanup meanwhile may have emptied.
      if (launched !== undefined) {
        await this.endContext()
        if (this.browser === launched) this.browser = null
        try { await launched.close() } catch { /* best-effort */ }
      }
      return attemptUnavailable(error instanceof Error ? error.message : String(error))
    }
  }

  // A remote session is billed and limited, so a live one is kept and only its context is new:
  // the hook for a replaced session is not called. A reused default context is reset in place,
  // since closing it drops the service's whole connection. A silent remote may never answer, so
  // the end of the old context runs inside the remote bound, and the opening of the new one gets
  // the remote's connect timeout, as the first open did. A half that fails or runs out counts as
  // the session gone.
  private async freshRemoteAttempt(
    remote: RemoteBrowserConfig,
    hooks: FreshAttemptHooks | undefined,
  ): Promise<FreshAttemptResult> {
    // The latched flags, not isConnected(), which can lag the disconnect.
    const gone = this.browser === null || this.disconnected || this.leaseEnded !== undefined
    const halves: Promise<unknown>[] = []
    const half = (step: () => Promise<void>, ms: number): Promise<boolean> => {
      const running = step()
      halves.push(running)
      return settlesWithin(() => running, ms)
    }
    if (!gone) {
      this.heartbeat?.stop()
      this.heartbeat = undefined
      const openMs = remote.connectTimeoutMs
      const fresh = this.ownsContext
        ? (await half(() => this.endContext(), REMOTE_CLEANUP_BOUND_MS)) &&
          (await half(() => this.openSession(), openMs))
        : (await half(() => this.resetReusedContext(), REMOTE_CLEANUP_BOUND_MS)) &&
          (await half(() => this.readySession(), openMs))
      if (fresh) return { ok: true, sessionReplaced: false }
    }
    return this.replaceRemoteSession(remote, hooks, halves)
  }

  // One new session, never a second: the caller marks the old one in its hook, the old one is
  // given up and its lease released, and only then is a new one connected or leased.
  private async replaceRemoteSession(
    remote: RemoteBrowserConfig,
    hooks: FreshAttemptHooks | undefined,
    halves: readonly Promise<unknown>[],
  ): Promise<FreshAttemptResult> {
    const beforeSessionReplaced = hooks?.beforeSessionReplaced
    if (beforeSessionReplaced !== undefined) {
      await settlesWithin(() => beforeSessionReplaced(), REMOTE_CLEANUP_BOUND_MS)
    }
    await this.giveUpRemoteSession(halves)
    let opening: Promise<void> | undefined
    try {
      await this.openBrowser()
      opening = this.openSession()
      await withinConnectTimeout(opening, this.remote ?? remote, this.pluginConnect)
    } catch (error) {
      await this.giveUpRemoteSession(opening === undefined ? [] : [opening])
      return this.replacementFailed(error, remote)
    }
    await this.takeLeaseLink()
    return { ok: true, sessionReplaced: true }
  }

  // A refusal keeps its sentence and is remembered for the run, as setup's are; anything else says
  // no session could be had. Both name the remote by name, protocol and origin, and every string
  // is scrubbed of the old and the new endpoint.
  private replacementFailed(error: unknown, previous: RemoteBrowserConfig): FreshAttemptResult {
    const current = this.remote ?? previous
    const scrub = (text: string) =>
      scrubRemoteEndpoint(scrubRemoteEndpoint(text, current), previous)
    const remote: InfrastructureRemote = {
      name: current.name,
      protocol: current.protocol,
      origin: remoteOriginText(current.url),
    }
    if (error instanceof RemoteRefusalError) {
      const refused = this.options.refusalMemory?.remember(current.name, error) ?? error
      const message = scrub(refused.message)
      return { ok: false, outcome: { cause: 'remote-refused', message, remote } }
    }
    const configured = this.setupConfig?.browser?.remote
    const label =
      configured !== undefined && isPluginRemote(configured)
        ? remoteLabel({ name: configured.name, plugin: configured.plugin.entry })
        : remoteLabel(current)
    const reason = `The session on remote ${label} is gone, and no new session could be had for this attempt.`
    return attemptUnavailable(scrub(reason), remote)
  }

  // Ends what was bound to the remote session and its lease and keeps the config, so a new session
  // can be opened. A session that is gone answers nothing and a silent one holds every step, so
  // the browser goes first: a step still waiting on it, an abandoned half's included, then
  // rejects, and the context's release that follows ends what is bound here.
  private async giveUpRemoteSession(halves: readonly Promise<unknown>[]): Promise<void> {
    this.unregisterRelease?.()
    this.unregisterRelease = undefined
    this.unwatchLease?.()
    this.unwatchLease = undefined
    this.heartbeat?.stop()
    this.heartbeat = undefined
    this.heartbeatSession = undefined
    // Dropped first, so the old browser's late events cannot mark the new one.
    const old = this.browser
    this.browser = null
    // On a connected browser close() only disconnects.
    const disconnect = old?.close() ?? Promise.resolve()
    await withinBound(Promise.allSettled([disconnect, ...halves]), REMOTE_CLEANUP_SETTLE_MS)
    await withinBound(this.releaseContextState(this.context), REMOTE_CLEANUP_BOUND_MS)
    this.context = null
    this.page = null
    this.webdriverScript = undefined
    this.operationCapture = null
    this.operationCaptureSupport = undefined
    this.place = undefined
    this.remoteIsMac = undefined
    const releaseLease = this.releaseLease
    this.lease = undefined
    this.link = undefined
    this.releaseLease = undefined
    if (releaseLease !== undefined) await withinBound(releaseLease(), REMOTE_CLEANUP_BOUND_MS)
  }

  // A plugin's started is a courtesy; the session it leased is already open.
  private async takeLeaseLink(): Promise<void> {
    const lease = this.lease
    if (lease === undefined) return
    let started: { link?: string } = {}
    try {
      started = await lease.started({})
    } catch {
      // The link then comes from the acquire's answer.
    }
    this.link = started.link ?? lease.link
  }

  // Resets a remote's reused default context without closing it: the context's release, agent-qa's
  // init script and its own pages go, and the storage is set to the saved login or to nothing. The
  // service's own pages, the HTTP cache and service workers are left as they are.
  private async resetReusedContext(): Promise<void> {
    const context = this.context
    if (context === null) throw new Error('WebPlatformAdapter has no context to reset')
    const borrowedPages = this.borrowedPages
    try { await this.releaseContextState(context) } catch { /* best-effort */ }
    this.page = null
    const script = this.webdriverScript
    this.webdriverScript = undefined
    try { await script?.dispose() } catch { /* best-effort */ }
    for (const page of context.pages()) {
      if (borrowedPages.has(page)) continue
      try { await page.close() } catch { /* best-effort */ }
    }
    const storageStatePath = this.keptConfig().authState?.storageStatePath
    const authState = storageStatePath ? await readAuthStateFile(storageStatePath) : undefined
    this.sessionStorageEntries = authState?.sessionStorage ?? new Map()
    await context.setStorageState(authState?.playwright ?? EMPTY_STORAGE_STATE)
  }

  // Drops the old browser first, so its late disconnect cannot mark the new one, then launches
  // again with the kept options; openBrowser resets the flags and listens on the new browser.
  private async relaunchBrowser(): Promise<Browser> {
    const old = this.browser
    this.browser = null
    if (old !== null) {
      try { await old.close() } catch { /* best-effort */ }
    }
    return this.openBrowser()
  }

  // The context's release, then its close, each best-effort; what was bound to it is dropped.
  private async endContext(): Promise<void> {
    const context = this.context
    try { await this.releaseContextState(context) } catch { /* best-effort */ }
    if (context !== null && !this.disconnected) {
      try { await context.close() } catch { /* best-effort */ }
    }
    this.context = null
    this.page = null
    this.webdriverScript = undefined
    this.operationCapture = null
    this.operationCaptureSupport = undefined
  }

  get isBrowserDisconnected(): boolean {
    return this.disconnected
  }

  async observe(): Promise<ScreenState> {
    try {
      return await this.holdingHeartbeat(() => this.observePage())
    } catch (error) {
      throw this.withoutEndpoint(error)
    }
  }

  private async observePage(): Promise<ScreenState> {
    if (!this.page) {
      throw new Error('WebPlatformAdapter not initialized — call setup() first')
    }
    const page = this.page

    await waitForPageReady(page)
    return this.observeDocument(page)
  }

  // The whole snapshot tree read for a state this adapter returned, keyed on that very object.
  fullTreeOf(state: ScreenState): readonly ObservedNode[] | undefined {
    return this.fullTrees.get(state)
  }

  // The reader, frame reads and window measurements for this state.
  observationFactsOf(state: ScreenState): ObservationFacts | undefined {
    return this.observationFacts.get(state)
  }

  private async observeDocument(page: Page): Promise<ScreenState> {
    // One JSON snapshot, whose native refs stay adapter-private for `page.getByRef`, and one
    // page read per frame, which makes one more call, a lookup by its own ref, for each kept node
    // with a native ref and no box that it left without an element: one that has nothing located
    // inside it, and one the walk could not place through a located descendant.
    const {
      nodes,
      comparedNodes,
      nativeRefs,
      frameKeys,
      fullTree,
      frames,
      frameHosts,
      generations,
      textRuns,
    } = await observeTree(page, OBSERVE_SNAPSHOT)
    const [{ viewport, scroll, measured }, tabs] = await Promise.all([
      captureWebScroll(page),
      this.readTabs(),
    ])

    // The session issues the refs, each for its page, attempt, frame, document generation and
    // native ref; the shared builder takes them, normalizes names and assembles the schema v2
    // ScreenState. The native refs stay in the session's entries; only the state crosses the port.
    const { state } = buildScreenState({
      platform: 'web',
      nodes,
      refs: this.sessionRefs.issue({ page, nativeRefs, frameKeys, generations }),
      viewport,
      scroll,
      coordSpace: 'viewport',
      timestamp: Date.now(),
      url: page.url(),
      textRuns,
      tabs,
    })

    // The entry keeps the reading made without the page's facts, the one the binding check compares
    // with a re-capture, and the row as the state shows it.
    this.sessionRefs.remember(comparedNodes, comparedElementsOf(comparedNodes), state.elements)
    this.fullTrees.set(state, fullTree)
    this.observationFacts.set(state, {
      reader: 'aria-snapshot',
      measured,
      frames: frameHosts.map(({ key, iframeBox }, i) => {
        const { reached, failed, elementCount, busyRegions } = frames[i]
        const generation = generations.get(key)
        let read: FrameReadStatus = 'read'
        if (failed) read = 'failed'
        else if (!reached && key !== '') {
          read = iframeBox?.width === 0 || iframeBox?.height === 0 ? 'not-shown' : 'unreachable'
        }
        return {
          key,
          read,
          ...(generation !== undefined ? { generation } : {}),
          ...(elementCount !== undefined ? { elementCount } : {}),
          ...(busyRegions !== undefined ? { busyRegions } : {}),
        }
      }),
    })
    return state
  }

  // Every page of the context in order, so an entry's index is the one the tab tool takes; a reused
  // remote context's tabs that were open before agent-qa connected are counted too. The titles are
  // read together, each bounded, and a title that is not read leaves the entry without one.
  private async readTabs(): Promise<ScreenTab[]> {
    const pages = this.context?.pages() ?? []
    const titles = await Promise.all(
      pages.map((page) => titleWithin(page, TAB_TITLE_READ_TIMEOUT_MS)),
    )
    return pages.map((page, index) => {
      const title = titles[index]
      return {
        index,
        ...(title !== undefined ? { title } : {}),
        url: page.url(),
        acting: page === this.page,
      }
    })
  }

  async execute(action: ActionsFor<'web'>, options?: ExecuteOptions): Promise<ActionResult> {
    try {
      const result = await this.holdingHeartbeat(() => this.executeOnPage(action, options))
      const remote = this.remote
      if (remote === undefined || result.error === undefined) return result
      return { ...result, error: scrubRemoteEndpoint(result.error, remote) }
    } catch (error) {
      throw this.withoutEndpoint(error)
    }
  }

  // Error text from a remote-attached adapter names the remote by its label, never its endpoint.
  private withoutEndpoint(error: unknown): unknown {
    const remote = this.remote
    if (remote === undefined) return error
    if (typeof error === 'string') return scrubRemoteEndpoint(error, remote)
    let current: unknown = error
    for (let depth = 0; current instanceof Error && depth < 8; depth += 1) {
      current.message = scrubRemoteEndpoint(current.message, remote)
      if (typeof current.stack === 'string') {
        current.stack = scrubRemoteEndpoint(current.stack, remote)
      }
      current = current.cause
    }
    return error
  }

  private async executeOnPage(
    action: ActionsFor<'web'>,
    options?: ExecuteOptions,
  ): Promise<ActionResult> {
    if (!this.page) {
      throw new Error('WebPlatformAdapter not initialized — call setup() first')
    }

    // The deadline is set once, when the action starts; a step with nothing left gets no call.
    const budget = createActionBudget(options, ACTION_TIMEOUT_MS)
    if (budget.read() === undefined) {
      this.recordingCapability?.endAction()
      return budgetSpentResult(action.type, false)
    }
    const capture = this.operationCapture
    await capture?.arm(action, options, this.page)
    const result = await this.executeWithErrorResult(action, budget, options)
    // The download-start grace and clipboard read-back follow the action, outside its interval.
    this.recordingCapability?.endAction()
    let captured: CapturedOperations | undefined
    try {
      captured = await capture?.collect()
    } catch {
      captured = undefined
    }
    return withOperationMetadata(result, captured)
  }

  // A navigation that timed out stays pending and blocks every later call on its page until stopped.
  private async stopLoading(page: Page): Promise<void> {
    try {
      const cdp = await this.context!.newCDPSession(page)
      await cdp.send('Page.stopLoading')
      await cdp.detach()
    } catch {
      // Firefox and WebKit have no CDP session.
    }
  }

  private async executeWithErrorResult(
    action: ActionsFor<'web'>,
    budget: ActionBudget,
    options?: ExecuteOptions,
  ): Promise<ActionResult> {
    if (!this.page) {
      throw new Error('WebPlatformAdapter not initialized — call setup() first')
    }
    const page = this.page
    // The entries this call's check returned: a failure takes a box only through one of them.
    const checked = new Map<string, RefEntry>()
    const live: LiveCheck = {}
    try {
      return await this.executeAction(action, checked, live, budget, options)
    } catch (err) {
      const scrolled = scrolledMetadata(live.target).metadata
      // A call the budget had no time for was not made, so there is nothing to screenshot.
      if (err instanceof ActionBudgetSpentError) {
        const cut = budgetSpentResult(action.type, err.inputStarted)
        return { ...cut, metadata: { ...cut.metadata, ...scrolled } }
      }
      const message = err instanceof Error ? err.message : String(err)
      const ref: unknown = Reflect.get(action, 'ref')
      const entry = typeof ref === 'string' ? checked.get(ref) : undefined
      // The screenshot, then the box read, each take what is left of the step when it is made and
      // its signal, and neither is made when nothing is left.
      const evidence = async () => {
        const shotOptions = budget.read()
        if (shotOptions === undefined) return {}
        let screenshot: Buffer | undefined
        let boundingBox: { x: number; y: number; width: number; height: number } | undefined
        try {
          screenshot = await page.screenshot({ scale: 'css', ...shotOptions })
        } catch {
          // ignore screenshot failure
        }
        const boxOptions = entry !== undefined ? budget.read() : undefined
        if (entry !== undefined && boxOptions !== undefined) {
          const box = await boundingBoxOf(locatorOf(page, entry), boxOptions)
          if (box) boundingBox = box
        }
        return { screenshot, boundingBox }
      }

      // A call cut short is told by its type and the signal, never by its text. The action's own
      // bound cuts short only a verb the check armed the witness for; any other verb's timeout is
      // a failure, worded as it was. An aborted call takes no screenshot and reads no box. A failure
      // keeps its own message even when the abort cuts its evidence short.
      const kind = targetKindOf(action)
      const by = abortedBy(err, options?.abortSignal)
        ? 'abort'
        : kind !== undefined && err instanceof Error && err.name === 'TimeoutError'
          ? 'timeout'
          : undefined
      if (by === undefined) {
        return {
          success: false,
          error: message,
          ...(await evidence()),
          ...(scrolled ? { metadata: scrolled } : {}),
        }
      }

      const input = kind === undefined ? 'unknown' : await this.inputWitnessed(live.witness)
      const cutShort: CutShortMeta = { by, input }
      const cut = cutShortResult(
        action.type,
        cutShort,
        by === 'timeout' && input === 'none' ? message : undefined,
      )
      const result = { ...cut, metadata: { ...cut.metadata, ...scrolled } }
      if (by === 'abort') return result
      return { ...result, ...(await evidence()) }
    }
  }

  // What the witness the check armed counted since: none, sent, or unknown when there is none or it
  // cannot be read within its bound.
  private async inputWitnessed(entry: RefEntry | undefined): Promise<CutShortMeta['input']> {
    if (entry === undefined || !this.page) return 'unknown'
    try {
      const count = finiteNumber(
        await this.page.getByRef(entry.nativeRef).evaluate(readInputWitness, undefined, {
          timeout: WITNESS_READ_TIMEOUT_MS,
        }),
      )
      if (count === 0) return 'none'
      return count !== undefined && count > 0 ? 'sent' : 'unknown'
    } catch {
      return 'unknown'
    }
  }

  async screenshot(): Promise<Buffer | undefined> {
    try {
      if (!this.page) return undefined
      return await this.holdingHeartbeat(async () =>
        this.page?.screenshot({ scale: 'css', timeout: SCREENSHOT_TIMEOUT_MS }),
      )
    } catch {
      return undefined
    }
  }

  async captureShot(request: ShotCaptureRequest): Promise<ShotCapture | undefined> {
    const page = this.page
    if (!page) return undefined
    try {
      return await this.holdingHeartbeat(() =>
        captureWebShot(page, request, SCREENSHOT_TIMEOUT_MS, this.browserName),
      )
    } catch {
      return undefined
    }
  }

  getPage(): Page | null {
    return this.page
  }

  async captureAuthState(): Promise<CapturedAuthState> {
    if (this.context === null) throw new Error('WebPlatformAdapter has no browser context to capture')
    return captureAuthState(this.context)
  }

  // A tab the adapter opens gets the state's sessionStorage once, before its first navigation.
  // A restore that fails leaves a fresh tab, so the session still opens.
  private async newRestoredPage(viewport?: { width: number; height: number }): Promise<Page> {
    const context = this.context!
    const open = async (): Promise<Page> => {
      const page = await context.newPage()
      if (viewport !== undefined) await page.setViewportSize(viewport)
      return page
    }
    const page = await open()
    try {
      await restoreSessionStorage(page, this.sessionStorageEntries)
      return page
    } catch (error) {
      console.warn(`agent-qa: ${(error as Error).message} The tab opens without it.`)
      await page.close().catch(() => undefined)
      return open()
    }
  }

  drainConsoleLogs(level?: string): ConsoleLogEntry[] {
    const all: ConsoleLogEntry[] = []
    for (const buffers of this.pageLogBuffers.values()) {
      const newLogs = buffers.consoleLogs.slice(buffers.consoleDrainIndex)
      buffers.consoleDrainIndex = buffers.consoleLogs.length
      all.push(...newLogs)
    }
    if (!level) return all
    return all.filter(e => e.level === level)
  }

  drainNetworkLogs(urlPattern?: string): NetworkLogEntry[] {
    const all: NetworkLogEntry[] = []
    for (const buffers of this.pageLogBuffers.values()) {
      const newLogs = buffers.networkLogs.slice(buffers.networkDrainIndex)
      buffers.networkDrainIndex = buffers.networkLogs.length
      all.push(...newLogs)
    }
    if (!urlPattern) return all
    return all.filter(e => e.url.includes(urlPattern))
  }

  readDownloadBytes(sha256: string): Uint8Array | undefined {
    return this.operationCapture?.readDownloadBytes(sha256)
  }

  peekNetworkLogs(urlPattern?: string): NetworkLogEntry[] {
    const all: NetworkLogEntry[] = []
    for (const buffers of this.pageLogBuffers.values()) {
      all.push(...buffers.networkLogs.slice(buffers.networkDrainIndex))
    }
    if (!urlPattern) return all
    return all.filter(e => e.url.includes(urlPattern))
  }

  private attachLogListeners(page: Page): void {
    const buffers: PageLogBuffers = {
      consoleLogs: [],
      networkLogs: [],
      consoleDrainIndex: 0,
      networkDrainIndex: 0,
      pendingRequests: new Map(),
    }
    this.pageLogBuffers.set(page, buffers)

    if (this.logCaptureConfig.console) {
      page.on('console', (msg) => {
        const type = msg.type()
        buffers.consoleLogs.push({
          level: type === 'warning' ? 'warn' : type,
          text: msg.text(),
          location: msg.location(),
          timestamp: Date.now(),
        })
        if (buffers.consoleLogs.length > 1000) {
          buffers.consoleLogs = buffers.consoleLogs.slice(-500)
        }
      })
    }

    if (this.logCaptureConfig.network) {
      page.on('request', (request) => {
        buffers.pendingRequests.set(request.url() + request.method(), {
          url: request.url(),
          method: request.method(),
          headers: request.headers(),
          startTime: Date.now(),
          postData: request.postData() ?? undefined,
        })
      })

      page.on('response', async (response) => {
        const key = response.url() + response.request().method()
        const pending = buffers.pendingRequests.get(key)
        buffers.pendingRequests.delete(key)

        let body: string | undefined
        try {
          const buf = await response.body()
          const ct = response.headers()['content-type'] ?? ''
          if (ct.includes('image/') && !ct.includes('svg')) {
            body = buf.length > 32768 ? undefined : `data:${ct.split(';')[0]};base64,${buf.toString('base64')}`
          } else {
            const text = buf.toString('utf-8')
            body = text.length > 32768 ? text.slice(0, 32768) + '...[truncated]' : text
          }
        } catch {
          body = undefined
        }

        buffers.networkLogs.push({
          url: response.url(),
          method: response.request().method(),
          status: response.status(),
          requestHeaders: pending?.headers ?? response.request().headers(),
          responseHeaders: response.headers(),
          body,
          requestBody: pending?.postData,
          startTime: pending?.startTime ?? Date.now(),
          endTime: Date.now(),
          timing: response.request().timing(),
        })
        if (buffers.networkLogs.length > 500) {
          buffers.networkLogs = buffers.networkLogs.slice(-250)
        }
      })
    }
  }

  private async resolveTabTargetAsync(tab: { index?: number; title?: string; url?: string }): Promise<Page | undefined> {
    const pages = this.context!.pages()
    if (tab.index !== undefined) {
      return (tab.index >= 0 && tab.index < pages.length) ? pages[tab.index] : undefined
    }
    if (tab.title) {
      for (const p of pages) {
        const t = await p.title()
        if (t.includes(tab.title)) return p
      }
      return undefined
    }
    if (tab.url) {
      return pages.find(p => p.url().includes(tab.url!))
    }
    return undefined
  }

  private async executeAction(
    action: ActionsFor<'web'>,
    checked: Map<string, RefEntry>,
    live: LiveCheck,
    budget: ActionBudget,
    options?: ExecuteOptions,
  ): Promise<ActionResult> {
    const page = this.page!
    const signal = options?.abortSignal
    const signalled = signal ? { signal } : {}
    // Every Playwright call below with no timeout of its own spreads the budget's options: `next`
    // for a call that can send input, `read` for one that only reads.
    const inputCall = () => budget.next() ?? spent(budget)
    const readCall = () => budget.read() ?? spent(budget)

    // A scroll's ref names its container, whose rows may change under it, so its role, name and
    // row are not compared. An action its target's role refuses gets the binding check only:
    // nothing is read live, scrolled or armed for it, and a ref that is not confirmed is still
    // refused first.
    const actionRef: unknown = Reflect.get(action, 'ref')
    const validation = typeof actionRef === 'string'
      ? validateAction(action, this.sessionRefs.entryOf(actionRef)?.role)
      : { valid: true as const }
    const liveKind = validation.valid ? targetKindOf(action) : undefined
    const offset = action.type === 'doubleClick' || action.type === 'rightClick'
      ? action.relativePosition
      : undefined
    let target: TargetCheck | undefined
    for (const { lane, ref } of laneRefs(action)) {
      const kind = ref === actionRef ? liveKind : undefined
      const rowWords = statedRowWordsOf(options, lane)
      const check = await checkRef(page, this.sessionRefs, ref, {
        compare: action.type !== 'scroll',
        snapshot: OBSERVE_SNAPSHOT,
        ...(kind !== undefined ? { kind, ...(offset ? { offset } : {}) } : {}),
        ...(rowWords !== undefined ? { rowWords } : {}),
      })
      if (check.outcome !== 'ok') return bindingRefusal(check.outcome, ref, check.rowText)
      checked.set(ref, check.entry)
      if (kind !== undefined && check.target !== undefined) {
        target = await checkParentFrames(
          page,
          check.entry,
          kind,
          checkTarget(check.target, kind),
          lookupTimeoutMs(OBSERVE_SNAPSHOT.timeoutMs),
        )
        live.target = target
        if (check.target.witness) live.witness = check.entry
      }
    }
    if (target?.outcome === 'blocked' && typeof actionRef === 'string') {
      return blockedRefusal(target.reason, actionRef, target)
    }
    // Every string ref was checked or refused above, so only an action whose `ref` is not a
    // string, as one read back from a store can be, finds no entry here.
    const locatorFor = (ref: string): Locator => {
      const entry = checked.get(ref)
      if (entry === undefined) throw new Error(`Unknown ref "${String(ref)}"`)
      return locatorOf(page, entry)
    }

    if (!validation.valid) return { success: false, error: validation.error }

    switch (action.type) {
      case 'click': {
        const locator = locatorFor(action.ref)
        const box = target?.outcome === 'clear' && target.box !== undefined
          ? target.box
          : await boundingBoxOf(locator, readCall())
        const coordinates = box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : undefined
        await locator.click({
          ...inputCall(),
          ...clickDelayOption(action.clickDelay),
          ...(this.operationCapture ? { noWaitAfter: true } : {}),
        })
        return {
          success: true,
          coordinates,
          boundingBox: box ?? undefined,
          ...scrolledMetadata(target),
        }
      }

      case 'fill': {
        const locator = locatorFor(action.ref)
        const box = target?.outcome === 'clear' && target.box !== undefined
          ? target.box
          : await boundingBoxOf(locator, readCall())
        const filled = await runWebFillCompound(locator, box ?? undefined, action, budget)
        const scrolled = scrolledMetadata(target).metadata
        return scrolled ? { ...filled, metadata: { ...filled.metadata, ...scrolled } } : filled
      }

      case 'openApp': {
        return webOpenAppError()
      }

      case 'select': {
        const locator = locatorFor(action.ref)
        const box = target?.outcome === 'clear' && target.box !== undefined
          ? target.box
          : await boundingBoxOf(locator, readCall())
        await locator.selectOption(action.value, inputCall())
        return { success: true, boundingBox: box ?? undefined, ...scrolledMetadata(target) }
      }

      case 'navigate': {
        try {
          switch (action.to) {
            case 'url':
              await page.goto(action.url, { waitUntil: 'domcontentloaded', ...signalled })
              break
            case 'back':
              await page.goBack({ waitUntil: 'domcontentloaded', ...signalled })
              break
            case 'forward':
              await page.goForward({ waitUntil: 'domcontentloaded', ...signalled })
              break
            case 'reload':
              await page.reload({ waitUntil: 'domcontentloaded', ...signalled })
              break
          }
        } catch (err) {
          await this.stopLoading(page)
          throw err
        }
        await waitForPageReady(page)
        return { success: true }
      }

      case 'scroll': {
        return runWebScrollCompound(page, (ref) => this.sessionRefs.entryOf(ref), action, budget)
      }

      case 'waitFor': {
        const timeout = action.timeoutMs
        // Playwright reads a timeout of zero, or one that is no number, as no timeout at all.
        if (!Number.isFinite(timeout) || timeout <= 0) {
          return {
            success: false,
            error: 'waitFor: timeoutMs must be a finite number above 0. Nothing was waited for.',
          }
        }
        try {
          switch (action.on) {
            case 'text':
              await page.getByText(action.text).first().waitFor({
                state: 'visible',
                timeout,
                ...signalled,
              })
              break
            case 'gone':
              await page.getByText(action.text).first().waitFor({
                state: 'hidden',
                timeout,
                ...signalled,
              })
              break
            case 'selector':
              await page.waitForSelector(action.selector, { timeout, ...signalled })
              break
          }
        } catch (err) {
          if (abortedBy(err, signal)) throw err
          const what = action.on === 'selector' ? `selector "${action.selector}"` : `text "${action.text}"`
          const how = action.on === 'gone' ? 'was still present after' : 'did not appear within'
          return { success: false, error: `waitFor: ${what} ${how} ${timeout}ms.` }
        }
        return { success: true }
      }

      case 'delay': {
        // A delay sends nothing, so one the step's abort ends was cut short before any input.
        if (signal === undefined) {
          await page.waitForTimeout(action.ms)
          return { success: true }
        }
        const cancelled = cutShortResult(action.type, { by: 'abort', input: 'none' })
        if (signal.aborted) return cancelled
        let onAbort = () => {}
        const aborted = new Promise<'aborted'>((resolve) => {
          onAbort = () => resolve('aborted')
          signal.addEventListener('abort', onAbort, { once: true })
        })
        const waited = page.waitForTimeout(action.ms).then(() => 'waited' as const)
        waited.catch(() => undefined)
        try {
          return (await Promise.race([waited, aborted])) === 'aborted'
            ? cancelled
            : { success: true }
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
      }

      case 'waitForUrl': {
        try {
          await page.waitForURL(action.pattern, { timeout: this.navigationTimeoutMs, ...signalled })
          return { success: true }
        } catch (err) {
          if (abortedBy(err, signal)) throw err
          return {
            success: false,
            error: `URL pattern "${action.pattern}" did not match within ${this.navigationTimeoutMs}ms. Hint: use "**" wildcards for substring matching (e.g., "**/dashboard**"). ${err instanceof Error ? err.message : String(err)}`,
          }
        }
      }

      case 'keypress': {
        // Fold re-key of keyDown/keyUp: the schema `mode` selects press / down / up on the
        // platform-normalized keys.
        const effectiveKeys = convertKeysForPlatform(action.keys, {
          enabled: action.convertPlatformKeys !== false,
          isMac: this.remoteIsMac ?? isMacPlatform(),
        })
        for (const key of effectiveKeys) {
          if (action.mode === 'down') {
            await page.keyboard.down(key)
          } else if (action.mode === 'up') {
            await page.keyboard.up(key)
          } else {
            await page.keyboard.press(key)
          }
        }
        return { success: true }
      }

      case 'hover': {
        const locator = locatorFor(action.ref)
        const box = target?.outcome === 'clear' && target.box !== undefined
          ? target.box
          : await boundingBoxOf(locator, readCall())
        await locator.hover(inputCall())
        return { success: true, boundingBox: box ?? undefined, ...scrolledMetadata(target) }
      }

      case 'paste': {
        const locator = locatorFor(action.ref)
        const box = target?.outcome === 'clear' && target.box !== undefined
          ? target.box
          : await boundingBoxOf(locator, readCall())
        await locator.focus(inputCall())
        await page.evaluate(dispatchPaste, action.value)
        return { success: true, boundingBox: box ?? undefined, ...scrolledMetadata(target) }
      }

      case 'fileUpload': {
        // Paths arrive absolute: the runner's `loop.ts` resolves them before dispatch.
        const { existsSync } = await import('node:fs')
        for (const filePath of action.files) {
          if (!existsSync(filePath)) {
            return { success: false, error: `File not found: ${filePath}` }
          }
        }
        const locator = locatorFor(action.ref)
        const box = await boundingBoxOf(locator, readCall())
        await locator.setInputFiles(action.files, inputCall())
        return { success: true, boundingBox: box ?? undefined }
      }

      case 'copy': {
        const locator = locatorFor(action.ref)
        const box = await boundingBoxOf(locator, readCall())
        const text = (await locator.textContent(readCall())) ?? ''
        await page.evaluate(writeClipboardText, text)
        return { success: true, boundingBox: box ?? undefined, data: { copied: text } }
      }

      case 'tab': {
        // Fold re-key of newTab/switchTab: `action` discriminant selects open-new vs switch.
        if (action.action === 'new') {
          const newPage = await this.newRestoredPage()
          this.attachLogListeners(newPage)
          try {
            await newPage.goto(action.url, { waitUntil: 'domcontentloaded', ...signalled })
          } catch (err) {
            await this.stopLoading(newPage)
            throw err
          }
          await waitForPageReady(newPage)
          this.setActivePage(newPage)
          return { success: true }
        }
        const pages = this.context!.pages()
        let target: Page | undefined
        if (action.index !== undefined) {
          if (action.index < 0 || action.index >= pages.length) {
            return { success: false, error: `Tab index ${action.index} out of range (${pages.length} tabs open)` }
          }
          target = pages[action.index]
        } else if (action.title !== undefined) {
          for (const p of pages) {
            const t = await p.title()
            if (t.includes(action.title)) { target = p; break }
          }
        } else if (action.url !== undefined) {
          target = pages.find(p => p.url().includes(action.url!))
        }
        if (!target) {
          return { success: false, error: `No tab found matching ${JSON.stringify({ index: action.index, title: action.title, url: action.url })}` }
        }
        this.setActivePage(target)
        return { success: true }
      }

      case 'inspect': {
        // Fold re-key of the four read* verbs; output rides ActionResult.data through the
        // existing guardActionData/guardBlob compaction path (no new compaction).
        switch (action.what) {
          case 'console': {
            let entries: ConsoleLogEntry[]
            if (action.tab) {
              const targetPage = await this.resolveTabTargetAsync(action.tab)
              if (!targetPage) {
                return { success: false, error: `No tab found matching ${JSON.stringify(action.tab)}` }
              }
              const buffers = this.pageLogBuffers.get(targetPage)
              entries = buffers ? [...buffers.consoleLogs] : []
            } else {
              entries = []
              for (const buffers of this.pageLogBuffers.values()) {
                entries.push(...buffers.consoleLogs)
              }
            }
            if (action.level) {
              entries = entries.filter(e => e.level === action.level)
            }
            return { success: true, data: entries }
          }
          case 'network': {
            let entries: NetworkLogEntry[]
            if (action.tab) {
              const targetPage = await this.resolveTabTargetAsync(action.tab)
              if (!targetPage) {
                return { success: false, error: `No tab found matching ${JSON.stringify(action.tab)}` }
              }
              const buffers = this.pageLogBuffers.get(targetPage)
              entries = buffers ? [...buffers.networkLogs] : []
            } else {
              entries = []
              for (const buffers of this.pageLogBuffers.values()) {
                entries.push(...buffers.networkLogs)
              }
            }
            if (action.urlPattern) {
              entries = entries.filter(e => e.url.includes(action.urlPattern!))
            }
            return { success: true, data: entries }
          }
          case 'cookies': {
            const cookies = await this.context!.cookies()
            if (action.name) {
              const cookie = cookies.find(c => c.name === action.name) ?? null
              return { success: true, data: cookie }
            }
            return { success: true, data: cookies }
          }
          case 'localStorage': {
            const pageUrl = page.url()
            if (pageUrl === 'about:blank') {
              return { success: true, data: action.key ? null : {} }
            }
            if (action.key) {
              const value: unknown = await page.evaluate(readLocalStorageItem, action.key)
              return { success: true, data: value }
            }
            const all: unknown = await page.evaluate(readLocalStorage)
            return { success: true, data: all }
          }
        }
        return { success: true }
      }

      case 'setCookies': {
        const cookiesWithDefaults = action.cookies.map(c => ({
          ...c,
          url: !c.domain ? page.url() : undefined,
        }))
        await this.context!.addCookies(cookiesWithDefaults)
        return { success: true }
      }

      case 'setLocalStorage': {
        await page.evaluate(writeLocalStorage, action.entries)
        return { success: true }
      }

      case 'focus': {
        const locator = locatorFor(action.ref)
        const box = target?.outcome === 'clear' && target.box !== undefined
          ? target.box
          : await boundingBoxOf(locator, readCall())
        await locator.focus(inputCall())
        return { success: true, boundingBox: box ?? undefined, ...scrolledMetadata(target) }
      }

      case 'assertValue': {
        // The adapter resolves the raw value; the runner-side comparator applies the op and judges.
        let value: unknown
        if ('expr' in action) {
          value = await page.evaluate(action.expr)
        } else {
          switch (action.source) {
            case 'url':
              value = page.url()
              break
            case 'storage':
              value = page.url() === 'about:blank'
                ? {}
                : await page.evaluate(readLocalStorage)
              break
            case 'network':
              value = this.peekNetworkLogs()
              break
          }
        }
        return { success: true, data: value }
      }

      case 'clearText': {
        const loc = locatorFor(action.ref)
        const clearBox = target?.outcome === 'clear' && target.box !== undefined
          ? target.box
          : await boundingBoxOf(loc, readCall())
        await loc.clear(inputCall())
        return { success: true, boundingBox: clearBox ?? undefined, ...scrolledMetadata(target) }
      }

      case 'doubleClick': {
        const locator = locatorFor(action.ref)
        const box = target?.outcome === 'clear' && target.box !== undefined
          ? target.box
          : await boundingBoxOf(locator, readCall())
        const coordinates = box
          ? action.relativePosition
            ? { x: box.x + action.relativePosition.x, y: box.y + action.relativePosition.y }
            : { x: box.x + box.width / 2, y: box.y + box.height / 2 }
          : undefined
        await locator.dblclick({
          ...inputCall(),
          ...(action.relativePosition && { position: action.relativePosition }),
          ...clickDelayOption(action.clickDelay),
        })
        return {
          success: true,
          coordinates,
          boundingBox: box ?? undefined,
          ...scrolledMetadata(target),
        }
      }

      case 'rightClick': {
        const locator = locatorFor(action.ref)
        const box = target?.outcome === 'clear' && target.box !== undefined
          ? target.box
          : await boundingBoxOf(locator, readCall())
        const coordinates = box
          ? action.relativePosition
            ? { x: box.x + action.relativePosition.x, y: box.y + action.relativePosition.y }
            : { x: box.x + box.width / 2, y: box.y + box.height / 2 }
          : undefined
        await locator.click({
          ...inputCall(),
          button: 'right',
          ...(action.relativePosition && { position: action.relativePosition }),
          ...clickDelayOption(action.clickDelay),
        })
        return {
          success: true,
          coordinates,
          boundingBox: box ?? undefined,
          ...scrolledMetadata(target),
        }
      }

      case 'route': {
        // A mocked response body crosses into page context, so this action is declared destructive.
        await this.context!.route(action.urlPattern, async (route) => {
          await route.fulfill({
            status: 200,
            ...(action.contentType !== undefined ? { contentType: action.contentType } : {}),
            ...(action.headers !== undefined ? { headers: action.headers } : {}),
            ...(action.body !== undefined ? { body: action.body } : {}),
          })
        })
        this.armedRoutes.add(action.urlPattern)
        return { success: true }
      }

      case 'unroute': {
        if (action.urlPattern !== undefined) {
          await this.context!.unroute(action.urlPattern)
          this.armedRoutes.delete(action.urlPattern)
        } else {
          await this.context!.unrouteAll({ behavior: 'ignoreErrors' })
          this.armedRoutes.clear()
        }
        return { success: true }
      }

      case 'networkState': {
        if (action.mode === 'offline') {
          await this.context!.setOffline(true)
          return { success: true }
        }
        // `throttle` is Chromium-only via CDP; other browsers reject `newCDPSession`.
        try {
          let cdp = this.throttleSessions.get(page)
          if (cdp === undefined) {
            cdp = await this.context!.newCDPSession(page)
            this.throttleSessions.set(page, cdp)
          }
          await cdp.send('Network.emulateNetworkConditions', {
            offline: false,
            latency: action.latencyMs,
            downloadThroughput: (action.downloadKbps * 1000) / 8,
            uploadThroughput: (action.uploadKbps * 1000) / 8,
          })
          return { success: true }
        } catch (err) {
          return {
            success: false,
            error: `Network throttling is only available on Chromium (via CDP); this context does not support it. ${err instanceof Error ? err.message : String(err)}`,
          }
        }
      }

      case 'storageState': {
        // The dispatch seam strips and persists the saved blob; the adapter never touches the disk.
        if (action.op === 'save') {
          const state = await this.context!.storageState()
          return { success: true, data: { name: action.name, state } }
        }
        await this.context!.setStorageState(readSeamStorageState(action))
        return { success: true }
      }

      case 'handleDialog': {
        // Drop the pending arm first, or stacked `page.once` handlers both answer the next dialog.
        this.disarmDialog()
        const accept = action.accept
        const promptText = action.promptText
        const handler = (dialog: Dialog): void => {
          if (this.dialogArm?.handler === handler) this.dialogArm = null
          if (accept) {
            void dialog.accept(promptText)
          } else {
            void dialog.dismiss()
          }
        }
        this.dialogArm = { page, handler }
        page.once('dialog', handler)
        return { success: true }
      }

      case 'executeScript': {
        return { success: false, error: 'executeScript is a mobile-only action' }
      }

      // The dispatch seam intercepts these verbs; reaching the adapter is a routing error.
      case 'reportValue':
      case 'uniqueValue':
      case 'assertAI':
      case 'extractAI':
      case 'setVariable':
        return {
          success: false,
          error: `Action "${action.type}" is handled by the runner dispatch seam and must not reach the web adapter (runner-minted/author-channel verb). This indicates a dispatch routing error.`,
        }

      default:
        return assertNever(action)
    }
  }
}
