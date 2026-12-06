// Masked markers are planted where the sink puts them, and every reporter prints them as they are.

import { SecretRedactor, SecretStore } from '@vostride/agent-qa-runner'
import { CURRENT_BUS_SCHEMA_VERSION } from '@vostride/agent-qa-schema'
import type { InfrastructureOutcome, MaskFn, QuarantineAppliedEntry } from '@vostride/agent-qa-schema'
import type {
  HookFinishedPayload,
  HookStartedPayload,
  RunEventEnvelope,
  RunEventType,
  RunFinishedPayload,
  RunStartedPayload,
  StepFinalizedPayload,
  StepStartedPayload,
  TestFinishedPayload,
  TestRetryScheduledPayload,
  TestStartedPayload,
  VerdictPayload,
} from '@vostride/agent-qa-schema'

export interface ReporterFixture {
  mask: MaskFn
  stepSecret: string
  hookSecret: string
  summarySecret: string
  envelopes: RunEventEnvelope[]
}

/**
 * Build the canonical fixture. Two member tests: test 0 retries once then passes
 * (proves the testRetryScheduled accumulation reset), test 1 fails with a masked
 * failureSummary. A masked secret rides a failed step's `error`, a hook variable
 * value, and the failed test's `failureSummary`.
 */
export function buildReporterFixture(): ReporterFixture {
  const stepSecret = 'sk-live-STEP-000111222333'
  const hookSecret = 'hook-pw-444555666777'
  const summarySecret = 'sk-live-SUMMARY-888999000'

  const redactor = new SecretRedactor(
    new SecretStore({ STEP_TOKEN: stepSecret, HOOK_PW: hookSecret, SUMMARY_TOKEN: summarySecret }),
  )
  const mask: MaskFn = (text) => redactor.redactString(text)

  let seq = 0
  const runId = 'run-fixture-1'
  const env = <P>(type: RunEventType, payload: P): RunEventEnvelope =>
    ({ seq: seq++, ts: 1_000 + seq, runId, type, payload }) as RunEventEnvelope

  const runStarted: RunStartedPayload = {
    busSchemaVersion: CURRENT_BUS_SCHEMA_VERSION,
    scope: { tier: 'suite', key: 'auth-suite' },
    executionContext: 'local-headless',
    buildOrdinal: 1,
    configDigests: { suiteConfigDigest: 'aaaa', testConfigDigest: 'bbbb' },
    memberTestCount: 2,
  }

  const test0Started: TestStartedPayload = {
    testId: 't0',
    testIndex: 0,
    name: 'Login test',
    filePath: 'tests/login.yaml',
    suiteId: 'suite-1',
    suiteName: 'Auth',
    suiteIndex: 0,
    suiteTotal: 1,
    totalSteps: 2,
  }

  const okStepFinal = (stepIndex: number, durationMs: number): StepFinalizedPayload => ({
    testIndex: 0,
    stepIndex,
    cacheStatus: 'miss',
    verifierVerdict: { pass: true, reasoning: 'ok' },
    selfHealOccurred: false,
    briefDigest: 'digest',
    status: 'passed',
    durationMs,
  })

  const failedStep0: StepFinalizedPayload = {
    testIndex: 0,
    stepIndex: 1,
    cacheStatus: 'miss',
    verifierVerdict: { pass: false, reasoning: 'timeout' },
    selfHealOccurred: false,
    briefDigest: 'digest',
    status: 'failed',
    durationMs: 800,
    error: mask(`Timeout waiting for token ${stepSecret}`),
  }

  const hookStarted: HookStartedPayload = {
    hookName: 'seed-db',
    phase: 'setup',
    hookExecutionId: 'h1',
    scope: 'test',
  }

  const hookFinished: HookFinishedPayload = {
    hookName: 'seed-db',
    phase: 'setup',
    hookExecutionId: 'h1',
    scope: 'test',
    status: 'passed',
    durationMs: 300,
    stdout: '',
    stderr: '',
    variables: { TOKEN: mask(hookSecret), REGION: 'us-east-1' },
    kind: 'hook',
  }

  const retry: TestRetryScheduledPayload = {
    testId: 't0',
    testIndex: 0,
    attempt: 1,
    maxAttempts: 2,
    reason: 'flaky',
  }

  const test0Finished: TestFinishedPayload = {
    testId: 't0',
    testIndex: 0,
    outcome: 'passed',
    durationMs: 2_000,
  }

  const test1Started: TestStartedPayload = {
    testId: 't1',
    testIndex: 1,
    name: 'Checkout test',
    filePath: 'tests/checkout.yaml',
    suiteId: 'suite-1',
    suiteName: 'Auth',
    suiteIndex: 0,
    suiteTotal: 1,
    totalSteps: 1,
  }

  const test1FailedStep: StepFinalizedPayload = {
    testIndex: 1,
    stepIndex: 0,
    cacheStatus: 'miss',
    verifierVerdict: { pass: false, reasoning: 'assertion failed' },
    selfHealOccurred: false,
    briefDigest: 'digest',
    status: 'failed',
    durationMs: 1_200,
    error: mask('Element not found'),
  }

  const test1Finished: TestFinishedPayload = {
    testId: 't1',
    testIndex: 1,
    outcome: 'failed',
    durationMs: 1_500,
    failureSummary: mask(`Checkout failed near ${summarySecret}`),
  }

  const verdict: VerdictPayload = { verdict: 'failed' }
  const runFinished: RunFinishedPayload = {
    aggregateVerdict: 'failed',
    disposition: 'detached',
    finalSeq: 0,
  }

  const envelopes: RunEventEnvelope[] = [
    env('runStarted', runStarted),
    // test 0 — attempt 1 (one pass, one fail carrying a masked secret)
    env('testStarted', test0Started),
    env('stepStarted', { testIndex: 0, stepIndex: 0, stepText: 'Open login page' } satisfies StepStartedPayload),
    env('stepFinalized', okStepFinal(0, 1_200)),
    env('stepStarted', { testIndex: 0, stepIndex: 1, stepText: 'Submit credentials' } satisfies StepStartedPayload),
    env('stepFinalized', failedStep0),
    env('hookStarted', hookStarted),
    env('hookFinished', hookFinished),
    // retry resets test 0's step accumulation
    env('testRetryScheduled', retry),
    env('stepStarted', { testIndex: 0, stepIndex: 0, stepText: 'Open login page' } satisfies StepStartedPayload),
    env('stepFinalized', okStepFinal(0, 900)),
    env('testFinished', test0Finished),
    // test 1 — fails, masked failureSummary
    env('testStarted', test1Started),
    env('stepStarted', { testIndex: 1, stepIndex: 0, stepText: 'Add to cart' } satisfies StepStartedPayload),
    env('stepFinalized', test1FailedStep),
    env('testFinished', test1Finished),
    env('verdict', verdict),
    env('runFinished', { ...runFinished, finalSeq: seq }),
  ]

  return { mask, stepSecret, hookSecret, summarySecret, envelopes }
}

// Matched on `(filePath, testName)` as the runner does; `product` is recorded but not matched.
export const QUARANTINED_CHECKOUT: QuarantineAppliedEntry = {
  product: 'shop-web',
  filePath: 'tests/checkout.yaml',
  testName: 'Checkout test',
  expiresAt: '2126-09-04T10:00:00.000Z',
}

/** The same shape addressed at a test this fixture never runs — the negative half of any match pin. */
export const QUARANTINED_ELSEWHERE: QuarantineAppliedEntry = {
  product: 'shop-web',
  filePath: 'tests/settings.yaml',
  testName: 'Settings test',
  expiresAt: '2126-09-04T10:00:00.000Z',
}

const SUITE_MEMBER_NAMES = ['Login', 'Cart', 'Checkout'] as const

// `threw` is a member whose run threw: it starts, runs no step and fails with no sentence.
type SuiteMemberOutcome = 'passed' | 'failed' | 'timeout' | 'skipped' | 'threw'

export interface SuiteAttemptsOptions {
  // One row per attempt, one outcome per member; the suite starts again after every row but the last.
  attempts: readonly (readonly SuiteMemberOutcome[])[]
  // Defaults to Login, Cart and Checkout.
  members?: readonly string[]
  // The member each restart names; defaults to the first that failed in that attempt.
  failedTestIndex?: number
  // Carried by every failed member of the last attempt.
  infrastructure?: InfrastructureOutcome
  // Carried by every failed member of every attempt but the last.
  earlierInfrastructure?: InfrastructureOutcome
  // A failed member's sentence, or one per member name; the retry's reason is the named member's.
  failureSummary?: string | ((member: string) => string)
}

const SUITE_FAILURE_SUMMARY = 'Expected the order total\nsee the screenshot'

function runStartedEnvelope(scope: RunStartedPayload['scope'], memberTestCount: number): RunStartedPayload {
  return {
    busSchemaVersion: CURRENT_BUS_SCHEMA_VERSION,
    scope,
    executionContext: 'local-headless',
    buildOrdinal: 1,
    configDigests: { suiteConfigDigest: 'aaaa', testConfigDigest: 'bbbb' },
    memberTestCount,
  }
}

// A suite of three, two steps each; a member's duration is 1000 ms per position plus 100 per attempt.
// A skipped member publishes its test-finished event only, as the runner does.
export function buildSuiteAttemptsStream(options: SuiteAttemptsOptions): RunEventEnvelope[] {
  let seq = 0
  const env = (type: RunEventType, payload: object): RunEventEnvelope =>
    ({ seq: seq++, ts: 1_000 + seq, runId: 'run-suite-attempts', type, payload }) as RunEventEnvelope
  const members = options.members ?? SUITE_MEMBER_NAMES
  const sentence = options.failureSummary ?? SUITE_FAILURE_SUMMARY
  const summary = (member: string): string =>
    typeof sentence === 'function' ? sentence(member) : sentence
  const envelopes: RunEventEnvelope[] = [
    env('runStarted', runStartedEnvelope({ tier: 'suite', key: 'shop' }, members.length)),
  ]
  const last = options.attempts.length - 1
  options.attempts.forEach((outcomes, attempt) => {
    members.forEach((name, testIndex) => {
      const outcome = outcomes[testIndex] ?? 'passed'
      const threw = outcome === 'threw'
      const failed = outcome === 'failed' || outcome === 'timeout' || threw
      if (outcome === 'skipped') {
        envelopes.push(
          env('testFinished', {
            testId: `t${testIndex}`,
            testIndex,
            outcome: 'skipped',
            name,
            filePath: `tests/${name.toLowerCase()}.yaml`,
            suiteId: 'suite-shop',
            suiteName: 'Shop',
            suiteIndex: 0,
            suiteTotal: 1,
          } satisfies TestFinishedPayload),
        )
        return
      }
      envelopes.push(
        env('testStarted', {
          testId: `t${testIndex}`,
          testIndex,
          name,
          filePath: `tests/${name.toLowerCase()}.yaml`,
          suiteId: 'suite-shop',
          suiteName: 'Shop',
          suiteIndex: 0,
          suiteTotal: 1,
          totalSteps: 2,
        } satisfies TestStartedPayload),
      )
      for (const stepIndex of threw ? [] : [0, 1]) {
        const stepFailed = failed && stepIndex === 1
        envelopes.push(
          env('stepStarted', {
            testIndex,
            stepIndex,
            stepText: `${name} step ${stepIndex + 1}`,
          } satisfies StepStartedPayload),
          env('stepFinalized', {
            testIndex,
            stepIndex,
            cacheStatus: stepIndex === 0 ? 'hit' : 'miss',
            verifierVerdict: { pass: !stepFailed, reasoning: stepFailed ? 'failed' : 'ok' },
            selfHealOccurred: false,
            briefDigest: 'digest',
            status: stepFailed ? 'failed' : 'passed',
            durationMs: 100,
            ...(stepFailed ? { error: 'Element not found' } : {}),
          } satisfies StepFinalizedPayload),
        )
      }
      // The runner's failure summary of a test the infrastructure ended is the outcome's sentence.
      const infrastructure = !failed || threw
        ? undefined
        : attempt === last
          ? options.infrastructure
          : options.earlierInfrastructure
      envelopes.push(
        env('testFinished', {
          testId: `t${testIndex}`,
          testIndex,
          outcome: threw ? 'failed' : outcome,
          durationMs: 1_000 * (testIndex + 1) + 100 * attempt,
          ...(failed && !threw ? { failureSummary: infrastructure?.message ?? summary(name) } : {}),
          ...(infrastructure === undefined ? {} : { infrastructure }),
        } satisfies TestFinishedPayload),
      )
    })
    if (attempt === last) return
    const failedAt = outcomes.findIndex(
      (outcome) => outcome === 'failed' || outcome === 'timeout' || outcome === 'threw',
    )
    const failedTestIndex = options.failedTestIndex ?? failedAt
    for (const testIndex of members.keys()) {
      envelopes.push(
        env('testRetryScheduled', {
          testId: `t${testIndex}`,
          testIndex,
          attempt: attempt + 1,
          maxAttempts: options.attempts.length,
          reason: summary(members[failedTestIndex] ?? ''),
          failedTestIndex,
          failedTestName: members[failedTestIndex],
          previous: {
            outcome: outcomes[testIndex] === 'threw' ? 'failed' : outcomes[testIndex] ?? 'passed',
          },
        } satisfies TestRetryScheduledPayload),
      )
    }
  })
  const lastOutcomes = options.attempts[last] ?? []
  envelopes.push(
    env('runFinished', {
      aggregateVerdict: lastOutcomes.some(
        (outcome) => outcome === 'failed' || outcome === 'timeout' || outcome === 'threw',
      )
        ? 'failed'
        : 'passed',
      disposition: 'detached',
      finalSeq: seq,
    } satisfies RunFinishedPayload),
  )
  return envelopes
}

export interface SingleTestAttemptsOptions {
  // One outcome per attempt; the test runs again after every one but the last.
  attempts: readonly ('passed' | 'failed' | 'timeout')[]
  // Carried by every failed attempt but the last.
  earlierInfrastructure?: InfrastructureOutcome
  // A failed attempt's sentence; defaults to one that names the attempt.
  failureSummary?: (attempt: number) => string
}

// A test run on its own: one testStarted, a retry event between attempts, one testFinished.
export function buildSingleTestAttemptsStream(options: SingleTestAttemptsOptions): RunEventEnvelope[] {
  let seq = 0
  const env = (type: RunEventType, payload: object): RunEventEnvelope =>
    ({ seq: seq++, ts: 1_000 + seq, runId: 'run-single-attempts', type, payload }) as RunEventEnvelope
  const summary =
    options.failureSummary ?? ((attempt: number) => `The order total was missing in attempt ${attempt + 1}`)
  const last = options.attempts.length - 1
  const envelopes: RunEventEnvelope[] = [
    env('runStarted', runStartedEnvelope({ tier: 'test', key: 'pay' }, 1)),
    env('testStarted', {
      testId: 't0',
      testIndex: 0,
      name: 'Pay',
      filePath: 'tests/pay.yaml',
      totalSteps: 2,
    } satisfies TestStartedPayload),
  ]
  options.attempts.forEach((outcome, attempt) => {
    const failed = outcome !== 'passed'
    if (attempt > 0) {
      const ended = options.attempts[attempt - 1] ?? 'failed'
      const infrastructure = options.earlierInfrastructure
      envelopes.push(
        env('testRetryScheduled', {
          testId: 't0',
          testIndex: 0,
          attempt,
          maxAttempts: options.attempts.length,
          reason: infrastructure?.message ?? summary(attempt - 1),
          previous: {
            outcome: ended,
            durationMs: 1_000,
            ...(infrastructure === undefined ? {} : { infrastructure }),
          },
        } satisfies TestRetryScheduledPayload),
      )
    }
    for (const stepIndex of [0, 1]) {
      const stepFailed = failed && stepIndex === 1
      envelopes.push(
        env('stepStarted', {
          testIndex: 0,
          stepIndex,
          stepText: stepIndex === 0 ? 'Open the cart' : 'Click Pay',
        } satisfies StepStartedPayload),
        env('stepFinalized', {
          testIndex: 0,
          stepIndex,
          cacheStatus: 'miss',
          verifierVerdict: { pass: !stepFailed, reasoning: stepFailed ? 'failed' : 'ok' },
          selfHealOccurred: false,
          briefDigest: 'digest',
          status: stepFailed ? 'failed' : 'passed',
          durationMs: 100,
          ...(stepFailed ? { error: `The Pay button stayed disabled in attempt ${attempt + 1}` } : {}),
        } satisfies StepFinalizedPayload),
      )
    }
  })
  const final = options.attempts[last] ?? 'passed'
  envelopes.push(
    env('testFinished', {
      testId: 't0',
      testIndex: 0,
      outcome: final,
      durationMs: 1_000 * options.attempts.length,
      retryCount: last,
      ...(final === 'passed' ? {} : { failureSummary: summary(last) }),
    } satisfies TestFinishedPayload),
    env('runFinished', {
      aggregateVerdict: final === 'passed' ? 'passed' : 'failed',
      disposition: 'detached',
      finalSeq: seq,
    } satisfies RunFinishedPayload),
  )
  return envelopes
}

/** A simple string-collecting sink for asserting reporter writes. */
export function createCapture(): { write: (chunk: string) => void; output: () => string } {
  const chunks: string[] = []
  return {
    write: (chunk: string) => {
      chunks.push(chunk)
    },
    output: () => chunks.join(''),
  }
}
