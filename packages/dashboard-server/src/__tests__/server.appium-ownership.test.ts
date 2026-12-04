import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { resolveWorkspacePaths } from '@vostride/agent-qa-core'

type MobilePlatform = 'android' | 'ios'
type CloseStatus = 'completed' | 'failed' | 'cancelled' | 'timeout'

interface AppiumInstance {
  acquireLease: Mock
  releaseLease: Mock
  shutdown: Mock
  getUrl: Mock
  bindMask: Mock
  options: unknown
  real: AppiumManager
  forward(text: string, stream: 'stdout' | 'stderr'): void
  leases: Map<string, string>
  releases: Array<{ runId: string; reason: string }>
  stopCalls: number
}

interface RunnerInstance {
  execute: Mock
  kill: Mock
  killAll: Mock
  getActiveExecutions: Mock
  closeRun: (runId: string, status: CloseStatus, output?: string[], reason?: string) => void
  // A run refused before it began, which is a different event from `closeRun`.
  refuseRun: (runId: string, details: { reason: string }) => void
}

const mockState = vi.hoisted(() => ({
  appiumInstances: [] as AppiumInstance[],
  runnerInstances: [] as RunnerInstance[],
  events: [] as string[],
}))

// Injected the way `agent-qa dashboard` hands over the real backend, not module-mocked.
class FakeExecutionBackend extends EventEmitter {
  execute = vi.fn()
  kill = vi.fn((runId: string) => {
    mockState.events.push(`kill:${runId}`)
    return true
  })
  killAll = vi.fn(() => {
    mockState.events.push('killAll')
  })
  getActiveExecutions = vi.fn(() => [])
  /** Drive the terminal state the host reconciles on — the successor to the child's `close`. */
  closeRun = (runId: string, status: CloseStatus, output: string[] = [], reason?: string): void => {
    this.emit('run-settled', runId, status, { output, ...(reason === undefined ? {} : { reason }) })
  }

  // A separate driver, because a run that never started differs from one that started and stopped.
  refuseRun = (runId: string, details: { reason: string }): void => {
    this.emit('run-settled', runId, 'failed', {
      output: details.reason.split('\n'),
      reason: details.reason,
      refusedBeforeStart: true,
    })
  }

  constructor() {
    super()
    mockState.runnerInstances.push(this as unknown as RunnerInstance)
  }
}

vi.mock('../execution/appium-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../execution/appium-manager.js')>()
  class MockAppiumManager {
    options: unknown
    forward = (_text: string, _stream: 'stdout' | 'stderr'): void => {}
    // A real manager over a fake Appium, so a mask the server binds applies as it does in a run.
    real: InstanceType<typeof actual.AppiumManager>
    bindMask = vi.fn((mask: (text: string) => string) => this.real.bindMask(mask))
    leases = new Map<string, string>()
    releases: Array<{ runId: string; reason: string }> = []
    stopCalls = 0
    getUrl = vi.fn(() => 'http://localhost:4723')
    acquireLease = vi.fn(async ({ runId, platform }: { runId: string; platform: MobilePlatform }) => {
      this.leases.set(runId, platform)
      mockState.events.push(`acquire:${runId}:${platform}`)
    })
    releaseLease = vi.fn((runId: string, reason = 'completed') => {
      const existed = this.leases.delete(runId)
      this.releases.push({ runId, reason })
      mockState.events.push(`release:${runId}:${reason}`)
      if (existed && this.leases.size === 0) {
        this.stopCalls++
      }
      return existed
    })
    shutdown = vi.fn(() => {
      mockState.events.push('shutdown')
    })

    constructor(options?: { logLevel?: 'normal' | 'debug' }) {
      this.options = options
      this.real = new actual.AppiumManager({
        ...options,
        startAppium: async ({ onOutput }) => {
          this.forward = (text, stream) => onOutput?.(text, stream)
          return { url: 'http://127.0.0.1:4723', exited: new Promise<void>(() => {}), stop: async () => {} }
        },
      })
      mockState.appiumInstances.push(this as unknown as AppiumInstance)
    }
  }

  return { AppiumManager: MockAppiumManager }
})

vi.mock('@vostride/agent-qa-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vostride/agent-qa-core')>()
  return {
    ...actual,
    LLMPlanner: vi.fn().mockImplementation(function () { return { plan: vi.fn() } }),
    LLMVerifier: vi.fn().mockImplementation(function () { return { verify: vi.fn() } }),
  }
})

vi.mock('@vostride/agent-qa-model', async () => {
  const actual = await vi.importActual<typeof import('@vostride/agent-qa-model')>('@vostride/agent-qa-model')
  return {
    ...actual,
    createModel: vi.fn().mockReturnValue({ modelId: 'test-model' }),
    getProviderOptions: vi.fn().mockReturnValue(undefined),
  }
})

vi.mock('@vostride/agent-qa-android', () => ({
  // The one running emulator, so a live session on a device here never runs adb.
  listAndroidDevicesHere: vi.fn(async () => ({
    attached: [{ serial: 'emulator-5554', state: 'device', avd: 'Pixel_8_API_35' }],
    avds: [],
  })),
  AndroidPlatformAdapter: vi.fn().mockImplementation(function () {
    return {
      platform: 'android',
      setup: vi.fn().mockResolvedValue(undefined),
      cleanup: vi.fn().mockResolvedValue(undefined),
      execute: vi.fn(),
      screenshot: vi.fn(),
      observe: vi.fn(),
      drainConsoleLogs: vi.fn(() => []),
      drainNetworkLogs: vi.fn(() => []),
    }
  }),
}))

import { EventEmitter } from 'node:events'

import { DashboardDatabase } from '../db/database.js'
import { startServer } from '../server/server.js'
import { timeLimitReason } from '../execution/in-process-backend.js'
import type { AppiumManager } from '../execution/appium-manager.js'
import type {
  AppiumProvider,
  ExecuteOptions,
  ExecutionBackend,
} from '../execution/execution-backend.js'

interface QueueResponse {
  runId: string
  status: string
  position: number
}

interface CancelResponse {
  outcome: string
  message: string
}

let started: Awaited<ReturnType<typeof startServer>> | undefined
let tempDir: string | undefined
let currentDb: DashboardDatabase | undefined

afterEach(async () => {
  if (started) {
    started.close()
    started = undefined
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true })
    tempDir = undefined
  }
  currentDb = undefined
  vi.unstubAllEnvs()
  mockState.appiumInstances.length = 0
  mockState.runnerInstances.length = 0
  mockState.events.length = 0
  vi.clearAllMocks()
})

const MOBILE_CONFIG = `
workspace:
  testMatch:
    - tests/**/*.yaml
  suiteMatch:
    - suites/**/*.suite.yaml
  hooksFile: hooks.yaml
  envFile: .env
  secretsFile: .secrets.local
concurrency: 2
use:
  mobile:
    appState: preserve
registry:
  targets:
    release-android-wikipedia:
      platform: android
      appPackage: org.wikipedia.alpha
  devices:
    release-android-emu:
      platform: android
`

function createConfigPath(content = MOBILE_CONFIG): { configPath: string; workspacePaths: ReturnType<typeof resolveWorkspacePaths> } {
  tempDir = mkdtempSync(join(tmpdir(), 'agent-qa-appium-ownership-'))
  const configPath = join(tempDir, 'agent-qa.config.yaml')
  writeFileSync(join(tempDir, 'hooks.yaml'), 'hooks: []\n')
  writeFileSync(join(tempDir, 'agent-rules.md'), '')
  writeFileSync(join(tempDir, '.env'), '')
  writeFileSync(join(tempDir, '.secrets.local'), '')
  writeFileSync(configPath, content)
  return {
    configPath,
    workspacePaths: resolveWorkspacePaths({
      config: parseYaml(content),
      configPath,
    }),
  }
}

async function startDashboard(opts: {
  configContent?: string
  llm?: boolean
  logLevel?: string
  declaredSecretMask?: (text: string) => string
} = {}): Promise<number> {
  const db = new DashboardDatabase({ dbPath: ':memory:' })
  currentDb = db
  const { configPath, workspacePaths } = createConfigPath(opts.configContent)
  const backend = new FakeExecutionBackend() as unknown as ExecutionBackend
  started = await startServer({
    declaredSecretMask: opts.declaredSecretMask ?? ((text) => text),
    ...(opts.logLevel === undefined ? {} : { logLevel: opts.logLevel }),
    db,
    port: 0,
    configPath,
    workspacePaths,
    executionBackend: backend,
    llmConfig: opts.llm
      ? {
          provider: 'anthropic-compatible',
          model: 'claude-sonnet-4-20250514',
          baseURL: 'https://anthropic-proxy.example/messages',
        }
      : undefined,
  })
  return getPort(started.server)
}

function getPort(server: Server): number {
  const address = server.address() as AddressInfo | null
  if (!address) throw new Error('server did not expose an address')
  return address.port
}

async function postJson<T>(port: number, path: string, body: unknown): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`${response.status}: ${text}`)
  }
  return (text ? JSON.parse(text) : {}) as T
}

async function deleteJson<T>(port: number, path: string): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'DELETE',
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`${response.status}: ${text}`)
  }
  return (text ? JSON.parse(text) : {}) as T
}

async function waitFor(assertion: () => void, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now()
  let lastError: unknown
  while (Date.now() - startedAt < timeoutMs) {
    try {
      assertion()
      return
    } catch (err) {
      lastError = err
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  if (lastError instanceof Error) throw lastError
  throw new Error('Timed out waiting for assertion')
}

function currentAppium(): AppiumInstance {
  expect(mockState.appiumInstances).toHaveLength(1)
  return mockState.appiumInstances[0]
}

function currentRunner(): RunnerInstance {
  expect(mockState.runnerInstances).toHaveLength(1)
  return mockState.runnerInstances[0]
}

// What a run's producer holds; it asks only when the run's device is here.
function providerFor(runner: RunnerInstance, runId: string): AppiumProvider {
  const calls = runner.execute.mock.calls as Array<[ExecuteOptions]>
  const opts = calls.find(([candidate]) => candidate.runId === runId)?.[0]
  if (opts?.appium === undefined) throw new Error(`run ${runId} was handed no Appium provider`)
  return opts.appium
}

describe('dashboard Appium ownership', () => {
  it('keeps shared Appium alive until both overlapping Android and iOS runs complete', async () => {
    const port = await startDashboard()
    const android = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Android',
      platform: 'android',
      parallel: true,
    })
    const ios = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'iOS',
      platform: 'ios',
      parallel: true,
    })

    const appium = currentAppium()
    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(2))
    expect(appium.acquireLease).not.toHaveBeenCalled()

    const androidUrl = await providerFor(runner, android.runId).acquire('android')
    const iosUrl = await providerFor(runner, ios.runId).acquire('ios')
    expect([androidUrl, iosUrl]).toEqual(['http://localhost:4723', 'http://localhost:4723'])
    expect(appium.acquireLease).toHaveBeenCalledWith({ runId: android.runId, platform: 'android' })
    expect(appium.acquireLease).toHaveBeenCalledWith({ runId: ios.runId, platform: 'ios' })

    // The provider travels as an `execute` argument; `ExecuteOptions` has no `env` field.
    const executeCalls = runner.execute.mock.calls as Array<[Record<string, unknown>]>
    for (const [opts] of executeCalls) expect(opts).not.toHaveProperty('env')

    runner.closeRun(android.runId, 'completed')
    expect(appium.releaseLease).toHaveBeenCalledWith(android.runId, 'completed')
    expect(appium.leases.size).toBe(1)
    expect(appium.leases.has(ios.runId)).toBe(true)
    expect(appium.stopCalls).toBe(0)

    runner.closeRun(ios.runId, 'completed')
    expect(appium.releaseLease).toHaveBeenCalledWith(ios.runId, 'completed')
    expect(appium.leases.size).toBe(0)
    expect(appium.stopCalls).toBe(1)
  })

  it('releases only the cancelled mobile run lease through the process-close path', async () => {
    const port = await startDashboard()
    const android = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Android',
      platform: 'android',
      parallel: true,
    })

    const appium = currentAppium()
    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    await providerFor(runner, android.runId).acquire('android')

    const cancel = await postJson<CancelResponse>(port, `/api/runs/${android.runId}/cancel`, {})
    expect(cancel.outcome).toBe('stop-requested')
    expect(runner.kill).toHaveBeenCalledWith(android.runId)

    runner.closeRun(android.runId, 'cancelled')
    expect(appium.releaseLease).toHaveBeenCalledWith(android.runId, 'cancelled')
    expect(appium.releases).toEqual([{ runId: android.runId, reason: 'cancelled' }])
    expect(appium.leases.size).toBe(0)
    expect(appium.stopCalls).toBe(1)
    const artifact = currentDb!.getRunArtifact(android.runId)
    expect(artifact?.finalizedAt).toBeTruthy()
    expect(currentDb!.getRun(android.runId)?.status).toBe('cancelled')
    expect(artifact?.payload.runtime).toMatchObject({ status: 'cancelled' })
  })

  it('fails a run the time limit ended before it finished, even when all persisted steps passed', async () => {
    const port = await startDashboard()
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Passed steps then hang',
      platform: 'web',
    })

    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    // A run whose every persisted step passed still fails when the run itself timed out.
    currentDb!.insertRunStep({
      runId: run.runId,
      testIndex: 0,
      stepIndex: 0,
      stepText: 'Step already passed',
      cacheStatus: 'miss',
      verifierVerdict: { pass: true, reasoning: 'ok' },
      selfHealOccurred: false,
      briefDigest: 'step already passed',
      status: 'passed',
      durationMs: 25,
    })

    runner.closeRun(run.runId, 'timeout', [], timeLimitReason(90_000))

    const stored = currentDb!.getRun(run.runId)
    expect(stored?.status).toBe('failed')
    expect(stored?.failureSummary).toBe("The dashboard's time limit for this run passed before it finished.")
    const artifact = currentDb!.getRunArtifact(run.runId)
    expect(artifact?.finalizedAt).toBeTruthy()
    expect(artifact?.payload.runtime).toMatchObject({
      processStatus: 'timeout',
      finalStatus: 'failed',
    })
  })

  it("keeps a run the time limit cancelled as cancelled and writes the limit's reason on its row", async () => {
    const port = await startDashboard()
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Cancelled by the limit',
      platform: 'web',
    })

    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    currentDb!.updateRun(run.runId, { status: 'cancelled', endedAt: new Date().toISOString() })

    runner.closeRun(run.runId, 'timeout', [], timeLimitReason(90_000))

    const stored = currentDb!.getRun(run.runId)
    expect(stored?.status).toBe('cancelled')
    expect(stored?.failureSummary).toBe("The dashboard's time limit for this run (90 s) passed, so the run was cancelled.")
  })

  it('writes no time limit reason on a run a person cancelled', async () => {
    const port = await startDashboard()
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Cancelled by a person',
      platform: 'web',
    })

    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    currentDb!.updateRun(run.runId, { status: 'cancelled', endedAt: new Date().toISOString() })

    runner.closeRun(run.runId, 'cancelled')

    const stored = currentDb!.getRun(run.runId)
    expect(stored?.status).toBe('cancelled')
    expect(stored?.failureSummary).toBeNull()
  })

  it('leaves the row of a run that finished within its limit as its verdict wrote it', async () => {
    const port = await startDashboard()
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Finished in time',
      platform: 'web',
    })

    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    currentDb!.updateRun(run.runId, { status: 'passed', duration: 1_234, endedAt: new Date().toISOString() })

    runner.closeRun(run.runId, 'completed')

    const stored = currentDb!.getRun(run.runId)
    expect(stored).toMatchObject({ status: 'passed', duration: 1_234, failureSummary: null })
  })

  it('fails an incomplete exit even when the child process reports completed', async () => {
    const port = await startDashboard()
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Exit zero no completion',
      platform: 'web',
    })

    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))

    runner.closeRun(run.runId, 'completed')

    const stored = currentDb!.getRun(run.runId)
    expect(stored?.status).toBe('failed')
    expect(stored?.failureSummary).toBe('Process exited before test completed')
    const artifact = currentDb!.getRunArtifact(run.runId)
    expect(artifact?.payload.runtime).toMatchObject({
      processStatus: 'completed',
      finalStatus: 'failed',
    })
  })

  it('does not summarise a refused run as a process that exited', async () => {
    const port = await startDashboard()
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Refused before start',
      platform: 'web',
    })

    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))

    runner.refuseRun(run.runId, { reason: 'Unrecognised run request field: scope' })

    const stored = currentDb!.getRun(run.runId)
    expect(stored?.status).toBe('failed')
    expect(
      stored?.failureSummary,
      'a run that never started is still summarised as a process that exited',
    ).not.toBe('Process exited before test completed')
    expect(stored?.failureSummary).toContain('Refused before the run started')
    expect(stored?.failureSummary).toContain('Unrecognised run request field')
  })

  it('describes a refusal by its own message, and invents no way forward', async () => {
    const port = await startDashboard()
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Refused request field',
      platform: 'web',
    })

    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))

    // A run that never started, and the record has to say so.
    runner.refuseRun(run.runId, {
      reason: 'The dashboard run door does not honour --headed.',
    })

    const stored = currentDb!.getRun(run.runId)
    expect(stored?.status).toBe('failed')
    expect(stored?.failureSummary).toContain('Refused before the run started')
    expect(stored?.failureSummary).toContain('does not honour --headed')
    expect(stored?.errorLog).toContain('does not honour --headed')
  })

  it('persists the failure’s own diagnostic lines as a failed run close', async () => {
    const port = await startDashboard()
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Framework error',
      platform: 'web',
    })

    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))

    // The diagnostic lines ride the settle now — the failure's OWN message rather than a tail of a
    // child's stderr, which is the same fact the run door hands the backend.
    runner.closeRun(run.runId, 'failed', [
      'debug line',
      'Framework error: provider rejected request',
    ])

    const stored = currentDb!.getRun(run.runId)
    expect(stored?.status).toBe('failed')
    expect(stored?.failureSummary).toBe('Framework error: provider rejected request')
    expect(stored?.errorLog).toContain('provider rejected request')
  })

  it('releases a cancelled mobile lease once and starts the next queued mobile job', async () => {
    const port = await startDashboard()
    const first = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Android 1',
      platform: 'android',
      parallel: true,
    })
    const second = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Android 2',
      platform: 'android',
      parallel: true,
    })

    const appium = currentAppium()
    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    await providerFor(runner, first.runId).acquire('android')
    expect(appium.acquireLease).toHaveBeenCalledWith({ runId: first.runId, platform: 'android' })
    expect(currentDb!.getRun(second.runId)?.status).toBe('pending')

    const cancel = await postJson<CancelResponse>(port, `/api/runs/${first.runId}/cancel`, {})
    expect(cancel.outcome).toBe('stop-requested')
    runner.closeRun(first.runId, 'cancelled')

    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(2))
    expect(appium.releases).toEqual([{ runId: first.runId, reason: 'cancelled' }])
    expect(appium.acquireLease).not.toHaveBeenCalledWith({
      runId: second.runId,
      platform: 'android',
    })
    await providerFor(runner, second.runId).acquire('android')
    expect(appium.acquireLease).toHaveBeenCalledWith({ runId: second.runId, platform: 'android' })
    expect(currentDb!.getRun(second.runId)?.status).toBe('running')
  })

  it('shares Appium ownership between queued and live mobile sessions', async () => {
    vi.stubEnv('AGENT_QA_APPIUM_URL', '')
    const port = await startDashboard({ configContent: MOBILE_CONFIG, llm: true })
    const queued = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Queued Android',
      platform: 'android',
      parallel: true,
    })

    const appium = currentAppium()
    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    await providerFor(runner, queued.runId).acquire('android')

    const live = await postJson<{ sessionId: string }>(port, '/api/live-editor/sessions', {
      platform: 'android',
      targetName: 'release-android-wikipedia',
      useDeviceName: 'release-android-emu',
    })

    expect(appium.acquireLease).toHaveBeenCalledWith({ runId: queued.runId, platform: 'android' })
    expect(appium.acquireLease).toHaveBeenCalledWith({ runId: live.sessionId, platform: 'android' })
    expect(appium.leases.size).toBe(2)

    await deleteJson<{ ok: boolean }>(port, `/api/live-editor/sessions/${live.sessionId}`)

    expect(appium.releaseLease).toHaveBeenCalledWith(live.sessionId, 'session-cleanup')
    expect(appium.leases.has(queued.runId)).toBe(true)
    expect(appium.stopCalls).toBe(0)

    runner.closeRun(queued.runId, 'completed')
    expect(appium.releaseLease).toHaveBeenCalledWith(queued.runId, 'completed')
    expect(appium.stopCalls).toBe(1)
  })

  it('kills test processes before releasing leases and shutting Appium down on server close', async () => {
    const port = await startDashboard()
    const android = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Android',
      platform: 'android',
      parallel: true,
    })

    const appium = currentAppium()
    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    await providerFor(runner, android.runId).acquire('android')

    started!.close()
    started = undefined

    expect(runner.killAll).toHaveBeenCalledOnce()
    expect(appium.releaseLease).toHaveBeenCalledWith(android.runId, 'server-close')
    expect(appium.shutdown).toHaveBeenCalledOnce()

    const killAllIndex = mockState.events.indexOf('killAll')
    const releaseIndex = mockState.events.indexOf(`release:${android.runId}:server-close`)
    const shutdownIndex = mockState.events.indexOf('shutdown')
    expect(killAllIndex).toBeGreaterThanOrEqual(0)
    expect(releaseIndex).toBeGreaterThan(killAllIndex)
    expect(shutdownIndex).toBeGreaterThan(releaseIndex)
  })

  it('leases and starts nothing for a mobile run whose device is remote', async () => {
    const port = await startDashboard()
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Android on a farm',
      platform: 'android',
    })

    const appium = currentAppium()
    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    // The producer asks no provider for a remote device, so the run goes from start to settle.
    runner.closeRun(run.runId, 'failed', ['Framework error: the farm refused the session'])

    expect(appium.acquireLease).not.toHaveBeenCalled()
    expect(appium.releases).toEqual([])
    expect(appium.stopCalls).toBe(0)
    expect(currentDb!.getRun(run.runId)?.status).toBe('failed')
  })

  it('leases nothing for a web run', async () => {
    const port = await startDashboard()
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Web',
      platform: 'web',
    })

    const appium = currentAppium()
    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    runner.closeRun(run.runId, 'completed')

    expect(appium.acquireLease).not.toHaveBeenCalled()
    expect(appium.releases).toEqual([])
  })

  it('leases once for a run whose device is here and releases it when the run settles', async () => {
    const port = await startDashboard()
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Android here',
      platform: 'android',
    })

    const appium = currentAppium()
    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    expect(appium.acquireLease).not.toHaveBeenCalled()

    expect(await providerFor(runner, run.runId).acquire('android')).toBe('http://localhost:4723')
    expect(appium.acquireLease).toHaveBeenCalledOnce()
    expect(appium.acquireLease).toHaveBeenCalledWith({ runId: run.runId, platform: 'android' })
    expect(appium.leases.size).toBe(1)

    runner.closeRun(run.runId, 'completed')
    expect(appium.releases).toEqual([{ runId: run.runId, reason: 'completed' }])
    expect(appium.leases.size).toBe(0)
    expect(appium.stopCalls).toBe(1)
  })

  it('fails only the run whose lease failed, with its reason, and frees its slot', async () => {
    const port = await startDashboard()
    const failing = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Android 1',
      platform: 'android',
    })
    const next = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Android 2',
      platform: 'android',
    })

    const appium = currentAppium()
    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    appium.acquireLease.mockRejectedValueOnce(new Error('port 4723 is in use'))

    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(providerFor(runner, failing.runId).acquire('android')).rejects.toThrow(
        'port 4723 is in use',
      )
    } finally {
      quiet.mockRestore()
    }
    expect(appium.leases.size).toBe(0)
    // The queue never fails the run itself; the member's error settles it.
    expect(currentDb!.getRun(failing.runId)?.status).toBe('running')
    runner.closeRun(failing.runId, 'failed', [
      'Framework error: Could not start Appium: port 4723 is in use',
    ])

    const stored = currentDb!.getRun(failing.runId)
    expect(stored?.status).toBe('failed')
    expect(stored?.failureSummary).toBe(
      'Framework error: Could not start Appium: port 4723 is in use',
    )
    expect(appium.releases).toEqual([])

    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(2))
    expect(await providerFor(runner, next.runId).acquire('android')).toBe('http://localhost:4723')
    expect(appium.leases.has(next.runId)).toBe(true)
    expect(currentDb!.getRun(next.runId)?.status).toBe('running')
  })
})

describe('an Appium start failure for a queued run', () => {
  const PAIR = /^::stop-commands::([0-9a-f]{32})\n[\s\S]*\n::\1::\n$/u
  const spies: Array<{ mockRestore: () => void }> = []

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore()
    vi.unstubAllEnvs()
  })

  async function enqueueFailingMobileRun(message: string): Promise<string> {
    const port = await startDashboard()
    currentAppium().acquireLease.mockRejectedValueOnce(new Error(message))
    const run = await postJson<QueueResponse>(port, '/api/queue/enqueue', {
      name: 'Android',
      platform: 'android',
      parallel: true,
    })
    const runner = currentRunner()
    await waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1))
    await expect(providerFor(runner, run.runId).acquire('android')).rejects.toThrow(message)
    return run.runId
  }

  it('prints the failure inside one pair on stdout under GitHub Actions', async () => {
    vi.stubEnv('GITHUB_ACTIONS', 'true')
    const writes: string[] = []
    const errors: unknown[][] = []
    spies.push(
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        writes.push(String(chunk))
        return true
      }),
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errors.push(args)
      }),
    )

    const runId = await enqueueFailingMobileRun('::set-output name=x::y')

    const blocks = writes.filter((chunk) => chunk.includes('Failed to start Appium'))
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatch(PAIR)
    expect(blocks[0]).toContain(`Failed to start Appium for run ${runId}: ::set-output name=x::y`)
    expect(errors.filter((args) => String(args[0]).includes('Failed to start Appium'))).toEqual([])
  })

  it('prints one console.error line under the appium tag off GitHub Actions', async () => {
    const errors: unknown[][] = []
    spies.push(
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errors.push(args)
      }),
    )

    const runId = await enqueueFailingMobileRun('boom')

    const failed = errors.filter((args) => String(args[0]).includes('Failed to start Appium'))
    expect(failed).toHaveLength(1)
    expect(failed[0]).toHaveLength(1)
    const line = String(failed[0]?.[0])
    expect(line).toMatch(/^\d\d:\d\d:\d\d  appium     /u)
    expect(line.slice('HH:MM:SS  appium     '.length)).toBe(
      `Failed to start Appium for run ${runId}: boom`,
    )
  })
})

describe("the server's Appium manager", () => {
  it.each([
    ['debug', 'debug'],
    [undefined, 'normal'],
    ['warn', 'normal'],
    ['verbose', 'normal'],
  ] as const)('is built with the log level %s at %s', async (logLevel, built) => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await startDashboard({ logLevel })

    expect(currentAppium().options).toEqual({ logLevel: built })
  })

  it('binds the declared-secret mask once, so a line the fake Appium forwards at debug prints masked', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const value = 'made-up-device-pw-63ea'
    const declaredSecretMask = (text: string): string => text.replaceAll(value, '[secret:DEVICE_PW]')
    await startDashboard({ logLevel: 'debug', declaredSecretMask })
    const appium = currentAppium()

    expect(appium.bindMask).toHaveBeenCalledTimes(1)
    expect(appium.bindMask).toHaveBeenCalledWith(declaredSecretMask)
    await appium.real.ensureRunning()
    appium.forward(`[HTTP] --> POST /session {"appium:password":"${value}"}\n`, 'stdout')

    const forwarded = logSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('POST /session'))
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]).toMatch(/^\d\d:\d\d:\d\d  appium     /u)
    expect(forwarded[0]).toContain('{"appium:password":"[secret:DEVICE_PW]"}')
    expect(forwarded[0]?.includes(value)).toBe(false)
  })
})
