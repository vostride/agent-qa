import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateHookId, generateRunId, generateSuiteId, generateTestId } from '@vostride/agent-qa-ids'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-runner'
import type { HookDefinition, HookExecutorPort } from '@vostride/agent-qa-runner'
import { createRunInvocationCore } from '@vostride/agent-qa-agent-local'
import { SuiteDefinitionSchema, TestDefinitionSchema } from '@vostride/agent-qa-core'
import type { RunEventEnvelope, RunSession } from '@vostride/agent-qa-schema'
import { produceSuiteRunMembers } from '../commands/run.js'
import type { RunInvocationInputs, SuiteRunMemberProductionInput } from '../commands/run.js'
import { assembleCliRun } from '../composition/run-assembly.js'

const boundary = vi.hoisted(() => ({
  member: vi.fn(),
  setups: vi.fn(async () => undefined),
  cleanup: vi.fn(async () => undefined),
  start: vi.fn(async () => ({})),
  capture: vi.fn(async () => ({ cookies: [], origins: [] })),
  leaseEnd: vi.fn(async () => undefined),
  execute: vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true })),
  // Member name to the number of runs still to fail.
  failing: new Map<string, number>(),
  current: '',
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
  },
}))

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-qa-suite-retry-'))
  vi.clearAllMocks()
  boundary.failing.clear()
  boundary.current = ''
  boundary.log.length = 0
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

function writeConfig(projectUse: Record<string, unknown>) {
  const configFilePath = join(root, 'agent-qa.config.yaml')
  const config = {
    workspace: { testMatch: ['*.yaml'], suiteMatch: ['*.suite.yaml'], testPathIgnore: [] },
    registry: {
      llms: [{ name: 'fixture', provider: 'openai-compatible', model: 'gpt-4o', baseURL: 'http://127.0.0.1:1/v1' }],
      targets: { fixture: { platform: 'web', product: 'retry-fixture' } },
    },
    use: { llm: 'fixture', cache: false, video: 'never', timeout: { step: 1000, test: 5000 }, ...projectUse },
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
  readonly suite?: SuiteShape
  readonly projectUse?: Record<string, unknown>
  readonly hooks?: readonly HookDefinition[]
  readonly hookExecutor?: HookExecutorPort['execute']
}

async function runSuite(members: readonly Member[], options: RunSuiteOptions = {}) {
  const runId = generateRunId()
  const written = members.map((member, index) => writeTest(index, member))
  const { config, configFilePath, configContent, secretStore, secretRedactor } = writeConfig(options.projectUse ?? {})
  const suiteFile = join(root, 'members.suite.yaml')
  writeFileSync(suiteFile, 'name: Retried suite\n')
  const suite = SuiteDefinitionSchema.parse({
    'suite-id': generateSuiteId(), name: 'Retried suite', target: 'fixture',
    tests: written.map(({ test, filePath }) => ({ test: basename(filePath), id: test['test-id'] })),
    ...options.suite,
  })
  const hookExecutor: HookExecutorPort = {
    execute: options.hookExecutor ?? (async (definition) => {
      boundary.log.push(`hook:${definition.name}`)
      return { success: true, variables: {}, output: '', stdout: '', stderr: '', duration: 1 }
    }),
  }
  const produced = await produceSuiteRunMembers({
    config, configDir: root, configFilePath, configContent, runId,
    opts: { disableCache: true, reporter: ['console'] },
    effectiveLogLevel: 'silent', suiteFiles: [suiteFile], loadPlugins: async () => {},
    preflight: {
      definitions: new Map([[suiteFile, suite]]),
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
  } as SuiteRunMemberProductionInput)
  return execute(produced, runId, configFilePath)
}

// The session of the run in progress, for a hook that cancels it.
const runSessions: RunSession[] = []

async function execute(produced: Produced, runId: string, configFilePath: string) {
  const events: RunEventEnvelope[] = []
  let session: RunSession | undefined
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
    onSession: started => {
      session = started
      runSessions.push(started)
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
  return { verdict: verdict?.verdict, events, session }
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
