import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateHookId, generateRunId, generateSuiteId, generateTestId } from '@vostride/agent-qa-ids'
import { RemoteRefusalError, SecretRedactor, SecretStore } from '@vostride/agent-qa-runner'
import type { HookDefinition, HookExecutorPort, PlatformAdapter } from '@vostride/agent-qa-runner'
import {
  bindAdapter,
  createRunInvocationCore,
  type CtrlSession,
} from '@vostride/agent-qa-agent-local'
import { SuiteDefinitionSchema, TestDefinitionSchema } from '@vostride/agent-qa-core'
import type { RunEventEnvelope, RunSession } from '@vostride/agent-qa-schema'
import { produceSuiteRunMembers } from '../commands/run.js'
import type { RunInvocationInputs, RunTerminal, SuiteRunMemberProductionInput } from '../commands/run.js'
import { assembleCliRun } from '../composition/run-assembly.js'

type FreshAttempt = NonNullable<PlatformAdapter['startFreshAttempt']>
type FreshAttemptHooks = Parameters<FreshAttempt>[0]
type FreshAttemptResult = Awaited<ReturnType<FreshAttempt>>

const boundary = vi.hoisted(() => ({
  member: vi.fn(),
  setups: vi.fn(async () => undefined),
  cleanup: vi.fn(async () => undefined),
  start: vi.fn(async () => ({})),
  capture: vi.fn(async () => {
    boundary.log.push('adapter:capture')
    return { cookies: [], origins: [] }
  }),
  leaseEnd: vi.fn(async () => undefined),
  execute: vi.fn(async (_action?: { type?: string }): Promise<{ success: boolean; error?: string }> => ({ success: true })),
  fresh: vi.fn(async (_hooks?: FreshAttemptHooks): Promise<FreshAttemptResult> => ({ ok: true, sessionReplaced: false })),
  // Whether the adapter has a fresh attempt at all.
  withFresh: true,
  lease: undefined as { end: (...args: unknown[]) => Promise<unknown> } | undefined,
  link: undefined as string | undefined,
  // What each member's run config was handed.
  handed: [] as Array<{ name: string; freshStart: unknown; rerun: unknown; session: CtrlSession }>,
  // Member name to the number of runs still to fail.
  failing: new Map<string, number>(),
  current: '',
  // The member whose browser drops, and the place the adapter reports.
  dropped: undefined as string | undefined,
  place: undefined as unknown,
  // A key each member's run puts in the suite's working memory.
  remember: undefined as string | undefined,
  log: [] as string[],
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
      boundary.current = args[0].name
      boundary.log.push(`test:${args[0].name}`)
      boundary.member(args[0].name, args[1].retries)
      boundary.handed.push({
        name: args[0].name,
        freshStart: args[1].rerunFreshStart,
        rerun: args[1].rerun,
        session: args[1].bound.session,
      })
      if (boundary.remember !== undefined) {
        args[1].workingMemory?.capture([
          { key: boundary.remember, value: 'remembered', kind: 'code', provenance: 'observation' },
        ])
      }
      return original.runMemberTest(...args)
    },
  }
})
const FakeAdapter = vi.hoisted(() => (platform: 'web' | 'android') => class {
  platform = platform
  recording = { start: boundary.start, stop: async () => undefined }
  setup = boundary.setups
  cleanup = boundary.cleanup
  captureAuthState = boundary.capture
  startFreshAttempt = boundary.withFresh ? boundary.fresh : undefined
  async navigate() {}
  execute = boundary.execute
  get remoteLease() { return boundary.lease }
  get remoteLink() { return boundary.link }
  get isBrowserDisconnected() { return boundary.dropped !== undefined && boundary.dropped === boundary.current }
  get disconnectSummary() { return this.isBrowserDisconnected ? DROPPED_SENTENCE : undefined }
  get placeEvidence() { return boundary.place }
})
vi.mock('@vostride/agent-qa-web', () => ({ WebPlatformAdapter: FakeAdapter('web') }))
vi.mock('@vostride/agent-qa-android', () => ({ AndroidPlatformAdapter: FakeAdapter('android') }))

const DROPPED_SENTENCE = 'Remote grid ended the session while this test ran.'
const GRID = { name: 'grid', protocol: 'playwright', url: 'wss://user:hunter2@grid.example.com/wd/hub?token=s3cret' }
const GRID_REMOTE = { name: 'grid', protocol: 'playwright', origin: 'wss://grid.example.com:443' }

let root: string
// The session of the run in progress, for a hook that cancels it.
let liveSession: RunSession | undefined
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-qa-suite-retry-'))
  vi.clearAllMocks()
  boundary.failing.clear()
  boundary.current = ''
  boundary.dropped = undefined
  boundary.place = undefined
  boundary.log.length = 0
  boundary.withFresh = true
  boundary.lease = { end: boundary.leaseEnd }
  boundary.link = undefined
  boundary.handed.length = 0
  boundary.remember = undefined
  liveSession = undefined
  boundary.setups.mockImplementation(async () => {
    boundary.log.push('adapter:setup')
    return undefined
  })
  boundary.cleanup.mockImplementation(async () => {
    boundary.log.push('adapter:cleanup')
    return undefined
  })
  boundary.fresh.mockImplementation(async () => {
    boundary.log.push('adapter:fresh')
    return { ok: true, sessionReplaced: false }
  })
  boundary.execute.mockImplementation(async (action) => {
    if (action?.type === 'navigate') {
      boundary.log.push('adapter:navigate')
      return { success: true }
    }
    const left = boundary.failing.get(boundary.current) ?? 0
    if (left <= 0) return { success: true }
    boundary.failing.set(boundary.current, left - 1)
    return { success: false, error: `${boundary.current} fails` }
  })
  for (const key of ['AGENT_QA_LLM_MODEL', 'AGENT_QA_LLM_PROVIDER']) vi.stubEnv(key, '')
  vi.stubEnv('AGENT_QA_RUN_ID', undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

type Produced = Awaited<ReturnType<typeof produceSuiteRunMembers>>

interface Member {
  readonly use?: Record<string, unknown>
  readonly setup?: readonly string[]
  readonly teardown?: readonly string[]
}

interface SuiteShape {
  readonly name?: string
  readonly use?: Record<string, unknown>
  readonly setup?: readonly string[]
  readonly teardown?: readonly string[]
}

function hook(name: string): HookDefinition {
  return { id: generateHookId(), name, runtime: 'node', file: `/hooks/${name}.js`, deps: [], timeout: 1000, network: false }
}

function writeTest(index: number, member: Member) {
  const filePath = join(root, `member-${index}.yaml`)
  const test = TestDefinitionSchema.parse({
    'test-id': generateTestId(), name: `Member ${index}`, target: 'fixture',
    ...(member.use === undefined ? {} : { use: member.use }),
    ...(member.setup === undefined ? {} : { setup: member.setup }),
    ...(member.teardown === undefined ? {} : { teardown: member.teardown }),
    steps: ['{{appium: mobile: scroll, direction: down}}'],
  })
  const fileContent = JSON.stringify(test)
  writeFileSync(filePath, fileContent)
  return { test, filePath, fileContent }
}

function writeConfig(
  projectUse: Record<string, unknown>,
  remotes: readonly unknown[] = [],
  secrets = '',
  registry: Record<string, unknown> = {},
) {
  const configFilePath = join(root, 'agent-qa.config.yaml')
  const config = {
    workspace: { testMatch: ['*.yaml'], suiteMatch: ['*.suite.yaml'], testPathIgnore: [] },
    registry: {
      llms: [{ name: 'fixture', provider: 'openai-compatible', model: 'gpt-4o', baseURL: 'http://127.0.0.1:1/v1' }],
      targets: { fixture: { platform: 'web', product: 'retry-fixture' } },
      ...(remotes.length === 0 ? {} : { remotes }),
      ...registry,
    },
    use: { llm: 'fixture', cache: false, video: 'never', timeout: { step: 1000, test: 5000 }, ...projectUse },
    services: { logging: { level: 'silent' } },
    knowledge: { dir: 'knowledge' },
  } as unknown as RunInvocationInputs['config']
  const configContent = JSON.stringify(config)
  writeFileSync(configFilePath, configContent)
  const secretStore = SecretStore.fromEnvContent(secrets)
  const secretRedactor = new SecretRedactor(secretStore)
  return { config, configFilePath, configContent, secretStore, secretRedactor }
}

interface RunSuiteOptions {
  readonly suite?: SuiteShape
  readonly projectUse?: Record<string, unknown>
  readonly hooks?: readonly HookDefinition[]
  readonly hookExecutor?: HookExecutorPort['execute']
  readonly remotes?: readonly unknown[]
  // A second suite of one test, run after the first.
  readonly laterSuite?: boolean
  readonly terminal?: RunTerminal
  // The declared secrets, as a secrets file's content.
  readonly secrets?: string
  // A host that hands the shell this count for the suite, whatever its files say.
  readonly hostRetries?: number
  // Registry entries that replace the default ones, such as an Android target.
  readonly registry?: Record<string, unknown>
}

async function runSuite(members: readonly Member[], options: RunSuiteOptions = {}) {
  const runId = generateRunId()
  const written = members.map((member, index) => writeTest(index, member))
  const { config, configFilePath, configContent, secretStore, secretRedactor } =
    writeConfig(options.projectUse ?? {}, options.remotes, options.secrets, options.registry)
  const suiteFile = join(root, 'members.suite.yaml')
  writeFileSync(suiteFile, 'name: Retried suite\n')
  const suite = SuiteDefinitionSchema.parse({
    'suite-id': generateSuiteId(), name: 'Retried suite', target: 'fixture',
    tests: written.map(({ test, filePath }) => ({ test: basename(filePath), id: test['test-id'] })),
    ...options.suite,
  })
  const definitions = new Map([[suiteFile, suite]])
  if (options.laterSuite === true) {
    const later = writeTest(written.length, {})
    written.push(later)
    const laterFile = join(root, 'later.suite.yaml')
    writeFileSync(laterFile, 'name: Later suite\n')
    definitions.set(laterFile, SuiteDefinitionSchema.parse({
      'suite-id': generateSuiteId(), name: 'Later suite', target: 'fixture',
      tests: [{ test: basename(later.filePath), id: later.test['test-id'] }],
    }))
  }
  const hookExecutor: HookExecutorPort = {
    execute: options.hookExecutor ?? (async (definition) => {
      boundary.log.push(`hook:${definition.name}`)
      return { success: true, variables: {}, output: '', stdout: '', stderr: '', duration: 1 }
    }),
  }
  const produced = await produceSuiteRunMembers({
    config, configDir: root, configFilePath, configContent, runId,
    opts: { disableCache: true, reporter: ['console'] },
    effectiveLogLevel: 'silent', suiteFiles: [...definitions.keys()], loadPlugins: async () => {},
    preflight: {
      definitions,
      preloadedTests: new Map(written.map(({ test, filePath, fileContent }) => [
        filePath, { fileContent, parseResult: { tests: [test], errors: [] } },
      ])),
      product: 'retry-fixture',
    },
    variableContext: { envFileVars: {}, inlineVars: {}, cliVars: {}, userRunAttributes: {}, secretStore, secretRedactor },
    hooksContext: {
      resolvedHooks: new Map((options.hooks ?? []).map((definition) => [definition.id, definition])),
      sandboxOptions: { executor: hookExecutor },
    },
    ...(options.terminal === undefined ? {} : { terminal: options.terminal }),
  } as SuiteRunMemberProductionInput)
  const hostRetries = options.hostRetries
  const groupAttempts = hostRetries === undefined || produced.groupAttempts === undefined
    ? produced.groupAttempts
    : { retriesFor: () => hostRetries, restart: produced.groupAttempts.restart }
  return execute(produced, runId, configFilePath, groupAttempts)
}

async function execute(
  produced: Produced,
  runId: string,
  configFilePath: string,
  groupAttempts = produced.groupAttempts,
) {
  const events: RunEventEnvelope[] = []
  const core = createRunInvocationCore({
    configPath: configFilePath, agentQaRoot: join(root, '.agent-qa'), executionContext: 'ci',
    mintRunId: () => runId, isMintedRunId: () => true,
    assembleRun: async context => {
      const assembly = await assembleCliRun({
        ...context, knowledgeRoot: produced.knowledgeRoot, secretRedactor: produced.secretRedactor,
        members: produced.members, executor: produced.executor, configDigests: produced.configDigests,
        product: produced.product, warn: () => {},
        ...(groupAttempts === undefined ? {} : { groupAttempts }),
      })
      produced.applyAssembly(assembly)
      produced.bindKnowledge?.(assembly.buildOrdinal)
      return assembly.config
    },
    onSession: started => {
      liveSession = started
      started.subscribe(1, event => events.push(event))
      produced.bindSession(started)
    },
  })
  try {
    await core.execute({})
  } finally {
    await produced.finalize?.()
  }
  const verdict = events.find(event => event.type === 'verdict')?.payload as { verdict?: string } | undefined
  const places: unknown[] = []
  produced.onMemberSnapshot?.((snapshot) => {
    places.push((snapshot.config?.runtime as { place?: unknown } | undefined)?.place)
  })
  return { verdict: verdict?.verdict, events, places }
}

const memberOrder = () => boundary.member.mock.calls.map(([name]) => name)

it('runs the whole suite again from its first test when its third test fails once', async () => {
  boundary.failing.set('Member 2', 1)
  const { verdict } = await runSuite([{}, {}, {}], { suite: { use: { retries: 1 } } })
  expect(memberOrder()).toEqual(['Member 0', 'Member 1', 'Member 2', 'Member 0', 'Member 1', 'Member 2'])
  expect(boundary.member.mock.calls.map(([, retries]) => retries)).toEqual([0, 0, 0, 0, 0, 0])
  expect(verdict).toBe('passed')
})

it("retries a suite that sets no count on the project's count", async () => {
  boundary.failing.set('Member 0', Number.POSITIVE_INFINITY)
  const { verdict } = await runSuite([{}], { projectUse: { retries: 2 } })
  expect(memberOrder()).toEqual(['Member 0', 'Member 0', 'Member 0'])
  expect(verdict).toBe('failed')
})

it("runs a suite once when only a member's own file sets a retry count", async () => {
  boundary.failing.set('Member 0', Number.POSITIVE_INFINITY)
  const { verdict } = await runSuite([{ use: { retries: 2 } }])
  expect(memberOrder()).toEqual(['Member 0'])
  expect(boundary.member).toHaveBeenCalledExactlyOnceWith('Member 0', 0)
  expect(verdict).toBe('failed')
})

const hookRuns = (name: string) => boundary.log.filter(entry => entry === `hook:${name}`).length
const ofTypes = (types: readonly string[]) => boundary.log.filter(entry => types.some(type => entry.startsWith(type)))
const retriesAnnounced = (events: readonly RunEventEnvelope[]) =>
  events.filter(event => event.type === 'testRetryScheduled').length

function suiteHooks() {
  const setup = hook('suite-setup')
  const teardown = hook('suite-teardown')
  return { setup, teardown, suite: { use: { retries: 1 }, setup: [setup.id], teardown: [teardown.id] } }
}

function hookResult(success: boolean) {
  return success
    ? { success: true, variables: {}, output: '', stdout: '', stderr: '', duration: 1 }
    : { success: false, variables: {}, output: '', stdout: '', stderr: 'boom', duration: 1, error: 'Hook exited with code 1: boom' }
}

it("ends a failed attempt with the suite's teardown hooks and starts the next with its setup hooks", async () => {
  const { setup, teardown, suite } = suiteHooks()
  boundary.failing.set('Member 1', 1)
  const { verdict } = await runSuite([{}, {}], { suite, hooks: [setup, teardown] })
  expect(ofTypes(['hook:', 'test:'])).toEqual([
    'hook:suite-setup', 'test:Member 0', 'test:Member 1', 'hook:suite-teardown',
    'hook:suite-setup', 'test:Member 0', 'test:Member 1', 'hook:suite-teardown',
  ])
  expect(verdict).toBe('passed')
})

it("sets the adapter up once and cleans it up once, after the last attempt, and marks the session with that attempt's outcome", async () => {
  const { setup, teardown, suite } = suiteHooks()
  boundary.failing.set('Member 1', 1)
  await runSuite([{}, {}], { suite, hooks: [setup, teardown] })
  expect(boundary.setups).toHaveBeenCalledOnce()
  expect(boundary.cleanup).toHaveBeenCalledOnce()
  expect(boundary.log.at(-1)).toBe('adapter:cleanup')
  expect(boundary.log.lastIndexOf('test:Member 1')).toBeLessThan(boundary.log.indexOf('adapter:cleanup'))
  expect(boundary.leaseEnd).toHaveBeenCalledExactlyOnceWith('passed', undefined)
})

it('runs the suite again after a setup hook failed, with the failed attempt ended by its teardown hooks', async () => {
  const { setup, teardown, suite } = suiteHooks()
  let setupRuns = 0
  const { verdict, events } = await runSuite([{}, {}], {
    suite,
    hooks: [setup, teardown],
    hookExecutor: async definition => {
      boundary.log.push(`hook:${definition.name}`)
      if (definition.id === setup.id) setupRuns += 1
      return hookResult(definition.id !== setup.id || setupRuns > 1)
    },
  })
  const firstFinished = events.find(event => event.type === 'testFinished')
  expect(firstFinished?.payload).toMatchObject({ outcome: 'failed', failureSummary: 'Suite setup hook failed' })
  expect(ofTypes(['hook:', 'test:'])).toEqual([
    'hook:suite-setup', 'hook:suite-teardown',
    'hook:suite-setup', 'test:Member 0', 'test:Member 1', 'hook:suite-teardown',
  ])
  expect(boundary.setups).toHaveBeenCalledOnce()
  expect(verdict).toBe('passed')
})

it('runs a suite once when it names a setup hook the project does not have', async () => {
  const { teardown } = suiteHooks()
  const { verdict, events } = await runSuite([{}, {}], {
    suite: { use: { retries: 1 }, setup: [generateHookId()], teardown: [teardown.id] },
    hooks: [teardown],
  })
  expect(retriesAnnounced(events)).toBe(0)
  expect(hookRuns('suite-teardown')).toBe(1)
  expect(boundary.member).not.toHaveBeenCalled()
  expect(verdict).toBe('failed')
})

it("runs a member again with its suite when the member's own setup hook failed once", async () => {
  const memberSetup = hook('member-setup')
  let memberSetupRuns = 0
  const { verdict } = await runSuite([{ setup: [memberSetup.id] }, {}], {
    suite: { use: { retries: 1 } },
    hooks: [memberSetup],
    hookExecutor: async definition => {
      boundary.log.push(`hook:${definition.name}`)
      memberSetupRuns += 1
      return hookResult(memberSetupRuns > 1)
    },
  })
  expect(hookRuns('member-setup')).toBe(2)
  expect(memberOrder()).toEqual(['Member 0', 'Member 1'])
  expect(verdict).toBe('passed')
})

it('runs a suite once when a member names a hook the project does not have', async () => {
  const { verdict, events } = await runSuite([{ setup: [generateHookId()] }, {}], {
    suite: { use: { retries: 1 } },
  })
  expect(retriesAnnounced(events)).toBe(0)
  expect(boundary.member).not.toHaveBeenCalled()
  expect(verdict).toBe('failed')
})

it('captures the saved login once, after the attempt in which every test passed', async () => {
  boundary.failing.set('Member 1', 1)
  const { verdict } = await runSuite([{}, {}], {
    suite: { use: { retries: 1, authState: { name: 'login', capture: true, load: false } } },
  })
  expect(boundary.capture).toHaveBeenCalledOnce()
  expect(boundary.log.lastIndexOf('test:Member 1')).toBeLessThan(boundary.log.indexOf('adapter:capture'))
  expect(memberOrder()).toHaveLength(4)
  expect(verdict).toBe('passed')
})

it("starts the next attempt when the failed attempt's teardown hook fails", async () => {
  const { setup, teardown, suite } = suiteHooks()
  boundary.failing.set('Member 1', 1)
  let teardownRuns = 0
  const { verdict } = await runSuite([{}, {}], {
    suite,
    hooks: [setup, teardown],
    hookExecutor: async definition => {
      boundary.log.push(`hook:${definition.name}`)
      if (definition.id !== teardown.id) return hookResult(true)
      teardownRuns += 1
      if (teardownRuns === 1) throw new Error('teardown container exited')
      return hookResult(true)
    },
  })
  expect(hookRuns('suite-teardown')).toBe(2)
  expect(memberOrder()).toEqual(['Member 0', 'Member 1', 'Member 0', 'Member 1'])
  expect(verdict).toBe('passed')
})

it("runs a failed attempt's teardown hooks once when the run is cancelled while they run, and still cleans up once", async () => {
  const { setup, teardown, suite } = suiteHooks()
  boundary.failing.set('Member 1', 1)
  await runSuite([{}, {}], {
    suite,
    hooks: [setup, teardown],
    hookExecutor: async definition => {
      boundary.log.push(`hook:${definition.name}`)
      if (definition.id === teardown.id) liveSession?.cancel()
      return hookResult(true)
    },
  })
  expect(hookRuns('suite-teardown')).toBe(1)
  expect(hookRuns('suite-setup')).toBe(1)
  expect(memberOrder()).toEqual(['Member 0', 'Member 1'])
  expect(boundary.cleanup).toHaveBeenCalledOnce()
  expect(boundary.leaseEnd).toHaveBeenCalledOnce()
})

it("leaves one working-memory file, the failed attempt's, when the run is cancelled while that attempt's teardown hooks run", async () => {
  const { setup, teardown, suite } = suiteHooks()
  boundary.failing.set('Member 1', 1)
  boundary.remember = 'coupon'
  await runSuite([{}, {}], {
    suite,
    hooks: [setup, teardown],
    hookExecutor: async definition => {
      boundary.log.push(`hook:${definition.name}`)
      if (definition.id === teardown.id) liveSession?.cancel()
      return hookResult(true)
    },
  })
  const dir = join(root, '.agent-qa', 'artifacts')
  const files = readdirSync(dir).filter(file => file.startsWith('working-memory-flush-')).sort()
  const written = files.map(file => {
    const { attempt, entries } = JSON.parse(readFileSync(join(dir, file), 'utf8')) as {
      attempt: number
      entries: Array<{ key: string }>
    }
    const named = /^working-memory-flush-attempt-(\d+)-/u.exec(file)?.[1]
    return [named, attempt, entries.map(({ key }) => key)]
  })
  expect(written).toEqual([['1', 0, ['coupon']]])
})

it('does not run a suite again when its first adapter setup throws an error that is not a refusal', async () => {
  boundary.setups.mockImplementationOnce(async () => {
    throw new Error('The browser could not start')
  })
  const { verdict, events } = await runSuite([{}, {}], { suite: { use: { retries: 1 } } })
  expect(boundary.setups).toHaveBeenCalledOnce()
  expect(boundary.member).not.toHaveBeenCalled()
  expect(retriesAnnounced(events)).toBe(0)
  expect(verdict).toBe('failed')
})

const finishedPayloads = (events: readonly RunEventEnvelope[]) =>
  events
    .filter(event => event.type === 'testFinished')
    .map(event => event.payload as { outcome?: string; failureSummary?: string; infrastructure?: unknown })

it("records a refused remote's outcome on every member of its suite, runs it once, and still runs a later suite", async () => {
  const sentence = 'Remote grid (playwright wss://grid.example.com:443) refused the credentials.'
  boundary.setups.mockImplementationOnce(async () => {
    throw new RemoteRefusalError(sentence, { remote: 'grid', kind: 'auth' })
  })
  const { verdict, events } = await runSuite([{}, {}], {
    suite: { use: { retries: 2, browser: { remote: 'grid' } } },
    remotes: [GRID],
    laterSuite: true,
  })
  const outcome = { cause: 'remote-refused', message: sentence, remote: GRID_REMOTE }
  expect(finishedPayloads(events)).toEqual([
    expect.objectContaining({ outcome: 'failed', failureSummary: sentence, infrastructure: outcome }),
    expect.objectContaining({ outcome: 'failed', failureSummary: sentence, infrastructure: outcome }),
    expect.objectContaining({ outcome: 'passed' }),
  ])
  expect(retriesAnnounced(events)).toBe(0)
  expect(memberOrder()).toEqual(['Member 2'])
  expect(verdict).toBe('failed')
})

it("names the remote a suite member's dropped session was on in its outcome", async () => {
  boundary.dropped = 'Member 0'
  boundary.place = {
    place: 'remote', ...GRID_REMOTE, browserVersion: '131', headless: 'decided by the remote', unsupported: [],
  }
  const { events } = await runSuite([{}, {}], { remotes: [GRID], suite: { use: { browser: { remote: 'grid' } } } })
  expect(finishedPayloads(events)[0]).toMatchObject({
    outcome: 'failed',
    failureSummary: DROPPED_SENTENCE,
    infrastructure: { cause: 'session-disconnected', message: DROPPED_SENTENCE, remote: GRID_REMOTE },
  })
})

function recordingTerminal() {
  const calls: Array<[keyof RunTerminal, unknown]> = []
  const terminal: RunTerminal = {
    printRunId: (runId) => { calls.push(['printRunId', runId]) },
    printRunAttributes: (attributes) => { calls.push(['printRunAttributes', attributes]) },
    printDebugLine: (line) => { calls.push(['printDebugLine', line]) },
    printPlaceNote: (note) => { calls.push(['printPlaceNote', note]) },
    printRunNote: (note) => {
      calls.push(['printRunNote', note])
      boundary.log.push('note')
    },
  }
  const notes = () => calls.filter(([method]) => method === 'printRunNote').map(([, note]) => note)
  return { terminal, notes }
}

const UNUSED_RETRIES_NOTE = 'Note: suite "Retried suite": 2 of its tests set use.retries, which does not apply '
  + 'inside a suite. Set use.retries on the suite to retry it as a whole.'

it('prints one note naming a suite whose tests set use.retries when neither it nor the project sets one, and runs it once', async () => {
  boundary.failing.set('Member 0', Number.POSITIVE_INFINITY)
  const { terminal, notes } = recordingTerminal()
  const { verdict, events } = await runSuite([{ use: { retries: 2 } }, {}, { use: { retries: 2 } }], { terminal })
  expect(notes()).toEqual([UNUSED_RETRIES_NOTE])
  expect(notes()[0]).toMatch(/\.$/)
  expect(notes()[0]).not.toContain('?')
  expect(memberOrder()).toEqual(['Member 0'])
  expect(retriesAnnounced(events)).toBe(0)
  expect(verdict).toBe('failed')
})

it('prints no note when the suite or the project sets a count, or when no test sets one above 0', async () => {
  const cases: Array<{ members: Member[]; options: RunSuiteOptions }> = [
    { members: [{ use: { retries: 2 } }, {}], options: { suite: { use: { retries: 1 } } } },
    { members: [{ use: { retries: 2 } }, {}], options: { projectUse: { retries: 1 } } },
    { members: [{}, {}], options: {} },
    { members: [{ use: { retries: 0 } }, {}], options: {} },
  ]
  for (const { members, options } of cases) {
    const { terminal, notes } = recordingTerminal()
    await runSuite(members, { ...options, terminal })
    expect(notes()).toEqual([])
  }
})

it('prints the note once, before the setup hooks, when the suite runs a second attempt', async () => {
  const setup = hook('suite-setup')
  boundary.failing.set('Member 1', 1)
  const { terminal, notes } = recordingTerminal()
  const { verdict } = await runSuite([{ use: { retries: 2 } }, { use: { retries: 2 } }], {
    suite: { setup: [setup.id] },
    hooks: [setup],
    hostRetries: 1,
    terminal,
  })
  expect(notes()).toEqual([UNUSED_RETRIES_NOTE])
  expect(ofTypes(['note', 'hook:', 'test:'])).toEqual([
    'note', 'hook:suite-setup', 'test:Member 0', 'test:Member 1',
    'hook:suite-setup', 'test:Member 0', 'test:Member 1',
  ])
  expect(verdict).toBe('passed')
})

it('runs a suite with no terminal the same way, and prints nothing', async () => {
  const members: Member[] = [{ use: { retries: 2 } }, {}, { use: { retries: 2 } }]
  boundary.failing.set('Member 1', Number.POSITIVE_INFINITY)
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const withoutTerminal = await runSuite(members)
  const printed = log.mock.calls.length
  log.mockRestore()
  const orderWithout = memberOrder()
  boundary.member.mockClear()
  boundary.failing.set('Member 1', Number.POSITIVE_INFINITY)
  const { terminal, notes } = recordingTerminal()
  const withTerminal = await runSuite(members, { terminal })
  expect(printed).toBe(0)
  expect(notes()).toHaveLength(1)
  expect(orderWithout).toEqual(['Member 0', 'Member 1'])
  expect(memberOrder()).toEqual(orderWithout)
  expect(withoutTerminal.verdict).toBe('failed')
  expect(withTerminal.verdict).toBe(withoutTerminal.verdict)
})

it("masks a declared secret in the suite's name in the note", async () => {
  const secret = 'shop-s3cr3t-0042'
  const { terminal, notes } = recordingTerminal()
  await runSuite([{ use: { retries: 1 } }], {
    suite: { name: `Checkout ${secret}` },
    secrets: `SHOP_TOKEN=${secret}`,
    terminal,
  })
  expect(notes()).toHaveLength(1)
  expect(String(notes()[0])).toMatch(/^Note: suite "Checkout /)
  expect(String(notes()[0])).not.toContain(secret)
})

const WEB_WITH_URL = { targets: { fixture: { platform: 'web', product: 'retry-fixture', url: 'http://127.0.0.1:1/' } } }
const GRID_PLACE = { place: 'remote', ...GRID_REMOTE, browserVersion: '131', headless: 'decided by the remote', unsupported: [] }

it("starts a suite's later attempt fresh, after its teardown and setup hooks and before the suite URL", async () => {
  const { setup, teardown, suite } = suiteHooks()
  boundary.failing.set('Member 2', 1)
  const { verdict } = await runSuite([{}, {}, {}], { suite, hooks: [setup, teardown], registry: WEB_WITH_URL })
  expect(ofTypes(['hook:', 'test:', 'adapter:'])).toEqual([
    'hook:suite-setup', 'adapter:setup', 'adapter:navigate', 'test:Member 0', 'test:Member 1', 'test:Member 2',
    'hook:suite-teardown',
    'hook:suite-setup', 'adapter:fresh', 'adapter:navigate', 'test:Member 0', 'test:Member 1', 'test:Member 2',
    'hook:suite-teardown', 'adapter:cleanup',
  ])
  expect(boundary.fresh).toHaveBeenCalledOnce()
  expect(boundary.setups).toHaveBeenCalledOnce()
  expect(boundary.cleanup).toHaveBeenCalledOnce()
  expect(verdict).toBe('passed')
})

it('drops observations on the same session before the first member of a fresh suite attempt', async () => {
  boundary.failing.set('Member 0', 1)
  const { verdict } = await runSuite([{}], { suite: { use: { retries: 1 } } })
  expect(verdict).toBe('passed')
  expect(bindAdapter).toHaveBeenCalledOnce()
  const [first, second] = boundary.handed
  expect(second?.session).toBe(first!.session)
  const forget = vi.mocked(first!.session.forgetObservations)
  expect(forget).toHaveBeenCalledOnce()
  expect(boundary.fresh).toHaveBeenCalledBefore(forget)
  const retry = boundary.member.mock.invocationCallOrder[1]!
  expect(forget.mock.invocationCallOrder[0]).toBeLessThan(retry)
})

it('tells every member a later attempt starts on a fresh browser, and hands the first attempt no re-run', async () => {
  boundary.failing.set('Member 2', 1)
  await runSuite([{}, {}, {}], { suite: { use: { retries: 1 } } })
  expect(boundary.handed.map(({ freshStart }) => freshStart)).toEqual(Array(6).fill('browser'))
  expect(boundary.handed.slice(0, 3).map(({ rerun }) => rerun)).toEqual([undefined, undefined, undefined])
})

it('marks a remote session the fresh attempt replaces with the failed attempt\'s outcome, and records the new one', async () => {
  boundary.failing.set('Member 1', 1)
  boundary.place = GRID_PLACE
  boundary.leaseEnd.mockImplementation(async () => {
    boundary.log.push('lease:first')
  })
  const secondEnd = vi.fn(async () => {
    boundary.log.push('lease:second')
  })
  const secondPlace = { ...GRID_PLACE, browserVersion: '132' }
  boundary.fresh.mockImplementation(async (hooks) => {
    await hooks?.beforeSessionReplaced?.()
    boundary.log.push('adapter:fresh')
    boundary.lease = { end: secondEnd }
    boundary.place = secondPlace
    boundary.link = 'https://grid.example.com/sessions/2'
    return { ok: true, sessionReplaced: true }
  })
  const { terminal } = recordingTerminal()
  const placeNotes: unknown[] = []
  terminal.printPlaceNote = (note) => { placeNotes.push(note) }
  const { verdict, places } = await runSuite([{}, {}], {
    suite: { use: { retries: 1, browser: { remote: 'grid' } } },
    remotes: [GRID],
    terminal,
  })
  expect(boundary.leaseEnd).toHaveBeenCalledExactlyOnceWith('failed', expect.stringContaining('Member 1 fails'))
  expect(secondEnd).toHaveBeenCalledExactlyOnceWith('passed', undefined)
  expect(ofTypes(['lease:', 'adapter:fresh', 'test:'])).toEqual([
    'test:Member 0', 'test:Member 1', 'lease:first', 'adapter:fresh', 'test:Member 0', 'test:Member 1', 'lease:second',
  ])
  expect(places.at(-1)).toMatchObject({ browserVersion: '132' })
  expect(placeNotes).toEqual(['Remote grid: https://grid.example.com/sessions/2'])
  expect(verdict).toBe('passed')
})

it('sends no mark between attempts when the fresh attempt keeps the session', async () => {
  boundary.failing.set('Member 1', 1)
  boundary.leaseEnd.mockImplementation(async () => {
    boundary.log.push('lease:end')
  })
  await runSuite([{}, {}], { suite: { use: { retries: 1 } } })
  expect(boundary.fresh).toHaveBeenCalledOnce()
  expect(ofTypes(['lease:', 'test:', 'adapter:cleanup'])).toEqual([
    'test:Member 0', 'test:Member 1', 'test:Member 0', 'test:Member 1', 'lease:end', 'adapter:cleanup',
  ])
  expect(boundary.leaseEnd).toHaveBeenCalledExactlyOnceWith('passed', undefined)
})

it('ends a suite with the infrastructure outcome, and runs no further attempt, when its fresh attempt gets no browser', async () => {
  const { setup, teardown, suite } = suiteHooks()
  const sentence = 'No browser could be started for this attempt. The browser closed.'
  boundary.failing.set('Member 1', Number.POSITIVE_INFINITY)
  boundary.fresh.mockImplementation(async () => {
    boundary.log.push('adapter:fresh')
    return { ok: false, outcome: { cause: 'session-unavailable', message: sentence } }
  })
  const { verdict, events } = await runSuite([{}, {}], {
    suite: { ...suite, use: { retries: 2 } },
    hooks: [setup, teardown],
    registry: WEB_WITH_URL,
  })
  expect(finishedPayloads(events).slice(2)).toEqual([
    expect.objectContaining({
      outcome: 'failed',
      failureSummary: sentence,
      infrastructure: { cause: 'session-unavailable', message: sentence },
    }),
    expect.objectContaining({ outcome: 'skipped' }),
  ])
  expect(boundary.fresh).toHaveBeenCalledOnce()
  expect(boundary.handed[0]!.session.forgetObservations).not.toHaveBeenCalled()
  expect(hookRuns('suite-setup')).toBe(2)
  expect(memberOrder()).toEqual(['Member 0', 'Member 1'])
  expect(boundary.log.filter(entry => entry === 'adapter:navigate')).toHaveLength(1)
  expect(hookRuns('suite-teardown')).toBe(2)
  expect(boundary.cleanup).toHaveBeenCalledOnce()
  expect(verdict).toBe('failed')
})

it('sets the adapter up on a later attempt, with no fresh attempt, when the first stopped at a setup hook', async () => {
  const { setup, teardown, suite } = suiteHooks()
  let setupRuns = 0
  await runSuite([{}], {
    suite,
    hooks: [setup, teardown],
    hookExecutor: async definition => {
      if (definition.id === setup.id) setupRuns += 1
      return hookResult(definition.id !== setup.id || setupRuns > 1)
    },
  })
  expect(boundary.setups).toHaveBeenCalledOnce()
  expect(boundary.fresh).not.toHaveBeenCalled()
  expect(memberOrder()).toEqual(['Member 0'])
})

it('runs a later attempt on the same session, and tells the members nothing started fresh, when the adapter has no fresh attempt', async () => {
  boundary.withFresh = false
  boundary.failing.set('Member 1', 1)
  const { verdict } = await runSuite([{}, {}], { suite: { use: { retries: 1 } } })
  expect(memberOrder()).toEqual(['Member 0', 'Member 1', 'Member 0', 'Member 1'])
  expect(boundary.handed.map(({ freshStart }) => freshStart)).toEqual([undefined, undefined, undefined, undefined])
  expect(boundary.fresh).not.toHaveBeenCalled()
  expect(boundary.handed[0]!.session.forgetObservations).not.toHaveBeenCalled()
  expect(boundary.setups).toHaveBeenCalledOnce()
  expect(verdict).toBe('passed')
})

const ANDROID_FARM = {
  targets: { fixture: { platform: 'android', appPackage: 'com.example.retry', product: 'retry-fixture' } },
  devices: { pixel: { platform: 'android', remote: 'farm' } },
  remotes: [{ name: 'farm', protocol: 'appium', url: 'https://farm.example.com/wd/hub' }],
}

it('retries an Android suite as a whole on a reopened app, telling its tests the app kept its data', async () => {
  const { setup, teardown } = suiteHooks()
  boundary.failing.set('Member 1', 1)
  const { verdict } = await runSuite([{}, {}], {
    suite: {
      use: { retries: 1, device: 'pixel', mobile: { appState: 'preserve' } },
      setup: [setup.id],
      teardown: [teardown.id],
    },
    hooks: [setup, teardown],
    registry: ANDROID_FARM,
  })
  expect(ofTypes(['hook:', 'test:', 'adapter:'])).toEqual([
    'hook:suite-setup', 'adapter:setup', 'test:Member 0', 'test:Member 1', 'hook:suite-teardown',
    'hook:suite-setup', 'adapter:fresh', 'test:Member 0', 'test:Member 1', 'hook:suite-teardown',
    'adapter:cleanup',
  ])
  expect(boundary.fresh).toHaveBeenCalledOnce()
  expect(boundary.setups).toHaveBeenCalledOnce()
  expect(boundary.cleanup).toHaveBeenCalledOnce()
  expect(boundary.handed.slice(2).map(({ freshStart }) => freshStart)).toEqual(['app-preserved', 'app-preserved'])
  expect(verdict).toBe('passed')
})
