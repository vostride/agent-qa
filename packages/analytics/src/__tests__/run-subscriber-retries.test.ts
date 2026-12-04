// A suite that starts again publishes testFinished twice for a member that passed in the abandoned
// attempt; analytics reports each member once, by its last attempt.
import { generateRunId, generateSuiteId, generateTestId } from '@vostride/agent-qa-ids'
import type { RunEventEnvelope, RunEventPayload, RunEventType } from '@vostride/agent-qa-schema'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AgentQaAnalyticsEvent } from '../events.js'
import { createAnalyticsPort } from '../port.js'
import type { AnalyticsCapturePayload, AnalyticsTransport } from '../port.js'
import { createAnalyticsRunSubscriber } from '../run-subscriber.js'

interface RecordingTransport extends AnalyticsTransport {
  readonly payloads: AnalyticsCapturePayload[]
}

function recordingTransport(): RecordingTransport {
  const payloads: AnalyticsCapturePayload[] = []
  return {
    payloads,
    capture(payload) {
      payloads.push(payload)
    },
    flush() {},
    shutdown() {},
  }
}

const runId = generateRunId()
const suiteId = generateSuiteId()
const members = [
  { testId: generateTestId(), name: 'Login' },
  { testId: generateTestId(), name: 'Cart' },
  { testId: generateTestId(), name: 'Checkout' },
]

let seq = 0

beforeEach(() => {
  seq = 0
})

function envelope(type: RunEventType, payload: unknown): RunEventEnvelope {
  seq += 1
  return { seq, ts: 1_700_000_000_000 + seq, runId, type, payload: payload as RunEventPayload }
}

function harness() {
  const transport = recordingTransport()
  const port = createAnalyticsPort<AgentQaAnalyticsEvent>({
    transport,
    identity: () => ({ distinctId: 'u_test-identity' }),
  })
  const subscriber = createAnalyticsRunSubscriber({
    port,
    triggerSource: 'cli',
    runner: 'local',
    standardProperties: { surface: 'cli', runtime_context: 'user' },
  })
  return { transport, subscriber }
}

type StepStatus = 'passed' | 'failed'
type TokenUsage = { promptTokens: number; completionTokens: number; totalTokens: number }

interface MemberRun {
  outcome: 'passed' | 'failed'
  steps: readonly StepStatus[]
  tokens?: TokenUsage
  retryCount?: number
  durationMs: number
}

function publishMember(
  subscriber: ReturnType<typeof harness>['subscriber'],
  testIndex: number,
  run: MemberRun,
): void {
  const member = members[testIndex]!
  subscriber.handler(
    envelope('testStarted', { testId: member.testId, testIndex, name: member.name, suiteId }),
  )
  run.steps.forEach((status, stepIndex) => {
    subscriber.handler(
      envelope('stepFinalized', {
        testIndex,
        stepIndex,
        cacheStatus: run.tokens === undefined ? 'hit' : 'miss',
        verifierVerdict: { pass: status === 'passed', reasoning: 'ok' },
        selfHealOccurred: false,
        briefDigest: 'brief-digest-fixture',
        status,
        ...(run.tokens === undefined ? {} : { tokenUsage: run.tokens }),
      }),
    )
  })
  subscriber.handler(
    envelope('testFinished', {
      testId: member.testId,
      testIndex,
      outcome: run.outcome,
      durationMs: run.durationMs,
      ...(run.retryCount === undefined ? {} : { retryCount: run.retryCount }),
    }),
  )
}

function publishRestart(
  subscriber: ReturnType<typeof harness>['subscriber'],
  attempt: number,
  failedTestIndex: number,
): void {
  members.forEach((member, testIndex) => {
    subscriber.handler(
      envelope('testRetryScheduled', {
        testId: member.testId,
        testIndex,
        attempt,
        maxAttempts: 2,
        reason: 'Expected the order total',
        failedTestIndex,
        failedTestName: members[failedTestIndex]!.name,
      }),
    )
  })
}

function captured(transport: RecordingTransport, name: AgentQaAnalyticsEvent['name']) {
  return transport.payloads
    .map((payload) => payload.event as AgentQaAnalyticsEvent)
    .filter((event) => event.name === name)
    .map((event) => event.properties as unknown as Record<string, unknown>)
}

const passedRun = (overrides: Partial<MemberRun> = {}): MemberRun => ({
  outcome: 'passed',
  steps: ['passed', 'passed'],
  durationMs: 1000,
  ...overrides,
})

describe('analytics when a suite starts again', () => {
  it('reports three tests, three passed and only the test that failed earlier as flaky', async () => {
    const { transport, subscriber } = harness()

    publishMember(subscriber, 0, passedRun())
    publishMember(subscriber, 1, passedRun())
    publishMember(subscriber, 2, { outcome: 'failed', steps: ['passed', 'failed'], durationMs: 900 })
    publishRestart(subscriber, 1, 2)
    publishMember(subscriber, 0, passedRun())
    publishMember(subscriber, 1, passedRun())
    publishMember(subscriber, 2, passedRun({ retryCount: 1 }))
    subscriber.handler(envelope('runFinished', { aggregateVerdict: 'passed' }))
    await subscriber.flush()

    const tests = captured(transport, 'agent-qa.test_run.completed')
    expect(tests.map((properties) => properties.test_id)).toEqual(
      members.map((member) => member.testId),
    )
    expect(tests.map((properties) => properties.status)).toEqual(['passed', 'passed', 'passed'])
    expect(tests.filter((properties) => properties.is_flaky === true)).toEqual([
      expect.objectContaining({ test_id: members[2]!.testId, retry_count: 1 }),
    ])

    const suites = captured(transport, 'agent-qa.suite_run.completed')
    expect(suites).toHaveLength(1)
    expect(suites[0]).toMatchObject({
      suite_id: suiteId,
      status: 'passed',
      suite_child_count: 3,
      suite_passed_count: 3,
      suite_failed_count: 0,
      suite_skipped_count: 0,
      duration_ms: 3000,
    })
  })

  it('counts only the last attempt’s steps and tokens for a test that finished twice', async () => {
    const { transport, subscriber } = harness()
    const abandoned: TokenUsage = { promptTokens: 500, completionTokens: 200, totalTokens: 700 }
    const last: TokenUsage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 }

    publishMember(
      subscriber,
      0,
      passedRun({ steps: ['passed', 'passed', 'passed'], tokens: abandoned }),
    )
    publishMember(subscriber, 1, passedRun({ tokens: abandoned }))
    publishMember(subscriber, 2, {
      outcome: 'failed',
      steps: ['passed', 'failed'],
      tokens: abandoned,
      durationMs: 900,
    })
    publishRestart(subscriber, 1, 2)
    publishMember(subscriber, 0, passedRun({ tokens: last }))
    publishMember(subscriber, 1, passedRun({ tokens: last }))
    publishMember(subscriber, 2, passedRun({ tokens: last, retryCount: 1 }))
    subscriber.handler(envelope('runFinished', { aggregateVerdict: 'passed' }))
    await subscriber.flush()

    // Each of the last attempt's two steps spent `last`.
    const tests = captured(transport, 'agent-qa.test_run.completed')
    expect(tests).toHaveLength(3)
    for (const properties of tests) {
      expect(properties).toMatchObject({
        step_count: 2,
        passed_step_count: 2,
        failed_step_count: 0,
        skipped_step_count: 0,
        input_tokens: 20,
        output_tokens: 10,
        total_tokens: 30,
        duration_ms: 1000,
      })
    }
  })

  it('reports a test that fails again on the last attempt once, failed and not flaky', async () => {
    const { transport, subscriber } = harness()

    publishMember(subscriber, 0, passedRun())
    publishMember(subscriber, 1, passedRun())
    publishMember(subscriber, 2, { outcome: 'failed', steps: ['passed', 'failed'], durationMs: 900 })
    publishRestart(subscriber, 1, 2)
    publishMember(subscriber, 0, passedRun())
    publishMember(subscriber, 1, passedRun())
    publishMember(subscriber, 2, {
      outcome: 'failed',
      steps: ['passed', 'failed'],
      durationMs: 800,
      retryCount: 1,
    })
    subscriber.handler(envelope('runFinished', { aggregateVerdict: 'failed' }))
    await subscriber.flush()

    const tests = captured(transport, 'agent-qa.test_run.completed')
    expect(tests.map((properties) => properties.status)).toEqual(['passed', 'passed', 'failed'])
    expect(tests[2]).toMatchObject({ is_flaky: false, retry_count: 1, failed_step_count: 1 })
    expect(tests.some((properties) => properties.is_flaky === true)).toBe(false)

    expect(captured(transport, 'agent-qa.suite_run.completed')[0]).toMatchObject({
      status: 'failed',
      suite_child_count: 3,
      suite_passed_count: 2,
      suite_failed_count: 1,
    })
  })
})
