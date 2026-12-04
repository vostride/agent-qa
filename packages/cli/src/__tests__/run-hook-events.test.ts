import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Command } from 'commander'
import { generateSuiteId, generateTestId } from '@vostride/agent-qa-ids'

const {
  mockGlob,
  mockParseAllTests,
  mockParseHooksFile,
  mockHookExecute,
  mockRunMemberTest,
  mockResolveConfig,
  mockResolveTarget,
  mockCreateModel,
  mockLLMPlanner,
  mockLLMVerifier,
  mockMultiReporterInstance,
  mockCreateAnalyticsRunSubscriber,
  mockWebAdapterCleanup,
  mockFsHandoffStore,
  mockNextBuildOrdinal,
  mockFsActionCache,
  mockFsStorageStateStore,
  mockResolveBranch,
  mockWebAdapterExecute,
  webAdapterExtras,
  realRunner,
} = vi.hoisted(() => {
  const multiReporter = {
    onRunStart: vi.fn().mockResolvedValue(undefined),
    onRunEnd: vi.fn().mockResolvedValue(undefined),
    onTestStart: vi.fn().mockResolvedValue(undefined),
    onTestEnd: vi.fn().mockResolvedValue(undefined),
    onHookStart: vi.fn().mockResolvedValue(undefined),
    onHookEnd: vi.fn().mockResolvedValue(undefined),
    onStepStart: vi.fn().mockResolvedValue(undefined),
    onStepEnd: vi.fn().mockResolvedValue(undefined),
  }
  const analyticsRunSubscriber = {
    handler: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
  }

  return {
    mockCreateAnalyticsRunSubscriber: vi.fn(function () { return analyticsRunSubscriber }),
    mockGlob: vi.fn(),
    mockParseAllTests: vi.fn(),
    mockParseHooksFile: vi.fn(),
    mockHookExecute: vi.fn(),
    mockRunMemberTest: vi.fn(),
    mockResolveConfig: vi.fn(),
    mockResolveTarget: vi.fn(),
    mockCreateModel: vi.fn(() => ({})),
    mockLLMPlanner: vi.fn(function () { return {} }),
    mockLLMVerifier: vi.fn(function () { return {} }),
    mockMultiReporterInstance: multiReporter,
    mockWebAdapterCleanup: vi.fn(),
    mockFsHandoffStore: vi.fn(function () { return { save: vi.fn() } }),
    mockNextBuildOrdinal: vi.fn(async () => 1),
    mockFsActionCache: vi.fn(function () { return { get: vi.fn(), set: vi.fn(), invalidate: vi.fn() } }),
    mockFsStorageStateStore: vi.fn(function () { return { save: vi.fn(), load: vi.fn() } }),
    mockResolveBranch: vi.fn(() => ({ currentBranch: 'main', defaultBranch: 'main' })),
    mockWebAdapterExecute: vi.fn(),
    webAdapterExtras: { value: {} as Record<string, unknown> },
    realRunner: {} as { runMemberTest?: (...args: any[]) => Promise<unknown> },
  }
})

vi.mock('glob', () => ({ glob: mockGlob }))

vi.mock('@vostride/agent-qa-model', async () => {
  const actual = await vi.importActual<typeof import('@vostride/agent-qa-model')>('@vostride/agent-qa-model')
  return {
    ...actual,
    createModel: mockCreateModel,
  }
})

// `run.ts` imports `LLMPlanner` and `LLMVerifier` from the runner, so they are intercepted there.
vi.mock('@vostride/agent-qa-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vostride/agent-qa-runner')>()
  realRunner.runMemberTest = actual.runMemberTest as (...args: any[]) => Promise<unknown>
  // runHooks stays the REAL runner export: the cells measure what it publishes on the run's bus.
  return { ...actual, LLMPlanner: mockLLMPlanner, LLMVerifier: mockLLMVerifier, runMemberTest: mockRunMemberTest }
})

// The run's event log is the real FsEventLog, so the cells read the run's own events.jsonl. Only
// the sealed container is faked, at the DockerHookExecutor seam.
vi.mock('@vostride/agent-qa-runner-local', async (importOriginal) => ({
  FsEventLog: (await importOriginal<typeof import('@vostride/agent-qa-runner-local')>()).FsEventLog,
  FsActionCache: mockFsActionCache,
  FsStorageStateStore: mockFsStorageStateStore,
  resolveBranch: mockResolveBranch,
  FsHandoffStore: mockFsHandoffStore,
  // `buildRunPorts` and `buildScreenshotCompressor` construct these; no cell exercises them.
  FsRunArtifactStore: class { stage(): void {} finalize(): void {} },
  // `buildRunPorts` also constructs the run-scoped evidence artifact store.
  FsEvidenceArtifactStore: class {
    persistDecisionScreenshot(): { id: string; sha: string } { return { id: 'decision-screenshot:mock', sha: 'mock' } }
    getBlob(): Uint8Array | undefined { return undefined }
  },
  SharpScreenshotCompressor: class {
    async compress(buffer: Buffer): Promise<{ buffer: Buffer; imageWidth: number; imageHeight: number }> {
      return { buffer, imageWidth: 0, imageHeight: 0 }
    }
    async dimensions(): Promise<{ width: number; height: number }> {
      return { width: 0, height: 0 }
    }
  },
  nextBuildOrdinal: mockNextBuildOrdinal,
  DockerHookExecutor: class { async execute(hook: unknown, ctx: unknown) { return mockHookExecute(hook, ctx) } },
  // The run composition's `runDirFor` roots the run's own directory via the shared run-dir slug —
  // expose both so the mock stays complete.
  RUNS_SUBDIR: 'runs',
  slugBranch: (name: string) => String(name),
}))

// Only the run-completion subscriber factory is replaced, so the real opt-out decision still runs.
vi.mock('@vostride/agent-qa-analytics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vostride/agent-qa-analytics')>()
  return { ...actual, createAnalyticsRunSubscriber: mockCreateAnalyticsRunSubscriber }
})

vi.mock('@vostride/agent-qa-core', async (importOriginal) => ({
  workspaceRelativeIdentityPath:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).workspaceRelativeIdentityPath,
  getAgentQaVersion:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).getAgentQaVersion,
  selectWebPlace:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).selectWebPlace,
  selectSuitePlace:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).selectSuitePlace,
  selectDevicePlace:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).selectDevicePlace,
  runnerForPlaces:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).runnerForPlaces,
  anyRemoteDevice:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).anyRemoteDevice,
  webdriverLogLevel:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).webdriverLogLevel,
  projectRemotesInConfigText:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).projectRemotesInConfigText,
  // From the real module: the run start refuses a remote's secret misused or undeclared.
  splitConnectionSecrets:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).splitConnectionSecrets,
  missingRemoteSecrets:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).missingRemoteSecrets,
  isUrlRemoteEntry:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).isUrlRemoteEntry,
  missingRemoteSecretSentence:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).missingRemoteSecretSentence,
  missingDeviceSecrets:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).missingDeviceSecrets,
  missingDeviceSecretSentence:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).missingDeviceSecretSentence,
  connectionSecretMisuse:
    (await importOriginal<typeof import('@vostride/agent-qa-core')>()).connectionSecretMisuse,
  // The two run-attribute KEYS, from the real module: `run.ts` reads the resolved attributes to
  // tell the subscriber this run's trigger and runner, and a stubbed key would silently look up
  // nothing — the subscriber would then normalise a missing value to `unknown` and this file would
  // be measuring that rather than the wiring.
  ATTR_TRIGGER: (await importOriginal<typeof import('@vostride/agent-qa-core')>()).ATTR_TRIGGER,
  ATTR_RUNNER: (await importOriginal<typeof import('@vostride/agent-qa-core')>()).ATTR_RUNNER,
  DEFAULT_AGENT_QA_ARTIFACTS_DIR: '.agent-qa/artifacts',
  // `commands/scaffold-content.ts` reads this, and the composition root imports it here.
  DEFAULT_AGENT_QA_AUTH_STATES_DIR: '.agent-qa/auth-states',
  DEFAULT_AGENT_QA_CACHE_DIR: '.agent-qa/cache',
  DEFAULT_AGENT_QA_RUNS_DB_PATH: '.agent-qa/runs.db',
  DEFAULT_AGENT_QA_SCREENSHOTS_DIR: '.agent-qa/artifacts/screenshots',
  DEFAULT_AGENT_QA_VIDEOS_DIR: '.agent-qa/artifacts/videos',
  AUTH_STATE_SCHEMA_VERSION: 2,
  // The suite path reads real suite and test files.
  parseSuiteFile: (await importOriginal<typeof import('@vostride/agent-qa-core')>()).parseSuiteFile,
  parseTestFile: (await importOriginal<typeof import('@vostride/agent-qa-core')>()).parseTestFile,
  patchTestForSuite: (await importOriginal<typeof import('@vostride/agent-qa-core')>()).patchTestForSuite,
  parseAllTests: mockParseAllTests,
  parseAllTestBindings: vi.fn(async (filePaths: string[]) => {
    const result = await mockParseAllTests(filePaths)
    return {
      bindings: (result.tests ?? []).map((test: unknown) => ({
        test,
        filePath: filePaths[0] ?? '',
        fileContent: '',
      })),
      errors: result.errors ?? [],
    }
  }),
  formatParseError: vi.fn((err: any) => `${err.file}:${err.line}:${err.column}: ${err.message}`),
  parseHooksFile: mockParseHooksFile,
  normalizeAuthStateUse: vi.fn((use: { authState?: unknown } | undefined) => {
    const authState = use?.authState
    if (typeof authState === 'string' && authState.trim().length > 0) {
      return { name: authState, load: true, capture: false }
    }
    if (authState && typeof authState === 'object' && !Array.isArray(authState)) {
      const record = authState as Record<string, unknown>
      if (typeof record.name === 'string' && record.name.trim().length > 0) {
        return {
          name: record.name,
          load: typeof record.load === 'boolean' ? record.load : true,
          capture: typeof record.capture === 'boolean' ? record.capture : false,
        }
      }
    }
    return undefined
  }),
  resolveAuthStateForRun: vi.fn(),
  resolveAuthStatePaths: vi.fn(),
  writeAuthStateFiles: vi.fn(),
  resolveLLMAuth: vi.fn(async () => ({
    kind: 'api-key',
    credentialKey: 'default',
    provider: 'anthropic-subscription',
    apiKey: 'test-key',
  })),
  LLMPlanner: mockLLMPlanner,
  LLMVerifier: mockLLMVerifier,
  parseEnvFile: vi.fn(() => ({})),
  SecretStore: class MockSecretStore {
    private secrets: Record<string, string>

    constructor(secrets: Record<string, string> = {}) {
      this.secrets = secrets
    }

    static fromEnvContent(content: string) {
      const secrets: Record<string, string> = {}
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        const eq = line.indexOf('=')
        if (eq === -1) continue
        const key = line.slice(0, eq).trim()
        let value = line.slice(eq + 1).trim()
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1)
        }
        secrets[key] = value
      }
      return new this(secrets)
    }

    get(name: string) {
      return this.secrets[name]
    }

    require(name: string) {
      const value = this.get(name)
      if (value === undefined) throw new Error(`Secret not found: ${name}`)
      return value
    }

    count() {
      return Object.keys(this.secrets).length
    }

    forEachSecret(callback: (name: string, value: string) => void) {
      for (const [name, value] of Object.entries(this.secrets)) callback(name, value)
    }
  },
  SecretRedactor: class MockSecretRedactor {
    redactString(value: string) { return value }
    redactValue(value: unknown) { return value }
  },
  LogManager: vi.fn(function () {
    return {
      // A faithful pass-through; the real one binds a per-member run id here.
      runInMemberScope: vi.fn(async (fn: () => unknown) => await fn()),
      setRunId: vi.fn(),
      setCurrentStep: vi.fn(),
      clearCurrentStep: vi.fn(),
      createScopedLogger: vi.fn(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })),
    }
  }),
  ConsoleReporter: vi.fn(function () { return {} }),
  JUnitReporter: vi.fn(function () { return {} }),
  MultiReporter: vi.fn(function () { return mockMultiReporterInstance }),
  resolveKnowledgeRoot: vi.fn((knowledge: { dir?: string } | undefined, configDir: string) =>
    path.resolve(configDir, knowledge?.dir ?? 'agent-qa-knowledge')),
  // A fresh id per call: a colliding run id is refused, and run directories outlive the process.
  generateRunId: vi.fn(((): (() => string) => {
    let ordinal = 0
    return () => {
      ordinal += 1
      return `r_able-baker-charlie-delta-echo-${process.pid.toString(36)}-${ordinal.toString(36)}`
    }
  })()),
  isCanonicalRunId: (value: string): boolean => /^r_/.test(value),
  resolveWorkspacePaths: vi.fn(({ config, configPath }: any) => {
    const configDir = String(configPath).includes('/')
      ? String(configPath).split('/').slice(0, -1).join('/')
      : process.cwd()
    for (const key of ['testMatch', 'suiteMatch', 'hooksFile', 'envFile', 'secretsFile']) {
      if (config.workspace?.[key] === undefined) {
        throw new Error(`Missing required workspace config key: workspace.${key}`)
      }
    }
    const resolveConfigured = (value: string) => value.startsWith('/') ? value : `${configDir}/${value}`
    return {
      configPath,
      configDir,
      testMatch: config.workspace.testMatch,
      suiteMatch: config.workspace.suiteMatch,
      testPathIgnore: config.workspace.testPathIgnore ?? [],
      hooksFile: {
        configuredPath: config.workspace.hooksFile,
        absolutePath: resolveConfigured(config.workspace.hooksFile),
        workspaceRelativePath: config.workspace.hooksFile,
      },
      envFile: {
        configuredPath: config.workspace.envFile,
        absolutePath: resolveConfigured(config.workspace.envFile),
        workspaceRelativePath: config.workspace.envFile,
      },
      secretsFile: {
        configuredPath: config.workspace.secretsFile,
        absolutePath: resolveConfigured(config.workspace.secretsFile),
        workspaceRelativePath: config.workspace.secretsFile,
      },
    }
  }),
  discoverWorkspaceFiles: vi.fn(async ({ workspace, kind }: any) => {
    const patterns = kind === 'suite' ? workspace.suiteMatch : workspace.testMatch
    const files: string[] = []
    for (const pattern of patterns) {
      files.push(...await mockGlob(pattern, { ignore: workspace.testPathIgnore ?? [] }))
    }
    return files.map((file) => ({
      kind,
      absolutePath: file,
      workspaceRelativePath: file,
    }))
  }),
  resolveWorkspaceFileTarget: vi.fn(async ({ kind, filePath }: any) => ({
    kind,
    absolutePath: filePath,
    workspaceRelativePath: filePath,
  })),
  isWorkspacePathMatch: vi.fn(({ workspace, kind, workspaceRelativePath }: any) => {
    const patterns = kind === 'suite' ? workspace.suiteMatch : workspace.testMatch
    return patterns.some((pattern: string) => {
      let source = ''
      for (let i = 0; i < pattern.length; i++) {
        const char = pattern[i]
        if (char === '*' && pattern[i + 1] === '*') {
          if (pattern[i + 2] === '/') {
            source += '(?:.*/)?'
            i += 2
          } else {
            source += '.*'
            i += 1
          }
        } else if (char === '*') {
          source += '[^/]*'
        } else {
          source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
        }
      }
      return new RegExp(`^${source}$`).test(workspaceRelativePath)
    })
  }),
  parseRunAttrFlags: vi.fn(() => ({ attributes: {}, duplicateKeys: [] })),
  buildInternalRunAttributes: vi.fn(({ trigger, runner }: { trigger: string; runner: string }) => ({
    'agent-qa.trigger': trigger,
    'agent-qa.runner': runner,
  })),
  mergeRunAttributes: vi.fn((internal: Record<string, string>, user: Record<string, string>) => ({
    ...internal,
    ...user,
  })),
  formatRunAttributesBlock: vi.fn((attributes: Record<string, string>) =>
    Object.entries(attributes).length > 0
      ? ['Run attributes:', ...Object.entries(attributes).map(([key, value]) => `  ${key}=${value}`)].join('\n')
      : '',
  ),
  isPathInsideDir: vi.fn((candidatePath: string) => !candidatePath.includes('..')),
}))

// Every run opens its record; these cells read hooks, not `runs.db` rows.
vi.mock('@vostride/agent-qa-dashboard', () => ({
  resolveDashboardDbPath: ({ configDir }: { configDir: string }) => `${configDir}/.agent-qa/runs.db`,
  DashboardDatabase: vi.fn(function () {
    return { close: vi.fn(), getRun: vi.fn(), readRunOwner: vi.fn(), isOwnStamp: vi.fn(), finalizeOwnRun: vi.fn() }
  }),
  createDashboardRunIngest: vi.fn(function (deps: { runId: string; onRunCreated?: (runId: string) => void }) {
    deps.onRunCreated?.(deps.runId)
    return { handler: vi.fn(), stageSnapshots: vi.fn(), finalize: vi.fn(async () => {}) }
  }),
}))

vi.mock('@vostride/agent-qa-web', () => ({
  WebPlatformAdapter: vi.fn(function () {
    return {
      platform: 'web',
      recording: { start: async () => ({}), stop: async () => undefined },
      setup: vi.fn(),
      cleanup: mockWebAdapterCleanup,
      navigate: vi.fn(),
      execute: mockWebAdapterExecute,
      ...webAdapterExtras.value,
    }
  }),
}))

vi.mock('../config.js', () => ({
  resolveConfig: mockResolveConfig,
  loadConfigPlugins: vi.fn(async () => {}),
  mergeWithTestConfig: vi.fn((...args: any[]) => args[0]),
  mergeUseBlocks: vi.fn((...args: any[]) => args[0] ?? {}),
  formatConfigDebug: vi.fn(() => ''),
  loadEnvOverrides: vi.fn(() => ({})),
}))

vi.mock('../targets.js', () => ({
  resolveTarget: mockResolveTarget,
}))

import { createRunCommand } from '../commands/run.js'

const SETUP_HOOK_ID = 'h_amber-birch-coral-delta-ember-falcon-garden-harbor-island-jungle'
const TEARDOWN_HOOK_ID = 'h_kettle-lemon-maple-nectar-orchid-pepper-quartz-river-saddle-timber'
const TEST_ID = 't_amber-birch-coral-delta-ember-falcon-garden-harbor-island-jungle'
const SECRET = 'SECRET-hook-value'

function defaultConfig() {
  return {
    workspace: {
      testMatch: ['tests/**/*.yaml'],
      suiteMatch: ['suites/**/*.suite.yaml'],
      testPathIgnore: [] as string[],
      hooksFile: 'hooks.yaml',
      envFile: '.env',
      secretsFile: '.secrets.local',
    },
    services: {
      cache: { dir: '.agent-qa/cache' },
      logging: { level: 'warn' },
    },
    registry: {
      llms: [{
        name: 'default',
        provider: 'anthropic-compatible',
        model: 'claude-sonnet-4-20250514',
        baseURL: 'https://anthropic-proxy.example/messages',
      }],
      targets: { 'test-app': { platform: 'web', url: 'https://example.com', product: 'test-app' } },
    },
    use: {
      llm: 'default',
      timeout: { step: 30000, test: 300000, navigation: 10000 },
      healing: { maxAttempts: 0 },
      planner: { maxActions: 50, maxPlanningTurns: 50, previousStepCount: 3 },
      logCapture: { console: true, network: true },
    },
  }
}

function hookedTest() {
  return {
    'test-id': TEST_ID,
    name: 'Hooked run test',
    target: 'test-app',
    steps: ['{{appium: mobile: scroll, direction: {{env:HN_FIRST_STORY_TITLE}}}}'],
    setup: [SETUP_HOOK_ID],
    teardown: [TEARDOWN_HOOK_ID],
  }
}

function hookOk(stdout: string, variables: Record<string, string> = {}) {
  return { success: true, variables, output: stdout, stdout, stderr: '', duration: 5 }
}

type Envelope = { seq: number; type: string; payload: Record<string, unknown> }

let exitSpy: ReturnType<typeof vi.spyOn>
let logSpy: ReturnType<typeof vi.spyOn>
let errorSpy: ReturnType<typeof vi.spyOn>
let tempDir: string
let originalCwd: string

beforeEach(async () => {
  vi.clearAllMocks()
  mockResolveConfig.mockResolvedValue(defaultConfig())
  mockResolveTarget.mockReturnValue({
    name: 'test-app',
    product: 'test-app',
    platform: 'web',
    url: 'https://example.com',
    environment: 'local',
  })
  mockGlob.mockResolvedValue(['tests/hooked.yaml'])
  mockParseAllTests.mockResolvedValue({ tests: [hookedTest()], errors: [] })
  mockParseHooksFile.mockResolvedValue({
    hooks: [
      {
        id: SETUP_HOOK_ID,
        name: 'Fetch first Hacker News story',
        runtime: 'ts',
        file: '/project/hooks/fetch.ts',
        deps: [],
        timeout: 30000,
        network: true,
      },
      {
        id: TEARDOWN_HOOK_ID,
        name: 'Clean up',
        runtime: 'ts',
        file: '/project/hooks/cleanup.ts',
        deps: [],
        timeout: 30000,
        network: false,
      },
    ],
    errors: [],
  })
  mockHookExecute.mockImplementation(async (hook: { id: string }) =>
    hook.id === SETUP_HOOK_ID
      ? hookOk(`setup ran ${SECRET}`, { HN_FIRST_STORY_TITLE: 'x' })
      : hookOk('teardown ran'))
  mockRunMemberTest.mockResolvedValue({
    name: 'Hooked run test',
    filePath: 'tests/hooked.yaml',
    status: 'passed',
    steps: [],
    duration: 1,
  })
  mockWebAdapterExecute.mockResolvedValue({ success: true })
  webAdapterExtras.value = {}

  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('process.exit')
  }) as any)
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

  originalCwd = process.cwd()
  tempDir = await mkdtemp(path.join(tmpdir(), 'agent-qa-hooked-run-'))
  await writeFile(path.join(tempDir, 'hooks.yaml'), 'hooks: []\n', 'utf-8')
  await writeFile(path.join(tempDir, 'agent-rules.md'), '', 'utf-8')
  await writeFile(path.join(tempDir, '.env'), '', 'utf-8')
  await writeFile(path.join(tempDir, '.secrets.local'), `HN_API_TOKEN=${SECRET}\n`, 'utf-8')
  process.chdir(tempDir)
})

afterEach(async () => {
  process.chdir(originalCwd)
  exitSpy.mockRestore()
  logSpy.mockRestore()
  errorSpy.mockRestore()
  await rm(tempDir, { recursive: true, force: true })
})

async function runCommand(...args: string[]) {
  const program = new Command()
  program.option('--config <path>', 'config file path', 'agent-qa.config.yaml')
  program.option('--log-level <level>', 'log verbosity: silent|error|warn|info|debug')
  program.option('--verbose', 'shorthand for --log-level debug')
  program.option('--quiet', 'shorthand for --log-level silent')
  program.addCommand(createRunCommand())

  try {
    await program.parseAsync(['node', 'agent-qa', 'run', ...args])
  } catch (err) {
    if ((err as Error).message !== 'process.exit') throw err
  }
}

async function runEvents(): Promise<Envelope[]> {
  const runsDir = path.join(tempDir, '.agent-qa', 'runs')
  const runDirs = await readdir(runsDir)
  expect(runDirs).toHaveLength(1)
  const raw = await readFile(path.join(runsDir, runDirs[0]!, 'events.jsonl'), 'utf-8')
  return raw.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line) as Envelope)
}

function hookEvents(events: Envelope[], phase: string) {
  return events.filter((e) => (e.type === 'hookStarted' || e.type === 'hookFinished') && e.payload.phase === phase)
}

// A test run on its own goes through the real member runner, which drives its attempts.
function useRealMemberRunner() {
  mockRunMemberTest.mockImplementation((...args: unknown[]) => realRunner.runMemberTest!(...args))
}

describe('a test\'s own hooks are part of its run\'s record', () => {
  beforeEach(useRealMemberRunner)

  it('a test\'s setup hook is on the run\'s bus', async () => {
    await runCommand('tests/**/*.yaml')

    const events = await runEvents()
    const setup = hookEvents(events, 'setup')
    expect(setup.map((e) => e.type)).toEqual(['hookStarted', 'hookFinished'])
    for (const e of setup) {
      expect(e.payload).toMatchObject({
        hookId: SETUP_HOOK_ID,
        hookName: 'Fetch first Hacker News story',
        phase: 'setup',
        scope: 'test',
        testIndex: 0,
      })
    }
    expect(setup[1]!.payload.status).toBe('passed')
    expect(setup[1]!.payload.variables).toEqual({ HN_FIRST_STORY_TITLE: 'x' })
    const testStarted = events.find((e) => e.type === 'testStarted')
    expect(testStarted).toBeDefined()
    expect(mockRunMemberTest).toHaveBeenCalledTimes(1)
  })

  it('a test\'s teardown hook is on the run\'s bus', async () => {
    await runCommand('tests/**/*.yaml')

    const events = await runEvents()
    const teardown = hookEvents(events, 'teardown')
    expect(teardown.map((e) => e.type)).toEqual(['hookStarted', 'hookFinished'])
    for (const e of teardown) {
      expect(e.payload).toMatchObject({
        hookId: TEARDOWN_HOOK_ID,
        hookName: 'Clean up',
        phase: 'teardown',
        scope: 'test',
        testIndex: 0,
      })
    }
    expect(teardown[1]!.payload.status).toBe('passed')
    const testFinished = events.find((e) => e.type === 'testFinished')
    expect(testFinished).toBeDefined()
    expect(teardown[1]!.seq).toBeLessThan(testFinished!.seq)
  })

  it('a failing setup hook is a failed hook event', async () => {
    mockHookExecute.mockImplementation(async (hook: { id: string }) =>
      hook.id === SETUP_HOOK_ID
        ? { success: false, variables: {}, output: '', stdout: 'about to fail', stderr: 'boom', duration: 3, error: 'Hook exited with code 1: boom' }
        : hookOk('teardown ran'))

    await runCommand('tests/**/*.yaml')

    const events = await runEvents()
    const finished = hookEvents(events, 'setup').filter((e) => e.type === 'hookFinished')
    expect(finished).toHaveLength(1)
    expect(finished[0]!.payload).toMatchObject({
      hookId: SETUP_HOOK_ID,
      phase: 'setup',
      scope: 'test',
      testIndex: 0,
      status: 'failed',
      error: 'Hook exited with code 1: boom',
    })
    expect(mockWebAdapterExecute).not.toHaveBeenCalled()
    const testFinished = events.find((e) => e.type === 'testFinished')
    expect(testFinished?.payload.outcome).toBe('failed')
    expect(String(testFinished?.payload.failureSummary)).toContain('Setup hook "Fetch first Hacker News story" failed')
    expect(events.some((e) => e.type === 'stepFinalized')).toBe(false)
  })

  it('hook output is masked', async () => {
    await runCommand('tests/**/*.yaml')

    const events = await runEvents()
    const finished = hookEvents(events, 'setup').find((e) => e.type === 'hookFinished')
    expect(finished).toBeDefined()
    expect(String(finished!.payload.stdout)).toContain('setup ran')
    expect(String(finished!.payload.stdout)).not.toContain(SECRET)
    expect(JSON.stringify(events)).not.toContain(SECRET)
  })
})

describe("a test's hooks run on every attempt", () => {
  const timeline: string[] = []
  const failedHook = {
    success: false, variables: {}, output: '', stdout: '', stderr: 'boom', duration: 3,
    error: 'Hook exited with code 1: boom',
  }

  beforeEach(() => {
    useRealMemberRunner()
    timeline.length = 0
    mockHookExecute.mockImplementation(async (hook: { id: string }) => {
      timeline.push(hook.id === SETUP_HOOK_ID ? 'setup' : 'teardown')
      return hook.id === SETUP_HOOK_ID
        ? hookOk('setup ran', { HN_FIRST_STORY_TITLE: 'x' })
        : hookOk('teardown ran')
    })
    mockWebAdapterExecute.mockImplementation(async (action: { type?: string }) => {
      if (action?.type !== 'navigate') timeline.push('step')
      return { success: true }
    })
  })

  // This file's merge fake returns the project's use block, so the count is the project's.
  function retryOnce() {
    const config = defaultConfig()
    mockResolveConfig.mockResolvedValue({ ...config, use: { ...config.use, retries: 1 } })
  }

  // The test's step fails on its first run only.
  function failFirstStep() {
    let calls = 0
    mockWebAdapterExecute.mockImplementation(async (action: { type?: string }) => {
      if (action?.type === 'navigate') return { success: true }
      timeline.push('step')
      calls += 1
      return calls === 1 ? { success: false, error: 'first attempt fails' } : { success: true }
    })
  }

  function testFinished(events: Envelope[]) {
    const finished = events.filter((e) => e.type === 'testFinished')
    expect(finished).toHaveLength(1)
    return finished[0]!.payload
  }

  it('runs the setup hooks before and the teardown hooks after each attempt, under the test\'s index', async () => {
    retryOnce()
    failFirstStep()
    const leaseEnd = vi.fn(async () => {})
    webAdapterExtras.value = { remoteLease: { end: leaseEnd } }

    await runCommand('tests/**/*.yaml')

    expect(timeline).toEqual(['setup', 'step', 'teardown', 'setup', 'step', 'teardown'])
    const events = await runEvents()
    const hooks = [...hookEvents(events, 'setup'), ...hookEvents(events, 'teardown')]
    expect(hooks).toHaveLength(8)
    for (const e of hooks) expect(e.payload.testIndex).toBe(0)
    expect(testFinished(events)).toMatchObject({ testIndex: 0, retryCount: 1 })
    expect(mockRunMemberTest).toHaveBeenCalledTimes(1)
    expect(mockWebAdapterCleanup).toHaveBeenCalledTimes(1)
    expect(leaseEnd).toHaveBeenCalledTimes(1)
  })

  it('retries a test whose setup hook failed, after running its teardown hook', async () => {
    retryOnce()
    let setups = 0
    mockHookExecute.mockImplementation(async (hook: { id: string }) => {
      if (hook.id !== SETUP_HOOK_ID) {
        timeline.push('teardown')
        return hookOk('teardown ran')
      }
      timeline.push('setup')
      setups += 1
      return setups === 1 ? failedHook : hookOk('setup ran', { HN_FIRST_STORY_TITLE: 'x' })
    })

    await runCommand('tests/**/*.yaml')

    expect(timeline).toEqual(['setup', 'teardown', 'setup', 'step', 'teardown'])
    const events = await runEvents()
    expect(events.filter((e) => e.type === 'testRetryScheduled')).toHaveLength(1)
    expect(testFinished(events)).toMatchObject({ outcome: 'passed', retryCount: 1 })
  })

  it('does not retry a test whose setup hook the project does not have', async () => {
    retryOnce()
    mockParseHooksFile.mockResolvedValue({
      hooks: [{
        id: TEARDOWN_HOOK_ID, name: 'Clean up', runtime: 'ts', file: '/project/hooks/cleanup.ts',
        deps: [], timeout: 30000, network: false,
      }],
      errors: [],
    })

    await runCommand('tests/**/*.yaml')

    const events = await runEvents()
    expect(mockWebAdapterExecute).not.toHaveBeenCalled()
    expect(events.some((e) => e.type === 'testRetryScheduled')).toBe(false)
    const finished = testFinished(events)
    expect(finished.outcome).toBe('failed')
    expect(String(finished.failureSummary))
      .toContain(`Hook ID "${SETUP_HOOK_ID}" not found in hooks registry`)
  })

  it('runs the teardown hook of a test with no retries whose setup hook failed', async () => {
    mockHookExecute.mockImplementation(async (hook: { id: string }) => {
      timeline.push(hook.id === SETUP_HOOK_ID ? 'setup' : 'teardown')
      return hook.id === SETUP_HOOK_ID ? failedHook : hookOk('teardown ran')
    })

    await runCommand('tests/**/*.yaml')

    expect(timeline).toEqual(['setup', 'teardown'])
    const events = await runEvents()
    const finished = testFinished(events)
    expect(finished.outcome).toBe('failed')
    expect(String(finished.failureSummary)).toContain('Setup hook "Fetch first Hacker News story" failed')
    expect(hookEvents(events, 'teardown').map((e) => e.type)).toEqual(['hookStarted', 'hookFinished'])
  })

  it("gives a retried attempt's steps the variables its own setup hook wrote", async () => {
    retryOnce()
    failFirstStep()
    let setups = 0
    mockHookExecute.mockImplementation(async (hook: { id: string }) => {
      if (hook.id !== SETUP_HOOK_ID) return hookOk('teardown ran')
      setups += 1
      return hookOk('setup ran', { HN_FIRST_STORY_TITLE: setups === 1 ? 'upward' : 'downward' })
    })

    await runCommand('tests/**/*.yaml')

    const [first, second] = mockWebAdapterExecute.mock.calls
      .map((call) => JSON.stringify(call))
      .filter((call) => !call.includes('"navigate"'))
    expect(first).toContain('upward')
    expect(second).toContain('downward')
    expect(second).not.toContain('upward')
  })
})

describe("a suite test's own hooks are filed under its index in the run", () => {
  // Each suite holds one test file; a test given hooks names the setup and the teardown hook.
  async function writeSuites(suites: ReadonlyArray<ReadonlyArray<{ hooked: boolean }>>) {
    await mkdir(path.join(tempDir, 'suites'), { recursive: true })
    await mkdir(path.join(tempDir, 'tests'), { recursive: true })
    const suiteFiles: string[] = []
    for (const [suiteIndex, tests] of suites.entries()) {
      const members: Array<{ test: string; id: string }> = []
      for (const [testIndex, { hooked }] of tests.entries()) {
        const testFile = `tests/suite-${suiteIndex}-test-${testIndex}.yaml`
        const id = generateTestId()
        await writeFile(path.join(tempDir, testFile), JSON.stringify({
          'test-id': id,
          name: `Suite ${suiteIndex} test ${testIndex}`,
          target: 'test-app',
          steps: ['Open the home page'],
          ...(hooked ? { setup: [SETUP_HOOK_ID], teardown: [TEARDOWN_HOOK_ID] } : {}),
        }), 'utf-8')
        members.push({ test: testFile, id })
      }
      const suiteFile = path.join(tempDir, 'suites', `suite-${suiteIndex}.suite.yaml`)
      await writeFile(suiteFile, JSON.stringify({
        'suite-id': generateSuiteId(),
        name: `Suite ${suiteIndex}`,
        target: 'test-app',
        tests: members,
      }), 'utf-8')
      suiteFiles.push(suiteFile)
    }
    mockGlob.mockImplementation(async (pattern: string) => pattern.includes('.suite.') ? suiteFiles : [])
  }

  function startedIndex(events: Envelope[], name: string) {
    return events.find((e) => e.type === 'testStarted' && e.payload.name === name)?.payload.testIndex
  }

  it("files a later suite's test hooks under that test's index in the run", async () => {
    await writeSuites([[{ hooked: false }], [{ hooked: true }]])

    await runCommand('--suite')

    const events = await runEvents()
    expect(startedIndex(events, 'Suite 1 test 0')).toBe(1)
    const hooks = [...hookEvents(events, 'setup'), ...hookEvents(events, 'teardown')]
    expect(hooks.map((e) => [e.type, e.payload.phase, e.payload.testIndex])).toEqual([
      ['hookStarted', 'setup', 1],
      ['hookFinished', 'setup', 1],
      ['hookStarted', 'teardown', 1],
      ['hookFinished', 'teardown', 1],
    ])
  })

  it("files a test's hooks in a run of one suite under its index in that suite", async () => {
    await writeSuites([[{ hooked: false }, { hooked: true }]])

    await runCommand('--suite')

    const events = await runEvents()
    expect(startedIndex(events, 'Suite 0 test 1')).toBe(1)
    const hooks = [...hookEvents(events, 'setup'), ...hookEvents(events, 'teardown')]
    expect(hooks).toHaveLength(4)
    for (const e of hooks) expect(e.payload.testIndex).toBe(1)
  })
})
