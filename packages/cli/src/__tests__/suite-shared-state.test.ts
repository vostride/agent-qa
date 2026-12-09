import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateHookId, generateRunId, generateSuiteId, generateTestId } from '@vostride/agent-qa-ids'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-runner'
import type { HookDefinition, HookExecutorPort, MemberRunConfig, VariableStore, WorkingMemoryPort } from '@vostride/agent-qa-runner'
import { createRunInvocationCore } from '@vostride/agent-qa-agent-local'
import { SuiteDefinitionSchema, TestDefinitionSchema } from '@vostride/agent-qa-core'
import { produceDirectRunMembers, produceSuiteRunMembers } from '../commands/run.js'
import type { RunInvocationInputs, SuiteRunMemberProductionInput } from '../commands/run.js'
import { assembleCliRun } from '../composition/run-assembly.js'

interface Handed {
  readonly name: string
  readonly store: VariableStore | undefined
  readonly memory: WorkingMemoryPort | undefined
  readonly rerun: MemberRunConfig['rerun']
  readonly values: Record<string, { value: string; source: string }>
  readonly memoryKeys: string[]
  readonly adapter: MemberRunConfig['bound']['adapter']
}

const boundary = vi.hoisted(() => ({
  handed: [] as Handed[],
  // Runs as a member starts, before the member's own run, with the config it was handed.
  onMember: undefined as ((name: string, config: MemberRunConfig) => void) | undefined,
  execute: vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true })),
  failing: new Map<string, number>(),
  current: '',
  // What the suite's adapter and hooks were asked to do, in order, named by the test then running.
  order: [] as string[],
  adapters: 0,
  undo: vi.fn(async (): Promise<{ notUndone: string[] }> => ({ notUndone: [] })),
  withoutUndo: false,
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
      const [member, config] = args
      boundary.current = member.name
      boundary.handed.push({
        name: member.name,
        store: config.variableStore,
        memory: config.workingMemory,
        rerun: config.rerun,
        values: config.variableStore?.snapshot() ?? {},
        memoryKeys: config.workingMemory?.entries().map(entry => entry.key) ?? [],
        adapter: config.bound.adapter,
      })
      boundary.onMember?.(member.name, config)
      return original.runMemberTest(...args)
    },
  }
})
vi.mock('@vostride/agent-qa-web', () => ({
  WebPlatformAdapter: class {
    platform = 'web' as const
    recording = { start: async () => ({}), stop: async () => undefined }
    undoMemberLeaks = boundary.withoutUndo
      ? undefined
      : async () => {
        boundary.order.push(`undo:${boundary.current}`)
        return boundary.undo()
      }
    constructor() { boundary.adapters += 1 }
    async setup() { boundary.order.push('setup') }
    async cleanup() { boundary.order.push('cleanup') }
    async navigate() {}
    execute = boundary.execute
  },
}))

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-qa-suite-shared-state-'))
  vi.clearAllMocks()
  boundary.handed.length = 0
  boundary.onMember = undefined
  boundary.failing.clear()
  boundary.current = ''
  boundary.order.length = 0
  boundary.adapters = 0
  boundary.withoutUndo = false
  boundary.undo.mockImplementation(async () => ({ notUndone: [] }))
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

interface Variables {
  readonly envFileVars?: Record<string, string>
  readonly inlineVars?: Record<string, string>
  readonly cliVars?: Record<string, string>
}

function writeTest(fileName: string, name: string, hooks: { setup?: string[]; teardown?: string[] } = {}) {
  const filePath = join(root, fileName)
  const test = TestDefinitionSchema.parse({
    'test-id': generateTestId(), name, target: 'fixture',
    steps: ['{{appium: mobile: scroll, direction: down}}'],
    ...hooks,
  })
  const fileContent = JSON.stringify(test)
  writeFileSync(filePath, fileContent)
  return { test, filePath, fileContent }
}

function writeConfig() {
  const configFilePath = join(root, 'agent-qa.config.yaml')
  const config = {
    workspace: { testMatch: ['*.yaml'], suiteMatch: ['*.suite.yaml'], testPathIgnore: [] },
    registry: {
      llms: [{ name: 'fixture', provider: 'openai-compatible', model: 'gpt-4o', baseURL: 'http://127.0.0.1:1/v1' }],
      targets: { fixture: { platform: 'web', product: 'shared-state-fixture' } },
    },
    use: { llm: 'fixture', cache: false, video: 'never', timeout: { step: 1000, test: 5000 } },
    services: { logging: { level: 'silent' } },
    knowledge: { dir: 'knowledge' },
  } as unknown as RunInvocationInputs['config']
  const configContent = JSON.stringify(config)
  writeFileSync(configFilePath, configContent)
  const secretStore = SecretStore.fromEnvContent('')
  const secretRedactor = new SecretRedactor(secretStore)
  return { config, configFilePath, configContent, secretStore, secretRedactor }
}

interface RunSuiteOptions {
  readonly retries?: number
  readonly variables?: Variables
  readonly setupHookVariables?: Record<string, string>
  // A test's own setup and teardown hooks, by the test's position in the suite.
  readonly memberHooks?: Record<number, { setup?: true; teardown?: true }>
  // Hook names whose run fails: `suite-setup`, `member-setup` or `member-teardown`.
  readonly failingHooks?: readonly string[]
}

function hookDefinition(name: string): HookDefinition {
  return {
    id: generateHookId(), name, runtime: 'node', file: `/hooks/${name}.js`,
    deps: [], timeout: 1000, network: false,
  }
}

async function runSuite(memberCount: number, options: RunSuiteOptions = {}) {
  const runId = generateRunId()
  const setupHook = hookDefinition('suite-setup')
  const memberSetupHook = hookDefinition('member-setup')
  const memberTeardownHook = hookDefinition('member-teardown')
  const written = Array.from({ length: memberCount }, (_, index) => {
    const hooks = options.memberHooks?.[index]
    return writeTest(`member-${index}.yaml`, `Member ${index}`, {
      ...(hooks?.setup ? { setup: [memberSetupHook.id] } : {}),
      ...(hooks?.teardown ? { teardown: [memberTeardownHook.id] } : {}),
    })
  })
  const { config, configFilePath, configContent, secretStore, secretRedactor } = writeConfig()
  const suiteFile = join(root, 'members.suite.yaml')
  writeFileSync(suiteFile, 'name: Shared suite\n')
  const withHook = options.setupHookVariables !== undefined || options.failingHooks?.includes('suite-setup') === true
  const withHooks = withHook || options.memberHooks !== undefined
  const suite = SuiteDefinitionSchema.parse({
    'suite-id': generateSuiteId(), name: 'Shared suite', target: 'fixture',
    tests: written.map(({ test, filePath }) => ({ test: basename(filePath), id: test['test-id'] })),
    ...(options.retries === undefined ? {} : { use: { retries: options.retries } }),
    ...(withHook ? { setup: [setupHook.id] } : {}),
  })
  const hookExecutor: HookExecutorPort = {
    execute: async (hook) => {
      boundary.order.push(`hook:${hook.name}`)
      const success = options.failingHooks?.includes(hook.name) !== true
      return {
        success, variables: hook.name === 'suite-setup' ? options.setupHookVariables ?? {} : {},
        output: '', stdout: '', stderr: '', duration: 1, ...(success ? {} : { error: `${hook.name} failed` }),
      }
    },
  }
  const resolvedHooks = new Map([setupHook, memberSetupHook, memberTeardownHook].map(hook => [hook.id, hook]))
  const produced = await produceSuiteRunMembers({
    config, configDir: root, configFilePath, configContent, runId,
    opts: { disableCache: true, reporter: ['console'] },
    effectiveLogLevel: 'silent', suiteFiles: [suiteFile], loadPlugins: async () => {},
    preflight: {
      definitions: new Map([[suiteFile, suite]]),
      preloadedTests: new Map(written.map(({ test, filePath, fileContent }) => [
        filePath, { fileContent, parseResult: { tests: [test], errors: [] } },
      ])),
      product: 'shared-state-fixture',
    },
    variableContext: {
      envFileVars: options.variables?.envFileVars ?? {},
      inlineVars: options.variables?.inlineVars ?? {},
      cliVars: options.variables?.cliVars ?? {},
      userRunAttributes: {}, secretStore, secretRedactor,
    },
    ...(withHooks ? { hooksContext: { resolvedHooks, sandboxOptions: { executor: hookExecutor } } } : {}),
  } as SuiteRunMemberProductionInput)
  return execute(produced, runId, configFilePath)
}

async function runPlainFiles(fileCount: number) {
  const runId = generateRunId()
  const written = Array.from({ length: fileCount }, (_, index) => writeTest(`plain-${index}.yaml`, `Plain ${index}`))
  const { config, configFilePath, configContent, secretStore, secretRedactor } = writeConfig()
  const inputs = {
    config, configDir: root, configFilePath, configContent,
    runtimeSecrets: { secretStore, connectionSecretStore: secretStore, secretRedactor, secretsFileMetadata: { path: null, status: 'missing' } },
    envFileVars: {}, inlineVars: {}, cliVars: {}, userRunAttributes: {},
    effectiveLogLevel: 'silent', resolvedHooks: new Map(),
    rawEnvFileContent: null, resolvedEnvFilePath: null,
  } as RunInvocationInputs
  const produced = await produceDirectRunMembers({
    inputs, bindings: written as never,
    opts: { disableCache: true, reporter: ['console'] },
  })
  return execute(produced, runId, configFilePath)
}

interface Finished {
  readonly testIndex: number
  readonly outcome: string
}

async function execute(produced: Produced, runId: string, configFilePath: string) {
  let verdict: string | undefined
  const warnings: { code: string; message: string }[] = []
  const finished: Finished[] = []
  const core = createRunInvocationCore({
    configPath: configFilePath, agentQaRoot: join(root, '.agent-qa'), executionContext: 'ci',
    mintRunId: () => runId, isMintedRunId: () => true,
    assembleRun: async context => {
      const assembly = await assembleCliRun({
        ...context, knowledgeRoot: produced.knowledgeRoot, secretRedactor: produced.secretRedactor,
        members: produced.members, executor: produced.executor, configDigests: produced.configDigests,
        product: produced.product, warn: () => {},
        ...(produced.groupAttempts === undefined ? {} : { groupAttempts: produced.groupAttempts }),
      })
      produced.applyAssembly(assembly)
      produced.bindKnowledge?.(assembly.buildOrdinal)
      return assembly.config
    },
    onSession: session => {
      session.subscribe(1, event => {
        if (event.type === 'verdict') verdict = (event.payload as { verdict?: string }).verdict
        if (event.type === 'runWarning') warnings.push(event.payload as { code: string; message: string })
        if (event.type === 'testFinished') {
          const { testIndex, outcome } = event.payload as Finished
          finished.push({ testIndex, outcome })
        }
      })
      produced.bindSession(session)
    },
  })
  try {
    await core.execute({})
  } finally {
    await produced.finalize?.()
  }
  return { verdict, warnings, finished }
}

function leakWarnings(warnings: readonly { code: string; message: string }[]) {
  return warnings.filter(({ code }) => code === 'member-leak-not-undone')
}

function rememberOnce(config: MemberRunConfig, key: string) {
  config.workingMemory?.capture([{ key, value: 'remembered', kind: 'code', provenance: 'observation' }])
}

it("hands every test of a suite one store, so a later test reads a value an earlier test's step set", async () => {
  boundary.onMember = (name, config) => {
    if (name === 'Member 0') config.variableStore?.set('ORDER_ID', 'from-a-step', 'step')
  }
  const { verdict } = await runSuite(2, { variables: { envFileVars: { ORDER_ID: 'from-the-env-file' } } })
  const [first, second] = boundary.handed
  expect(first?.store).toBeDefined()
  expect(second?.store).toBe(first?.store)
  expect(second?.values.ORDER_ID).toEqual({ value: 'from-a-step', source: 'step' })
  expect(verdict).toBe('passed')
})

it('starts the store with the env-file, inline, setup-hook and --var values, the later beating the earlier', async () => {
  await runSuite(1, {
    variables: {
      envFileVars: { A: 'env', B: 'env', C: 'env', D: 'env' },
      inlineVars: { B: 'inline', C: 'inline', D: 'inline' },
      cliVars: { D: 'cli' },
    },
    setupHookVariables: { C: 'hook', D: 'hook' },
  })
  expect(boundary.handed[0]?.values).toEqual({
    A: { value: 'env', source: 'env' },
    B: { value: 'inline', source: 'inline' },
    C: { value: 'hook', source: 'suite' },
    D: { value: 'cli', source: 'cli' },
  })
})

it("starts a suite's second attempt with a new store that holds nothing the first attempt wrote", async () => {
  boundary.failing.set('Member 1', 1)
  let written = false
  boundary.onMember = (name, config) => {
    if (name !== 'Member 0' || written) return
    written = true
    config.variableStore?.set('TOKEN', 'first-attempt', 'step')
  }
  const { verdict } = await runSuite(2, { retries: 1, variables: { envFileVars: { BASE: 'env' } } })
  expect(boundary.handed.map(({ name }) => name)).toEqual(['Member 0', 'Member 1', 'Member 0', 'Member 1'])
  const [firstA, firstB, secondA, secondB] = boundary.handed
  expect(firstB?.values.TOKEN?.value).toBe('first-attempt')
  expect(secondA?.store).toBeDefined()
  expect(secondA?.store).not.toBe(firstA?.store)
  expect(secondB?.store).toBe(secondA?.store)
  expect(secondA?.values).toEqual({ BASE: { value: 'env', source: 'env' } })
  expect(secondA?.store?.has('TOKEN')).toBe(false)
  expect(verdict).toBe('passed')
})

it("shares one working memory inside an attempt and starts the next attempt's empty", async () => {
  boundary.failing.set('Member 1', 1)
  let remembered = false
  boundary.onMember = (name, config) => {
    if (name !== 'Member 0' || remembered) return
    remembered = true
    rememberOnce(config, 'coupon')
  }
  await runSuite(2, { retries: 1 })
  expect(boundary.handed.map(({ memoryKeys }) => memoryKeys)).toEqual([[], ['coupon'], [], []])
  const memories = new Set(boundary.handed.map(({ memory }) => memory))
  expect(memories.size).toBe(1)
})

it("writes each attempt's working memory of a suite to its own file, the first holding what the first attempt remembered", async () => {
  boundary.failing.set('Member 1', 1)
  let runs = 0
  boundary.onMember = (name, config) => {
    if (name !== 'Member 0') return
    runs += 1
    rememberOnce(config, runs === 1 ? 'coupon' : 'basket')
  }
  await runSuite(2, { retries: 1 })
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

it('hands the re-run context only to the test that failed, with the attempt and its own failure', async () => {
  boundary.failing.set('Member 1', 1)
  await runSuite(2, { retries: 1 })
  expect(boundary.handed.map(({ rerun }) => rerun)).toEqual([
    undefined,
    undefined,
    undefined,
    { attempt: 1, previousFailureSummary: expect.stringContaining('Member 1 fails') },
  ])
})

it('hands no store to tests run as plain files in one command', async () => {
  await runPlainFiles(2)
  expect(boundary.handed.map(({ name }) => name)).toEqual(['Plain 0', 'Plain 1'])
  for (const handed of boundary.handed) expect(handed.store).toBeUndefined()
})

it("undoes what a suite's test set after each test's run, before that test's own teardown hooks", async () => {
  const { verdict } = await runSuite(3, { memberHooks: { 1: { teardown: true } } })
  expect(boundary.undo).toHaveBeenCalledTimes(3)
  expect(boundary.order.filter(step => step.startsWith('undo:') || step === 'hook:member-teardown')).toEqual([
    'undo:Member 0', 'undo:Member 1', 'hook:member-teardown', 'undo:Member 2',
  ])
  expect(verdict).toBe('passed')
})

it("neither sets up nor cleans up the suite's adapter between its tests, and hands every test that adapter", async () => {
  await runSuite(3)
  expect(boundary.order.filter(step => step === 'setup' || step === 'cleanup' || step.startsWith('undo:'))).toEqual([
    'setup', 'undo:Member 0', 'undo:Member 1', 'undo:Member 2', 'cleanup',
  ])
  expect(boundary.adapters).toBe(1)
  const [first, ...rest] = boundary.handed
  expect(first?.adapter).toBeDefined()
  for (const handed of rest) expect(handed.adapter).toBe(first?.adapter)
})

it('records one warning naming the test and the part an undo could not undo, and runs the next test', async () => {
  boundary.undo.mockImplementationOnce(async () => ({ notUndone: ['offline'] }))
  const { verdict, warnings, finished } = await runSuite(2)
  expect(leakWarnings(warnings)).toEqual([{
    code: 'member-leak-not-undone',
    message: 'After "Member 0", agent-qa could not undo: offline. The next test of this suite may be affected.',
  }])
  expect(boundary.handed.map(({ name }) => name)).toEqual(['Member 0', 'Member 1'])
  expect(finished.map(({ outcome }) => outcome)).toEqual(['passed', 'passed'])
  expect(verdict).toBe('passed')
})

it('records one warning with the error when the undo throws, and stops nothing', async () => {
  boundary.undo.mockImplementationOnce(async () => { throw new Error('the browser stopped answering') })
  const { verdict, warnings, finished } = await runSuite(2)
  const [warning, ...more] = leakWarnings(warnings)
  expect(more).toEqual([])
  expect(warning?.message).toContain('After "Member 0"')
  expect(warning?.message).toContain('the browser stopped answering')
  expect(boundary.undo).toHaveBeenCalledTimes(2)
  expect(finished.map(({ outcome }) => outcome)).toEqual(['passed', 'passed'])
  expect(verdict).toBe('passed')
})

it("calls no undo for a test that ended with the suite's setup failure", async () => {
  const { verdict } = await runSuite(2, { failingHooks: ['suite-setup'] })
  expect(boundary.handed).toEqual([])
  expect(boundary.undo).not.toHaveBeenCalled()
  expect(verdict).toBe('failed')
})

it('calls no undo for a test whose own setup hook failed', async () => {
  const { verdict } = await runSuite(2, { memberHooks: { 1: { setup: true } }, failingHooks: ['member-setup'] })
  expect(boundary.order.filter(step => step.startsWith('undo:'))).toEqual(['undo:Member 0'])
  expect(verdict).toBe('failed')
})

it('runs a suite whose adapter has no undo without calling one or warning', async () => {
  boundary.withoutUndo = true
  const { verdict, warnings } = await runSuite(2)
  expect(boundary.handed.map(({ name }) => name)).toEqual(['Member 0', 'Member 1'])
  expect(leakWarnings(warnings)).toEqual([])
  expect(verdict).toBe('passed')
})

it('calls no undo for tests run as plain files', async () => {
  await runPlainFiles(2)
  expect(boundary.handed.map(({ name }) => name)).toEqual(['Plain 0', 'Plain 1'])
  expect(boundary.undo).not.toHaveBeenCalled()
})
