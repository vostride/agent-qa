import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateRunId, generateTestId } from '@vostride/agent-qa-ids'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-runner'
import type { TestResult, WorkingMemoryPort } from '@vostride/agent-qa-runner'
import { createRunInvocationCore } from '@vostride/agent-qa-agent-local'
import { TestDefinitionSchema } from '@vostride/agent-qa-core'
import { produceDirectRunMembers } from '../commands/run.js'
import type { RunInvocationInputs } from '../commands/run.js'
import { assembleCliRun } from '../composition/run-assembly.js'

interface Handed {
  readonly name: string
  readonly memory: WorkingMemoryPort | undefined
  readonly memoryKeys: string[]
}

const boundary = vi.hoisted(() => ({
  handed: [] as Handed[],
  results: [] as TestResult[],
  memory: undefined as WorkingMemoryPort | undefined,
  current: '',
  // Runs as a step reaches the adapter, with the memory of the test under way.
  onStep: undefined as ((name: string, memory: WorkingMemoryPort | undefined) => { success: boolean; error?: string }) | undefined,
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
      boundary.memory = config.workingMemory
      boundary.handed.push({
        name: member.name,
        memory: config.workingMemory,
        memoryKeys: config.workingMemory?.entries().map(entry => entry.key) ?? [],
      })
      const result = await original.runMemberTest(...args)
      boundary.results.push(result)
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
    async execute() {
      return boundary.onStep?.(boundary.current, boundary.memory) ?? { success: true }
    }
  },
}))

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-qa-direct-retry-'))
  boundary.handed.length = 0
  boundary.results.length = 0
  boundary.memory = undefined
  boundary.current = ''
  boundary.onStep = undefined
  for (const key of ['AGENT_QA_LLM_MODEL', 'AGENT_QA_LLM_PROVIDER']) vi.stubEnv(key, '')
  vi.stubEnv('AGENT_QA_RUN_ID', undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function writeTest(fileName: string, name: string, use?: Record<string, unknown>) {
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

async function runFiles(tests: Array<{ name: string; use?: Record<string, unknown> }>) {
  const runId = generateRunId()
  const written = tests.map(({ name, use }, index) => writeTest(`test-${index}.yaml`, name, use))
  const configFilePath = join(root, 'agent-qa.config.yaml')
  const config = {
    workspace: { testMatch: ['*.yaml'], suiteMatch: ['*.suite.yaml'], testPathIgnore: [] },
    registry: {
      llms: [{ name: 'fixture', provider: 'openai-compatible', model: 'gpt-4o', baseURL: 'http://127.0.0.1:1/v1' }],
      targets: { fixture: { platform: 'web', product: 'direct-retry-fixture' } },
    },
    use: { llm: 'fixture', cache: false, video: 'never', timeout: { step: 1000, test: 5000 } },
    services: { logging: { level: 'silent' } },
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
  try {
    await core.execute({})
    expect(produced.takeFrameworkError()).toBeUndefined()
  } finally {
    await produced.finalize?.()
  }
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
