import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateHookId, generateRunId, generateSuiteId, generateTestId } from '@vostride/agent-qa-ids'
import { RemoteRefusalError, SecretRedactor, SecretStore } from '@vostride/agent-qa-runner'
import type { HookDefinition, HookExecutorPort } from '@vostride/agent-qa-runner'
import { createRunInvocationCore } from '@vostride/agent-qa-agent-local'
import { SuiteDefinitionSchema, TestDefinitionSchema } from '@vostride/agent-qa-core'
import type { RunEventEnvelope, RunSession } from '@vostride/agent-qa-schema'
import { produceSuiteRunMembers } from '../commands/run.js'
import type { RunInvocationInputs, RunTerminal, SuiteRunMemberProductionInput } from '../commands/run.js'
import { assembleCliRun } from '../composition/run-assembly.js'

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
  execute: vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true })),
  // Member name to the number of runs still to fail.
  failing: new Map<string, number>(),
  current: '',
  // The member whose browser drops, and the place the adapter reports.
  dropped: undefined as string | undefined,
  place: undefined as unknown,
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
vi.mock('@vostride/agent-qa-runner', async importOriginal => {
  const original = await importOriginal<typeof import('@vostride/agent-qa-runner')>()
  return {
    ...original,
    runMemberTest: async (...args: Parameters<typeof original.runMemberTest>) => {
      boundary.current = args[0].name
      boundary.log.push(`test:${args[0].name}`)
      boundary.member(args[0].name, args[1].retries)
      return original.runMemberTest(...args)
    },
  }
})
vi.mock('@vostride/agent-qa-web', () => ({
  WebPlatformAdapter: class {
    platform = 'web' as const
    recording = { start: boundary.start, stop: async () => undefined }
    remoteLease = { end: boundary.leaseEnd }
    setup = boundary.setups
    cleanup = boundary.cleanup
    captureAuthState = boundary.capture
    async navigate() {}
    execute = boundary.execute
    get isBrowserDisconnected() { return boundary.dropped !== undefined && boundary.dropped === boundary.current }
    get disconnectSummary() { return this.isBrowserDisconnected ? DROPPED_SENTENCE : undefined }
    get placeEvidence() { return boundary.place }
  },
}))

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
  liveSession = undefined
  boundary.setups.mockImplementation(async () => {
    boundary.log.push('adapter:setup')
    return undefined
  })
  boundary.cleanup.mockImplementation(async () => {
    boundary.log.push('adapter:cleanup')
    return undefined
  })
  boundary.execute.mockImplementation(async () => {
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

function writeConfig(projectUse: Record<string, unknown>, remotes: readonly unknown[] = [], secrets = '') {
  const configFilePath = join(root, 'agent-qa.config.yaml')
  const config = {
    workspace: { testMatch: ['*.yaml'], suiteMatch: ['*.suite.yaml'], testPathIgnore: [] },
    registry: {
      llms: [{ name: 'fixture', provider: 'openai-compatible', model: 'gpt-4o', baseURL: 'http://127.0.0.1:1/v1' }],
      targets: { fixture: { platform: 'web', product: 'retry-fixture' } },
      ...(remotes.length === 0 ? {} : { remotes }),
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
}

async function runSuite(members: readonly Member[], options: RunSuiteOptions = {}) {
  const runId = generateRunId()
  const written = members.map((member, index) => writeTest(index, member))
  const { config, configFilePath, configContent, secretStore, secretRedactor } =
    writeConfig(options.projectUse ?? {}, options.remotes, options.secrets)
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
  return { verdict: verdict?.verdict, events }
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
