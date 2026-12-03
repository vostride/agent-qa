import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateRunId, generateTestId } from '@vostride/agent-qa-ids'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-runner'
import type { TestResult } from '@vostride/agent-qa-runner'
import { createRunInvocationCore } from '@vostride/agent-qa-agent-local'
import { TestDefinitionSchema } from '@vostride/agent-qa-core'
import { produceDirectRunMembers } from '../commands/run.js'
import type { RunInvocationInputs } from '../commands/run.js'
import { assembleCliRun } from '../composition/run-assembly.js'
import { resolveMemberRunSettings } from '../commands/member-run-settings.js'

const boundary = vi.hoisted(() => ({
  member: vi.fn(),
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

async function runDirect(testUse: Record<string, unknown> | undefined, projectUse: Record<string, unknown> = {}) {
  const runId = generateRunId()
  const filePath = join(root, 'one.yaml')
  const configFilePath = join(root, 'agent-qa.config.yaml')
  const test = TestDefinitionSchema.parse({
    'test-id': generateTestId(), name: 'Retry fixture', target: 'fixture',
    ...(testUse === undefined ? {} : { use: testUse }),
    steps: ['{{appium: mobile: scroll, direction: down}}'],
  })
  const fileContent = JSON.stringify(test)
  writeFileSync(filePath, fileContent)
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

it('answers 0 for a retry count that is not a whole number of 0 or more', () => {
  for (const retries of ['2', 1.5, -1]) {
    expect(resolveMemberRunSettings({ test: { retries } }, {})).toEqual({ retries: 0 })
  }
  expect(resolveMemberRunSettings({ project: { retries: 3 } }, {})).toEqual({ retries: 3 })
})
