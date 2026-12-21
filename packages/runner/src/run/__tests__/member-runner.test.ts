// Fully faked: adapter, loop seam, hook executor, event sink, extractors and handlers.
import { describe, expect, it, vi } from 'vitest'
import type { LanguageModel } from 'ai'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import { buildScreenState, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import { APP_OBSERVED_DATA_CLOSE } from '@vostride/agent-qa-safety'
import type { PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { ScreenState, TestRetryScheduledPayload } from '@vostride/agent-qa-schema'
import type { EarlierAttempt, StepResult, TestResult } from '../../result.js'
import type { EvidenceArtifactStorePort, LoopPorts } from '../../loop/ports.js'
import type { StepContext, VariableExtractor } from '../../loop/types.js'
import { buildExtractionPrompt } from '../../loop/prompts.js'
import type { HookExecutorPort } from '../ports.js'
import type { HookDefinition } from '../../hooks/types.js'
import { createRunEventBus } from '../bus.js'
import { createMemberEventSink } from '../event-sink.js'
import { runMemberTest } from '../member-runner.js'
import type { AttemptStart, MemberRunConfig, MemberTest } from '../member-runner.js'
import { withCtrlSession, type MemberConfigInput } from '../../loop/__tests__/loop-harness.js'
import { VariableStore } from '../../variables/store.js'

const fakeModel = {} as unknown as LanguageModel
const VALID_HOOK_ID = 'h_amber-birch-coral-delta-ember-falcon-garden-harbor-island-jungle'

// ---- fakes ----------------------------------------------------------------

interface SinkCapture {
  sink: MemberRunConfig['sink']
  stepStarted: { stepIndex: number; stepText: string }[]
  hookStarted: unknown[]
  hookFinished: { kind?: string; status: string; hookName: string }[]
  testRetryScheduled: { attempt: number; maxAttempts: number; reason?: string }[]
  stepFinalized: number
}

function makeSink(): SinkCapture {
  const capture: SinkCapture = {
    stepStarted: [],
    hookStarted: [],
    hookFinished: [],
    testRetryScheduled: [],
    stepFinalized: 0,
    sink: undefined as unknown as MemberRunConfig['sink'],
  }
  capture.sink = {
    stepStarted(input) {
      capture.stepStarted.push(input)
    },
    loopEmitFor() {
      return {
        stepFinalized() {
          capture.stepFinalized++
        },
        subActionRecorded() {},
      }
    },
    hookStarted(input) {
      capture.hookStarted.push(input)
    },
    hookFinished(input) {
      capture.hookFinished.push({ kind: input.kind, status: input.status, hookName: input.hookName })
    },
    testRetryScheduled(input) {
      capture.testRetryScheduled.push({ attempt: input.attempt, maxAttempts: input.maxAttempts, reason: input.reason })
    },
  }
  return capture
}

function makeAdapter(overrides: Partial<PlatformAdapter> & Record<string, unknown> = {}): PlatformAdapter {
  const adapter = {
    platform: 'web' as const,
    async setup() {},
    async cleanup() {},
    async observe() {
      return makeScreenState()
    },
    async execute() {
      return { success: true }
    },
    ...overrides,
  }
  return adapter as unknown as PlatformAdapter
}

/** A step result stub with the minimum fields the member-runner threads. */
function stepResult(overrides: Partial<StepResult> = {}): StepResult {
  return {
    name: 'step',
    status: 'passed',
    duration: 1,
    trace: {
      observation: '',
      reasoning: 'did the thing',
      plannedAction: { type: 'click', ref: 'e1' } as never,
      result: 'success',
      screenStateBefore: '',
    },
    ...overrides,
  }
}

interface Recorder {
  fn: (i: string, p: LoopPorts, c: StepContext) => Promise<StepResult>
  instructions: string[]
  contexts: StepContext[]
}

/** A stubbed executeStep loop seam recording the instruction + context per call. */
function recordingExecuteStep(results: StepResult[] | ((call: number) => StepResult)): Recorder {
  const rec: Recorder = { instructions: [], contexts: [], fn: undefined as never }
  let call = 0
  rec.fn = async (instruction, ports, context) => {
    rec.instructions.push(instruction)
    rec.contexts.push(context)
    // Simulate the loop's single terminal stepFinalized emission.
    ports.events?.stepFinalized({} as never, { status: 'passed', durationMs: 1 })
    const idx = call++
    const r = typeof results === 'function' ? results(idx) : results[Math.min(idx, results.length - 1)]
    return { ...r }
  }
  return rec
}

function baseConfig(overrides: Partial<MemberConfigInput> = {}): MemberRunConfig {
  const sink = makeSink()
  return withCtrlSession({
    adapter: makeAdapter(),
    planner: { async plan() { return { plan: { reasoning: '', action: { type: 'click' }, confidence: 1, stepComplete: true } } } },
    plannerModel: fakeModel,
    verifierModel: fakeModel,
    sink: sink.sink,
    testIndex: 0,
    abortSignal: new AbortController().signal,
    ...overrides,
  })
}

const CAPTURE_SECRET = 'opal-harbour-71'
const CAPTURE_MARKER = '[secret:VAULT_CODE]'

function captureRedactor(): SecretRedactor {
  return new SecretRedactor(new SecretStore({ VAULT_CODE: CAPTURE_SECRET }))
}

function screenWithSecretValue(): ScreenState {
  const base = makeScreenState()
  const [field, ...rest] = base.elements
  return { ...base, elements: [{ ...field, value: CAPTURE_SECRET }, ...rest] }
}

function member(overrides: Partial<MemberTest> = {}): MemberTest {
  return {
    testId: 't_member',
    name: 'Member test',
    filePath: '/tests/member.yaml',
    steps: ['Click OK'],
    ...overrides,
  }
}

// ---- pipeline ordering ----------------------------------------------------

describe('runMemberTest — inline-DSL pipeline order', () => {
  it('runs inline hooks BEFORE interpolation (the same step consumes a hook-set var)', async () => {
    const sink = makeSink()
    const rec = recordingExecuteStep([stepResult()])
    const hookExecutor: HookExecutorPort = {
      async execute() {
        return { success: true, variables: { TOKEN: 'RESOLVED' }, output: '', stdout: 'ok', stderr: '', duration: 2 }
      },
    }
    const hookDef: HookDefinition = { id: VALID_HOOK_ID, name: 'seed', runtime: 'node', file: 'seed.js', deps: [], timeout: 1000, network: false }
    const result = await runMemberTest(
      member({ steps: [`Use {{runHook:"${VALID_HOOK_ID}"}} then {{env:TOKEN}}`] }),
      baseConfig({
        sink: sink.sink,
        executeStep: rec.fn,
        hookExecutor,
        inlineHookDefs: new Map([[VALID_HOOK_ID, hookDef]]),
      }),
    )
    expect(result.status).toBe('passed')
    // Hook ran + stripped, THEN interpolation resolved {{env:TOKEN}} from the hook output.
    expect(rec.instructions[0]).toBe('Use then RESOLVED')
    expect(rec.instructions[0]).not.toContain('{{')
    expect(sink.hookStarted).toHaveLength(1)
    expect(sink.hookFinished).toEqual([{ kind: 'hook', status: 'passed', hookName: 'seed' }])
  })

  it('resolves runJS BEFORE the unresolved-template check (step is not failed as unresolved)', async () => {
    const rec = recordingExecuteStep([stepResult()])
    const runJs = vi.fn(async () => ({ value: 'Example' }))
    const result = await runMemberTest(
      member({ steps: ['Title is {{runJS:"document.title"}}'] }),
      baseConfig({ executeStep: rec.fn, runJs }),
    )
    expect(result.status).toBe('passed')
    expect(runJs).toHaveBeenCalledWith('document.title', expect.anything())
    // Had the unresolved check run before runJS, the {{runJS}} token would have failed the step.
    expect(rec.instructions[0]).toBe('Title is Example')
    expect(rec.instructions).toHaveLength(1)
  })

  it('passes each step its position in the member', async () => {
    const rec = recordingExecuteStep([stepResult()])
    const result = await runMemberTest(
      member({ steps: ['Type the message', 'Send the message'] }),
      baseConfig({ executeStep: rec.fn }),
    )
    expect(result.status).toBe('passed')
    expect(rec.contexts.map(c => [c.stepNumber, c.stepCount])).toEqual([[1, 2], [2, 2]])
  })

  it('fails a step with an unresolved {{env:X}} after runJS resolution', async () => {
    const rec = recordingExecuteStep([stepResult()])
    const result = await runMemberTest(
      member({ steps: ['Go to {{env:MISSING}}'] }),
      baseConfig({ executeStep: rec.fn }),
    )
    expect(result.status).toBe('failed')
    expect(result.steps[0].error).toContain('Unresolved template variable')
    // executeStep never ran — the check gated it.
    expect(rec.instructions).toHaveLength(0)
  })
})

// ---- retry semantics ------------------------------------------------------

describe('runMemberTest — retry loop', () => {
  it('fails twice then passes: two testRetryScheduled, ONE final result, retryCount=2', async () => {
    const sink = makeSink()
    const rec = recordingExecuteStep((call) =>
      call < 2 ? stepResult({ status: 'failed', error: `boom ${call}` }) : stepResult({ status: 'passed' }),
    )
    const result = await runMemberTest(
      member({ steps: ['Click OK'] }),
      baseConfig({ retries: 2, sink: sink.sink, executeStep: rec.fn }),
    )
    expect(result.status).toBe('passed')
    expect(result.retryCount).toBe(2)
    expect(sink.testRetryScheduled.map(r => r.attempt)).toEqual([1, 2])
    expect(sink.testRetryScheduled[0].maxAttempts).toBe(3)
    expect(sink.testRetryScheduled[1].reason).toContain('boom')
    // Three attempts ran the single step once each.
    expect(rec.instructions).toHaveLength(3)
    expect(result.earlierAttempts?.map(a => [a.attempt, a.outcome, a.result?.steps[0].error]))
      .toEqual([[0, 'failed', 'boom 0'], [1, 'failed', 'boom 1']])
    expect(result.steps.map(s => s.status)).toEqual(['passed'])
  })

  it('exhausts retries and returns the final failed result with retryCount=maxRetries', async () => {
    const sink = makeSink()
    const rec = recordingExecuteStep((call) => stepResult({ status: 'failed', error: `nope ${call}` }))
    const result = await runMemberTest(
      member({ steps: ['Click OK'] }),
      baseConfig({ retries: 2, sink: sink.sink, executeStep: rec.fn }),
    )
    expect(result.status).toBe('failed')
    expect(result.retryCount).toBe(2)
    expect(sink.testRetryScheduled.map(r => r.attempt)).toEqual([1, 2])
    expect(result.steps[0].error).toBe('nope 2')
    expect(result.earlierAttempts?.map(a => [a.attempt, a.outcome, a.result?.steps[0].error]))
      .toEqual([[0, 'failed', 'nope 0'], [1, 'failed', 'nope 1']])
  })
})

describe('runMemberTest — keeps every earlier attempt', () => {
  it("keeps every earlier attempt with its own steps, sentence, duration and recording", async () => {
    const rec = recordingExecuteStep((call) =>
      call < 2 ? stepResult({ status: 'failed', error: `boom ${call}` }) : stepResult(),
    )
    const ends: TestResult[] = []
    const result = await runMemberTest(member(), baseConfig({
      retries: 2,
      executeStep: rec.fn,
      // The adapter has no recording capability, so each attempt settles its own absent entry.
      video: 'always',
      endAttempt: async (_attempt, attemptResult) => { ends.push(attemptResult) },
    }))

    expect(result.earlierAttempts).toHaveLength(2)
    for (const [n, earlier] of (result.earlierAttempts ?? []).entries()) {
      expect(earlier.attempt).toBe(n)
      expect(earlier.outcome).toBe('failed')
      expect(earlier.result?.status).toBe('failed')
      expect(earlier.result?.steps.map(s => s.error)).toEqual([`boom ${n}`])
      expect(earlier.result?.failureSummary).toBe(ends[n].failureSummary)
      expect(earlier.result?.failureSummary).toContain(`boom ${n}`)
      expect(earlier.result?.duration).toBe(ends[n].duration)
      expect(earlier.result?.recording).toEqual({ state: 'absent', reason: 'unsupported' })
      expect(earlier.result).not.toHaveProperty('earlierAttempts')
    }
    expect(result.status).toBe('passed')
    expect(result.retryCount).toBe(2)
  })

  it('keeps every earlier attempt that ended before any step ran, with its sentence and no steps', async () => {
    const rec = recordingExecuteStep([stepResult()])
    const result = await runMemberTest(member(), baseConfig({
      retries: 1,
      executeStep: rec.fn,
      beginAttempt: async (attempt): Promise<AttemptStart> =>
        attempt === 0 ? { failed: failedStart() } : {},
    }))
    expect(result.status).toBe('passed')
    expect(result.earlierAttempts).toHaveLength(1)
    expect(result.earlierAttempts?.[0]).toMatchObject({
      attempt: 0,
      outcome: 'failed',
      result: { status: 'failed', steps: [], failureSummary: 'setup hook failed' },
    })
  })

  it('keeps every earlier attempt detached from the attempts after it', async () => {
    // Every attempt's step shares this trace object, as a shallow copy would.
    const rec = recordingExecuteStep([stepResult({ status: 'failed', error: 'boom' })])
    const result = await runMemberTest(member(), baseConfig({
      retries: 2,
      executeStep: rec.fn,
      endAttempt: async (attempt, attemptResult) => {
        if (attempt > 0) attemptResult.steps[0].trace!.reasoning = `changed by attempt ${attempt}`
      },
    }))
    result.steps[0].error = 'changed after the run'
    expect(result.earlierAttempts?.[0].result?.steps[0].trace?.reasoning).toBe('did the thing')
    expect(result.earlierAttempts?.[1].result?.steps[0].trace?.reasoning).toBe('changed by attempt 1')
    expect(result.earlierAttempts?.map(a => a.result?.steps[0].error)).toEqual(['boom', 'boom'])
  })

  it('hands each attempt it ends to its caller before announcing the next attempt', async () => {
    const order: string[] = []
    const sink = makeSink()
    const announce = sink.sink.testRetryScheduled
    sink.sink.testRetryScheduled = (input) => {
      order.push(`retry ${input.attempt}`)
      announce(input)
    }
    const keepEarlierAttempt = vi.fn((entry: EarlierAttempt) => {
      order.push(`kept ${entry.attempt}`)
    })
    const rec = recordingExecuteStep((call) =>
      call < 2 ? stepResult({ status: 'failed', error: `boom ${call}` }) : stepResult(),
    )
    const result = await runMemberTest(member(), baseConfig({
      retries: 2,
      sink: sink.sink,
      executeStep: rec.fn,
      keepEarlierAttempt,
    }))
    expect(order).toEqual(['kept 0', 'retry 1', 'kept 1', 'retry 2'])
    expect(keepEarlierAttempt.mock.calls.map(([entry]) => entry)).toEqual(result.earlierAttempts)
    expect(result.status).toBe('passed')
  })

  it("keeps every earlier attempt beside the last attempt's own duration, under a total that spans them all", async () => {
    const rec = recordingExecuteStep((call) =>
      call === 0 ? stepResult({ status: 'failed', error: 'boom' }) : stepResult(),
    )
    const ends: TestResult[] = []
    const result = await runMemberTest(member(), baseConfig({
      retries: 1,
      executeStep: rec.fn,
      endAttempt: async (_attempt, attemptResult) => { ends.push(attemptResult) },
    }))
    expect(result.lastAttemptDuration).toBe(ends[1].duration)
    expect(result.duration).toBeGreaterThanOrEqual(ends[0].duration + ends[1].duration)
  })

  it('keeps every earlier attempt only when another attempt ran', async () => {
    const passedAtOnce = await runMemberTest(member(), baseConfig({
      retries: 2,
      executeStep: recordingExecuteStep([stepResult()]).fn,
    }))
    const noRetriesLeft = await runMemberTest(member(), baseConfig({
      executeStep: recordingExecuteStep([stepResult({ status: 'failed', error: 'boom' })]).fn,
    }))
    for (const result of [passedAtOnce, noRetriesLeft]) {
      expect(Object.keys(result)).not.toContain('earlierAttempts')
      expect(Object.keys(result)).not.toContain('lastAttemptDuration')
    }
  })
})

describe('runMemberTest — the retry event and the attempt it ends', () => {
  function retryCapture(): { sink: MemberRunConfig['sink']; retries: TestRetryScheduledPayload[] } {
    const base = makeSink().sink
    const retries: TestRetryScheduledPayload[] = []
    return { sink: { ...base, testRetryScheduled: (input) => { retries.push(input) } }, retries }
  }

  it('tells each retry event the outcome, duration and recording of the attempt it ends', async () => {
    const { sink, retries } = retryCapture()
    const rec = recordingExecuteStep((call) =>
      call < 2 ? stepResult({ status: 'failed', error: `boom ${call}` }) : stepResult(),
    )
    const ends: TestResult[] = []
    const result = await runMemberTest(member(), baseConfig({
      retries: 2,
      sink,
      executeStep: rec.fn,
      // The adapter has no recording capability, so each attempt settles its own absent entry.
      video: 'always',
      endAttempt: async (_attempt, attemptResult) => { ends.push(attemptResult) },
    }))

    expect(result.status).toBe('passed')
    expect(retries.map(r => r.attempt)).toEqual([1, 2])
    expect(retries.map(r => r.previous)).toEqual([
      { outcome: 'failed', durationMs: ends[0].duration, recording: { state: 'absent', reason: 'unsupported' } },
      { outcome: 'failed', durationMs: ends[1].duration, recording: { state: 'absent', reason: 'unsupported' } },
    ])
  })

  it('carries the infrastructure outcome of the attempt it ends', async () => {
    const { sink, retries } = retryCapture()
    const infrastructure = {
      cause: 'session-disconnected' as const,
      message: 'The browser closed before this test finished.',
    }
    await runMemberTest(member(), baseConfig({
      retries: 1,
      sink,
      executeStep: recordingExecuteStep([stepResult()]).fn,
      beginAttempt: async (attempt): Promise<AttemptStart> =>
        attempt === 0
          ? { failed: failedStart({ failureSummary: infrastructure.message, infrastructure }) }
          : {},
    }))

    expect(retries).toHaveLength(1)
    expect(retries[0].reason).toBe(infrastructure.message)
    expect(retries[0].previous).toEqual({
      outcome: 'failed',
      durationMs: 0,
      recording: { state: 'absent', reason: 'not-captured' },
      infrastructure,
    })
  })
})

// ---- attempt begin and end ------------------------------------------------

function failedStart(overrides: Partial<TestResult> = {}): TestResult {
  return {
    name: 'Member test',
    filePath: '/tests/member.yaml',
    status: 'failed',
    steps: [],
    duration: 0,
    failureSummary: 'setup hook failed',
    ...overrides,
  }
}

describe('runMemberTest — attempt begin and end', () => {
  it("begins and ends every attempt around it, and hands each end its attempt's result", async () => {
    const log: string[] = []
    const sink = makeSink()
    const retryScheduled = sink.sink.testRetryScheduled
    sink.sink.testRetryScheduled = (input) => {
      log.push(`retry ${input.attempt}`)
      retryScheduled(input)
    }
    const rec = recordingExecuteStep((call) => {
      log.push('attempt')
      return call === 0 ? stepResult({ status: 'failed', error: 'boom' }) : stepResult()
    })
    const ends: TestResult[] = []
    const result = await runMemberTest(member(), baseConfig({
      retries: 1,
      sink: sink.sink,
      executeStep: rec.fn,
      beginAttempt: async (attempt) => {
        log.push(`begin ${attempt}`)
        return {}
      },
      endAttempt: async (attempt, attemptResult) => {
        log.push(`end ${attempt}`)
        ends.push(attemptResult)
      },
    }))
    expect(log).toEqual(['begin 0', 'attempt', 'end 0', 'retry 1', 'begin 1', 'attempt', 'end 1'])
    expect(ends.map(r => r.status)).toEqual(['failed', 'passed'])
    expect(ends[0].failureSummary).toContain('boom')
    expect(result.status).toBe('passed')
    expect(result.retryCount).toBe(1)
  })

  it("reads the setup-hook values a begin answers as that attempt's hook values, replaced by the next begin", async () => {
    const rec = recordingExecuteStep((call) =>
      call === 0 ? stepResult({ status: 'failed', error: 'boom' }) : stepResult(),
    )
    const answers: Record<string, string>[] = [{ FIRST: 'one' }, { SECOND: 'two' }]
    await runMemberTest(member(), baseConfig({
      retries: 1,
      executeStep: rec.fn,
      hookSetupVars: { CONFIGURED: 'config' },
      beginAttempt: async (attempt) => ({ hookSetupVars: answers[attempt] }),
    }))
    expect(rec.contexts.map(c => c.variables)).toEqual([{ FIRST: 'one' }, { SECOND: 'two' }])
  })

  it('runs no step after a begin that answers a failed result, still ends it, and starts the next attempt', async () => {
    const rec = recordingExecuteStep([stepResult()])
    const started = failedStart()
    const ends: { attempt: number; result: TestResult }[] = []
    const begin = vi.fn(async (attempt: number): Promise<AttemptStart> =>
      attempt === 0 ? { failed: started } : {})
    const result = await runMemberTest(member(), baseConfig({
      retries: 1,
      executeStep: rec.fn,
      beginAttempt: begin,
      endAttempt: async (attempt, attemptResult) => { ends.push({ attempt, result: attemptResult }) },
    }))
    expect(begin).toHaveBeenCalledTimes(2)
    expect(rec.instructions).toHaveLength(1)
    expect(ends[0]).toEqual({ attempt: 0, result: started })
    expect(ends[1].attempt).toBe(1)
    expect(result.status).toBe('passed')
    expect(result.retryCount).toBe(1)
    expect(result.earlierAttempts?.[0].result?.failureSummary).toBe('setup hook failed')
  })

  it('publishes a masked retry reason when a begin answers a failed result holding a declared secret', async () => {
    const secret = 'made-up-hook-secret'
    const bus = createRunEventBus({ runId: 'run-retry-reason' })
    const published: TestRetryScheduledPayload[] = []
    bus.subscribe(1, (event) => {
      if (event.type === 'testRetryScheduled') published.push(event.payload as TestRetryScheduledPayload)
    })
    const rec = recordingExecuteStep([stepResult()])
    const result = await runMemberTest(member(), baseConfig({
      retries: 1,
      sink: createMemberEventSink({
        bus,
        mask: (text) => text.replaceAll(secret, '[secret:TOKEN]'),
        testIndex: 0,
      }),
      executeStep: rec.fn,
      beginAttempt: async (attempt): Promise<AttemptStart> =>
        attempt === 0
          ? { failed: failedStart({ failureSummary: `Setup hook "seed" failed: ${secret}` }) }
          : {},
    }))
    expect(result.status).toBe('passed')
    expect(published).toEqual([{
      testId: 't_member',
      testIndex: 0,
      attempt: 1,
      maxAttempts: 2,
      reason: 'Setup hook "seed" failed: [secret:TOKEN]',
      previous: {
        outcome: 'failed',
        durationMs: 0,
        recording: { state: 'absent', reason: 'not-captured' },
      },
    }])
  })

  it('keeps the result and starts the next attempt when an end throws', async () => {
    const rec = recordingExecuteStep((call) =>
      call === 0 ? stepResult({ status: 'failed', error: 'boom' }) : stepResult(),
    )
    const end = vi.fn(async () => { throw new Error('teardown hook crashed') })
    const result = await runMemberTest(member(), baseConfig({
      retries: 1,
      executeStep: rec.fn,
      endAttempt: end,
    }))
    expect(end).toHaveBeenCalledTimes(2)
    expect(rec.instructions).toHaveLength(2)
    expect(result.status).toBe('passed')
    expect(result.retryCount).toBe(1)
    expect(result.failureSummary).toBeUndefined()
  })
})

// ---- what ends a test's attempts ------------------------------------------

describe("runMemberTest — what ends a test's attempts", () => {
  it('a cancelled attempt is not followed by another', async () => {
    const ac = new AbortController()
    const sink = makeSink()
    const begin = vi.fn(async (): Promise<AttemptStart> => ({}))
    const rec = recordingExecuteStep(() => {
      ac.abort(new Error('The run was cancelled before this test finished.'))
      return stepResult()
    })
    const result = await runMemberTest(member(), baseConfig({
      retries: 2,
      sink: sink.sink,
      executeStep: rec.fn,
      abortSignal: ac.signal,
      beginAttempt: begin,
    }))
    expect(result.status).toBe('cancelled')
    expect(result.retryCount).toBe(0)
    expect(sink.testRetryScheduled).toEqual([])
    expect(begin).toHaveBeenCalledOnce()
    expect(rec.instructions).toHaveLength(1)
  })

  it('a cancel that lands while a failed attempt ends is not followed by another', async () => {
    const ac = new AbortController()
    const sink = makeSink()
    const begin = vi.fn(async (): Promise<AttemptStart> => ({}))
    const end = vi.fn(async () => {
      ac.abort(new Error('The run was cancelled before this test finished.'))
    })
    const rec = recordingExecuteStep([stepResult({ status: 'failed', error: 'boom' })])
    const result = await runMemberTest(member(), baseConfig({
      retries: 2,
      sink: sink.sink,
      executeStep: rec.fn,
      abortSignal: ac.signal,
      beginAttempt: begin,
      endAttempt: end,
    }))
    expect(sink.testRetryScheduled).toEqual([])
    expect(begin).toHaveBeenCalledOnce()
    expect(end).toHaveBeenCalledOnce()
    expect(rec.instructions).toHaveLength(1)
    expect(result.status).toBe('failed')
    expect(result.retryCount).toBe(0)
  })

  const unchangeable: [string, Partial<TestResult>][] = [
    ['marked noRetry', { noRetry: true }],
    ['with no browser or session to be had', {
      infrastructure: { cause: 'session-unavailable', message: 'No browser could be started.' },
    }],
    ['refused on its remote', {
      infrastructure: { cause: 'remote-refused', message: 'The remote refused the session.' },
    }],
  ]
  for (const [label, fields] of unchangeable) {
    it(`ends the attempts after a begin answers a failed result ${label}, with retries left`, async () => {
      const sink = makeSink()
      const started = failedStart(fields)
      const begin = vi.fn(async (): Promise<AttemptStart> => ({ failed: started }))
      const end = vi.fn(async () => {})
      const result = await runMemberTest(member(), baseConfig({
        retries: 2,
        sink: sink.sink,
        beginAttempt: begin,
        endAttempt: end,
      }))
      expect(begin).toHaveBeenCalledOnce()
      expect(end).toHaveBeenCalledExactlyOnceWith(0, started)
      expect(sink.testRetryScheduled).toEqual([])
      expect(result).toMatchObject({ ...fields, status: 'failed', retryCount: 0 })
      expect(result).not.toHaveProperty('earlierAttempts')
    })
  }

  it('runs a test again after its session disconnected, while retries are left', async () => {
    const adapter = makeAdapter({ isBrowserDisconnected: false })
    const flags = adapter as unknown as { isBrowserDisconnected: boolean }
    const rec = recordingExecuteStep((call) => {
      flags.isBrowserDisconnected = call === 0
      return stepResult()
    })
    const result = await runMemberTest(member(), baseConfig({
      adapter,
      retries: 1,
      executeStep: rec.fn,
    }))
    expect(rec.instructions).toHaveLength(2)
    expect(result.status).toBe('passed')
    expect(result.retryCount).toBe(1)
    expect(result.earlierAttempts?.[0].result?.infrastructure?.cause).toBe('session-disconnected')
  })

  it('does not run a passed test again when its after-pass step fails it', async () => {
    const begin = vi.fn(async (): Promise<AttemptStart> => ({}))
    const rec = recordingExecuteStep([stepResult()])
    const result = await runMemberTest(member(), baseConfig({
      retries: 2,
      executeStep: rec.fn,
      beginAttempt: begin,
      afterPass: async (passed) => ({ ...passed, status: 'failed', failureSummary: 'after pass' }),
    }))
    expect(begin).toHaveBeenCalledOnce()
    expect(rec.instructions).toHaveLength(1)
    expect(result.status).toBe('failed')
    expect(result.retryCount).toBe(0)
  })

  it('reads a retry count that is not a finite number of 0 or more as no retry', async () => {
    for (const retries of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const rec = recordingExecuteStep([stepResult({ status: 'failed', error: 'boom' })])
      const result = await runMemberTest(member(), baseConfig({ retries, executeStep: rec.fn }))
      expect(rec.instructions).toHaveLength(1)
      expect(result.status).toBe('failed')
      expect(result.retryCount).toBe(0)
    }
  })

  it('gives the number of the last attempt that ran as the retry count when the attempts end early', async () => {
    const sink = makeSink()
    const rec = recordingExecuteStep([stepResult({ status: 'failed', error: 'boom' })])
    const result = await runMemberTest(member(), baseConfig({
      retries: 3,
      sink: sink.sink,
      executeStep: rec.fn,
      beginAttempt: async (attempt): Promise<AttemptStart> =>
        attempt === 1 ? { failed: failedStart({ noRetry: true }) } : {},
    }))
    expect(sink.testRetryScheduled.map(r => r.attempt)).toEqual([1])
    expect(result.status).toBe('failed')
    expect(result.noRetry).toBe(true)
    expect(result.retryCount).toBe(1)
    expect(result.earlierAttempts?.map(a => a.attempt)).toEqual([0])
  })
})

// ---- a handed variable store and re-run context ---------------------------

function settingStep(name: string, value: string, status: StepResult['status'] = 'passed'): Recorder {
  const rec = recordingExecuteStep([stepResult({ status, ...(status === 'failed' ? { error: 'boom' } : {}) })])
  const record = rec.fn
  rec.fn = async (instruction, ports, context) => {
    const result = await record(instruction, ports, context)
    ports.onSetVariable?.(name, value)
    return result
  }
  return rec
}

describe('runMemberTest — a handed variable store', () => {
  it("lets a later member read a value an earlier member's step set, over its own env-file value", async () => {
    const variableStore = new VariableStore()
    variableStore.setAll({ ORDER: 'from-env' }, 'env')
    await runMemberTest(member({ testId: 't_first' }), baseConfig({
      variableStore,
      envFileVars: { ORDER: 'from-env' },
      executeStep: settingStep('ORDER', 'from-step').fn,
    }))
    const second = recordingExecuteStep([stepResult()])
    await runMemberTest(member({ testId: 't_second' }), baseConfig({
      variableStore,
      testIndex: 1,
      envFileVars: { ORDER: 'from-env' },
      executeStep: second.fn,
    }))
    expect(second.contexts[0].variables).toEqual({ ORDER: 'from-step' })
    expect(variableStore.getSource('ORDER')).toBe('step')
  })

  it('adds only its own setup-hook values to a handed store, as hook values', async () => {
    const variableStore = new VariableStore()
    await runMemberTest(member(), baseConfig({
      variableStore,
      envFileVars: { FROM_ENV: 'env' },
      inlineVars: { FROM_INLINE: 'inline' },
      suiteVars: { FROM_SUITE: 'suite' },
      cliVars: { FROM_CLI: 'cli' },
      hookSetupVars: { FROM_HOOK: 'hook' },
      executeStep: recordingExecuteStep([stepResult()]).fn,
    }))
    expect(variableStore.snapshot()).toEqual({ FROM_HOOK: { value: 'hook', source: 'hook' } })
  })

  it('builds a new store for every attempt when none is handed', async () => {
    const rec = settingStep('ORDER', 'from-step', 'failed')
    await runMemberTest(member(), baseConfig({
      retries: 1,
      envFileVars: { FROM_ENV: 'env' },
      executeStep: rec.fn,
    }))
    expect(rec.contexts.map(c => c.variables)).toEqual([{ FROM_ENV: 'env' }, { FROM_ENV: 'env' }])
  })
})

describe('runMemberTest — a handed re-run context', () => {
  it('gives its steps the handed re-run context for its one attempt, and none when none is handed', async () => {
    const handed = recordingExecuteStep([stepResult()])
    await runMemberTest(member(), baseConfig({
      executeStep: handed.fn,
      rerun: { attempt: 1, previousFailureSummary: 'Step 2 failed: the cart was empty' },
    }))
    expect(handed.contexts[0]).toMatchObject({
      isRerun: true,
      rerunAttempt: 1,
      previousFailureSummary: 'Step 2 failed: the cart was empty',
    })

    const plain = recordingExecuteStep([stepResult()])
    await runMemberTest(member(), baseConfig({ executeStep: plain.fn }))
    expect(plain.contexts[0].isRerun).toBe(false)
    expect(plain.contexts[0].rerunAttempt).toBeUndefined()
    expect(plain.contexts[0].previousFailureSummary).toBeUndefined()
  })

  it("uses the loop's own re-run context in a test's second attempt, whatever was handed", async () => {
    const rec = recordingExecuteStep((call) =>
      call === 0 ? stepResult({ status: 'failed', error: 'boom' }) : stepResult(),
    )
    await runMemberTest(member(), baseConfig({
      retries: 1,
      executeStep: rec.fn,
      rerun: { attempt: 3, previousFailureSummary: 'handed' },
    }))
    expect(rec.contexts[0]).toMatchObject({ isRerun: true, rerunAttempt: 3, previousFailureSummary: 'handed' })
    expect(rec.contexts[1].isRerun).toBe(true)
    expect(rec.contexts[1].rerunAttempt).toBe(1)
    expect(rec.contexts[1].previousFailureSummary).toContain('boom')
  })

  it('gives the stated fresh start to the steps of a re-run attempt and not to a first attempt', async () => {
    const rec = recordingExecuteStep((call) =>
      call === 0 ? stepResult({ status: 'failed', error: 'boom' }) : stepResult(),
    )
    await runMemberTest(member(), baseConfig({
      retries: 1,
      executeStep: rec.fn,
      rerunFreshStart: 'browser',
    }))
    expect(rec.contexts).toHaveLength(2)
    expect(rec.contexts[0].isRerun).toBe(false)
    expect(rec.contexts[0].rerunFreshStart).toBeUndefined()
    expect(rec.contexts[1]).toMatchObject({ isRerun: true, rerunAttempt: 1, rerunFreshStart: 'browser' })
  })

  it('gives the stated fresh start to the steps of a member handed a re-run context', async () => {
    const rec = recordingExecuteStep([stepResult()])
    await runMemberTest(member(), baseConfig({
      executeStep: rec.fn,
      rerun: { attempt: 1 },
      rerunFreshStart: 'app-preserved',
    }))
    expect(rec.contexts[0]).toMatchObject({ isRerun: true, rerunFreshStart: 'app-preserved' })
  })
})

// ---- timeout / abort ------------------------------------------------------

describe('runMemberTest — timeout & cancellation', () => {
  it('tags a failed result when the per-test deadline elapses', async () => {
    const rec = recordingExecuteStep([stepResult()])
    const slowFirst: typeof rec.fn = async (instruction, ports, context) => {
      rec.instructions.push(instruction)
      rec.contexts.push(context)
      if (rec.instructions.length === 1) await new Promise(r => setTimeout(r, 40))
      return stepResult()
    }
    const result = await runMemberTest(
      member({ steps: ['first', 'second'] }),
      baseConfig({ timeouts: { test: 5 }, executeStep: slowFirst }),
    )
    expect(result.status).toBe('failed')
    expect(result.steps.some(s => (s.error ?? '').includes('timed out'))).toBe(true)
    expect(result.failureSummary ?? '').toContain('timed out')
  })

  it('returns a cancelled result when the external abort signal is already aborted', async () => {
    const ac = new AbortController()
    ac.abort(new Error('The run was cancelled before this test finished.'))
    const rec = recordingExecuteStep([stepResult()])
    const result = await runMemberTest(
      member({ steps: ['Click OK'] }),
      baseConfig({ executeStep: rec.fn, abortSignal: ac.signal }),
    )
    expect(result.status).toBe('cancelled')
    expect(result.steps).toHaveLength(0)
    expect(result.failureSummary).toContain('cancelled')
    expect(rec.instructions).toHaveLength(0)
  })
})

// ---- capture / device logs / previousSteps / snapshot / failure summary ---

describe('runMemberTest — per-test responsibilities', () => {
  it('writes a captured variable to the store via the injected extractor + model', async () => {
    const rec = recordingExecuteStep([stepResult({ status: 'passed' })])
    const extractSpy = vi.fn<VariableExtractor['extract']>(async () => ({
      success: true,
      variableName: 'CODE',
      value: 'ABC123',
      reasoning: 'ok',
    }))
    const extractorFactory = vi.fn(() => ({ extract: extractSpy }) as VariableExtractor)
    const result = await runMemberTest(
      member({ steps: [{ step: 'Read the code', capture: { variable: 'CODE', method: 'ai' } }] }),
      baseConfig({ executeStep: rec.fn, extractorFactory }),
    )
    expect(result.status).toBe('passed')
    expect(extractorFactory).toHaveBeenCalledWith(fakeModel, 'ai')
    expect(result.steps[0].capturedVariables).toEqual({ CODE: 'ABC123' })
    expect(result.steps[0].variableSnapshot?.CODE).toEqual({ value: 'ABC123', source: 'capture' })
  })

  it('supplies the mask for a model-read capture before the frame', async () => {
    const value = `orchard${APP_OBSERVED_DATA_CLOSE}sprout`
    const { state } = buildScreenState({
      platform: 'web',
      nodes: [{ role: 'button', name: `Open ${value}` }],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
    })
    const extract = vi.fn<VariableExtractor['extract']>(async () => ({
      success: true,
      variableName: 'CODE',
      value: 'read',
      reasoning: 'ok',
    }))
    await runMemberTest(
      member({ steps: [{ step: 'Read the code', capture: { variable: 'CODE', method: 'ai' } }] }),
      baseConfig({
        executeStep: recordingExecuteStep([stepResult()]).fn,
        adapter: makeAdapter({ async observe() { return state } }),
        secretRedactor: new SecretRedactor(new SecretStore({ LABEL: value })),
        extractorFactory: () => ({ extract }),
      }),
    )

    const args = extract.mock.calls[0]
    const prompt = buildExtractionPrompt(...args)
    expect(args[1].tree.includes(value)).toBe(true)
    expect(prompt.includes(state.tree.replace(value, '[secret:LABEL]'))).toBe(true)
    expect(prompt.includes(state.tree)).toBe(false)
    expect(prompt.includes(value)).toBe(false)
  })

  it('captures via the pure regex extractor without a model (createExtractor default)', async () => {
    const rec = recordingExecuteStep([stepResult({ status: 'passed' })])
    const result = await runMemberTest(
      member({ steps: [{ step: 'Read', capture: { variable: 'CODE', method: 'regex', pattern: 'code: (\\w+)' } }] }),
      baseConfig({
        executeStep: rec.fn,
        adapter: makeAdapter({ async observe() { return makeScreenState({ tree: 'code: ZZ99' }) } }),
      }),
    )
    expect(result.steps[0].capturedVariables).toEqual({ CODE: 'ZZ99' })
  })

  it('a selector capture returns the value as observed, a declared secret too', async () => {
    const rec = recordingExecuteStep([stepResult(), stepResult()])
    const result = await runMemberTest(
      member({
        steps: [
          {
            step: 'Read the code',
            capture: { variable: 'CODE', method: 'selector', selector: 'Email' },
          },
          'Type {{env:CODE}} into the form',
        ],
      }),
      baseConfig({
        executeStep: rec.fn,
        adapter: makeAdapter({ async observe() { return screenWithSecretValue() } }),
        secretRedactor: captureRedactor(),
      }),
    )
    expect(rec.instructions[1]).toBe(`Type ${CAPTURE_SECRET} into the form`)
    expect(result.steps[0].capturedVariables).toEqual({ CODE: CAPTURE_MARKER })
  })

  it('a capture read by a model is handed the screen with its values masked', async () => {
    const rec = recordingExecuteStep([stepResult()])
    const screens: ScreenState[] = []
    const extractorFactory = vi.fn(() => ({
      async extract(_input, screen) {
        screens.push(screen)
        return { success: true, variableName: 'CODE', value: 'read', reasoning: 'ok' }
      },
    }) as VariableExtractor)
    await runMemberTest(
      member({ steps: [{ step: 'Read the code', capture: { variable: 'CODE', method: 'ai' } }] }),
      baseConfig({
        executeStep: rec.fn,
        extractorFactory,
        adapter: makeAdapter({ async observe() { return screenWithSecretValue() } }),
        secretRedactor: captureRedactor(),
      }),
    )
    expect(screens).toHaveLength(1)
    expect(screens[0].elements[0].value).toBe(CAPTURE_MARKER)
    expect(JSON.stringify(screens[0])).not.toContain(CAPTURE_SECRET)
  })

  it('drains device logs and threads previousSteps into later step context', async () => {
    const pollDeviceLogs = vi.fn(async () => {})
    const drainConsoleLogs = vi.fn(() => [{ level: 'log', text: 'hi', timestamp: 1 }])
    const drainNetworkLogs = vi.fn(() => [])
    const rec = recordingExecuteStep([stepResult(), stepResult()])
    const result = await runMemberTest(
      member({ steps: ['first step', 'second step'] }),
      baseConfig({
        executeStep: rec.fn,
        adapter: makeAdapter({ pollDeviceLogs, drainConsoleLogs, drainNetworkLogs }),
      }),
    )
    expect(result.status).toBe('passed')
    expect(pollDeviceLogs).toHaveBeenCalledTimes(2)
    expect(result.steps[0].consoleLogs).toHaveLength(1)
    // Second step's context sees the first step in previousSteps.
    expect(rec.contexts[1].previousSteps).toHaveLength(1)
    expect(rec.contexts[1].previousSteps[0].instruction).toBe('first step')
  })

  it('redacts the variable snapshot at step end via the injected redactor', async () => {
    const rec = recordingExecuteStep([stepResult({ status: 'passed' })])
    const secretRedactor = { redactString: (v: string) => v.replaceAll('SEEKRIT', '[redacted]') }
    const result = await runMemberTest(
      member({ steps: ['Click OK'] }),
      baseConfig({ executeStep: rec.fn, cliVars: { PASS: 'SEEKRIT' }, secretRedactor }),
    )
    expect(result.steps[0].variableSnapshot?.PASS.value).toBe('[redacted]')
  })

  it('assembles a failure summary on failure and emits stepStarted per step', async () => {
    const sink = makeSink()
    const rec = recordingExecuteStep([stepResult({ name: 'Click OK', status: 'failed', error: 'element not found' })])
    const result = await runMemberTest(
      member({ steps: ['Click OK'] }),
      baseConfig({ sink: sink.sink, executeStep: rec.fn }),
    )
    expect(result.status).toBe('failed')
    expect(result.failureSummary).toContain('failed: element not found')
    expect(sink.stepStarted).toEqual([{ stepIndex: 0, stepText: 'Click OK' }])
    expect(sink.stepFinalized).toBe(1)
  })

  it('threads the run-scoped evidenceArtifacts store into every step LoopPorts by identity', async () => {
    const store: EvidenceArtifactStorePort = {
      persistDecisionScreenshot: () => ({ id: 'decision-screenshot:x', sha: 'a'.repeat(64) }),
      getBlob: () => undefined,
    }
    const captured: LoopPorts[] = []
    const capturing: (i: string, p: LoopPorts, c: StepContext) => Promise<StepResult> = async (_i, p) => {
      captured.push(p)
      p.events?.stepFinalized({} as never, { status: 'passed', durationMs: 1 })
      return stepResult()
    }
    const result = await runMemberTest(
      member({ steps: ['first', 'second'] }),
      baseConfig({ executeStep: capturing, evidenceArtifacts: store }),
    )
    expect(result.status).toBe('passed')
    expect(captured).toHaveLength(2)
    expect(captured[0].evidenceArtifacts).toBe(store)
    expect(captured[1].evidenceArtifacts).toBe(store)
  })

  it('passes undefined evidenceArtifacts when no store is bound', async () => {
    const captured: LoopPorts[] = []
    const capturing: (i: string, p: LoopPorts, c: StepContext) => Promise<StepResult> = async (_i, p) => {
      captured.push(p)
      p.events?.stepFinalized({} as never, { status: 'passed', durationMs: 1 })
      return stepResult()
    }
    await runMemberTest(
      member({ steps: ['only'] }),
      baseConfig({ executeStep: capturing }),
    )
    expect(captured[0].evidenceArtifacts).toBeUndefined()
  })

  it('threads the live knowledge reader, budgets, ordinal, ledger, and turn reset into LoopPorts', async () => {
    const reader = { getRunBrief: vi.fn() } as never
    const budgets = {
      brief: 512,
      searchResults: 512,
      caution: 96,
      readBody: 1_024,
      recordCap: 12,
    }
    const ledger = {
      admit: vi.fn(),
      resetTurn: vi.fn(),
      size: vi.fn(),
    } as never
    const beginMemoryTurn = vi.fn()
    const drainMemoryReadTraces = vi.fn(() => [])
    const captured: LoopPorts[] = []
    const capturing: (i: string, p: LoopPorts, c: StepContext) => Promise<StepResult> = async (_i, p) => {
      captured.push(p)
      p.events?.stepFinalized({} as never, { status: 'passed', durationMs: 1 })
      return stepResult()
    }

    await runMemberTest(
      member({ steps: ['only'] }),
      baseConfig({
        executeStep: capturing,
        knowledgeReader: reader,
        knowledgeBudgets: budgets,
        knowledgeAsOfBuild: 41,
        recordLedger: ledger,
        beginMemoryTurn,
        drainMemoryReadTraces,
      }),
    )

    expect(captured[0].knowledgeReader).toBe(reader)
    expect(captured[0].knowledgeBudgets).toBe(budgets)
    expect(captured[0].knowledgeAsOfBuild).toBe(41)
    expect(captured[0].recordLedger).toBe(ledger)
    expect(captured[0].beginMemoryTurn).toBe(beginMemoryTurn)
    expect(captured[0].drainMemoryReadTraces).toBe(drainMemoryReadTraces)
  })

  it('runs an inline appium directive through the injected appiumScript handler', async () => {
    const rec = recordingExecuteStep([stepResult()])
    const appiumScript = vi.fn(async () => ({ success: true, data: { ok: 1 } }))
    const result = await runMemberTest(
      member({ steps: ['{{appium: mobile: scroll, direction: down}}'] }),
      baseConfig({ executeStep: rec.fn, appiumScript, adapter: makeAdapter({ platform: 'android' }) }),
    )
    expect(result.status).toBe('passed')
    expect(appiumScript).toHaveBeenCalledTimes(1)
    // executeStep bypassed for the inline appium path.
    expect(rec.instructions).toHaveLength(0)
    expect(result.steps[0].observation).toContain('Script returned')
  })
})
