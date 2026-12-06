// Pins the run shell: startRun owns the session identity, the bus and its seq, member iteration,
// the aggregate verdict and the handoff; a run-level cancel stops the run; the RunConfig arrives
// fully resolved, with no fs or providers; session.done resolves { verdict, handoff } with the
// handoff persisted exactly once; per-test outcomes are derived from the member results
// (spec/v2/runner.md §2.1/§2.2); and handoff step indices come from array position, never all zero.
//
// Runner package convention: `.js`-suffixed relative import specifiers. Fully-faked
// executor + ports — no real fs, providers, or timers.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { startRun } from '../shell.js'
import { assemblePerTestOutcome, skippedPerTestOutcome } from '../handoff-assembly.js'
import type {
  MemberTestExecutor,
  MemberTestRunContext,
  RunConfig,
  RunMemberDescriptor,
} from '../shell.js'
import type {
  EventLogPort,
  HandoffStorePort,
  PostVerdictPort,
  RunArtifactStorePort,
  RunTimerPort,
} from '../ports.js'
import { POST_VERDICT_STEP_BUDGET_MS } from '../ports.js'
import type { EvidenceArtifactStorePort } from '../../loop/ports.js'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import {
  CURRENT_HANDOFF_SCHEMA_VERSION,
  CURRENT_BUS_SCHEMA_VERSION,
  guardCompletedRunHandoff,
} from '@vostride/agent-qa-schema'
import type { RunArtifactStageInput, RunArtifactFinalizeInput } from '@vostride/agent-qa-schema'
import type { EarlierAttempt, StepResult, TestResult } from '../../result.js'
import type {
  CompletedRunHandoff,
  RunEventEnvelope,
  RunSession,
  StepEvidence,
  TestFinishedPayload,
  TestRetryScheduledPayload,
} from '@vostride/agent-qa-schema'

// The assembly runs unchanged; the cells read what the shell handed it for each member.
vi.mock(import('../handoff-assembly.js'), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    assemblePerTestOutcome: vi.fn(actual.assemblePerTestOutcome),
    skippedPerTestOutcome: vi.fn(actual.skippedPerTestOutcome),
  }
})

// ---- Fakes ---------------------------------------------------------------

function passResult(name: string, steps: StepResult[] = [defaultStep()]): TestResult {
  return { name, filePath: `${name}.test.ts`, status: 'passed', steps, duration: 1 }
}

function failResult(name: string, error?: string): TestResult {
  return {
    name,
    filePath: `${name}.test.ts`,
    status: 'failed',
    steps: [defaultStep({ status: 'failed', error })],
    duration: 1,
  }
}

function defaultStep(overrides: Partial<StepResult> = {}): StepResult {
  return { name: 'a step', status: 'passed', duration: 1, ...overrides }
}

interface FakeHandoffStore extends HandoffStorePort {
  saved: CompletedRunHandoff[]
  saveCalls: number
}

function makeFakeHandoffStore(options: { fail?: boolean } = {}): FakeHandoffStore {
  const saved: CompletedRunHandoff[] = []
  return {
    saved,
    saveCalls: 0,
    async save(handoff: CompletedRunHandoff) {
      this.saveCalls += 1
      if (options.fail) throw new Error('disk full')
      saved.push(handoff)
    },
  }
}

function makeFakeEventLog(): EventLogPort {
  const store: RunEventEnvelope[] = []
  return {
    append(envelope: RunEventEnvelope) {
      store.push(envelope)
    },
    read(fromSeq: number) {
      return store.filter(event => event.seq >= fromSeq)
    },
  }
}

interface FakeTimer extends RunTimerPort {
  fireLatest(): void
}

function makeFakeTimer(): FakeTimer {
  let scheduled: (() => void) | undefined
  return {
    schedule(_delayMs: number, fn: () => void) {
      scheduled = fn
      return () => {
        if (scheduled === fn) scheduled = undefined
      }
    },
    now: () => 1_700_000_000_000,
    fireLatest() {
      scheduled?.()
    },
  }
}

// An executor that resolves canned results by testId and records call order.
function scriptedExecutor(
  script: Record<string, TestResult>,
  calls: string[],
): MemberTestExecutor {
  return async (member: RunMemberDescriptor, ctx: MemberTestRunContext) => {
    calls.push(member.testId)
    void ctx
    return script[member.testId] ?? passResult(member.testId)
  }
}

// An executor whose active member hangs until its abortSignal fires.
function abortableExecutor(calls: string[]): MemberTestExecutor {
  return (member: RunMemberDescriptor, ctx: MemberTestRunContext) =>
    new Promise<TestResult>(resolve => {
      calls.push(member.testId)
      const cancelled: TestResult = {
        name: member.testId,
        filePath: `${member.testId}.test.ts`,
        status: 'cancelled',
        steps: [],
        duration: 1,
      }
      if (ctx.abortSignal.aborted) return resolve(cancelled)
      ctx.abortSignal.addEventListener('abort', () => resolve(cancelled), { once: true })
    })
}

function baseConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    runId: 'run-1' as RunConfig['runId'],
    scope: { tier: 'suite', key: 'checkout' },
    executionContext: 'local-headless',
    buildOrdinal: 7,
    configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
    members: [
      { testId: 'a', name: 'test a', filePath: 'a.test.ts' },
      { testId: 'b', name: 'test b', filePath: 'b.test.ts' },
    ],
    executor: scriptedExecutor({}, []),
    ports: { handoffStore: makeFakeHandoffStore(), eventLog: makeFakeEventLog() },
    ...overrides,
  }
}

function drain(session: RunSession): RunEventEnvelope[] {
  const received: RunEventEnvelope[] = []
  ;(session as unknown as { subscribe(fromSeq: number, handler: (e: RunEventEnvelope) => void): () => void })
    .subscribe(1, event => received.push(event))
  return received
}

function done(session: RunSession): Promise<{ verdict: string; handoff: CompletedRunHandoff }> {
  return (session as unknown as { done: Promise<{ verdict: string; handoff: CompletedRunHandoff }> }).done
}

function cancel(session: RunSession): void {
  ;(session as unknown as { cancel(): void }).cancel()
}

// ---- Synchronous session identity ----------------

describe('startRun — synchronous session identity', () => {
  it('returns a session synchronously carrying id, running status, executionContext', () => {
    const session = startRun(baseConfig())
    expect(session.id).toBe('run-1')
    expect(session.status).toBe('running')
    expect(session.executionContext).toBe('local-headless')
  })
})

// ---- run lifecycle and ordering ----

describe('run lifecycle emission (spec §2.2)', () => {
  it('the first event is runStarted at seq 1 with busSchemaVersion + header fields', async () => {
    const session = startRun(baseConfig())
    const events = drain(session)
    await done(session)

    const first = events[0]
    expect(first.type).toBe('runStarted')
    expect(first.seq).toBe(1)
    const payload = first.payload as Record<string, unknown>
    expect(payload.busSchemaVersion).toBe(CURRENT_BUS_SCHEMA_VERSION)
    expect(payload.scope).toEqual({ tier: 'suite', key: 'checkout' })
    expect(payload.executionContext).toBe('local-headless')
    expect(payload.buildOrdinal).toBe(7)
    expect(payload.configDigests).toEqual({ suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' })
    expect(payload.memberTestCount).toBe(2)
  })

  it('members execute in order, each bracketed by testStarted/testFinished; testFinished carries an outcome, never steps', async () => {
    const calls: string[] = []
    const session = startRun(baseConfig({ executor: scriptedExecutor({}, calls) }))
    const events = drain(session)
    await done(session)

    expect(calls).toEqual(['a', 'b'])
    const lifecycle = events.filter(e => e.type === 'testStarted' || e.type === 'testFinished')
    expect(lifecycle.map(e => e.type)).toEqual(['testStarted', 'testFinished', 'testStarted', 'testFinished'])
    for (const finished of events.filter(e => e.type === 'testFinished')) {
      const payload = finished.payload as Record<string, unknown>
      expect(payload.outcome).toBeDefined()
      expect(payload).not.toHaveProperty('steps')
    }
  })

  it('a shared failFastGroup skips remaining same-group members while other groups still run', async () => {
    const calls: string[] = []
    const members: RunMemberDescriptor[] = [
      { testId: 'g1-a', name: 'group 1 test a', filePath: 'g1-a.test.ts', failFastGroup: 'g1' },
      { testId: 'g1-b', name: 'group 1 test b', filePath: 'g1-b.test.ts', failFastGroup: 'g1' },
      { testId: 'g2-a', name: 'group 2 test a', filePath: 'g2-a.test.ts', failFastGroup: 'g2' },
    ]
    const session = startRun(
      baseConfig({
        members,
        executor: scriptedExecutor({ 'g1-a': failResult('g1-a') }, calls),
      }),
    )
    const events = drain(session)
    await done(session)

    // g1-b is skipped (executor never invoked); g2-a still runs.
    expect(calls).toEqual(['g1-a', 'g2-a'])
    const skipped = events
      .filter(e => e.type === 'testFinished')
      .map(e => (e.payload as { testId: string; outcome: string }))
    expect(skipped).toContainEqual(expect.objectContaining({ testId: 'g1-b', outcome: 'skipped' }))
  })

  it('a member whose session disconnected poisons its fail-fast group, and the rest are skipped', async () => {
    const SENTENCE = 'The browser closed before this test finished.'
    const disconnected: TestResult = {
      ...failResult('g1-a', 'Target page, context or browser has been closed'),
      failureSummary: SENTENCE,
      infrastructure: { cause: 'session-disconnected', message: SENTENCE },
    }
    const calls: string[] = []
    const members: RunMemberDescriptor[] = [
      { testId: 'g1-a', name: 'group 1 test a', filePath: 'g1-a.test.ts', failFastGroup: 'g1' },
      { testId: 'g1-b', name: 'group 1 test b', filePath: 'g1-b.test.ts', failFastGroup: 'g1' },
      { testId: 'g2-a', name: 'group 2 test a', filePath: 'g2-a.test.ts', failFastGroup: 'g2' },
    ]
    const session = startRun(
      baseConfig({ members, executor: scriptedExecutor({ 'g1-a': disconnected }, calls) }),
    )
    const events = drain(session)
    await done(session)

    expect(calls).toEqual(['g1-a', 'g2-a'])
    const finished = events
      .filter(e => e.type === 'testFinished')
      .map(e => e.payload as { testId: string; outcome: string })
    expect(finished).toContainEqual(expect.objectContaining({ testId: 'g1-a', outcome: 'failed' }))
    expect(finished).toContainEqual(expect.objectContaining({ testId: 'g1-b', outcome: 'skipped' }))
  })

  it('a member refused on its remote leaves its fail-fast group running, and each later member records its own refusal', async () => {
    const SENTENCE =
      'Remote grid (playwright ws://127.0.0.1:9) refused the credentials. Check its headers, query and basicAuth in registry.remotes.'
    const refused = (name: string): TestResult => ({
      name,
      filePath: `${name}.test.ts`,
      status: 'failed',
      steps: [],
      duration: 0,
      failureSummary: SENTENCE,
      remoteRefusal: true,
    })
    const calls: string[] = []
    const members: RunMemberDescriptor[] = [
      { testId: 'g1-a', name: 'group 1 test a', filePath: 'g1-a.test.ts', failFastGroup: 'g1' },
      { testId: 'g1-b', name: 'group 1 test b', filePath: 'g1-b.test.ts', failFastGroup: 'g1' },
      { testId: 'g2-a', name: 'group 2 test a', filePath: 'g2-a.test.ts', failFastGroup: 'g2' },
    ]
    const session = startRun(
      baseConfig({
        members,
        executor: scriptedExecutor({ 'g1-a': refused('g1-a'), 'g1-b': refused('g1-b') }, calls),
      }),
    )
    const events = drain(session)
    await done(session)

    expect(calls).toEqual(['g1-a', 'g1-b', 'g2-a'])
    const finished = events
      .filter(e => e.type === 'testFinished')
      .map(e => e.payload as { testId: string; outcome: string; failureSummary?: string })
    for (const testId of ['g1-a', 'g1-b']) {
      expect(finished).toContainEqual(
        expect.objectContaining({ testId, outcome: 'failed', failureSummary: SENTENCE }),
      )
    }
  })

  describe('a fail-fast group that runs again from its first member', () => {
    // Answers each member's scripted results in turn; the last one repeats.
    function attemptsExecutor(
      script: Record<string, readonly TestResult[]>,
      calls: string[],
    ): MemberTestExecutor {
      const seen = new Map<string, number>()
      return async (member: RunMemberDescriptor) => {
        calls.push(member.testId)
        const count = seen.get(member.testId) ?? 0
        seen.set(member.testId, count + 1)
        const results = script[member.testId]
        if (results === undefined) return passResult(member.testId)
        return results[Math.min(count, results.length - 1)]
      }
    }

    function groupMembers(ids: readonly string[]): RunMemberDescriptor[] {
      return ids.map((id) => ({
        testId: id,
        name: `test ${id}`,
        filePath: `${id}.test.ts`,
        failFastGroup: 'suite',
        exclusiveLane: 'suite-lane',
      }))
    }

    function groupAttempts(retries: number, restarts: string[]) {
      return {
        retriesFor: () => retries,
        async restart(group: string) {
          restarts.push(group)
        },
      }
    }

    it('runs every member again when its third member fails once and the group has a retry left', async () => {
      const calls: string[] = []
      const restarts: string[] = []
      const session = startRun(
        baseConfig({
          members: groupMembers(['a', 'b', 'c']),
          executor: attemptsExecutor({ c: [failResult('c'), passResult('c')] }, calls),
          groupAttempts: groupAttempts(1, restarts),
        }),
      )
      const { verdict, handoff } = await done(session)

      expect(calls).toEqual(['a', 'b', 'c', 'a', 'b', 'c'])
      expect(restarts).toEqual(['suite'])
      expect(verdict).toBe('passed')
      expect(handoff.tests.map((test) => test.outcome)).toEqual(['passed', 'passed', 'passed'])
    })

    it('poisons the group and runs nothing again when the group has no retry', async () => {
      const calls: string[] = []
      const restarts: string[] = []
      const session = startRun(
        baseConfig({
          members: groupMembers(['a', 'b', 'c']),
          executor: attemptsExecutor({ b: [failResult('b'), passResult('b')] }, calls),
          groupAttempts: groupAttempts(0, restarts),
        }),
      )
      const events = drain(session)
      const { verdict } = await done(session)

      expect(calls).toEqual(['a', 'b'])
      expect(restarts).toEqual([])
      expect(verdict).toBe('failed')
      expect(events.filter((e) => e.type === 'testRetryScheduled')).toEqual([])
      const finished = events
        .filter((e) => e.type === 'testFinished')
        .map((e) => e.payload as { testId: string; outcome: string })
      expect(finished).toContainEqual(expect.objectContaining({ testId: 'c', outcome: 'skipped' }))
    })

    it('does not run a member with no group again, whatever the port answers', async () => {
      const calls: string[] = []
      const restarts: string[] = []
      const session = startRun(
        baseConfig({
          members: [
            { testId: 'a', name: 'test a', filePath: 'a.test.ts', exclusiveLane: 'suite-lane' },
            { testId: 'b', name: 'test b', filePath: 'b.test.ts', exclusiveLane: 'suite-lane' },
          ],
          executor: attemptsExecutor({ a: [failResult('a'), passResult('a')] }, calls),
          groupAttempts: groupAttempts(3, restarts),
        }),
      )
      const { verdict } = await done(session)

      expect(calls).toEqual(['a', 'b'])
      expect(restarts).toEqual([])
      expect(verdict).toBe('failed')
    })

    it('starts no retry for a quarantined member\'s failure', async () => {
      const calls: string[] = []
      const restarts: string[] = []
      const session = startRun(
        baseConfig({
          members: groupMembers(['a', 'b']),
          executor: attemptsExecutor({ a: [failResult('a'), passResult('a')] }, calls),
          groupAttempts: groupAttempts(2, restarts),
          quarantined: [
            {
              product: 'checkout',
              filePath: 'a.test.ts',
              testName: 'test a',
              expiresAt: '2026-09-04T10:00:00.000Z',
            },
          ],
        }),
      )
      const { verdict } = await done(session)

      expect(calls).toEqual(['a', 'b'])
      expect(restarts).toEqual([])
      expect(verdict).toBe('passed')
    })

    it.each([1.5, -1, Number.POSITIVE_INFINITY, Number.NaN])(
      'reads a retry count of %s as no retry',
      async (count) => {
        const calls: string[] = []
        const restarts: string[] = []
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b']),
            executor: attemptsExecutor({ b: [failResult('b'), passResult('b')] }, calls),
            groupAttempts: groupAttempts(count, restarts),
          }),
        )
        const { verdict } = await done(session)

        expect(calls).toEqual(['a', 'b'])
        expect(restarts).toEqual([])
        expect(verdict).toBe('failed')
      },
    )

    it('warns and runs nothing again when the restart rejects', async () => {
      const calls: string[] = []
      const session = startRun(
        baseConfig({
          members: groupMembers(['a', 'b']),
          executor: attemptsExecutor({ b: [failResult('b'), passResult('b')] }, calls),
          groupAttempts: {
            retriesFor: () => 1,
            restart: async () => {
              throw new Error('the attempt-end hook failed')
            },
          },
        }),
      )
      const events = drain(session)
      const { verdict } = await done(session)

      expect(calls).toEqual(['a', 'b'])
      expect(verdict).toBe('failed')
      expect(events.filter((e) => e.type === 'testRetryScheduled')).toEqual([])
      const warnings = events
        .filter((e) => e.type === 'runWarning')
        .map((e) => e.payload as { code: string; message: string })
      expect(warnings).toContainEqual({
        code: 'group-restart-failed',
        message: 'the attempt-end hook failed',
      })
    })

    it('masks a declared secret in the warning for a restart that rejects', async () => {
      const secret = 'restart-sensitive-value'
      const session = startRun(
        baseConfig({
          members: groupMembers(['a', 'b']),
          secretRedactor: new SecretRedactor(new SecretStore({ RESTART_TOKEN: secret })),
          executor: attemptsExecutor({ b: [failResult('b'), passResult('b')] }, []),
          groupAttempts: {
            retriesFor: () => 1,
            restart: async () => {
              throw new Error(`the attempt-end hook printed ${secret}`)
            },
          },
        }),
      )
      const events = drain(session)
      await done(session)

      const warnings = events
        .filter((e) => e.type === 'runWarning')
        .map((e) => e.payload as { code: string; message: string })
      expect(warnings).toContainEqual({
        code: 'group-restart-failed',
        message: 'the attempt-end hook printed [secret:RESTART_TOKEN]',
      })
      expect(JSON.stringify(events)).not.toContain(secret)
    })

    describe('the attempt every member event of a second run carries', () => {
      const STEP_EVIDENCE = {
        cacheStatus: 'miss',
        verifierVerdict: { pass: true, reasoning: '' },
        servedBrief: { briefDigest: 'digest' },
      } as unknown as StepEvidence

      // Publishes one step's events through the member's sink, as the member runner does.
      function steppingExecutor(failOnce: string): MemberTestExecutor {
        let failed = false
        return async (member, ctx) => {
          ctx.events.stepStarted({ stepIndex: 0, stepText: 'open the page' })
          const emit = ctx.events.loopEmitFor(0)
          emit.subActionRecorded({
            plan: 'click open',
            plannedAction: { type: 'click', ref: 'e1' } as never,
            stateBefore: makeScreenState(),
            result: { success: true },
          }, 0)
          emit.stepFinalized(STEP_EVIDENCE, { status: 'passed' })
          if (member.testId === failOnce && !failed) {
            failed = true
            return failResult(member.testId)
          }
          return passResult(member.testId)
        }
      }

      const MEMBER_EVENTS = [
        'testStarted',
        'testFinished',
        'stepStarted',
        'stepFinalized',
        'subActionRecorded',
      ]

      function attemptsOf(events: RunEventEnvelope[]): unknown[] {
        return events
          .filter((e) => MEMBER_EVENTS.includes(e.type))
          .map((e) => (e.payload as { attempt?: unknown }).attempt)
      }

      it('every member event of a suite\'s second run carries attempt 1', async () => {
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: steppingExecutor('c'),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const events = drain(session)
        await done(session)

        const firstRetry = events.findIndex((e) => e.type === 'testRetryScheduled')
        const lastRetry = events.map((e) => e.type).lastIndexOf('testRetryScheduled')
        expect(firstRetry).toBeGreaterThan(0)
        const firstRun = attemptsOf(events.slice(0, firstRetry))
        const secondRun = attemptsOf(events.slice(lastRetry + 1))
        // Three members, each one testStarted, three step events and one testFinished.
        expect(firstRun).toEqual(Array(15).fill(0))
        expect(secondRun).toEqual(Array(15).fill(1))
      })

      it('a member skipped in the first run and the second run finishes each with its attempt', async () => {
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: attemptsExecutor({ b: [failResult('b')] }, []),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const events = drain(session)
        await done(session)

        const skipped = events
          .filter((e) => e.type === 'testFinished')
          .map((e) => e.payload as { testId: string; outcome: string; attempt?: number })
          .filter((payload) => payload.testId === 'c')
        expect(skipped).toEqual([
          expect.objectContaining({ outcome: 'skipped', attempt: 0 }),
          expect.objectContaining({ outcome: 'skipped', attempt: 1 }),
        ])
      })

      it('a test run on its own that passes on its second run starts at attempt 0 and finishes at attempt 1', async () => {
        const session = startRun(
          baseConfig({
            members: [{ testId: 'a', name: 'test a', filePath: 'a.test.ts' }],
            // The member runner's own loop: a retry event through the sink, then the last result.
            executor: async (member, ctx) => {
              ctx.events.testRetryScheduled({
                testId: member.testId,
                testIndex: ctx.testIndex,
                attempt: 1,
                maxAttempts: 2,
              })
              return { ...passResult(member.testId), retryCount: 1 }
            },
          }),
        )
        const events = drain(session)
        await done(session)

        const started = events.find((e) => e.type === 'testStarted')!
        const finished = events.find((e) => e.type === 'testFinished')!
        expect((started.payload as { attempt?: number }).attempt).toBe(0)
        expect((finished.payload as { attempt?: number }).attempt).toBe(1)
      })
    })

    describe('what a member that failed earlier carries', () => {
      type Seen = [string, MemberTestRunContext['rerun']]

      // Answers each member's scripted results in turn and records the context of every call.
      function recordingExecutor(
        script: Record<string, readonly TestResult[]>,
        seen: Seen[],
      ): MemberTestExecutor {
        const count = new Map<string, number>()
        return async (member, ctx) => {
          seen.push([member.testId, ctx.rerun])
          const n = count.get(member.testId) ?? 0
          count.set(member.testId, n + 1)
          const results = script[member.testId]
          if (results === undefined) return passResult(member.testId)
          return results[Math.min(n, results.length - 1)]
        }
      }

      function failedWith(name: string, summary: string): TestResult {
        return { ...failResult(name), failureSummary: summary }
      }

      function finishedOf(events: RunEventEnvelope[], testId: string) {
        return events
          .filter((e) => e.type === 'testFinished')
          .map((e) => e.payload as { testId: string; outcome: string; retryCount?: number })
          .filter((payload) => payload.testId === testId)
      }

      function loadedHandoff(handoff: CompletedRunHandoff): CompletedRunHandoff {
        return guardCompletedRunHandoff(JSON.parse(JSON.stringify(handoff)))
      }

      it('marks only the member that failed once and then passed as flaky', async () => {
        const seen: Seen[] = []
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: recordingExecutor(
              { c: [failedWith('c', 'c could not find the button'), passResult('c')] },
              seen,
            ),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const events = drain(session)
        const { verdict, handoff } = await done(session)

        expect(verdict).toBe('passed')
        for (const testId of ['a', 'b']) {
          for (const finished of finishedOf(events, testId)) {
            expect(finished.retryCount ?? 0).toBe(0)
          }
        }
        expect(finishedOf(events, 'c').at(-1)).toMatchObject({ outcome: 'passed', retryCount: 1 })

        const loaded = loadedHandoff(handoff)
        const [a, b, c] = loaded.tests
        for (const plain of [a, b]) {
          expect(plain).not.toHaveProperty('isRerun')
          expect(plain).not.toHaveProperty('rerunOrigin')
          expect(plain).not.toHaveProperty('rootCause')
        }
        expect(c).toMatchObject({
          outcome: 'passed',
          isRerun: true,
          rerunAttempt: 1,
          rootCause: { class: 'flake' },
          rerunOrigin: { attempt: 0, outcome: 'failed' },
        })
      })

      it('hands the re-run context only to the member whose own run failed', async () => {
        const seen: Seen[] = []
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: recordingExecutor(
              { c: [failedWith('c', 'c could not find the button'), passResult('c')] },
              seen,
            ),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        await done(session)

        expect(seen).toEqual([
          ['a', undefined],
          ['b', undefined],
          ['c', undefined],
          ['a', undefined],
          ['b', undefined],
          ['c', { attempt: 1, previousFailureSummary: 'c could not find the button' }],
        ])
      })

      it('keeps a skipped member\'s failure, so two members that failed in different attempts are each told their own', async () => {
        const seen: Seen[] = []
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: recordingExecutor(
              {
                b: [passResult('b'), failedWith('b', 'b saw no total'), passResult('b')],
                c: [failedWith('c', 'c could not find the button'), passResult('c')],
              },
              seen,
            ),
            groupAttempts: groupAttempts(2, []),
          }),
        )
        const { verdict, handoff } = await done(session)

        expect(verdict).toBe('passed')
        expect(seen).toEqual([
          ['a', undefined],
          ['b', undefined],
          ['c', undefined],
          ['a', undefined],
          ['b', undefined],
          ['a', undefined],
          ['b', { attempt: 2, previousFailureSummary: 'b saw no total' }],
          ['c', { attempt: 2, previousFailureSummary: 'c could not find the button' }],
        ])
        const [a, b, c] = loadedHandoff(handoff).tests
        expect(a).not.toHaveProperty('isRerun')
        expect(a).not.toHaveProperty('rootCause')
        expect(b).toMatchObject({
          outcome: 'passed',
          rerunAttempt: 2,
          rootCause: { class: 'flake' },
          rerunOrigin: { attempt: 1 },
        })
        expect(c).toMatchObject({
          outcome: 'passed',
          rerunAttempt: 2,
          rootCause: { class: 'flake' },
          rerunOrigin: { attempt: 0 },
        })
      })

      it('gives a member that fails again in the last attempt that attempt\'s number as its retry count', async () => {
        const seen: Seen[] = []
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: recordingExecutor(
              { c: [failedWith('c', 'c could not find the button')] },
              seen,
            ),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const events = drain(session)
        const { verdict, handoff } = await done(session)

        expect(verdict).toBe('failed')
        expect(finishedOf(events, 'c').at(-1)).toMatchObject({ outcome: 'failed', retryCount: 1 })
        const c = loadedHandoff(handoff).tests[2]
        expect(c).toMatchObject({
          outcome: 'failed',
          isRerun: true,
          rerunAttempt: 1,
          rerunOrigin: { attempt: 0, outcome: 'failed' },
        })
      })

      it('with three attempts, a member that failed the first and one that failed the second are both flaky when the third passes', async () => {
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: recordingExecutor(
              {
                a: [failedWith('a', 'a saw no total'), passResult('a')],
                b: [failedWith('b', 'b could not log in'), passResult('b')],
              },
              [],
            ),
            groupAttempts: groupAttempts(2, []),
          }),
        )
        const events = drain(session)
        const { verdict, handoff } = await done(session)

        expect(verdict).toBe('passed')
        expect(finishedOf(events, 'a').at(-1)).toMatchObject({ outcome: 'passed', retryCount: 2 })
        expect(finishedOf(events, 'b').at(-1)).toMatchObject({ outcome: 'passed', retryCount: 2 })
        expect(finishedOf(events, 'c').at(-1)).toMatchObject({ outcome: 'passed' })
        expect(finishedOf(events, 'c').at(-1)).not.toHaveProperty('retryCount')
        const [a, b, c] = loadedHandoff(handoff).tests
        expect(a).toMatchObject({ outcome: 'passed', rerunAttempt: 2, rootCause: { class: 'flake' } })
        expect(b).toMatchObject({ outcome: 'passed', rerunAttempt: 2, rootCause: { class: 'flake' } })
        expect(c).not.toHaveProperty('isRerun')
        expect(c).not.toHaveProperty('rootCause')
      })

      it('marks a member that failed in the first attempt and passes in the last as flaky when the last attempt fails at a later member', async () => {
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: recordingExecutor(
              {
                a: [failedWith('a', 'a saw no total'), passResult('a')],
                b: [failedWith('b', 'b could not log in')],
              },
              [],
            ),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const events = drain(session)
        const { verdict, handoff } = await done(session)

        expect(verdict).toBe('failed')
        expect(finishedOf(events, 'a').at(-1)).toMatchObject({ outcome: 'passed', retryCount: 1 })
        expect(finishedOf(events, 'b').at(-1)).toMatchObject({ outcome: 'failed' })
        expect(finishedOf(events, 'b').at(-1)).not.toHaveProperty('retryCount')
        const [a, b] = loadedHandoff(handoff).tests
        expect(a).toMatchObject({
          outcome: 'passed',
          isRerun: true,
          rerunAttempt: 1,
          rootCause: { class: 'flake' },
        })
        expect(b).toMatchObject({ outcome: 'failed' })
        expect(b).not.toHaveProperty('isRerun')
      })
    })

    describe('what each attempt of a suite keeps', () => {
      beforeEach(() => {
        vi.mocked(assemblePerTestOutcome).mockClear()
        vi.mocked(skippedPerTestOutcome).mockClear()
      })

      // The last result each member's outcome was assembled from.
      function finalResults(): Map<string, TestResult> {
        return new Map(
          vi
            .mocked(assemblePerTestOutcome)
            .mock.calls.map(([member, result]) => [member.testId, result]),
        )
      }

      // What the shell held for each member the last time it published the member skipped.
      function heldForSkipped(): Map<string, readonly EarlierAttempt[] | undefined> {
        return new Map(
          vi
            .mocked(skippedPerTestOutcome)
            .mock.calls.map(([member, , , earlier]) => [member.testId, earlier]),
        )
      }

      it('a suite that runs twice keeps both attempts on each member\'s result, each with that run\'s own result', async () => {
        const first = {
          a: { ...passResult('a'), duration: 11 },
          b: { ...passResult('b'), duration: 12 },
          c: { ...failResult('c', 'c saw no button'), duration: 13, failureSummary: 'c saw no button' },
        }
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: attemptsExecutor(
              {
                a: [first.a, { ...passResult('a'), duration: 21 }],
                b: [first.b, { ...passResult('b'), duration: 22 }],
                c: [first.c, { ...passResult('c'), duration: 23 }],
              },
              [],
            ),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const { verdict } = await done(session)

        expect(verdict).toBe('passed')
        const results = finalResults()
        expect(results.get('a')).toMatchObject({ status: 'passed', duration: 21 })
        expect(results.get('a')?.earlierAttempts).toEqual([
          { attempt: 0, outcome: 'passed', result: first.a },
        ])
        expect(results.get('b')).toMatchObject({ status: 'passed', duration: 22 })
        expect(results.get('b')?.earlierAttempts).toEqual([
          { attempt: 0, outcome: 'passed', result: first.b },
        ])
        expect(results.get('c')).toMatchObject({ status: 'passed', duration: 23, retryCount: 1 })
        expect(results.get('c')?.earlierAttempts).toEqual([
          { attempt: 0, outcome: 'failed', result: first.c },
        ])
        // Detached: each kept result is a copy, never the object the attempt answered.
        expect(results.get('a')?.earlierAttempts?.[0].result).not.toBe(first.a)
      })

      it('a suite that runs twice keeps both attempts, and a member skipped in the first has no result for it', async () => {
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: attemptsExecutor({ a: [failResult('a'), passResult('a')] }, []),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        await done(session)

        const results = finalResults()
        expect(results.get('a')?.earlierAttempts).toEqual([
          { attempt: 0, outcome: 'failed', result: failResult('a') },
        ])
        expect(results.get('b')?.earlierAttempts).toEqual([{ attempt: 0, outcome: 'skipped' }])
        expect(results.get('c')?.earlierAttempts).toEqual([{ attempt: 0, outcome: 'skipped' }])
      })

      it('a suite whose last attempt fails at its first member keeps both attempts for each member it skipped', async () => {
        const firstB = { ...passResult('b'), duration: 12 }
        const firstC = { ...failResult('c', 'c saw no button'), duration: 13 }
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: attemptsExecutor(
              {
                a: [passResult('a'), failResult('a', 'a broke')],
                b: [firstB],
                c: [firstC],
              },
              [],
            ),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const { verdict } = await done(session)

        expect(verdict).toBe('failed')
        expect(finalResults().get('a')?.earlierAttempts).toEqual([
          { attempt: 0, outcome: 'passed', result: passResult('a') },
        ])
        const held = heldForSkipped()
        expect(held.get('b')).toEqual([{ attempt: 0, outcome: 'passed', result: firstB }])
        expect(held.get('c')).toEqual([{ attempt: 0, outcome: 'failed', result: firstC }])
      })

      it('a run cancelled during its second attempt ends cancelled and keeps each member\'s first attempt', async () => {
        let session: RunSession | undefined
        let runsOfB = 0
        session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: async (member, ctx) => {
              if (member.testId === 'c') return failResult('c', 'c saw no button')
              if (member.testId === 'a') return passResult('a')
              runsOfB += 1
              if (runsOfB === 1) return passResult('b')
              // The second run of b is in flight when the run is cancelled.
              return new Promise<TestResult>((resolve) => {
                ctx.abortSignal.addEventListener(
                  'abort',
                  () => resolve({ ...passResult('b'), status: 'cancelled', steps: [] }),
                  { once: true },
                )
                cancel(session!)
              })
            },
            groupAttempts: groupAttempts(2, []),
          }),
        )
        const events = drain(session)
        const { verdict } = await done(session)

        expect(verdict).toBe('cancelled')
        expect(events.filter((e) => e.type === 'testRetryScheduled')).toHaveLength(3)
        const results = finalResults()
        expect(results.get('a')?.earlierAttempts).toEqual([
          { attempt: 0, outcome: 'passed', result: passResult('a') },
        ])
        expect(results.get('b')).toMatchObject({ status: 'cancelled' })
        expect(results.get('b')?.retryCount).toBeUndefined()
        expect(results.get('b')?.earlierAttempts).toEqual([
          { attempt: 0, outcome: 'passed', result: passResult('b') },
        ])
        expect(heldForSkipped().get('c')).toEqual([
          { attempt: 0, outcome: 'failed', result: failResult('c', 'c saw no button') },
        ])
      })

      // A test's own loop keeps its first attempt and announces its second, as the member runner does.
      function startSecondAttempt(ctx: MemberTestRunContext): void {
        ctx.keepEarlierAttempt?.({
          attempt: 0,
          outcome: 'failed',
          result: { ...failResult('a', 'a saw no button'), duration: 200 },
        })
        ctx.events.testRetryScheduled({
          testId: 'a',
          testIndex: ctx.testIndex,
          attempt: 1,
          maxAttempts: 2,
          previous: { outcome: 'failed' },
        })
      }

      it('a test run on its own cancelled during its second attempt ends cancelled and keeps its first attempt', async () => {
        let now = 0
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
        try {
          let session: RunSession | undefined
          session = startRun(
            baseConfig({
              members: [{ testId: 'a', name: 'test a', filePath: 'a.test.ts' }],
              executor: async (_member, ctx) => {
                now = 200
                startSecondAttempt(ctx)
                // The first member starts inside startRun, before the session is assigned.
                await Promise.resolve()
                now = 220
                return new Promise<TestResult>((resolve) => {
                  ctx.abortSignal.addEventListener(
                    'abort',
                    () => resolve({ ...passResult('a'), status: 'cancelled', steps: [] }),
                    { once: true },
                  )
                  cancel(session!)
                })
              },
            }),
          )
          const events = drain(session)
          const { verdict, handoff } = await done(session)

          expect(verdict).toBe('cancelled')
          const finished = events.find((e) => e.type === 'testFinished')
          expect(finished?.payload as TestFinishedPayload).toMatchObject({
            attempt: 1,
            durationMs: 220,
            attemptDurationMs: 20,
          })
          const [test] = handoff.tests
          expect(test).toMatchObject({ outcome: 'cancelled', isRerun: true, rerunAttempt: 1 })
          expect(
            test?.attempts?.map(({ attempt, outcome, durationMs }) => ({
              attempt,
              outcome,
              durationMs,
            })),
          ).toEqual([
            { attempt: 0, outcome: 'failed', durationMs: 200 },
            { attempt: 1, outcome: 'cancelled', durationMs: 20 },
          ])
        } finally {
          clock.mockRestore()
        }
      })

      it('a test run on its own whose second attempt throws ends failed and keeps its first attempt', async () => {
        let now = 0
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
        try {
          const session = startRun(
            baseConfig({
              members: [{ testId: 'a', name: 'test a', filePath: 'a.test.ts' }],
              executor: async (_member, ctx) => {
                now = 200
                startSecondAttempt(ctx)
                now = 220
                throw new Error('the second attempt broke')
              },
            }),
          )
          const events = drain(session)
          const { verdict, handoff } = await done(session)

          expect(verdict).toBe('failed')
          expect(warningsOf(events, 'member-executor-error')).toHaveLength(1)
          const finished = events.find((e) => e.type === 'testFinished')
          expect(finished?.payload as TestFinishedPayload).toMatchObject({
            attempt: 1,
            durationMs: 220,
            attemptDurationMs: 20,
          })
          const [test] = handoff.tests
          expect(test).toMatchObject({ outcome: 'failed', isRerun: true, rerunAttempt: 1 })
          expect(
            test?.attempts?.map(({ attempt, outcome, durationMs }) => ({
              attempt,
              outcome,
              durationMs,
            })),
          ).toEqual([
            { attempt: 0, outcome: 'failed', durationMs: 200 },
            { attempt: 1, outcome: 'failed', durationMs: 20 },
          ])
        } finally {
          clock.mockRestore()
        }
      })
    })

    describe('what ends the retries, and what the retry event says', () => {
      it('ends the retries when a member\'s executor throws, whatever the group\'s count', async () => {
        const calls: string[] = []
        const restarts: string[] = []
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: async (member) => {
              calls.push(member.testId)
              if (member.testId === 'b') throw new Error('the suite setup threw')
              return passResult(member.testId)
            },
            groupAttempts: groupAttempts(3, restarts),
          }),
        )
        const events = drain(session)
        const { verdict } = await done(session)

        expect(calls).toEqual(['a', 'b'])
        expect(restarts).toEqual([])
        expect(verdict).toBe('failed')
        expect(events.filter((e) => e.type === 'testRetryScheduled')).toEqual([])
      })

      it('ends the retries when a member could get no browser or session, with retries left', async () => {
        const SENTENCE = 'No browser could be started for this attempt.'
        const unavailable: TestResult = {
          ...failResult('b', SENTENCE),
          failureSummary: SENTENCE,
          infrastructure: { cause: 'session-unavailable', message: SENTENCE },
        }
        const calls: string[] = []
        const restarts: string[] = []
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: attemptsExecutor({ b: [unavailable, passResult('b')] }, calls),
            groupAttempts: groupAttempts(3, restarts),
          }),
        )
        const events = drain(session)
        const { verdict } = await done(session)

        expect(calls).toEqual(['a', 'b'])
        expect(restarts).toEqual([])
        expect(verdict).toBe('failed')
        expect(events.filter((e) => e.type === 'testRetryScheduled')).toEqual([])
        const finished = events
          .filter((e) => e.type === 'testFinished')
          .map((e) => e.payload as { testId: string; outcome: string })
        expect(finished).toContainEqual(expect.objectContaining({ testId: 'c', outcome: 'skipped' }))
      })

      it('runs the group again when a member\'s session disconnected and a retry is left', async () => {
        const SENTENCE = 'The browser closed before this test finished.'
        const disconnected: TestResult = {
          ...failResult('b', SENTENCE),
          failureSummary: SENTENCE,
          infrastructure: { cause: 'session-disconnected', message: SENTENCE },
        }
        const calls: string[] = []
        const restarts: string[] = []
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: attemptsExecutor({ b: [disconnected, passResult('b')] }, calls),
            groupAttempts: groupAttempts(1, restarts),
          }),
        )
        const { verdict } = await done(session)

        expect(calls).toEqual(['a', 'b', 'a', 'b', 'c'])
        expect(restarts).toEqual(['suite'])
        expect(verdict).toBe('passed')
      })

      it('announces no retry and runs nothing again when the run is cancelled during the restart', async () => {
        const calls: string[] = []
        let session: RunSession | undefined
        let restarted = false
        session = startRun(
          baseConfig({
            members: [
              ...groupMembers(['a', 'b']),
              { testId: 'x', name: 'test x', filePath: 'x.test.ts' },
            ],
            executor: attemptsExecutor({ b: [failResult('b'), passResult('b')] }, calls),
            groupAttempts: {
              retriesFor: () => 2,
              restart: async () => {
                restarted = true
                cancel(session!)
                await Promise.resolve()
              },
            },
          }),
        )
        const events = drain(session)
        const { verdict } = await done(session)

        expect(restarted).toBe(true)
        expect(calls).toEqual(['a', 'b'])
        expect(verdict).toBe('cancelled')
        expect(events.filter((e) => e.type === 'testRetryScheduled')).toEqual([])
        const finished = events
          .filter((e) => e.type === 'testFinished')
          .map((e) => e.payload as { testId: string; outcome: string })
        expect(finished).toContainEqual(expect.objectContaining({ testId: 'x', outcome: 'skipped' }))
      })

      describe('a suite member cancelled in the first attempt with retries left', () => {
        function countRuns(runs: Map<string, number>, testId: string): void {
          runs.set(testId, (runs.get(testId) ?? 0) + 1)
        }

        it('starts no second attempt when the run is cancelled in the first attempt while a member runs', async () => {
          const runs = new Map<string, number>()
          const restarts: string[] = []
          let session: RunSession | undefined
          session = startRun(
            baseConfig({
              members: groupMembers(['a', 'b', 'c']),
              executor: async (member, ctx) => {
                countRuns(runs, member.testId)
                if (member.testId !== 'b') return passResult(member.testId)
                return new Promise<TestResult>((resolve) => {
                  ctx.abortSignal.addEventListener(
                    'abort',
                    () => resolve({ ...failResult('b'), status: 'cancelled' }),
                    { once: true },
                  )
                  cancel(session!)
                })
              },
              groupAttempts: groupAttempts(2, restarts),
            }),
          )
          const events = drain(session)
          const { verdict } = await done(session)

          expect(verdict).toBe('cancelled')
          expect(events.filter((e) => e.type === 'testRetryScheduled')).toEqual([])
          expect(restarts).toEqual([])
          expect(Object.fromEntries(runs)).toEqual({ a: 1, b: 1 })
        })

        it('starts no second attempt when the run is cancelled in the first attempt just after a member failed', async () => {
          const runs = new Map<string, number>()
          const restarts: string[] = []
          const session = startRun(
            baseConfig({
              members: groupMembers(['a', 'b', 'c']),
              executor: async (member) => {
                countRuns(runs, member.testId)
                return member.testId === 'b' ? failResult('b') : passResult(member.testId)
              },
              groupAttempts: groupAttempts(2, restarts),
            }),
          )
          session.subscribe(1, (event) => {
            const payload = event.payload as { testId?: string; outcome?: string }
            if (event.type === 'testFinished' && payload.outcome === 'failed') cancel(session)
          })
          const events = drain(session)
          const { verdict } = await done(session)

          expect(verdict).toBe('cancelled')
          expect(events.filter((e) => e.type === 'testRetryScheduled')).toEqual([])
          expect(restarts).toEqual([])
          expect(Object.fromEntries(runs)).toEqual({ a: 1, b: 1 })
        })

        it('starts no second attempt when a member ended cancelled in the first attempt and another failed', async () => {
          const runs = new Map<string, number>()
          const restarts: string[] = []
          const session = startRun(
            baseConfig({
              members: groupMembers(['a', 'b', 'c']),
              executor: async (member) => {
                countRuns(runs, member.testId)
                if (member.testId === 'a') return { ...passResult('a'), status: 'cancelled' }
                return member.testId === 'b' ? failResult('b') : passResult(member.testId)
              },
              groupAttempts: groupAttempts(2, restarts),
            }),
          )
          const events = drain(session)
          await done(session)

          expect(events.filter((e) => e.type === 'testRetryScheduled')).toEqual([])
          expect(restarts).toEqual([])
          expect(Object.fromEntries(runs)).toEqual({ a: 1, b: 1 })
        })
      })

      it('announces the members an abandoned attempt did not reach before the retry events', async () => {
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: attemptsExecutor({ b: [failResult('b'), passResult('b')] }, []),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const events = drain(session)
        await done(session)

        const order = events
          .filter((e) => ['testStarted', 'testFinished', 'testRetryScheduled'].includes(e.type))
          .map((e) => {
            const payload = e.payload as { testId: string; outcome?: string }
            return `${e.type}:${payload.testId}${payload.outcome === 'skipped' ? ':skipped' : ''}`
          })
        expect(order.slice(0, 10)).toEqual([
          'testStarted:a',
          'testFinished:a',
          'testStarted:b',
          'testFinished:b',
          'testFinished:c:skipped',
          'testRetryScheduled:a',
          'testRetryScheduled:b',
          'testRetryScheduled:c',
          'testStarted:a',
          'testFinished:a',
        ])
      })

      it('names the member that failed on every retry event, with its reason masked', async () => {
        const secret = 'retry-reason-sensitive-value'
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            secretRedactor: new SecretRedactor(new SecretStore({ CHECKOUT_TOKEN: secret })),
            executor: attemptsExecutor(
              {
                b: [
                  { ...failResult('b'), failureSummary: `b was refused with ${secret}` },
                  passResult('b'),
                ],
              },
              [],
            ),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const events = drain(session)
        await done(session)

        const retries = events
          .filter((e) => e.type === 'testRetryScheduled')
          .map((e) => e.payload as Record<string, unknown>)
        expect(retries.map((payload) => payload.testId)).toEqual(['a', 'b', 'c'])
        for (const payload of retries) {
          expect(payload).toMatchObject({
            failedTestIndex: 1,
            failedTestName: 'test b',
            attempt: 1,
            maxAttempts: 2,
          })
          expect(payload.reason).toContain('b was refused with')
          expect(payload.reason).not.toContain(secret)
        }
      })

      it('tells each member\'s retry event the attempt it ends, with that member\'s own result', async () => {
        const secret = 'ended-attempt-sensitive-value'
        const recordingOf = (hex: string) => ({
          state: 'present' as const,
          ref: { id: `recording:${hex.repeat(64)}` as const, sha: hex.repeat(64) },
          contentType: 'video/webm' as const,
          byteLength: 1024,
        })
        const SENTENCE = `The browser closed while sending ${secret}.`
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            secretRedactor: new SecretRedactor(new SecretStore({ SESSION_TOKEN: secret })),
            executor: attemptsExecutor(
              {
                a: [{ ...passResult('a'), duration: 11, recording: recordingOf('a') }],
                b: [{ ...passResult('b'), duration: 22, recording: recordingOf('b') }],
                c: [
                  {
                    ...failResult('c', SENTENCE),
                    duration: 33,
                    recording: recordingOf('c'),
                    failureSummary: SENTENCE,
                    infrastructure: { cause: 'session-disconnected', message: SENTENCE },
                  },
                  passResult('c'),
                ],
              },
              [],
            ),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const events = drain(session)
        await done(session)

        const retries = events
          .filter((e) => e.type === 'testRetryScheduled')
          .map((e) => e.payload as TestRetryScheduledPayload)
        expect(retries.map((payload) => [payload.testId, payload.attempt])).toEqual([
          ['a', 1],
          ['b', 1],
          ['c', 1],
        ])
        expect(retries.map((payload) => payload.previous)).toEqual([
          { outcome: 'passed', durationMs: 11, recording: recordingOf('a') },
          { outcome: 'passed', durationMs: 22, recording: recordingOf('b') },
          {
            outcome: 'failed',
            durationMs: 33,
            recording: recordingOf('c'),
            infrastructure: {
              cause: 'session-disconnected',
              message: 'The browser closed while sending [secret:SESSION_TOKEN].',
            },
          },
        ])
        expect(JSON.stringify(retries)).not.toContain(secret)
      })

      it('tells a member skipped in the attempt it ends that it was skipped', async () => {
        const session = startRun(
          baseConfig({
            members: groupMembers(['a', 'b', 'c']),
            executor: attemptsExecutor({ b: [failResult('b'), passResult('b')] }, []),
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const events = drain(session)
        await done(session)

        const retries = events
          .filter((e) => e.type === 'testRetryScheduled')
          .map((e) => e.payload as TestRetryScheduledPayload)
        expect(retries.map((payload) => [payload.testId, payload.previous?.outcome])).toEqual([
          ['a', 'passed'],
          ['b', 'failed'],
          ['c', 'skipped'],
        ])
        expect(retries[2].previous).toEqual({ outcome: 'skipped' })
      })

      it('finishes a member skipped in a suite with its suite\'s id, name, index and total', async () => {
        const members = groupMembers(['a', 'b', 'c']).map((member, index) => ({
          ...member,
          suiteId: 's_checkout',
          suiteName: 'Checkout',
          suiteIndex: 1,
          suiteTotal: 2,
          testIndex: index,
        }))
        const session = startRun(
          baseConfig({
            members,
            executor: attemptsExecutor({ b: [failResult('b')] }, []),
            groupAttempts: groupAttempts(0, []),
          }),
        )
        const events = drain(session)
        await done(session)

        const skipped = events
          .filter((e) => e.type === 'testFinished')
          .map((e) => e.payload as TestFinishedPayload)
          .find((payload) => payload.testId === 'c')
        expect(skipped).toMatchObject({
          outcome: 'skipped',
          name: 'test c',
          filePath: 'c.test.ts',
          suiteId: 's_checkout',
          suiteName: 'Checkout',
          suiteIndex: 1,
          suiteTotal: 2,
        })
      })

      it('runs a second suite on the same lane only after the first suite\'s retry, one call at a time', async () => {
        const calls: string[] = []
        let inFlight = 0
        let overlapped = false
        let failedOnce = false
        const suite = (group: string, ids: readonly string[]): RunMemberDescriptor[] =>
          ids.map((id) => ({
            testId: id,
            name: `test ${id}`,
            filePath: `${id}.test.ts`,
            failFastGroup: group,
            exclusiveLane: 'suite-lane',
          }))
        const session = startRun(
          baseConfig({
            members: [...suite('first', ['f1', 'f2']), ...suite('second', ['s1', 's2'])],
            workers: 4,
            executor: async (member) => {
              inFlight += 1
              if (inFlight > 1) overlapped = true
              calls.push(member.testId)
              await new Promise((resolve) => setTimeout(resolve, 1))
              inFlight -= 1
              if (member.testId === 'f2' && !failedOnce) {
                failedOnce = true
                return failResult('f2')
              }
              return passResult(member.testId)
            },
            groupAttempts: groupAttempts(1, []),
          }),
        )
        const { verdict } = await done(session)

        expect(verdict).toBe('passed')
        expect(calls).toEqual(['f1', 'f2', 'f1', 'f2', 's1', 's2'])
        expect(overlapped).toBe(false)
      })
    })
  })

  it('publishes verdict exactly once, before runFinished; runFinished is last, once, and with NO postVerdict port composed reads detached, with finalSeq = its own seq', async () => {
    const session = startRun(baseConfig())
    const events = drain(session)
    await done(session)

    const verdicts = events.filter(e => e.type === 'verdict')
    const finishes = events.filter(e => e.type === 'runFinished')
    expect(verdicts).toHaveLength(1)
    expect(finishes).toHaveLength(1)
    const verdictIdx = events.findIndex(e => e.type === 'verdict')
    const finishIdx = events.findIndex(e => e.type === 'runFinished')
    expect(verdictIdx).toBeLessThan(finishIdx)
    expect(finishIdx).toBe(events.length - 1)
    const finishPayload = finishes[0].payload as { disposition: string; finalSeq: number }
    // With no `ports.postVerdict` step composed, the shell decides `detached`, with no warning.
    expect(
      finishPayload.disposition,
      'a run with no post-verdict port composed reports detached',
    ).toBe('detached')
    expect(finishPayload.finalSeq).toBe(finishes[0].seq)
  })

  it('a full passing run emits no chip-event types (defined-never-emitted)', async () => {
    const session = startRun(baseConfig())
    const events = drain(session)
    await done(session)
    const chips = new Set([
      'analysisStarted', 'analysisCompleted', 'analysisFailed',
      'curationStarted', 'curationCompleted', 'curationFailed',
    ])
    expect(events.some(e => chips.has(e.type))).toBe(false)
  })
})

// ---- Cancellation ----------------------------------------------------------

describe('a warning a test\'s executor records', () => {
  function warningExecutor(code: string, message: string, result?: TestResult): MemberTestExecutor {
    return async (member, ctx) => {
      if (member.testId === 'a') ctx.warn?.(code, message)
      return result !== undefined && member.testId === 'a' ? result : passResult(member.testId)
    }
  }

  it('ctx.warn puts one runWarning with its code and message on the bus, before the test finishes', async () => {
    const session = startRun(
      baseConfig({ executor: warningExecutor('some-code', 'A sentence about test a.') }),
    )
    const events = drain(session)
    await done(session)

    const warnings = events.filter((e) => e.type === 'runWarning')
    expect(warnings.map((e) => e.payload)).toEqual([
      { code: 'some-code', message: 'A sentence about test a.' },
    ])
    const finishedA = events.findIndex(
      (e) => e.type === 'testFinished' && (e.payload as { testId: string }).testId === 'a',
    )
    expect(events.indexOf(warnings[0])).toBeLessThan(finishedA)
  })

  it('masks a declared secret in the message ctx.warn records', async () => {
    const SECRET = 'SECRET-WARN-QZ'
    const session = startRun(
      baseConfig({
        secretRedactor: new SecretRedactor(new SecretStore({ SECRET_WARN: SECRET })),
        executor: warningExecutor('some-code', `Could not reach ${SECRET} after test a.`),
      }),
    )
    const events = drain(session)
    await done(session)

    const warning = events.find((e) => e.type === 'runWarning')
    const message = (warning?.payload as { message: string }).message
    expect(message).not.toContain(SECRET)
    expect(message).toContain('after test a.')
  })

  it('a warning from ctx.warn leaves every test\'s outcome and the run\'s verdict as they were', async () => {
    const outcomesOf = async (executor: MemberTestExecutor) => {
      const session = startRun(baseConfig({ executor }))
      const events = drain(session)
      const { verdict } = await done(session)
      const outcomes = events
        .filter((e) => e.type === 'testFinished')
        .map((e) => (e.payload as { testId: string; outcome: string }))
        .map(({ testId, outcome }) => ({ testId, outcome }))
      return { verdict, outcomes }
    }

    for (const result of [passResult('a'), failResult('a', 'the button was not there')]) {
      const warned = await outcomesOf(warningExecutor('some-code', 'a sentence', result))
      const silent = await outcomesOf(async (member) =>
        member.testId === 'a' ? result : passResult(member.testId),
      )
      expect(warned).toEqual(silent)
    }
  })
})

describe('run-level cancel', () => {
  it('session.cancel() aborts the active member, skips the rest, aggregates cancelled', async () => {
    const calls: string[] = []
    const session = startRun(baseConfig({ executor: abortableExecutor(calls) }))
    drain(session)
    cancel(session)
    const { verdict } = await done(session)
    expect(verdict).toBe('cancelled')
    // The second member is never started once the run is cancelled.
    expect(calls).toEqual(['a'])
  })
})

// ---- Handoff -------------------------------------

describe('handoff — exactly one per run', () => {
  it('session.done resolves the same handoff that is persisted through the store port, exactly once', async () => {
    const store = makeFakeHandoffStore()
    const session = startRun(baseConfig({ ports: { handoffStore: store, eventLog: makeFakeEventLog() } }))
    drain(session)
    const { handoff } = await done(session)
    expect(store.saveCalls).toBe(1)
    expect(store.saved[0]).toBe(handoff)
  })

  it('the handoff carries the §A8 header fields and per-test outcomes', async () => {
    const store = makeFakeHandoffStore()
    const session = startRun(baseConfig({ ports: { handoffStore: store, eventLog: makeFakeEventLog() } }))
    drain(session)
    const { handoff } = await done(session)
    expect(handoff.schemaVersion).toBe(CURRENT_HANDOFF_SCHEMA_VERSION)
    expect(handoff.runId).toBe('run-1')
    expect(handoff.scope).toEqual({ tier: 'suite', key: 'checkout' })
    expect(handoff.buildOrdinal).toBe(7)
    expect(handoff.executionContext).toBe('local-headless')
    expect(handoff.configDigests).toEqual({ suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' })
    expect(typeof handoff.startedAt).toBe('number')
    expect(typeof handoff.endedAt).toBe('number')
    expect(handoff.tests).toHaveLength(2)
  })

  it('handoff step indices are re-derived from array position (never all-zero)', async () => {
    const twoSteps = passResult('a', [
      defaultStep({ name: 's0', evidence: { stepIndex: 0 } as unknown as StepEvidence }),
      defaultStep({ name: 's1', evidence: { stepIndex: 0 } as unknown as StepEvidence }),
    ])
    const session = startRun(
      baseConfig({ members: [{ testId: 'a', name: 'test a', filePath: 'a.test.ts' }], executor: scriptedExecutor({ a: twoSteps }, []) }),
    )
    drain(session)
    const { handoff } = await done(session)
    expect(handoff.tests[0].steps.map(s => s.stepIndex)).toEqual([0, 1])
  })

  it('a step WITHOUT evidence still yields a synthesized minimal StepEvidence (synthesize, do not drop)', async () => {
    const noEvidence = passResult('a', [defaultStep({ name: 's0' })])
    const session = startRun(
      baseConfig({ members: [{ testId: 'a', name: 'test a', filePath: 'a.test.ts' }], executor: scriptedExecutor({ a: noEvidence }, []) }),
    )
    drain(session)
    const { handoff } = await done(session)
    expect(handoff.tests[0].steps).toHaveLength(1)
    expect(handoff.tests[0].steps[0]).toMatchObject({ stepIndex: 0 })
  })

  it('handoff-store save failure publishes runWarning handoff-write-failed and done STILL resolves (verdict independence)', async () => {
    const store = makeFakeHandoffStore({ fail: true })
    const session = startRun(baseConfig({ ports: { handoffStore: store, eventLog: makeFakeEventLog() } }))
    const events = drain(session)
    const { verdict } = await done(session)
    expect(verdict).toBe('passed')
    const warning = events.find(
      e => e.type === 'runWarning' && (e.payload as { code: string }).code === 'handoff-write-failed',
    )
    expect(warning).toBeDefined()
  })
})

// Descriptor parity fields ride testStarted; failureSummary on testFinished is masked at the sink.

describe('enriched testStarted / testFinished payloads', () => {
  const SECRET = 'SECRET-QZ'
  const secretRedactor = new SecretRedactor(new SecretStore({ SECRET_QZ: SECRET }))

  it('testStarted carries the member descriptor parity fields when present', async () => {
    const members: RunMemberDescriptor[] = [
      {
        testId: 'checkout-happy',
        name: 'Checkout happy path',
        filePath: 'tests/checkout.yaml',
        suiteId: 'checkout-suite',
        suiteName: 'Checkout',
        suiteIndex: 0,
        suiteTotal: 2,
        totalSteps: 4,
      },
    ]
    const session = startRun(baseConfig({ members, executor: scriptedExecutor({}, []) }))
    const events = drain(session)
    await done(session)

    const started = events.find(e => e.type === 'testStarted')
    expect(started).toBeDefined()
    expect(started!.payload).toMatchObject({
      testId: 'checkout-happy',
      testIndex: 0,
      filePath: 'tests/checkout.yaml',
      suiteId: 'checkout-suite',
      suiteName: 'Checkout',
      suiteIndex: 0,
      suiteTotal: 2,
      totalSteps: 4,
    })
  })

  it('a bare member (no optional parity fields) yields a testStarted with no undefined-holes (JSON round-trip)', async () => {
    const session = startRun(baseConfig({ members: [{ testId: 'a', name: 'test a', filePath: 'a.test.ts' }], executor: scriptedExecutor({}, []) }))
    const events = drain(session)
    await done(session)

    const started = events.find(e => e.type === 'testStarted')!
    // filePath is required, so it always rides the payload.
    expect(started.payload).toHaveProperty('filePath', 'a.test.ts')
    expect(started.payload).not.toHaveProperty('suiteId')
    expect(started.payload).not.toHaveProperty('stepTexts')
    expect(JSON.parse(JSON.stringify(started.payload))).toEqual(started.payload)
  })

  // The descriptor's raw step texts ride testStarted in step order, masked by this redactor.
  it('STEP-TEXTS-ON-TESTSTARTED', async () => {
    const members: RunMemberDescriptor[] = [
      {
        testId: 'login',
        name: 'Login',
        filePath: 'tests/login.yaml',
        totalSteps: 3,
        stepTexts: ['Open the login page', `Type ${SECRET} into Password`, 'Submit the form'],
      },
    ]
    const session = startRun(baseConfig({ secretRedactor, members, executor: scriptedExecutor({}, []) }))
    const events = drain(session)
    await done(session)

    const started = events.find(e => e.type === 'testStarted')!
    expect((started.payload as { stepTexts?: readonly string[] }).stepTexts).toEqual([
      'Open the login page',
      'Type [secret:SECRET_QZ] into Password',
      'Submit the form',
    ])
    expect(JSON.stringify(started.payload)).not.toContain(SECRET)
    expect(JSON.parse(JSON.stringify(started.payload))).toEqual(started.payload)
  })

  it('testFinished carries durationMs + retryCount and a MASKED failureSummary from the TestResult', async () => {
    const result: TestResult = {
      name: 'a',
      filePath: 'a.test.ts',
      status: 'failed',
      steps: [defaultStep({ status: 'failed' })],
      duration: 987,
      retryCount: 2,
      failureSummary: `crashed on ${SECRET}`,
    }
    const session = startRun(
      baseConfig({ secretRedactor, members: [{ testId: 'a', name: 'test a', filePath: 'a.test.ts' }], executor: scriptedExecutor({ a: result }, []) }),
    )
    const events = drain(session)
    await done(session)

    const finished = events.find(e => e.type === 'testFinished')!
    const payload = finished.payload as Record<string, unknown>
    expect(payload.durationMs).toBe(987)
    expect(payload.retryCount).toBe(2)
    expect(payload.failureSummary).toBe('crashed on [secret:SECRET_QZ]')
    expect(JSON.stringify(payload)).not.toContain(SECRET)
  })

  it("testFinished carries the last attempt's own duration for a test run on its own that ran again", async () => {
    const retried: TestResult = { ...passResult('a'), duration: 900, retryCount: 1, lastAttemptDuration: 400 }
    const session = startRun(baseConfig({
      members: [
        { testId: 'a', name: 'test a', filePath: 'a.test.ts' },
        { testId: 'b', name: 'test b', filePath: 'b.test.ts' },
      ],
      executor: scriptedExecutor({ a: retried }, []),
    }))
    const events = drain(session)
    await done(session)

    const finished = events
      .filter(e => e.type === 'testFinished')
      .map(e => e.payload as TestFinishedPayload)
    expect(finished[0]).toMatchObject({ testId: 'a', durationMs: 900, attemptDurationMs: 400 })
    expect(finished[1].testId).toBe('b')
    expect(finished[1]).not.toHaveProperty('attemptDurationMs')
  })

  it('testFinished carries no attempt duration of its own for a suite member run again with its suite', async () => {
    let attempts = 0
    const session = startRun(baseConfig({
      members: ['a', 'b'].map(id => ({
        testId: id, name: `test ${id}`, filePath: `${id}.test.ts`,
        failFastGroup: 'suite', exclusiveLane: 'suite-lane',
      })),
      executor: async (member) =>
        member.testId === 'b' && attempts++ === 0 ? failResult('b') : passResult(member.testId),
      groupAttempts: { retriesFor: () => 1, async restart() {} },
    }))
    const events = drain(session)
    await done(session)

    const finished = events
      .filter(e => e.type === 'testFinished')
      .map(e => e.payload as TestFinishedPayload)
    expect(finished.map(p => p.testId)).toEqual(['a', 'b', 'a', 'b'])
    for (const payload of finished) expect(payload).not.toHaveProperty('attemptDurationMs')
  })

  it('testFinished carries the result\'s infrastructure outcome with its message masked, and the handoff loads', async () => {
    const sentence = `Remote grid ended the session while this test ran with ${SECRET}.`
    const result: TestResult = {
      name: 'a',
      filePath: 'a.test.ts',
      status: 'failed',
      steps: [defaultStep({ status: 'failed' })],
      duration: 5,
      failureSummary: sentence,
      infrastructure: { cause: 'session-disconnected', message: sentence },
    }
    const session = startRun(
      baseConfig({ secretRedactor, members: [{ testId: 'a', name: 'test a', filePath: 'a.test.ts' }], executor: scriptedExecutor({ a: result }, []) }),
    )
    const events = drain(session)
    const { handoff } = await done(session)

    const finished = events.find(e => e.type === 'testFinished')!
    const masked = 'Remote grid ended the session while this test ran with [secret:SECRET_QZ].'
    expect((finished.payload as Record<string, unknown>).infrastructure).toEqual({
      cause: 'session-disconnected',
      message: masked,
    })
    expect(JSON.stringify(finished.payload)).not.toContain(SECRET)
    const loaded = guardCompletedRunHandoff(JSON.parse(JSON.stringify(handoff)))
    expect(loaded.tests[0]!.infrastructure).toEqual({ cause: 'session-disconnected', message: masked })
  })

  it('a passing member with no failureSummary/retryCount leaves those testFinished fields absent', async () => {
    const session = startRun(baseConfig({ members: [{ testId: 'a', name: 'test a', filePath: 'a.test.ts' }], executor: scriptedExecutor({}, []) }))
    const events = drain(session)
    await done(session)

    const finished = events.find(e => e.type === 'testFinished')!
    expect(finished.payload).not.toHaveProperty('failureSummary')
    expect(finished.payload).not.toHaveProperty('retryCount')
    expect(finished.payload).not.toHaveProperty('infrastructure')
    expect(JSON.parse(JSON.stringify(finished.payload))).toEqual(finished.payload)
  })
})

// ---- run-artifact store lifecycle ----

interface FakeArtifactStore {
  stage(document: RunArtifactStageInput): void
  finalize(patch: RunArtifactFinalizeInput): void
  stageCalls: RunArtifactStageInput[]
  finalizeCalls: RunArtifactFinalizeInput[]
}

function makeFakeArtifactStore(options: { fail?: boolean } = {}): FakeArtifactStore {
  return {
    stageCalls: [],
    finalizeCalls: [],
    stage(document) {
      this.stageCalls.push(document)
      if (options.fail) throw new Error('artifact disk full')
    },
    finalize(patch) {
      this.finalizeCalls.push(patch)
      if (options.fail) throw new Error('artifact disk full')
    },
  }
}

describe('run-artifact store lifecycle', () => {
  it('stages the config+source snapshot synchronously after runStarted, before finalize', () => {
    const store = makeFakeArtifactStore()
    const runArtifact: RunArtifactStageInput = {
      config: { rawConfigContent: 'baseUrl: x' },
      source: { kind: 'test', testId: 't-1' },
    }
    const session = startRun(
      baseConfig({
        runArtifact,
        ports: { handoffStore: makeFakeHandoffStore(), eventLog: makeFakeEventLog(), runArtifactStore: store },
      }),
    )
    // startRun is synchronous through runStarted → stage fires during construction; finalize waits
    // for the terminal sequence (await done), proving stage-after-runStarted / finalize-before-runFinished.
    expect(store.stageCalls).toHaveLength(1)
    expect(store.stageCalls[0]).toEqual(runArtifact)
    expect(store.finalizeCalls).toHaveLength(0)
    return done(session).then(() => {
      expect(store.finalizeCalls).toHaveLength(1)
      expect(typeof store.finalizeCalls[0].finalizedAt).toBe('string')
    })
  })

  it('stages an empty document when no runArtifact snapshot is supplied', async () => {
    const store = makeFakeArtifactStore()
    const session = startRun(
      baseConfig({
        ports: { handoffStore: makeFakeHandoffStore(), eventLog: makeFakeEventLog(), runArtifactStore: store },
      }),
    )
    await done(session)
    expect(store.stageCalls).toEqual([{}])
    expect(store.finalizeCalls).toHaveLength(1)
  })

  it('is a silent no-op when no runArtifactStore is present', async () => {
    const session = startRun(
      baseConfig({
        runArtifact: { config: { rawConfigContent: 'x' } },
        ports: { handoffStore: makeFakeHandoffStore(), eventLog: makeFakeEventLog() },
      }),
    )
    await expect(done(session)).resolves.toBeDefined()
  })

  it('a throwing store degrades with runWarnings and never gates the verdict', async () => {
    const store = makeFakeArtifactStore({ fail: true })
    const session = startRun(
      baseConfig({
        runArtifact: { config: { rawConfigContent: 'x' } },
        ports: { handoffStore: makeFakeHandoffStore(), eventLog: makeFakeEventLog(), runArtifactStore: store },
      }),
    )
    const events = drain(session)
    const result = await done(session)
    expect(result.verdict).toBeDefined()
    const warnings = events.filter(e => e.type === 'runWarning').map(e => (e.payload as { code: string }).code)
    expect(warnings).toContain('artifact-stage-failed')
    expect(warnings).toContain('artifact-finalize-failed')
  })
})

// Every member context gets the run's one evidence artifact store; absent stays undefined.

function makeFakeEvidenceArtifactStore(): EvidenceArtifactStorePort {
  return {
    persistDecisionScreenshot: () => ({ id: 'decision-screenshot:sha', sha: 'sha' }),
    getBlob: () => undefined,
  }
}

describe('run-scoped evidence artifact store threading', () => {
  it('hands the exact config.ports.evidenceArtifacts to every member context (strict identity, multi-member)', async () => {
    const store = makeFakeEvidenceArtifactStore()
    const seen: Array<EvidenceArtifactStorePort | undefined> = []
    const executor: MemberTestExecutor = async (member, ctx) => {
      seen.push(ctx.evidenceArtifacts)
      return passResult(member.testId)
    }
    const session = startRun(
      baseConfig({
        members: [
          { testId: 'a', name: 'test a', filePath: 'a.test.ts' },
          { testId: 'b', name: 'test b', filePath: 'b.test.ts' },
        ],
        executor,
        ports: { handoffStore: makeFakeHandoffStore(), eventLog: makeFakeEventLog(), evidenceArtifacts: store },
      }),
    )
    drain(session)
    await done(session)

    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe(store)
    expect(seen[1]).toBe(store)
  })

  it('leaves the member context store undefined when no run-scoped store is supplied', async () => {
    let seen: EvidenceArtifactStorePort | undefined | 'unset' = 'unset'
    const executor: MemberTestExecutor = async (member, ctx) => {
      seen = ctx.evidenceArtifacts
      return passResult(member.testId)
    }
    const session = startRun(
      baseConfig({
        members: [{ testId: 'a', name: 'test a', filePath: 'a.test.ts' }],
        executor,
        ports: { handoffStore: makeFakeHandoffStore(), eventLog: makeFakeEventLog() },
      }),
    )
    drain(session)
    await done(session)

    expect(seen).toBeUndefined()
  })
})

describe('§A9 root-cause classification at the assembly seam', () => {
  it('persists a producer-stamped deterministic verdict for a failing member (round-trip)', async () => {
    const store = makeFakeHandoffStore()
    const session = startRun(
      baseConfig({
        members: [
          { testId: 'a', name: 'test a', filePath: 'a.test.ts' },
          { testId: 'b', name: 'test b', filePath: 'b.test.ts' },
        ],
        executor: scriptedExecutor({ a: failResult('a', 'assertion mismatch'), b: passResult('b') }, []),
        ports: { handoffStore: store, eventLog: makeFakeEventLog() },
      }),
    )
    await done(session)

    expect(store.saved).toHaveLength(1)
    const rootCause = store.saved[0].tests[0].rootCause
    expect(rootCause?.producer).toBe('deterministic-classifier')
    expect(['timeout', 'environment', 'flake', 'unknown']).toContain(rootCause?.class)
  })

  it('classifies a failed member environment from a 503 baseline probe carried ON THE MEMBER', async () => {
    const store = makeFakeHandoffStore()
    const session = startRun(
      baseConfig({
        members: [
          {
            testId: 'a',
            name: 'test a',
            filePath: 'a.test.ts',
            baselineProbe: { status: 503, elapsedMs: 230 },
          },
        ],
        executor: scriptedExecutor({ a: failResult('a', 'assertion mismatch') }, []),
        ports: { handoffStore: store, eventLog: makeFakeEventLog() },
      }),
    )
    const { handoff } = await done(session)

    expect(handoff.tests[0].rootCause?.class).toBe('environment')
    expect(handoff.tests[0].rootCause?.evidence.rationale).toBe('health probe: 503 in 230ms')
    expect(store.saved[0].tests[0].rootCause?.evidence.rationale).toBe('health probe: 503 in 230ms')
  })

  it('each member is classified against its OWN target’s baseline, never a sibling’s', async () => {
    // The two members name two different web targets. One target is sick, the other is healthy —
    // which is a state a run-level baseline cannot represent at all, and is why a run-level value
    // applied to everyone reports the healthy target's member as an environment failure.
    const store = makeFakeHandoffStore()
    const session = startRun(
      baseConfig({
        members: [
          {
            testId: 'a',
            name: 'test a',
            filePath: 'a.test.ts',
            baselineProbe: { status: 503, elapsedMs: 230 },
          },
          { testId: 'b', name: 'test b', filePath: 'b.test.ts' },
        ],
        executor: scriptedExecutor(
          { a: failResult('a', 'assertion mismatch'), b: failResult('b', 'assertion mismatch') },
          [],
        ),
        ports: { handoffStore: store, eventLog: makeFakeEventLog() },
      }),
    )
    const { handoff } = await done(session)

    // The member's own baseline is read, and a sibling without one does not inherit it.
    expect(handoff.tests[0].rootCause?.class).toBe('environment')
    expect(handoff.tests[0].rootCause?.evidence.rationale).toBe('health probe: 503 in 230ms')
    expect(handoff.tests[1].rootCause?.class).not.toBe('environment')
    expect(JSON.stringify(handoff.tests[1].rootCause)).not.toContain('health probe')
  })

  it('leaves an all-passing run rootCause-free everywhere in the serialized handoff (presence rule)', async () => {
    const store = makeFakeHandoffStore()
    const session = startRun(
      baseConfig({
        members: [
          { testId: 'a', name: 'test a', filePath: 'a.test.ts' },
          { testId: 'b', name: 'test b', filePath: 'b.test.ts' },
        ],
        executor: scriptedExecutor({ a: passResult('a'), b: passResult('b') }, []),
        ports: { handoffStore: store, eventLog: makeFakeEventLog() },
      }),
    )
    await done(session)

    expect(store.saved).toHaveLength(1)
    expect(JSON.stringify(store.saved[0])).not.toContain('rootCause')
  })
})

// Every way the post-verdict step can fail to decide reads `detached`, warns, and still finishes.

/**
 * A port that IS a `PostVerdictPort` and also a spy.
 *
 * The intersection rather than a bare `{ run: Mock }`: the shell must accept this value through the
 * real port type, so a cell cannot accidentally pin a shape the production seam would reject.
 */
type FakePostVerdictPort = PostVerdictPort & { run: ReturnType<typeof vi.fn> }

function makeOrderingArtifactStore(log: string[]): RunArtifactStorePort {
  return {
    stage(_document: RunArtifactStageInput) {
      log.push('artifact.stage')
    },
    finalize(_patch: RunArtifactFinalizeInput) {
      log.push('artifact.finalize')
    },
  }
}

function warningsOf(events: RunEventEnvelope[], code: string): RunEventEnvelope[] {
  return events.filter(
    e => e.type === 'runWarning' && (e.payload as { code?: string }).code === code,
  )
}

describe('post-verdict step — the degrade-never-gate contract', () => {
  it('a port answering handedOff decides the wire, publishes no warning, and ran AFTER finalize and BEFORE runFinished', async () => {
    const orderLog: string[] = []
    let sawRunFinishedDuringStep = true
    let events: RunEventEnvelope[] = []
    const port: FakePostVerdictPort = {
      run: vi.fn(async () => {
        orderLog.push('postVerdict')
        sawRunFinishedDuringStep = events.some(e => e.type === 'runFinished')
        return { disposition: 'handedOff' as const }
      }),
    }
    const session = startRun(
      baseConfig({
        ports: {
          handoffStore: makeFakeHandoffStore(),
          eventLog: makeFakeEventLog(),
          runArtifactStore: makeOrderingArtifactStore(orderLog),
          postVerdict: port,
        },
      }),
    )
    events = drain(session)
    await done(session)

    const finishes = events.filter(e => e.type === 'runFinished')
    expect(finishes, 'runFinished is published exactly once').toHaveLength(1)
    expect(
      (finishes[0].payload as { disposition: string }).disposition,
      'the shell publishes whatever posture the step decided',
    ).toBe('handedOff')
    expect(
      events.filter(e => e.type === 'runWarning'),
      'a step that decided cleanly gives the run nothing to warn about',
    ).toEqual([])
    expect(
      orderLog,
      'the step is awaited AFTER the artifact finalize and before anything else',
    ).toEqual(['artifact.stage', 'artifact.finalize', 'postVerdict'])
    expect(
      sawRunFinishedDuringStep,
      'runFinished had not been published yet while the step was still running',
    ).toBe(false)
  })

  it('a port answering detached WITH a warning publishes exactly that code and message, before runFinished', async () => {
    let events: RunEventEnvelope[] = []
    const port: FakePostVerdictPort = {
      run: vi.fn(async () => ({
        disposition: 'detached' as const,
        warning: { code: 'writer-lease-refused', message: 'corrupt-epoch-state' },
      })),
    }
    const session = startRun(
      baseConfig({
        ports: {
          handoffStore: makeFakeHandoffStore(),
          eventLog: makeFakeEventLog(),
          postVerdict: port,
        },
      }),
    )
    events = drain(session)
    await done(session)

    const refusals = warningsOf(events, 'writer-lease-refused')
    expect(refusals, 'the step\'s own warning is published exactly once').toHaveLength(1)
    expect(
      (refusals[0].payload as { message: string }).message,
      'the shell relays the step\'s message verbatim rather than composing its own',
    ).toBe('corrupt-epoch-state')
    const finish = events.find(e => e.type === 'runFinished')
    expect(finish, 'runFinished is still published').toBeDefined()
    expect(
      refusals[0].seq,
      'the reason lands before the wire that carries the posture it explains',
    ).toBeLessThan(finish!.seq)
    expect((finish!.payload as { disposition: string }).disposition).toBe('detached')
  })

  it('a port that REJECTS degrades to detached with post-verdict-step-failed, and done still resolves', async () => {
    let events: RunEventEnvelope[] = []
    const port: FakePostVerdictPort = {
      run: vi.fn(async () => {
        throw new Error('sqlite is busy')
      }),
    }
    const session = startRun(
      baseConfig({
        ports: {
          handoffStore: makeFakeHandoffStore(),
          eventLog: makeFakeEventLog(),
          postVerdict: port,
        },
      }),
    )
    events = drain(session)
    const { verdict } = await done(session)

    expect(verdict, 'a step that threw cannot change the run\'s verdict').toBe('passed')
    const failures = warningsOf(events, 'post-verdict-step-failed')
    expect(failures, 'the throw is named exactly once').toHaveLength(1)
    expect(
      (failures[0].payload as { message: string }).message,
      'the error\'s own message is what a reader gets',
    ).toBe('sqlite is busy')
    const finishes = events.filter(e => e.type === 'runFinished')
    expect(finishes, 'runFinished is still last and still once').toHaveLength(1)
    expect(events[events.length - 1].type).toBe('runFinished')
    expect((finishes[0].payload as { disposition: string }).disposition).toBe('detached')
  })

  it('a port that NEVER resolves is bounded: done stays pending until the budget fires, then reads detached with post-verdict-step-timeout', async () => {
    const timer = makeFakeTimer()
    let events: RunEventEnvelope[] = []
    const port: FakePostVerdictPort = {
      run: vi.fn(() => new Promise<never>(() => { /* answers never */ })),
    }
    const session = startRun(
      baseConfig({
        ports: {
          handoffStore: makeFakeHandoffStore(),
          eventLog: makeFakeEventLog(),
          timer,
          postVerdict: port,
        },
      }),
    )
    events = drain(session)
    await vi.waitFor(() => {
      expect(port.run).toHaveBeenCalled()
    })

    // THE BOUND IS REAL, NOT A RACE THE FAKE TIMER HAPPENED TO WIN. With the budget NOT fired the
    // run must still be waiting: if `done` resolved here, the timeout cell below would be green for
    // a shell that never armed a bound at all.
    const sentinel = Symbol('still-pending')
    const pending = await Promise.race([
      done(session).then(() => 'resolved' as const),
      new Promise<typeof sentinel>(resolve => { setTimeout(() => resolve(sentinel), 25) }),
    ])
    expect(pending, 'done does not resolve while the step is still inside its budget').toBe(sentinel)

    timer.fireLatest()
    const { verdict } = await done(session)
    expect(verdict, 'a step that hung cannot change the run\'s verdict').toBe('passed')
    const timeouts = warningsOf(events, 'post-verdict-step-timeout')
    expect(timeouts, 'the overrun is named exactly once').toHaveLength(1)
    expect(
      (timeouts[0].payload as { message: string }).message,
      'the warning names the budget the step overran',
    ).toContain(String(POST_VERDICT_STEP_BUDGET_MS))
    const finishes = events.filter(e => e.type === 'runFinished')
    expect(finishes).toHaveLength(1)
    expect((finishes[0].payload as { disposition: string }).disposition).toBe('detached')
    expect(events[events.length - 1].type).toBe('runFinished')
  })

  it('the step is told the runId and the aggregate verdict, and NOTHING the config did not carry', async () => {
    const port: FakePostVerdictPort = {
      run: vi.fn(async () => ({ disposition: 'drained' as const })),
    }
    const session = startRun(
      baseConfig({
        executor: scriptedExecutor({ a: failResult('a') }, []),
        ports: {
          handoffStore: makeFakeHandoffStore(),
          eventLog: makeFakeEventLog(),
          postVerdict: port,
        },
      }),
    )
    drain(session)
    await done(session)

    expect(port.run, 'the step runs exactly once per run').toHaveBeenCalledTimes(1)
    const input = port.run.mock.calls[0][0] as Record<string, unknown>
    expect(input.runId, 'the step is told the run it is deciding for').toBe('run-1')
    expect(input.verdict, 'the step is told the AGGREGATE verdict, not a member outcome').toBe('failed')
    expect(
      Object.keys(input).sort(),
      'absent markers are ABSENT keys — never an undefined a consumer must re-check',
    ).toEqual(['runId', 'verdict'])
  })

  it('the step is told gateRun and excludedFromOutcomes exactly when the config carries them', async () => {
    const port: FakePostVerdictPort = {
      run: vi.fn(async () => ({ disposition: 'drained' as const })),
    }
    const session = startRun(
      baseConfig({
        gateRun: true,
        excludedFromOutcomes: true,
        ports: {
          handoffStore: makeFakeHandoffStore(),
          eventLog: makeFakeEventLog(),
          postVerdict: port,
        },
      }),
    )
    drain(session)
    await done(session)

    const input = port.run.mock.calls[0][0] as Record<string, unknown>
    expect(
      Object.keys(input).sort(),
      'both invocation markers ride the step input when the run carries them',
    ).toEqual(['excludedFromOutcomes', 'gateRun', 'runId', 'verdict'])
    expect(input.gateRun, 'only the literal true carries').toBe(true)
    expect(input.excludedFromOutcomes, 'only the literal true carries').toBe(true)
  })

  it('done resolves only after runFinished AND bus.close(), with the post-verdict step in place', async () => {
    let events: RunEventEnvelope[] = []
    const port: FakePostVerdictPort = {
      run: vi.fn(async () => ({ disposition: 'drained' as const })),
    }
    const session = startRun(
      baseConfig({
        ports: {
          handoffStore: makeFakeHandoffStore(),
          eventLog: makeFakeEventLog(),
          postVerdict: port,
        },
      }),
    )
    events = drain(session)
    await done(session)

    expect(events[events.length - 1].type, 'runFinished is the last thing the bus published').toBe('runFinished')

    // A LATE SUBSCRIBER SEES A CLOSED BUS. Its replay ends at `runFinished`, and — because a
    // detaching replay makes the bus publish `subscriber-detached`, which a closed bus refuses —
    // a throwing late subscriber raises the closed-bus error instead. That is the observable form
    // of "bus.close() had already run when `done` resolved".
    const late: RunEventEnvelope[] = []
    session.subscribe(1, event => late.push(event))
    expect(late[late.length - 1].type, 'a late subscriber replays to runFinished and no further').toBe('runFinished')
    expect(
      () => session.subscribe(1, () => { throw new Error('late subscriber faults') }),
      'the bus was already closed when done resolved',
    ).toThrow(/after close\(\)/u)
  })
})

// Keep vi referenced (fake-timer discipline utility) so lint does not flag the import.
void vi
