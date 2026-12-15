import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateHookId, generateRunId, generateTestId } from '@vostride/agent-qa-ids'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-runner'
import type { HookDefinition, HookExecutorPort, PlatformAdapter, TestResult, WorkingMemoryPort } from '@vostride/agent-qa-runner'
import {
  bindAdapter,
  createRunInvocationCore,
  type CtrlSession,
} from '@vostride/agent-qa-agent-local'
import { TestDefinitionSchema } from '@vostride/agent-qa-core'
import { produceDirectRunMembers } from '../commands/run.js'
import type { RunInvocationInputs } from '../commands/run.js'
import { assembleCliRun } from '../composition/run-assembly.js'

interface Handed {
  readonly name: string
  readonly session: CtrlSession
  readonly memory: WorkingMemoryPort | undefined
  readonly memoryKeys: string[]
  readonly freshStart: unknown
}

type FreshAttempt = NonNullable<PlatformAdapter['startFreshAttempt']>
type FreshAttemptHooks = Parameters<FreshAttempt>[0]
type FreshAttemptResult = Awaited<ReturnType<FreshAttempt>>

const boundary = vi.hoisted(() => ({
  handed: [] as Handed[],
  results: [] as TestResult[],
  memory: undefined as WorkingMemoryPort | undefined,
  current: '',
  // Runs as a step reaches the adapter, with the memory of the test under way.
  onStep: undefined as ((name: string, memory: WorkingMemoryPort | undefined) => { success: boolean; error?: string }) | undefined,
  log: [] as string[],
  setups: vi.fn(async () => undefined),
  cleanup: vi.fn(async () => undefined),
  withFresh: true,
  fresh: vi.fn(async (_hooks?: FreshAttemptHooks): Promise<FreshAttemptResult> => ({ ok: true, sessionReplaced: false })),
  lease: undefined as { end: (...args: unknown[]) => Promise<unknown> } | undefined,
  place: undefined as unknown,
}))
vi.mock('@vostride/agent-qa-model', async importOriginal => ({
  ...await importOriginal<typeof import('@vostride/agent-qa-model')>(),
  createModel: () => ({ doGenerate: () => { throw new Error('Unexpected model call') } }),
}))
vi.mock('../llm-utils.js', async importOriginal => ({
  ...await importOriginal<typeof import('../llm-utils.js')>(),
  resolveModelAuth: async () => ({ kind: 'unauthenticated', credentialKey: 'fixture', provider: 'openai-compatible', optional: true, message: 'fixture' }),
}))
vi.mock('@vostride/agent-qa-agent-local', async importOriginal => {
  const original = await importOriginal<typeof import('@vostride/agent-qa-agent-local')>()
  return {
    ...original,
    bindAdapter: vi.fn((adapter: PlatformAdapter) => {
      const bound = original.bindAdapter(adapter)
      vi.spyOn(bound.session, 'forgetObservations')
      return bound
    }),
  }
})
vi.mock('@vostride/agent-qa-runner', async importOriginal => {
  const original = await importOriginal<typeof import('@vostride/agent-qa-runner')>()
  return {
    ...original,
    runMemberTest: async (...args: Parameters<typeof original.runMemberTest>) => {
      const [member, config] = args
      boundary.current = member.name
      boundary.memory = config.workingMemory
      boundary.handed.push({
        name: member.name,
        session: config.bound.session,
        memory: config.workingMemory,
        memoryKeys: config.workingMemory?.entries().map(entry => entry.key) ?? [],
        freshStart: config.rerunFreshStart,
      })
      const result = await original.runMemberTest(...args)
      boundary.results.push(result)
      return result
    },
  }
})
const FakeAdapter = vi.hoisted(() => (platform: 'web' | 'android') => class {
  platform = platform
  recording = { start: async () => ({}), stop: async () => undefined }
  setup = boundary.setups
  cleanup = boundary.cleanup
  startFreshAttempt = boundary.withFresh ? boundary.fresh : undefined
  get remoteLease() { return boundary.lease }
  get placeEvidence() { return boundary.place }
  async navigate() {}
  async execute(action?: { type?: string }) {
    if (action?.type === 'navigate') {
      boundary.log.push('navigate')
      return { success: true }
    }
    boundary.log.push('step')
    return boundary.onStep?.(boundary.current, boundary.memory) ?? { success: true }
  }
})
vi.mock('@vostride/agent-qa-web', () => ({ WebPlatformAdapter: FakeAdapter('web') }))
vi.mock('@vostride/agent-qa-android', () => ({ AndroidPlatformAdapter: FakeAdapter('android') }))

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-qa-direct-retry-'))
  boundary.handed.length = 0
  boundary.results.length = 0
  boundary.memory = undefined
  boundary.current = ''
  boundary.onStep = undefined
  boundary.withFresh = true
  boundary.log.length = 0
  boundary.lease = undefined
  boundary.place = undefined
  vi.clearAllMocks()
  boundary.setups.mockImplementation(async () => {
    boundary.log.push('setup')
    return undefined
  })
  boundary.cleanup.mockImplementation(async () => {
    boundary.log.push('cleanup')
    return undefined
  })
  boundary.fresh.mockImplementation(async () => {
    boundary.log.push('fresh')
    return { ok: true, sessionReplaced: false }
  })
  for (const key of ['AGENT_QA_LLM_MODEL', 'AGENT_QA_LLM_PROVIDER']) vi.stubEnv(key, '')
  vi.stubEnv('AGENT_QA_RUN_ID', undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

interface TestShape {
  readonly name: string
  readonly use?: Record<string, unknown>
  readonly setup?: readonly string[]
  readonly teardown?: readonly string[]
}

interface RunOptions {
  // Registry entries that replace the default ones, such as an Android target.
  readonly registry?: Record<string, unknown>
  readonly hooks?: readonly HookDefinition[]
  readonly allowFrameworkError?: boolean
}

function writeTest(fileName: string, { name, use, setup, teardown }: TestShape) {
  const filePath = join(root, fileName)
  const test = TestDefinitionSchema.parse({
    'test-id': generateTestId(), name, target: 'fixture',
    ...(use === undefined ? {} : { use }),
    ...(setup === undefined ? {} : { setup }),
    ...(teardown === undefined ? {} : { teardown }),
    steps: ['{{appium: mobile: scroll, direction: down}}'],
  })
  const fileContent = JSON.stringify(test)
  writeFileSync(filePath, fileContent)
  return { test, filePath, fileContent }
}

async function runFiles(tests: readonly TestShape[], options: RunOptions = {}) {
  const runId = generateRunId()
  const written = tests.map((shape, index) => writeTest(`test-${index}.yaml`, shape))
  const configFilePath = join(root, 'agent-qa.config.yaml')
  const config = {
    workspace: { testMatch: ['*.yaml'], suiteMatch: ['*.suite.yaml'], testPathIgnore: [] },
    registry: {
      llms: [{ name: 'fixture', provider: 'openai-compatible', model: 'gpt-4o', baseURL: 'http://127.0.0.1:1/v1' }],
      targets: { fixture: { platform: 'web', product: 'direct-retry-fixture' } },
      ...options.registry,
    },
    use: { llm: 'fixture', cache: false, video: 'never', timeout: { step: 1000, test: 5000 } },
    services: { logging: { level: 'silent' } },
    knowledge: { dir: 'knowledge' },
  } as unknown as RunInvocationInputs['config']
  const configContent = JSON.stringify(config)
  writeFileSync(configFilePath, configContent)
  const hookExecutor: HookExecutorPort = {
    execute: async (definition) => {
      boundary.log.push(`hook:${definition.name}`)
      return { success: true, variables: {}, output: '', stdout: '', stderr: '', duration: 1 }
    },
  }
  const secretStore = SecretStore.fromEnvContent('')
  const secretRedactor = new SecretRedactor(secretStore)
  const inputs = {
    config, configDir: root, configFilePath, configContent,
    runtimeSecrets: { secretStore, connectionSecretStore: secretStore, secretRedactor, secretsFileMetadata: { path: null, status: 'missing' } },
    envFileVars: {}, inlineVars: {}, cliVars: {}, userRunAttributes: {},
    effectiveLogLevel: 'silent',
    resolvedHooks: new Map((options.hooks ?? []).map(definition => [definition.id, definition])),
    sandboxOptions: { executor: hookExecutor },
    rawEnvFileContent: null, resolvedEnvFilePath: null,
  } as RunInvocationInputs
  const produced = await produceDirectRunMembers({
    inputs, bindings: written as never,
    opts: { disableCache: true, reporter: ['console'] },
  })
  const core = createRunInvocationCore({
    configPath: configFilePath, agentQaRoot: join(root, '.agent-qa'), executionContext: 'ci',
    mintRunId: () => runId, isMintedRunId: () => true,
    assembleRun: async context => {
      const assembly = await assembleCliRun({
        ...context, knowledgeRoot: produced.knowledgeRoot, secretRedactor: produced.secretRedactor,
        members: produced.members, executor: produced.executor, configDigests: produced.configDigests,
        product: produced.product, warn: () => {},
      })
      produced.applyAssembly(assembly)
      produced.bindKnowledge?.(assembly.buildOrdinal)
      return assembly.config
    },
    onSession: session => produced.bindSession(session),
  })
  let frameworkError: unknown
  try {
    await core.execute({})
    frameworkError = produced.takeFrameworkError()
    if (options.allowFrameworkError !== true) expect(frameworkError).toBeUndefined()
  } finally {
    await produced.finalize?.()
  }
  const places: unknown[] = []
  produced.onMemberSnapshot?.((snapshot) => {
    places.push((snapshot.config?.runtime as { place?: unknown } | undefined)?.place)
  })
  return { places, frameworkError }
}

function remember(memory: WorkingMemoryPort | undefined, key: string) {
  memory?.capture([{ key, value: 'remembered', kind: 'code', provenance: 'observation' }])
}

function flushedKeys(): string[][] {
  const dir = join(root, '.agent-qa', 'artifacts')
  return readdirSync(dir)
    .filter(file => file.startsWith('working-memory-flush-'))
    .map(file => (JSON.parse(readFileSync(join(dir, file), 'utf8')) as { entries: Array<{ key: string }> })
      .entries.map(entry => entry.key))
}

it("starts a test's second attempt with none of the first attempt's working memory", async () => {
  const keysAtStep: string[][] = []
  let steps = 0
  boundary.onStep = (_name, memory) => {
    steps += 1
    keysAtStep.push(memory?.entries().map(entry => entry.key) ?? [])
    if (steps > 1) return { success: true }
    remember(memory, 'coupon')
    return { success: false, error: 'first attempt fails' }
  }
  await runFiles([{ name: 'Retried', use: { retries: 1 } }])
  expect(keysAtStep).toEqual([[], []])
  expect(boundary.results[0]).toMatchObject({ status: 'passed', retryCount: 1 })
})

it('keeps the working memory of a test that passes on its first attempt and writes it at the end', async () => {
  boundary.onStep = (_name, memory) => {
    remember(memory, 'coupon')
    return { success: true }
  }
  await runFiles([{ name: 'Passes', use: { retries: 1 } }])
  expect(boundary.results[0]).toMatchObject({ status: 'passed', retryCount: 0 })
  expect(flushedKeys()).toEqual([['coupon']])
})

it("writes each attempt's working memory to its own file, the first holding what the first attempt remembered", async () => {
  let steps = 0
  boundary.onStep = (_name, memory) => {
    steps += 1
    remember(memory, steps === 1 ? 'coupon' : 'basket')
    return steps === 1 ? { success: false, error: 'first attempt fails' } : { success: true }
  }
  await runFiles([{ name: 'Retried', use: { retries: 1 } }])
  const dir = join(root, '.agent-qa', 'artifacts')
  const files = readdirSync(dir).filter(file => file.startsWith('working-memory-flush-')).sort()
  expect(files.map(file => /^working-memory-flush-attempt-(\d+)-/u.exec(file)?.[1])).toEqual(['1', '2'])
  const written = files.map(file => JSON.parse(readFileSync(join(dir, file), 'utf8')) as {
    attempt: number
    entries: Array<{ key: string }>
  })
  expect(written.map(({ attempt, entries }) => [attempt, entries.map(entry => entry.key)])).toEqual([
    [0, ['coupon']],
    [1, ['basket']],
  ])
})

it('gives each of two test files run in one command its own working memory', async () => {
  boundary.onStep = (name, memory) => {
    remember(memory, name === 'First' ? 'coupon' : 'basket')
    return { success: true }
  }
  await runFiles([{ name: 'First' }, { name: 'Second' }])
  const [first, second] = boundary.handed
  expect([first?.name, second?.name]).toEqual(['First', 'Second'])
  expect(first?.memory).toBeDefined()
  expect(second?.memory).not.toBe(first?.memory)
  expect(second?.memoryKeys).toEqual([])
  expect(flushedKeys().sort()).toEqual([['basket'], ['coupon']])
})

const WEB_WITH_URL = { targets: { fixture: { platform: 'web', product: 'direct-retry-fixture', url: 'http://127.0.0.1:1/' } } }
const failFirstStep = () => {
  let steps = 0
  boundary.onStep = () => {
    steps += 1
    return steps === 1 ? { success: false, error: 'first attempt fails' } : { success: true }
  }
}
const setupHook = (): HookDefinition => ({
  id: generateHookId(), name: 'seed', runtime: 'node', file: '/hooks/seed.js', deps: [], timeout: 1000, network: false,
})
const teardownHook = (): HookDefinition => ({ ...setupHook(), id: generateHookId(), name: 'clean' })

it("starts a test's later attempt fresh, after its setup hooks and before its navigation", async () => {
  failFirstStep()
  const seed = setupHook()
  await runFiles([{ name: 'Retried', use: { retries: 1 }, setup: [seed.id] }], { hooks: [seed], registry: WEB_WITH_URL })
  expect(boundary.log).toEqual([
    'setup', 'hook:seed', 'navigate', 'step', 'hook:seed', 'fresh', 'navigate', 'step', 'cleanup',
  ])
  expect(boundary.results[0]).toMatchObject({ status: 'passed', retryCount: 1 })
})

it('drops observations on the same session before each fresh test attempt', async () => {
  const dropsAtStep: number[] = []
  boundary.onStep = () => {
    const { session } = boundary.handed[0]!
    dropsAtStep.push(vi.mocked(session.forgetObservations).mock.calls.length)
    return dropsAtStep.length < 3 ? { success: false, error: 'retry' } : { success: true }
  }
  await runFiles([{ name: 'Retried', use: { retries: 2 } }])
  expect(boundary.results[0]).toMatchObject({ status: 'passed', retryCount: 2 })
  expect(bindAdapter).toHaveBeenCalledOnce()
  expect(dropsAtStep).toEqual([0, 1, 2])
})

it('keeps observations when a test retries on an adapter with no fresh attempt', async () => {
  boundary.withFresh = false
  failFirstStep()
  await runFiles([{ name: 'Retried', use: { retries: 1 } }])
  expect(boundary.results[0]).toMatchObject({ status: 'passed', retryCount: 1 })
  expect(boundary.handed[0]!.session.forgetObservations).not.toHaveBeenCalled()
})

it("tells a test's later attempt that it starts on a fresh browser", async () => {
  failFirstStep()
  await runFiles([{ name: 'Retried', use: { retries: 1 } }])
  expect(boundary.handed.map(({ freshStart }) => freshStart)).toEqual(['browser'])
  expect(boundary.fresh).toHaveBeenCalledOnce()
})

it('ends a test with the infrastructure outcome, after its teardown hooks and with no further attempt, when its fresh attempt gets no browser', async () => {
  boundary.onStep = () => ({ success: false, error: 'always fails' })
  const sentence = 'No browser could be started for this attempt. The browser closed.'
  boundary.fresh.mockImplementation(async () => {
    boundary.log.push('fresh')
    return { ok: false, outcome: { cause: 'session-unavailable', message: sentence } }
  })
  const clean = teardownHook()
  await runFiles([{ name: 'Retried', use: { retries: 2 }, teardown: [clean.id] }], { hooks: [clean] })
  expect(boundary.results[0]).toMatchObject({
    status: 'failed',
    failureSummary: sentence,
    infrastructure: { cause: 'session-unavailable', message: sentence },
    retryCount: 1,
  })
  expect(boundary.log).toEqual(['setup', 'step', 'hook:clean', 'fresh', 'hook:clean', 'cleanup'])
  expect(boundary.handed[0]!.session.forgetObservations).not.toHaveBeenCalled()
})

it("marks a remote session the fresh attempt replaces with the failed attempt's outcome, and records the new place", async () => {
  failFirstStep()
  const firstEnd = vi.fn(async () => undefined)
  const secondEnd = vi.fn(async () => undefined)
  boundary.lease = { end: firstEnd }
  boundary.place = { place: 'remote', name: 'grid', protocol: 'playwright', origin: 'wss://grid.example.com:443', browserVersion: '131', headless: 'decided by the remote', unsupported: [] }
  const secondPlace = { ...boundary.place as object, browserVersion: '132' }
  boundary.fresh.mockImplementation(async (hooks) => {
    await hooks?.beforeSessionReplaced?.()
    boundary.lease = { end: secondEnd }
    boundary.place = secondPlace
    return { ok: true, sessionReplaced: true }
  })
  const { places } = await runFiles([{ name: 'Retried', use: { retries: 1 } }])
  expect(firstEnd).toHaveBeenCalledExactlyOnceWith('failed', expect.stringContaining('first attempt fails'))
  expect(secondEnd).toHaveBeenCalledExactlyOnceWith('passed', undefined)
  expect(places.at(-1)).toEqual(secondPlace)
})

it("reopens a single Android test's app for its retry, and tells it the app's data was cleared", async () => {
  failFirstStep()
  await runFiles([{ name: 'Retried', use: { retries: 1, device: 'pixel', mobile: { appState: 'reset' } } }], {
    registry: {
      targets: { fixture: { platform: 'android', appPackage: 'com.example.retry', product: 'direct-retry-fixture' } },
      devices: { pixel: { platform: 'android', remote: 'farm' } },
      remotes: [{ name: 'farm', protocol: 'appium', url: 'https://farm.example.com/wd/hub' }],
    },
  })
  expect(boundary.fresh).toHaveBeenCalledOnce()
  expect(boundary.handed.map(({ freshStart }) => freshStart)).toEqual(['app-reset'])
  expect(boundary.results[0]).toMatchObject({ status: 'passed', retryCount: 1 })
})

it('keeps the first attempt in the handoff of a test run on its own whose second attempt throws', async () => {
  boundary.onStep = () => ({ success: false, error: 'first attempt fails' })
  boundary.fresh.mockImplementation(async () => {
    throw new Error('the fresh start broke')
  })
  const { frameworkError } = await runFiles([{ name: 'Retried', use: { retries: 1 } }], {
    allowFrameworkError: true,
  })
  expect(frameworkError).toEqual(new Error('the fresh start broke'))
  const runsDir = join(root, '.agent-qa', 'runs')
  const handoffs = readdirSync(runsDir, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('handoff.json'))
  expect(handoffs).toHaveLength(1)
  const handoff = JSON.parse(readFileSync(join(runsDir, handoffs[0]!), 'utf8')) as {
    tests: Array<{
      outcome: string
      isRerun?: boolean
      rerunAttempt?: number
      attempts?: Array<{ attempt: number; outcome: string; durationMs: number; steps?: unknown[] }>
    }>
  }
  const [test] = handoff.tests
  expect(test).toMatchObject({ outcome: 'failed', isRerun: true, rerunAttempt: 1 })
  expect(test?.attempts?.map(({ attempt, outcome }) => ({ attempt, outcome }))).toEqual([
    { attempt: 0, outcome: 'failed' },
    { attempt: 1, outcome: 'failed' },
  ])
  expect(test?.attempts?.[0]?.steps).toHaveLength(1)
  const eventsPath = join(runsDir, handoffs[0]!.replace(/handoff\.json$/u, 'events.jsonl'))
  const events = readFileSync(eventsPath, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as {
      type?: string
      payload?: { durationMs: number; attemptDurationMs?: number }
    })
  const finished = events.find(event => event.type === 'testFinished')?.payload
  const total = finished!.durationMs
  const [first, last] = test!.attempts!
  expect(total).toBeGreaterThan(0)
  expect(last!.durationMs).toBeLessThan(total)
  expect(first!.durationMs + last!.durationMs).toBeLessThanOrEqual(total)
  expect(finished?.attemptDurationMs).toBe(last!.durationMs)
})

it('starts no fresh attempt for a test with no retries', async () => {
  boundary.onStep = () => ({ success: false, error: 'fails' })
  await runFiles([{ name: 'Once' }])
  expect(boundary.fresh).not.toHaveBeenCalled()
  expect(boundary.setups).toHaveBeenCalledOnce()
  expect(boundary.results[0]).toMatchObject({ status: 'failed', retryCount: 0 })
})
