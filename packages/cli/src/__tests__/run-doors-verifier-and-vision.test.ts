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

const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const boundary = vi.hoisted(() => ({
  verdict: 'met' as 'met' | 'not-met',
  planningBodies: [] as unknown[],
  transport: vi.fn(),
}))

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
    async setup() {}
    async cleanup() {}
    async navigate() {}
    async observe() {
      return makeScreenState()
    }
    async execute() {
      return { success: true }
    }
    async screenshot() {
      return PIXEL
    }
  },
}))

function verifierAnswer(verdict: 'met' | 'not-met') {
  const reasoning = verdict === 'met' ? 'Button clicked' : 'The page did not change'
  return {
    conditions: [
      {
        quote: 'Click Log in',
        verdict,
        needs: 'none',
        controlRef: '',
        file: { name: '', match: 'none', text: '' },
        citations: verdict === 'met' ? [{ source: 'action', quote: '→ success' }] : [],
        reasoning,
      },
    ],
    dialogs: [],
    isAppError: false,
    reasoning,
  }
}

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-qa-doors-'))
  boundary.verdict = 'met'
  boundary.planningBodies.length = 0
  vi.clearAllMocks()
  vi.stubEnv('AGENT_QA_LLM_MODEL', '')
  vi.stubEnv('AGENT_QA_LLM_PROVIDER', '')
  vi.stubEnv('AGENT_QA_RUN_ID', '')
  delete process.env.AGENT_QA_RUN_ID
  vi.stubGlobal(
    'fetch',
    boundary.transport.mockImplementation(async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body))
      const planning =
        Array.isArray(request.tools) &&
        request.tools.some(
          (tool: { function: { name: string } }) => tool.function.name === 'web_click',
        )
      if (planning) boundary.planningBodies.push(request)
      return new Response(
        JSON.stringify({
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
                : { role: 'assistant', content: JSON.stringify(verifierAnswer(boundary.verdict)) },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 7 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }),
  )
})
afterEach(() => {
  closeTestRunRecords()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function runOneStep(door: 'direct' | 'suite', options: { vision?: boolean } = {}) {
  const project = mkdtempSync(join(root, 'run-'))
  const runId = asRunId(generateRunId())
  const testId = generateTestId()
  const filePath = join(project, 'one.yaml')
  const suiteFile = join(project, 'one.suite.yaml')
  const configFilePath = join(project, 'agent-qa.config.yaml')
  const test = {
    'test-id': testId,
    name: 'Log in',
    target: 'fixture',
    steps: [{ step: 'Click Log in' }],
  }
  const fileContent = JSON.stringify(test)
  writeFileSync(filePath, fileContent)
  writeFileSync(suiteFile, 'name: Log in suite\n')
  const llm = {
    name: 'fixture',
    provider: 'openai-compatible',
    model: 'gpt-4o',
    baseURL: 'https://doors-fixture.invalid/v1',
    ...(options.vision === undefined ? {} : { vision: options.vision }),
  }
  const config = {
    workspace: { testMatch: ['one.yaml'], suiteMatch: ['*.suite.yaml'], testPathIgnore: [] },
    registry: {
      llms: [llm],
      targets: { fixture: { platform: 'web', product: 'doors-fixture', environment: 'local' } },
    },
    // One planning turn, so a rejected completion claim ends the step at the turn limit.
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
    discovered: { tests: [filePath], suites: [] },
    loadPlugins: async () => {},
  } as unknown as RunInvocationInputs
  const opts = { disableCache: true, reporter: ['console'] }
  const produced =
    door === 'direct'
      ? await produceDirectRunMembers({
          inputs,
          bindings: [{ test, filePath, fileContent }] as never,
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
                  name: 'Log in suite',
                  target: 'fixture',
                  tests: [{ test: 'one.yaml', id: testId }],
                },
              ],
            ]),
            preloadedTests: new Map([
              [filePath, { fileContent, parseResult: { tests: [test], errors: [] } }],
            ]),
            product: 'doors-fixture',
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

function imagePartsSent(): unknown[] {
  return boundary.planningBodies.flatMap((body) =>
    (body as { messages: { content: unknown }[] }).messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((part) => (part as { type?: string }).type === 'image_url'),
  )
}

describe('agent-qa run checks each step with its verifier and its vision gate', () => {
  for (const door of ['direct', 'suite'] as const) {
    it(`on the ${door} door a step the planner calls complete fails when the verifier says it is not met`, async () => {
      boundary.verdict = 'not-met'
      expect(await runOneStep(door)).toEqual(['failed'])
    })

    it(`on the ${door} door the same step passes when the verifier says it is met`, async () => {
      expect(await runOneStep(door)).toEqual(['passed'])
    })

    it(`on the ${door} door a model with vision off is sent no screenshot`, async () => {
      expect(await runOneStep(door, { vision: false })).toEqual(['passed'])
      expect(boundary.planningBodies.length).toBeGreaterThan(0)
      expect(imagePartsSent()).toEqual([])
    })

    it(`on the ${door} door a model with vision on is sent the screenshot`, async () => {
      expect(await runOneStep(door, { vision: true })).toEqual(['passed'])
      expect(imagePartsSent().length).toBeGreaterThan(0)
    })
  }
})
