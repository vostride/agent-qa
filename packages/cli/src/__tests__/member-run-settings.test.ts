import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateRunId, generateSuiteId, generateTestId } from '@vostride/agent-qa-ids'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-runner'
import type { TestResult } from '@vostride/agent-qa-runner'
import { createRunInvocationCore } from '@vostride/agent-qa-agent-local'
import { SuiteDefinitionSchema, TestDefinitionSchema } from '@vostride/agent-qa-core'
import { DEFAULT_VIDEO_MODE, VIDEO_MODES } from '@vostride/agent-qa-schema'
import { createRunCommand, produceDirectRunMembers, produceSuiteRunMembers } from '../commands/run.js'
import type { RunInvocationInputs, RunOptions, SuiteRunMemberProductionInput } from '../commands/run.js'
import { assembleCliRun } from '../composition/run-assembly.js'
import { resolveMemberRunSettings } from '../commands/member-run-settings.js'

const boundary = vi.hoisted(() => ({
  member: vi.fn(),
  timeouts: vi.fn(),
  video: vi.fn(),
  setups: vi.fn(),
  start: vi.fn(async () => ({})),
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
      boundary.video(args[1].video)
      const result = await original.runMemberTest(...args)
      boundary.result(result)
      return result
    },
  }
})
vi.mock('@vostride/agent-qa-web', () => ({
  WebPlatformAdapter: class {
    platform = 'web' as const
    recording = { start: boundary.start, stop: async () => undefined }
    setup = boundary.setups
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
    services: { logging: { level: 'silent' } },
    knowledge: { dir: 'knowledge' },
  } as unknown as RunInvocationInputs['config']
  const configContent = JSON.stringify(config)
  writeFileSync(configFilePath, configContent)
  const secretStore = SecretStore.fromEnvContent('')
  const secretRedactor = new SecretRedactor(secretStore)
  return { config, configFilePath, configContent, secretStore, secretRedactor }
}

async function runDirect(
  testUse: Record<string, unknown> | undefined,
  projectUse: Record<string, unknown> = {},
  flags: RunOptions = {},
) {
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
    inputs, bindings: [{ test, filePath, fileContent }] as never,
    opts: { disableCache: true, reporter: ['console'], ...flags },
  })
  await execute(produced, runId, configFilePath)
}

async function runSuite(
  memberUses: Array<Record<string, unknown> | undefined>,
  suiteUse?: Record<string, unknown>,
  projectUse: Record<string, unknown> = {},
  flags: RunOptions = {},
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
    opts: { disableCache: true, reporter: ['console'], ...flags },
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
        ...(produced.groupAttempts === undefined ? {} : { groupAttempts: produced.groupAttempts }),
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

it('hands every suite member 0 retries when the suite and a member set a count', async () => {
  await runSuite([{ retries: 2 }, undefined], { retries: 1 })
  expect(boundary.member.mock.calls).toEqual([[0], [0]])
})

it('hands a suite member 0 retries when only the project sets a count', async () => {
  await runSuite([undefined], undefined, { retries: 3 })
  expect(boundary.member).toHaveBeenCalledExactlyOnceWith(0)
})

it('hands a suite member 0 retries when no file sets a count', async () => {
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
    .toEqual({ retries: 0, video: 'always', testTimeout: 3000 })
})

it('answers 0 for a retry count that is not a whole number of 0 or more', () => {
  for (const retries of ['2', 1.5, -1]) {
    expect(resolveMemberRunSettings({ test: { retries } }, {})).toEqual({ retries: 0, video: 'always' })
  }
  expect(resolveMemberRunSettings({ project: { retries: 3 } }, {})).toEqual({ retries: 3, video: 'always' })
})

const recordingSetup = () => ({ enabled: true, videoDir: join(root, '.agent-qa', 'recording-staging') })
const setupRecording = () => boundary.setups.mock.calls[0]?.[0].recording

for (const path of ['suite', 'direct'] as const) {
  const run = (
    use: Record<string, unknown> | undefined,
    projectUse: Record<string, unknown> = {},
    flags: RunOptions = {},
  ) => path === 'direct' ? runDirect(use, projectUse, flags) : runSuite([use], undefined, projectUse, flags)

  it(`on the ${path} path, hands the runner always and records when no file sets a video mode`, async () => {
    await run(undefined)
    expect(boundary.video).toHaveBeenCalledExactlyOnceWith('always')
    expect(setupRecording()).toEqual(recordingSetup())
    expect(boundary.start).toHaveBeenCalledOnce()
  })

  it(`on the ${path} path, a project set to never records nothing and sets the adapter up without recording`, async () => {
    await run(undefined, { video: 'never' })
    expect(boundary.video).toHaveBeenCalledExactlyOnceWith('never')
    expect(boundary.setups).toHaveBeenCalled()
    expect(setupRecording()).toBeUndefined()
    expect(boundary.start).not.toHaveBeenCalled()
  })

  it(`on the ${path} path, a test that sets always in a project set to never is recorded`, async () => {
    await run({ video: 'always' }, { video: 'never' })
    expect(boundary.video).toHaveBeenCalledExactlyOnceWith('always')
    expect(setupRecording()).toEqual(recordingSetup())
    expect(boundary.start).toHaveBeenCalledOnce()
  })

  it(`on the ${path} path, --video never beats a test's own always and records nothing`, async () => {
    await run({ video: 'always' }, {}, { video: 'never' })
    expect(boundary.video).toHaveBeenCalledExactlyOnceWith('never')
    expect(setupRecording()).toBeUndefined()
    expect(boundary.start).not.toHaveBeenCalled()
  })

  it(`on the ${path} path, --video always in a project set to never records and hands the member always`, async () => {
    await run(undefined, { video: 'never' }, { video: 'always' })
    expect(boundary.video).toHaveBeenCalledExactlyOnceWith('always')
    expect(setupRecording()).toEqual(recordingSetup())
    expect(boundary.start).toHaveBeenCalledOnce()
  })
}

it('--video sets the video option to each of its values, and leaves it absent when not given', () => {
  for (const [argv, expected] of [
    [[], undefined],
    [['--video', 'always'], 'always'],
    [['--video', 'on-failure'], 'on-failure'],
    [['--video', 'never'], 'never'],
  ] as const) {
    const command = createRunCommand().exitOverride().action(() => {})
    command.parse([...argv], { from: 'user' })
    expect(command.opts().video).toBe(expected)
  }
})

it('--video refuses any other value and lists the three it takes', () => {
  const command = createRunCommand()
    .exitOverride()
    .configureOutput({ writeErr: () => {} })
    .action(() => {})
  expect(() => command.parse(['--video', 'sometimes'], { from: 'user' }))
    .toThrow(expect.objectContaining({
      code: 'commander.invalidArgument',
      message: expect.stringContaining('always, on-failure, never'),
    }))
})

it("hands each suite member its own video mode, else the suite's, and records when any member wants video", async () => {
  await runSuite([{ video: 'never' }, undefined], { video: 'on-failure' })
  expect(boundary.video.mock.calls).toEqual([['never'], ['on-failure']])
  expect(setupRecording()).toEqual(recordingSetup())
  expect(boundary.start).toHaveBeenCalledOnce()
})

it("in a project set to never, a suite member that sets always is recorded alone", async () => {
  await runSuite([{ video: 'always' }, undefined], undefined, { video: 'never' })
  expect(boundary.video.mock.calls).toEqual([['always'], ['never']])
  expect(setupRecording()).toEqual(recordingSetup())
  expect(boundary.start).toHaveBeenCalledOnce()
})

it("on the direct path, a test's own video mode beats the project's", async () => {
  await runDirect({ video: 'on-failure' }, { video: 'never' })
  expect(boundary.video).toHaveBeenCalledExactlyOnceWith('on-failure')
})

it('answers each video mode the merge holds, and the default for any other value', () => {
  for (const video of VIDEO_MODES) {
    expect(resolveMemberRunSettings({ project: { video } }, {}).video).toBe(video)
  }
  for (const video of [undefined, 'on', 'off', true, false, 1]) {
    expect(resolveMemberRunSettings({ test: { video } }, {}).video).toBe(DEFAULT_VIDEO_MODE)
  }
  expect(resolveMemberRunSettings({ project: { video: 'never' }, suite: { video: 'always' }, test: { video: 'on-failure' } }, {}).video)
    .toBe('on-failure')
})
