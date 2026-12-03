import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateRunId, generateSuiteId, generateTestId } from '@vostride/agent-qa-ids'
import { SecretRedactor, SecretStore, makeScreenState } from '@vostride/agent-qa-runner'
import { createRunInvocationCore } from '@vostride/agent-qa-agent-local'
import type { RunEventEnvelope } from '@vostride/agent-qa-schema'
import { asRunId } from '@vostride/agent-qa-schema'
import { produceDirectRunMembers, produceSuiteRunMembers } from '../commands/run.js'
import type { RunInvocationInputs, SuiteRunMemberProductionInput } from '../commands/run.js'
import { assembleCliRun } from '../composition/run-assembly.js'
import { closeTestRunRecords } from '../composition/__tests__/in-process-run-fixture.js'

const composition = vi.hoisted(() => ({
  createCtrlSession: undefined as unknown as ReturnType<typeof vi.fn>,
  buildMemberRunConfig: undefined as unknown as ReturnType<typeof vi.fn>,
  adapters: [] as unknown[],
}))

vi.mock('@vostride/agent-qa-agent-local', async (importOriginal) => {
  const real = await importOriginal<typeof import('@vostride/agent-qa-agent-local')>()
  composition.createCtrlSession = vi.fn(real.createCtrlSession)
  composition.buildMemberRunConfig = vi.fn(real.buildMemberRunConfig)
  return {
    ...real,
    createCtrlSession: composition.createCtrlSession,
    buildMemberRunConfig: composition.buildMemberRunConfig,
  }
})
vi.mock('../llm-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../llm-utils.js')>()),
  resolveModelAuth: async () => ({
    kind: 'unauthenticated',
    credentialKey: 'fixture',
    provider: 'openai-compatible',
    optional: true,
    message: 'fixture',
  }),
}))
vi.mock('@vostride/agent-qa-web', () => ({
  WebPlatformAdapter: class {
    platform = 'web' as const
    constructor() {
      composition.adapters.push(this)
    }
    async setup() {}
    async cleanup() {}
    async navigate() {}
    async observe() {
      return makeScreenState()
    }
    async execute() {
      return { success: true }
    }
  },
}))

function modelAnswer(planning: boolean) {
  const reasoning = 'Button clicked'
  return {
    id: 'chat-synthetic',
    created: 1,
    model: planning ? 'reported-planner' : 'reported-verifier',
    choices: [
      {
        index: 0,
        finish_reason: planning ? 'tool_calls' : 'stop',
        message: planning
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call-synthetic',
                  type: 'function',
                  function: {
                    name: 'web_click',
                    arguments: JSON.stringify({
                      ref: 'e2',
                      reasoning: 'Click the button',
                      confidence: 1,
                      stepComplete: true,
                      doesActionAdvanceUsTowardsGoal: true,
                    }),
                  },
                },
              ],
            }
          : {
              role: 'assistant',
              content: JSON.stringify({
                conditions: [
                  {
                    quote: 'Click Log in',
                    verdict: 'met',
                    needs: 'none',
                    controlRef: '',
                    file: { name: '', match: 'none', text: '' },
                    citations: [{ source: 'action', quote: '→ success' }],
                    reasoning,
                  },
                ],
                dialogs: [],
                isAppError: false,
                reasoning,
              }),
            },
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 7 },
  }
}

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-qa-one-session-'))
  composition.createCtrlSession.mockClear()
  composition.buildMemberRunConfig.mockClear()
  composition.adapters.length = 0
  vi.stubEnv('AGENT_QA_LLM_MODEL', '')
  vi.stubEnv('AGENT_QA_LLM_PROVIDER', '')
  vi.stubEnv('AGENT_QA_RUN_ID', '')
  delete process.env.AGENT_QA_RUN_ID
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    const request = JSON.parse(String(init.body))
    const planning =
      Array.isArray(request.tools) &&
      request.tools.some(
        (tool: { function: { name: string } }) => tool.function.name === 'web_click',
      )
    return new Response(JSON.stringify(modelAnswer(planning)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
})
afterEach(() => {
  closeTestRunRecords()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function run(door: 'direct' | 'suite', memberCount: number) {
  const project = mkdtempSync(join(root, 'run-'))
  const runId = asRunId(generateRunId())
  const suiteFile = join(project, 'members.suite.yaml')
  const configFilePath = join(project, 'agent-qa.config.yaml')
  const members = Array.from({ length: memberCount }, (_, i) => {
    const filePath = join(project, `member-${i}.yaml`)
    const test = {
      'test-id': generateTestId(),
      name: `Log in ${i}`,
      target: 'fixture',
      steps: [{ step: 'Click Log in' }],
    }
    const fileContent = JSON.stringify(test)
    writeFileSync(filePath, fileContent)
    return { test, filePath, fileContent, name: `member-${i}.yaml` }
  })
  writeFileSync(suiteFile, 'name: Members suite\n')
  const config = {
    workspace: { testMatch: ['member-*.yaml'], suiteMatch: ['*.suite.yaml'], testPathIgnore: [] },
    registry: {
      llms: [
        {
          name: 'fixture',
          provider: 'openai-compatible',
          model: 'gpt-4o',
          baseURL: 'https://one-session-fixture.invalid/v1',
        },
      ],
      targets: {
        fixture: { platform: 'web', product: 'one-session-fixture', environment: 'local' },
      },
    },
    use: {
      llm: 'fixture',
      cache: false,
      planner: { maxPlanningTurns: 1 },
      logCapture: { console: false, network: false },
      timeout: { step: 5000, test: 10000 },
    },
    services: { logging: { level: 'silent' } },
    knowledge: { dir: 'knowledge' },
  } as unknown as RunInvocationInputs['config']
  const configContent = JSON.stringify(config)
  writeFileSync(configFilePath, configContent)
  const secretStore = SecretStore.fromEnvContent('')
  const secretRedactor = new SecretRedactor(secretStore)
  const inputs = {
    config,
    configDir: project,
    configFilePath,
    configContent,
    runtimeSecrets: {
      secretStore,
      connectionSecretStore: secretStore,
      secretRedactor,
      secretsFileMetadata: { path: null, status: 'missing' },
    },
    envFileVars: {},
    inlineVars: {},
    cliVars: {},
    userRunAttributes: {},
    effectiveLogLevel: 'silent',
    resolvedHooks: new Map(),
    rawEnvFileContent: null,
    resolvedEnvFilePath: null,
    discovered: { tests: members.map((member) => member.filePath), suites: [] },
    loadPlugins: async () => {},
  } as unknown as RunInvocationInputs
  const opts = { disableCache: true, reporter: ['console'] }
  const produced =
    door === 'direct'
      ? await produceDirectRunMembers({
          inputs,
          bindings: members.map(({ test, filePath, fileContent }) => ({
            test,
            filePath,
            fileContent,
          })) as never,
          opts,
        })
      : await produceSuiteRunMembers({
          config,
          configDir: project,
          configFilePath,
          configContent,
          runId,
          opts,
          effectiveLogLevel: 'silent',
          suiteFiles: [suiteFile],
          loadPlugins: async () => {},
          preflight: {
            definitions: new Map([
              [
                suiteFile,
                {
                  'suite-id': generateSuiteId(),
                  name: 'Members suite',
                  target: 'fixture',
                  tests: members.map((member) => ({
                    test: member.name,
                    id: member.test['test-id'],
                  })),
                },
              ],
            ]),
            preloadedTests: new Map(
              members.map((member) => [
                member.filePath,
                {
                  fileContent: member.fileContent,
                  parseResult: { tests: [member.test], errors: [] },
                },
              ]),
            ),
            product: 'one-session-fixture',
          },
          variableContext: {
            envFileVars: {},
            inlineVars: {},
            cliVars: {},
            userRunAttributes: {},
            secretStore,
            secretRedactor,
          },
        } as SuiteRunMemberProductionInput)
  const events: RunEventEnvelope[] = []
  const core = createRunInvocationCore({
    configPath: configFilePath,
    agentQaRoot: join(project, '.agent-qa'),
    executionContext: 'ci',
    mintRunId: () => runId,
    isMintedRunId: () => true,
    assembleRun: async (context) => {
      const assembly = await assembleCliRun({
        ...context,
        knowledgeRoot: produced.knowledgeRoot,
        secretRedactor: produced.secretRedactor,
        members: produced.members,
        executor: produced.executor,
        configDigests: produced.configDigests,
        product: produced.product,
        warn: () => {},
      })
      produced.applyAssembly(assembly)
      produced.bindKnowledge?.(assembly.buildOrdinal)
      return assembly.config
    },
    onSession: (session) => {
      produced.bindSession(session)
      session.subscribe(1, (event) => {
        events.push(event)
      })
    },
  })
  await core.execute({})
  await produced.finalize?.()
  expect(produced.takeFrameworkError()).toBeUndefined()
  return events
    .filter((event) => event.type === 'stepFinalized')
    .map((event) => (event.payload as { status: string }).status)
}

function sessionsBuilt(): unknown[] {
  return composition.createCtrlSession.mock.results.map((result) => result.value)
}

function memberInputs(): { adapter: unknown; session?: unknown }[] {
  return composition.buildMemberRunConfig.mock.calls.map(
    (call) => call[0] as { adapter: unknown; session?: unknown },
  )
}

describe('agent-qa run builds one session per adapter', () => {
  it(
    'a suite run with two members builds one session, and both member configs carry it',
    async () => {
      expect(await run('suite', 2)).toEqual(['passed', 'passed'])
      expect(sessionsBuilt()).toHaveLength(1)
      const inputs = memberInputs()
      expect(inputs).toHaveLength(2)
      expect(inputs[0]!.session).toBe(sessionsBuilt()[0])
      expect(inputs[1]!.session).toBe(sessionsBuilt()[0])
    },
  )

  it(
    'a direct run of one test builds one session for its adapter, and its member config carries it',
    async () => {
      expect(await run('direct', 1)).toEqual(['passed'])
      expect(sessionsBuilt()).toHaveLength(1)
      const inputs = memberInputs()
      expect(inputs).toHaveLength(1)
      expect(inputs[0]!.session).toBe(sessionsBuilt()[0])
    },
  )

  it('the session a run builds wraps the adapter that run created', async () => {
    for (const door of ['suite', 'direct'] as const) {
      composition.createCtrlSession.mockClear()
      composition.buildMemberRunConfig.mockClear()
      composition.adapters.length = 0
      await run(door, 1)
      expect(composition.adapters).toHaveLength(1)
      expect(composition.createCtrlSession).toHaveBeenCalledTimes(1)
      expect(composition.createCtrlSession.mock.calls[0]![0]).toBe(composition.adapters[0])
      expect(memberInputs()[0]!.adapter).toBe(composition.adapters[0])
    }
  })
})
