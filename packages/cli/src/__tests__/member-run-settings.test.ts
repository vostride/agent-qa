import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateRunId, generateSuiteId, generateTestId } from '@vostride/agent-qa-ids'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-runner'
import type { TestResult } from '@vostride/agent-qa-runner'
import { createRunInvocationCore } from '@vostride/agent-qa-agent-local'
import { SuiteDefinitionSchema, TestDefinitionSchema } from '@vostride/agent-qa-core'
import { produceDirectRunMembers, produceSuiteRunMembers } from '../commands/run.js'
import type { RunInvocationInputs, SuiteRunMemberProductionInput } from '../commands/run.js'
import { assembleCliRun } from '../composition/run-assembly.js'
import { resolveMemberRunSettings } from '../commands/member-run-settings.js'

const boundary = vi.hoisted(() => ({
  member: vi.fn(),
  timeouts: vi.fn(),
  result: vi.fn(),
  execute: vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true })),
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
      boundary.member(args[1].retries)
      boundary.timeouts(args[1].timeouts)
      const result = await original.runMemberTest(...args)
      boundary.result(result)
      return result
    },
  }
})
vi.mock('@vostride/agent-qa-web', () => ({
  WebPlatformAdapter: class {
    platform = 'web' as const
    recording = { start: async () => ({}), stop: async () => undefined }
    async setup() {}
    async cleanup() {}
    async navigate() {}
    execute = boundary.execute
  },
}))

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-qa-member-settings-'))
  vi.clearAllMocks()
  boundary.execute.mockImplementation(async () => ({ success: true }))
  for (const key of ['AGENT_QA_LLM_MODEL', 'AGENT_QA_LLM_PROVIDER']) vi.stubEnv(key, '')
  vi.stubEnv('AGENT_QA_RUN_ID', undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

type Produced = Awaited<ReturnType<typeof produceDirectRunMembers>>

function writeTest(fileName: string, name: string, use: Record<string, unknown> | undefined) {
  const filePath = join(root, fileName)
  const test = TestDefinitionSchema.parse({
    'test-id': generateTestId(), name, target: 'fixture',
    ...(use === undefined ? {} : { use }),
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
    use: { llm: 'fixture', cache: false, timeout: { step: 1000, test: 5000 }, ...projectUse },
    services: { logging: { level: 'silent' }, recording: { enabled: false } },
    knowledge: { dir: 'knowledge' },
  } as unknown as RunInvocationInputs['config']
  const configContent = JSON.stringify(config)
  writeFileSync(configFilePath, configContent)
  const secretStore = SecretStore.fromEnvContent('')
  const secretRedactor = new SecretRedactor(secretStore)
  return { config, configFilePath, configContent, secretStore, secretRedactor }
}

async function runDirect(testUse: Record<string, unknown> | undefined, projectUse: Record<string, unknown> = {}) {
  const runId = generateRunId()
  const { test, filePath, fileContent } = writeTest('one.yaml', 'Retry fixture', testUse)
  const { config, configFilePath, configContent, secretStore, secretRedactor } = writeConfig(projectUse)
  const inputs = {
    config, configDir: root, configFilePath, configContent,
    runtimeSecrets: { secretStore, connectionSecretStore: secretStore, secretRedactor, secretsFileMetadata: { path: null, status: 'missing' } },
    envFileVars: {}, inlineVars: {}, cliVars: {}, userRunAttributes: {},
    effectiveLogLevel: 'silent', resolvedHooks: new Map(),
    rawEnvFileContent: null, resolvedEnvFilePath: null,
  } as RunInvocationInputs
  const produced = await produceDirectRunMembers({
    inputs, bindings: [{ test, filePath, fileContent }] as never, opts: { disableCache: true, reporter: ['console'] },
  })
  await execute(produced, runId, configFilePath)
}

async function runSuite(
  memberUses: Array<Record<string, unknown> | undefined>,
  suiteUse?: Record<string, unknown>,
  projectUse: Record<string, unknown> = {},
) {
  const runId = generateRunId()
  const members = memberUses.map((use, index) => writeTest(`member-${index}.yaml`, `Member ${index}`, use))
  const { config, configFilePath, configContent, secretStore, secretRedactor } = writeConfig(projectUse)
  const suiteFile = join(root, 'members.suite.yaml')
  writeFileSync(suiteFile, 'name: Member settings suite\n')
  const suite = SuiteDefinitionSchema.parse({
    'suite-id': generateSuiteId(), name: 'Member settings suite', target: 'fixture',
    tests: members.map(({ test, filePath }) => ({ test: basename(filePath), id: test['test-id'] })),
    ...(suiteUse === undefined ? {} : { use: suiteUse }),
  })
  const produced = await produceSuiteRunMembers({
    config, configDir: root, configFilePath, configContent, runId,
    opts: { disableCache: true, reporter: ['console'] },
    effectiveLogLevel: 'silent', suiteFiles: [suiteFile], loadPlugins: async () => {},
    preflight: {
      definitions: new Map([[suiteFile, suite]]),
      preloadedTests: new Map(members.map(({ test, filePath, fileContent }) => [
        filePath, { fileContent, parseResult: { tests: [test], errors: [] } },
      ])),
      product: 'retry-fixture',
    },
    variableContext: { envFileVars: {}, inlineVars: {}, cliVars: {}, userRunAttributes: {}, secretStore, secretRedactor },
  } as SuiteRunMemberProductionInput)
  await execute(produced, runId, configFilePath)
}

async function execute(produced: Produced, runId: string, configFilePath: string) {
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
  try {
    await core.execute({})
    expect(produced.takeFrameworkError()).toBeUndefined()
  } finally {
    await produced.finalize?.()
  }
}

it("hands the runner the retry count from a test file's own use block", async () => {
  await runDirect({ retries: 1 })
  expect(boundary.member).toHaveBeenCalledExactlyOnceWith(1)
})

it("hands the runner the project's retry count when the test sets none, and 0 when neither does", async () => {
  await runDirect(undefined, { retries: 2 })
  expect(boundary.member).toHaveBeenLastCalledWith(2)
  await runDirect(undefined)
  expect(boundary.member).toHaveBeenLastCalledWith(0)
})

it('retries a test that fails once and reports it passed after one retry', async () => {
  boundary.execute.mockImplementationOnce(async () => ({ success: false, error: 'first attempt fails' }))
  await runDirect({ retries: 1 })
  expect(boundary.execute).toHaveBeenCalledTimes(2)
  const result = boundary.result.mock.calls[0]?.[0] as TestResult
  expect(result.status).toBe('passed')
  expect(result.retryCount).toBe(1)
})

it("hands each suite member its own retry count, else the suite's", async () => {
  await runSuite([{ retries: 2 }, undefined], { retries: 1 })
  expect(boundary.member.mock.calls).toEqual([[2], [1]])
})

it("hands a suite member the project's retry count when neither the suite nor the member sets one", async () => {
  await runSuite([undefined], undefined, { retries: 3 })
  expect(boundary.member).toHaveBeenCalledExactlyOnceWith(3)
})

it('hands a suite member 0 when no file sets a retry count', async () => {
  await runSuite([undefined])
  expect(boundary.member).toHaveBeenCalledExactlyOnceWith(0)
})

it("hands each suite member its own test timeout, else the suite's, and the suite's step and navigation timeouts", async () => {
  await runSuite([{ timeout: { test: '3s', step: '2s' } }, undefined], { timeout: { test: '10s' } })
  const [first, second] = boundary.timeouts.mock.calls.map(([timeouts]) => timeouts)
  expect(first.test).toBe(3000)
  expect(second.test).toBe(10000)
  expect(first.step).toBe(second.step)
  expect(first.step).not.toBe(2000)
  expect(first.navigation).toBe(second.navigation)
})

it("hands a suite member the suite path's default test timeout when no file sets one", async () => {
  await runSuite([undefined], undefined, { timeout: { step: 1000 } })
  expect(boundary.timeouts.mock.calls[0]?.[0].test).toBe(120000)
})

it('answers no test timeout when the merge holds none or one that is not a positive number', () => {
  expect(resolveMemberRunSettings({}, {})).not.toHaveProperty('testTimeout')
  for (const test of [0, -1000, '3s', Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(resolveMemberRunSettings({ test: { timeout: { test } } }, {})).not.toHaveProperty('testTimeout')
  }
  expect(resolveMemberRunSettings({ suite: { timeout: { test: 10000 } }, test: { timeout: { test: 3000 } } }, {}))
    .toEqual({ retries: 0, testTimeout: 3000 })
})

it('answers 0 for a retry count that is not a whole number of 0 or more', () => {
  for (const retries of ['2', 1.5, -1]) {
    expect(resolveMemberRunSettings({ test: { retries } }, {})).toEqual({ retries: 0 })
  }
  expect(resolveMemberRunSettings({ project: { retries: 3 } }, {})).toEqual({ retries: 3 })
})
