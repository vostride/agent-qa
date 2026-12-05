import { colorsFor, printLogLine } from '@vostride/agent-qa-core/run-text-output'
import type { LogColors } from '@vostride/agent-qa-core/run-text-output'
import type {
  InfrastructureOutcome,
  RunEventEnvelope,
  RunFinishedPayload,
  RunStartedPayload,
  StepFinalizedPayload,
  TestFinishedPayload,
  TestRetryScheduledPayload,
  TestStartedPayload,
} from '@vostride/agent-qa-schema'

import { humanDuration, infrastructureLabel, retryEndsFailedAttempt } from './console-reporter.js'
import { shortRunId } from './short-run-id.js'

export interface RunLineReporterOptions {
  readonly platforms?: readonly string[]
  // Defaults to a tagged `run` line on stdout.
  readonly print?: (message: string) => void
  // Defaults to stdout's colours; colours the result's icon only.
  readonly colors?: LogColors
}

export interface RunLineReporterHandle {
  handler: (envelope: RunEventEnvelope) => void
}

interface FailedStep {
  readonly number: number
  readonly error?: string
}

interface TestFailure {
  readonly name: string
  readonly step?: FailedStep
  readonly failureSummary?: string
  readonly infrastructure?: InfrastructureOutcome
}

interface FinishedTest {
  readonly passed: boolean
  // Passed after a failed attempt: counted as flaky, not passed.
  readonly flaky?: boolean
  readonly failure?: TestFailure
}

function testCount(count: number): string {
  return `${count} ${count === 1 ? 'test' : 'tests'}`
}

// Every text taken from a run is printed as its event carries it, masked at its source.
export function createRunLineReporter(options: RunLineReporterOptions = {}): RunLineReporterHandle {
  const print = options.print ?? ((message: string) => printLogLine({ tag: 'run', message }))
  const colors = options.colors ?? colorsFor(process.stdout)
  const platforms = options.platforms ?? []

  let startedAt: number | undefined
  let memberTestCount = 0
  let label: string | undefined
  let severalTests = false
  let finished = false
  const testNames = new Map<number, string>()
  const failedSteps = new Map<number, FailedStep>()
  // By test index: a suite's retry event removes its tests, so the counts read the last attempt.
  const finishedTests = new Map<number, FinishedTest>()
  const failedEarlier = new Set<number>()

  function failures(): TestFailure[] {
    return [...finishedTests.values()].flatMap((test) => (test.failure ? [test.failure] : []))
  }

  function onTestStarted(envelope: RunEventEnvelope, payload: TestStartedPayload): void {
    testNames.set(payload.testIndex, payload.name)
    failedSteps.delete(payload.testIndex)
    if (label !== undefined) return
    severalTests = payload.suiteName !== undefined || memberTestCount > 1
    label = payload.suiteName ?? (memberTestCount > 1 ? testCount(memberTestCount) : payload.name)
    const parts = [label]
    if (payload.suiteName !== undefined) parts.push(testCount(memberTestCount))
    if (platforms.length > 0) parts.push(platforms.join(', '))
    parts.push(shortRunId(envelope.runId))
    print(`▶ ${parts.join(' · ')}`)
  }

  function onStepFinalized(payload: StepFinalizedPayload): void {
    if (payload.status !== 'failed' || failedSteps.has(payload.testIndex)) return
    failedSteps.set(payload.testIndex, {
      number: payload.stepIndex + 1,
      ...(payload.error === undefined ? {} : { error: payload.error }),
    })
  }

  function onTestFinished(payload: TestFinishedPayload): void {
    const outcome = payload.outcome
    const passed = outcome === 'passed' || outcome === 'healed'
    // Deleted first, so the first failure named is the first of the last attempts to finish.
    finishedTests.delete(payload.testIndex)
    if (outcome !== 'failed' && outcome !== 'timeout') {
      const flaky = passed && failedEarlier.has(payload.testIndex)
      finishedTests.set(payload.testIndex, { passed, ...(flaky ? { flaky } : {}) })
      return
    }
    const step = failedSteps.get(payload.testIndex)
    const { failureSummary, infrastructure } = payload
    finishedTests.set(payload.testIndex, {
      passed,
      failure: {
        name: testNames.get(payload.testIndex) ?? payload.name ?? `Test ${payload.testIndex + 1}`,
        ...(step === undefined ? {} : { step }),
        ...(failureSummary === undefined ? {} : { failureSummary }),
        ...(infrastructure === undefined ? {} : { infrastructure }),
      },
    })
  }

  function failureText(failure: TestFailure): string | undefined {
    if (failure.step !== undefined) {
      const { number, error } = failure.step
      return error === undefined ? `step ${number}` : `step ${number}: ${error}`
    }
    const firstLine = failure.failureSummary?.split('\n')[0]
    return firstLine === '' ? undefined : firstLine
  }

  function testWords(verdict: RunFinishedPayload['aggregateVerdict']): string {
    if (!severalTests) return verdict
    const total = Math.max(memberTestCount, finishedTests.size)
    const testsPassed = [...finishedTests.values()].filter((test) => test.passed && !test.flaky).length
    if (verdict === 'passed' || verdict === 'healed') {
      return testsPassed === total ? `${total} passed` : `${testsPassed} of ${total} passed`
    }
    const failed = failures().length
    if (verdict === 'failed' && failed > 0) return `${failed} of ${total} failed`
    return verdict
  }

  function outcomeWords(verdict: RunFinishedPayload['aggregateVerdict']): string {
    const flaky = [...finishedTests.values()].filter((test) => test.flaky).length
    return flaky > 0 ? `${testWords(verdict)}, ${flaky} flaky` : testWords(verdict)
  }

  function onRunFinished(envelope: RunEventEnvelope, payload: RunFinishedPayload): void {
    if (finished) return
    finished = true
    const firstFailure = failures()[0]
    if (label === undefined) {
      severalTests = memberTestCount !== 1
      label = severalTests ? testCount(memberTestCount) : (firstFailure?.name ?? testCount(1))
    }
    const verdict = payload.aggregateVerdict
    const passed = verdict === 'passed' || verdict === 'healed'
    const icon = passed
      ? colors.green('✓')
      : verdict === 'cancelled'
        ? colors.yellow('⊘')
        : colors.red('✗')
    const duration = humanDuration(envelope.ts - (startedAt ?? envelope.ts))
    const failure = passed || verdict === 'cancelled' ? undefined : firstFailure
    // The label follows the failed test's name: on the detail line in a suite, else in the result.
    const infrastructure = infrastructureLabel(failure?.infrastructure)
    const named = severalTests ? label : `${label}${infrastructure}`
    const result = `${icon} ${named} · ${outcomeWords(verdict)} · ${duration}`
    if (failure === undefined) {
      print(result)
      return
    }
    const text = failureText(failure)
    const name = `${failure.name}${infrastructure}`
    const detail = severalTests ? (text === undefined ? name : `${name} · ${text}`) : text
    print(detail === undefined ? result : `${result}\n${detail}`)
  }

  function handler(envelope: RunEventEnvelope): void {
    // The bus detaches a throwing subscriber, so one malformed envelope must not end the lines.
    try {
      switch (envelope.type) {
        case 'runStarted':
          startedAt = envelope.ts
          memberTestCount = (envelope.payload as RunStartedPayload).memberTestCount
          break
        case 'testStarted':
          onTestStarted(envelope, envelope.payload as TestStartedPayload)
          break
        case 'stepFinalized':
          onStepFinalized(envelope.payload as StepFinalizedPayload)
          break
        case 'testRetryScheduled': {
          const payload = envelope.payload as TestRetryScheduledPayload
          if (retryEndsFailedAttempt(payload)) failedEarlier.add(payload.testIndex)
          failedSteps.delete(payload.testIndex)
          finishedTests.delete(payload.testIndex)
          break
        }
        case 'testFinished':
          onTestFinished(envelope.payload as TestFinishedPayload)
          break
        case 'runFinished':
          onRunFinished(envelope, envelope.payload as RunFinishedPayload)
          break
        default:
          break
      }
    } catch {
      // swallow: the reporter stays attached for the rest of the run
    }
  }

  return { handler }
}
