import { colorsFor, guardRunText, isGitHubActions } from '@vostride/agent-qa-core/run-text-output'
import type { LogColors, RunTextEnv } from '@vostride/agent-qa-core/run-text-output'
import { quarantineAppliesToTest } from '@vostride/agent-qa-schema'
import type { QuarantineAppliedEntry } from '@vostride/agent-qa-schema'
import type {
  HookFinishedPayload,
  HookStartedPayload,
  InfrastructureCause,
  InfrastructureOutcome,
  RunEventEnvelope,
  RunFinishedPayload,
  RunStartedPayload,
  StepFinalizedPayload,
  StepStartedPayload,
  TestFinishedPayload,
  TestRetryScheduledPayload,
  TestStartedPayload,
} from '@vostride/agent-qa-schema'

import type { LiveLine } from './live-line.js'

export function humanDuration(milliseconds: number): string {
  const whole = Math.round(milliseconds)
  if (whole < 1000) return `${whole}ms`
  const totalSeconds = Math.floor(whole / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes === 0) return `${seconds}s`
  return `${minutes}m ${seconds}s`
}

export interface ConsoleReporterOptions {
  verbose?: boolean
  // Defaults to stdout's colours.
  colors?: LogColors
  /** Injectable write target — every human write flows through here. */
  write?: (chunk: string) => void
  // Taken at construction from the set the verdict rule got, matched through schema's predicate.
  quarantined?: readonly QuarantineAppliedEntry[]
  env?: RunTextEnv
  // Drawn while a test or a step is in progress; absent with no terminal and in CI.
  liveLine?: LiveLine
}

export const QUARANTINE_TEST_ANNOTATION = 'QUARANTINED — failed, not counted'

// Silent at zero, so a summary with nothing quarantined is unchanged.
export function renderQuarantineSummarySegment(count: number): string {
  if (count <= 0) return ''
  return ` · ${count} quarantined failure${count === 1 ? '' : 's'}`
}

const INFRASTRUCTURE_WORDS: Record<InfrastructureCause, string> = {
  'remote-refused': 'the remote refused',
  'session-unavailable': 'no browser or device session',
  'session-disconnected': 'the session dropped',
}

// Printed after a failed test's name; empty when the infrastructure did not end it.
export function infrastructureLabel(outcome: InfrastructureOutcome | undefined): string {
  if (outcome === undefined) return ''
  return ` (infrastructure: ${INFRASTRUCTURE_WORDS[outcome.cause] ?? outcome.cause})`
}

// The event's own ended outcome decides, so in a suite every member that failed counts, a
// quarantined one too, not only the member the event names. An event with no ended outcome is a
// record from before and is read by the name it gives.
export function retryEndsFailedAttempt(payload: TestRetryScheduledPayload): boolean {
  const outcome = payload.previous?.outcome
  if (outcome !== undefined) return outcome === 'failed' || outcome === 'timeout'
  return payload.failedTestIndex === undefined || payload.testIndex === payload.failedTestIndex
}

// `handler` attaches to the session bus; `flush` is awaited after `session.done`.
export interface ConsoleReporterHandle {
  handler: (envelope: RunEventEnvelope) => void
  flush: () => Promise<void>
}

// A live line that throws must never cost a handler the result line it prints.
function quietLiveLine(line: LiveLine | undefined): LiveLine {
  return {
    start(text) {
      try {
        line?.start(text)
      } catch {
        // the result lines still print
      }
    },
    stop() {
      try {
        line?.stop()
      } catch {
        // the result lines still print
      }
    },
  }
}

interface TestMeta {
  name: string
  filePath: string
}

interface StepTally {
  passed: number
  failed: number
  skipped: number
  cancelled: number
  cacheHits: number
  cacheMisses: number
  cacheDisabled: boolean
  cacheUsed: boolean
}

interface FailedAttempt {
  attempt: number
  step?: string
  sentence?: string
}

interface FinishedTest {
  outcome: 'passed' | 'failed' | 'skipped' | 'cancelled'
  name: string
  durationMs: number
  failureSummary?: string
  quarantined: boolean
  infrastructure?: InfrastructureOutcome
  // Set on a test that passed after failed attempts: it counts as flaky, not passed.
  flaky?: readonly FailedAttempt[]
  tally: StepTally
}

function emptyTally(): StepTally {
  return {
    passed: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
    cacheHits: 0,
    cacheMisses: 0,
    cacheDisabled: false,
    cacheUsed: false,
  }
}

// Pure accumulation from typed envelopes; payloads print as masked at their source.
export function createConsoleReporter(options: ConsoleReporterOptions = {}): ConsoleReporterHandle {
  const verbose = options.verbose ?? false
  const env = options.env ?? process.env
  const colors = options.colors ?? colorsFor(process.stdout, env)
  const sink = options.write ?? ((chunk: string) => void process.stdout.write(chunk))
  const liveLine = quietLiveLine(options.liveLine)

  function emit(finalMasked: string): void {
    sink(finalMasked)
  }

  function println(text: string): void {
    emit(text + '\n')
  }

  // Run-derived lines print as one block, so under GitHub Actions they share one stop-commands pair.
  function printBlock(lines: readonly string[]): void {
    if (isGitHubActions(env)) {
      emit(guardRunText(`${lines.join('\n')}\n`, env))
      return
    }
    for (const line of lines) println(line)
  }

  // Accumulation state.
  let memberTestCount = 0
  let currentSuiteId: string | undefined
  let sawSuite = false

  // A test's attempt in progress, by test index; reset on testStarted and testRetryScheduled.
  const inProgress = new Map<number, StepTally>()
  // A suite that starts again removes its members, so every total reads the last attempt.
  const finished = new Map<number, FinishedTest>()

  // By test index: the first failed step of the attempt in progress, and each earlier failed attempt.
  const failedStepByTest = new Map<number, string>()
  const failedAttempts = new Map<number, FailedAttempt[]>()

  const stepTextByIndex = new Map<number, string>()
  const testMeta = new Map<number, TestMeta>()
  const hookPhaseStarted = new Set<string>()

  function resetPerTest(testIndex: number): void {
    inProgress.set(testIndex, emptyTally())
    failedStepByTest.delete(testIndex)
    stepTextByIndex.clear()
    hookPhaseStarted.clear()
  }

  function statusIcon(status: string | undefined): string {
    switch (status) {
      case 'passed':
        return colors.green('✓')
      case 'healed':
        return colors.yellow('✓')
      case 'failed':
        return colors.red('✗')
      case 'skipped':
        return colors.dim('○')
      case 'cancelled':
        return colors.yellow('⊘')
      default:
        return ' '
    }
  }

  function testBadge(status: 'passed' | 'failed'): string {
    return status === 'passed'
      ? colors.bgGreen(colors.black(' PASS '))
      : colors.bgRed(colors.white(' FAIL '))
  }

  function formatStepsLine(tests: readonly FinishedTest[]): string {
    const sum = (pick: (tally: StepTally) => number): number =>
      tests.reduce((total, test) => total + pick(test.tally), 0)
    const passed = sum((tally) => tally.passed)
    const failed = sum((tally) => tally.failed)
    const skipped = sum((tally) => tally.skipped)
    const cancelled = sum((tally) => tally.cancelled)
    const total = passed + failed + cancelled + skipped
    const parts: string[] = []
    if (passed > 0) parts.push(colors.green(`${passed} passed`))
    if (failed > 0) parts.push(colors.red(`${failed} failed`))
    if (cancelled > 0) parts.push(colors.yellow(`${cancelled} cancelled`))
    if (skipped > 0) parts.push(colors.dim(`${skipped} skipped`))
    parts.push(`${total} total`)
    return parts.join(', ')
  }

  // --- per-event handlers -----------------------------------------------------
  function onRunStarted(payload: RunStartedPayload): void {
    memberTestCount = payload.memberTestCount
    const model = process.env.AGENT_QA_LLM_MODEL
    const provider = process.env.AGENT_QA_LLM_PROVIDER
    const modelInfo = model
      ? `  ${colors.dim(`Model: ${model}${provider ? ` (${provider})` : ''}`)}\n`
      : ''
    const text = `\n${colors.bold(`Running ${memberTestCount} test(s)...`)}\n${modelInfo}`
    if (model) printBlock([text])
    else println(text)
  }

  function onTestStarted(payload: TestStartedPayload): void {
    resetPerTest(payload.testIndex)
    testMeta.set(payload.testIndex, {
      name: payload.name,
      filePath: payload.filePath ?? payload.name,
    })
    if (payload.suiteId && payload.suiteId !== currentSuiteId) {
      currentSuiteId = payload.suiteId
      sawSuite = true
      printBlock([`\n${colors.bold(`Suite: ${payload.suiteName ?? payload.suiteId}`)}`])
    }
    liveLine.start(payload.filePath ?? payload.name)
  }

  function onStepStarted(payload: StepStartedPayload): void {
    stepTextByIndex.set(payload.stepIndex, payload.stepText)
    liveLine.start(payload.stepText)
  }

  function onStepFinalized(payload: StepFinalizedPayload): void {
    liveLine.stop()
    const status = payload.status
    const tally = inProgress.get(payload.testIndex) ?? emptyTally()
    inProgress.set(payload.testIndex, tally)
    if (status === 'passed' || status === 'healed') tally.passed++
    else if (status === 'failed') tally.failed++
    else if (status === 'skipped') tally.skipped++
    else if (status === 'cancelled') tally.cancelled++

    if (payload.cacheStatus === 'hit') tally.cacheHits++
    else if (payload.cacheStatus === 'miss') tally.cacheMisses++
    if (payload.cacheStatus === 'disabled') tally.cacheDisabled = true
    else tally.cacheUsed = true

    const stepText = stepTextByIndex.get(payload.stepIndex) ?? `Step ${payload.stepIndex + 1}`
    if (status === 'failed' && !failedStepByTest.has(payload.testIndex)) {
      failedStepByTest.set(payload.testIndex, `step ${payload.stepIndex + 1} (${stepText})`)
    }
    const dur = humanDuration(payload.durationMs ?? 0)
    const lines = [`${statusIcon(status)} ${stepText} ${colors.dim(dur)}`]
    if (status === 'failed' && payload.error) {
      lines.push(`  ${colors.red('Error:')} ${payload.error}`)
    }
    printBlock(lines)
  }

  function onHookStarted(payload: HookStartedPayload): void {
    liveLine.stop()
    const phaseKey = payload.phase === 'inline' ? `inline:${payload.hookName}` : payload.phase
    if (hookPhaseStarted.has(phaseKey)) return
    hookPhaseStarted.add(phaseKey)
    const label =
      payload.phase === 'setup'
        ? 'Running setup hooks'
        : payload.phase === 'teardown'
          ? 'Running teardown hooks'
          : `Running hook: ${payload.hookName}`
    const line = `${colors.bold('▶')} ${label}`
    if (payload.phase === 'inline') printBlock([line])
    else println(line)
  }

  function onHookFinished(payload: HookFinishedPayload): void {
    liveLine.stop()
    const icon = statusIcon(payload.status === 'passed' ? 'passed' : payload.status === 'failed' ? 'failed' : 'skipped')
    const lines = [`  ${icon} ${payload.hookName} ${colors.dim(humanDuration(payload.durationMs))}`]
    if (payload.status === 'failed' && payload.error) {
      lines.push(`    ${colors.red('Error:')} ${payload.error}`)
    }
    if (verbose && payload.variables && Object.keys(payload.variables).length > 0) {
      for (const [key, value] of Object.entries(payload.variables)) {
        lines.push(`    ${colors.dim('↳')} ${key}=${value}`)
      }
    }
    printBlock(lines)
  }

  function retryLine(payload: TestRetryScheduledPayload, failedTestIndex: number): string {
    const name =
      payload.failedTestName ?? testMeta.get(failedTestIndex)?.name ?? `Test ${failedTestIndex + 1}`
    const reason = payload.reason?.split('\n')[0]?.trim().replace(/\.+$/u, '')
    const failed = reason ? `failed: ${reason}.` : 'failed.'
    const attempt = `attempt ${payload.attempt + 1} of ${payload.maxAttempts}`
    return `${colors.yellow('↻')} "${name}" ${failed} Running the suite again, ${attempt}.`
  }

  function rememberFailedAttempt(payload: TestRetryScheduledPayload): void {
    // The event's reason is the sentence of the member it names only.
    const named =
      payload.failedTestIndex === undefined || payload.failedTestIndex === payload.testIndex
    const summary =
      finished.get(payload.testIndex)?.failureSummary ?? (named ? payload.reason : undefined)
    const sentence = summary?.split('\n')[0]?.trim()
    const step = failedStepByTest.get(payload.testIndex)
    const kept = failedAttempts.get(payload.testIndex) ?? []
    kept.push({
      attempt: payload.attempt - 1,
      ...(step === undefined ? {} : { step }),
      ...(sentence ? { sentence } : {}),
    })
    failedAttempts.set(payload.testIndex, kept)
  }

  function onTestRetryScheduled(payload: TestRetryScheduledPayload): void {
    if (retryEndsFailedAttempt(payload)) rememberFailedAttempt(payload)
    // A new attempt drops the aborted attempt's steps, and a suite's restart its finished tests.
    resetPerTest(payload.testIndex)
    finished.delete(payload.testIndex)
    // A suite publishes this for every member; only the failed member's event prints the line.
    const failedTestIndex = payload.failedTestIndex
    if (failedTestIndex === undefined || payload.testIndex !== failedTestIndex) return
    liveLine.stop()
    printBlock([retryLine(payload, failedTestIndex)])
  }

  function onTestFinished(payload: TestFinishedPayload): void {
    liveLine.stop()
    const tally = inProgress.get(payload.testIndex) ?? emptyTally()
    inProgress.delete(payload.testIndex)

    const meta = testMeta.get(payload.testIndex)
    const name = meta?.name ?? payload.name ?? `Test ${payload.testIndex + 1}`
    const outcome = payload.outcome
    const failed = outcome === 'failed' || outcome === 'timeout'
    const skipped = outcome === 'skipped'
    const cancelled = outcome === 'cancelled'

    // Only a failed member carries the annotation; a passing one cannot be an uncounted failure.
    const quarantined =
      failed
      && quarantineAppliesToTest(options.quarantined, {
        filePath: meta?.filePath ?? payload.filePath ?? name,
        testName: name,
      })
    const infrastructure = failed ? payload.infrastructure : undefined
    const earlier = failedAttempts.get(payload.testIndex)
    const flaky = !failed && !skipped && !cancelled ? earlier : undefined

    // Deleted first, so the failed tests list in the order their last attempts finished.
    finished.delete(payload.testIndex)
    finished.set(payload.testIndex, {
      outcome: failed ? 'failed' : skipped ? 'skipped' : cancelled ? 'cancelled' : 'passed',
      name,
      durationMs: payload.durationMs ?? 0,
      ...(payload.failureSummary === undefined ? {} : { failureSummary: payload.failureSummary }),
      quarantined,
      ...(infrastructure === undefined ? {} : { infrastructure }),
      ...(flaky === undefined ? {} : { flaky: [...flaky] }),
      tally,
    })

    const badge = failed
      ? testBadge('failed')
      : skipped || cancelled
        ? statusIcon(outcome)
        : testBadge('passed')
    const indent = sawSuite ? '  ' : ''
    const dur = skipped || cancelled ? `(${outcome})` : humanDuration(payload.durationMs ?? 0)
    // Empty at zero quarantined, so the line is unchanged for an unquarantined member.
    const disposition = quarantined ? ` ${colors.yellow(QUARANTINE_TEST_ANNOTATION)}` : ''
    const label = infrastructureLabel(infrastructure)
    printBlock([`${indent}${badge} ${name}${label} ${colors.dim(dur)}${disposition}`])
    println('')
  }

  function formatCacheLine(tests: readonly FinishedTest[]): string {
    const disabled = tests.filter((test) => test.tally.cacheDisabled).length
    const used = tests.filter((test) => test.tally.cacheUsed).length
    if (disabled > 0 && used === 0) return 'disabled'
    const hits = tests.reduce((total, test) => total + test.tally.cacheHits, 0)
    const misses = tests.reduce((total, test) => total + test.tally.cacheMisses, 0)
    const tally = `${hits} hits, ${misses} misses`
    if (disabled === 0) return tally
    return `${tally} (disabled for ${disabled} ${disabled === 1 ? 'test' : 'tests'})`
  }

  function failedAttemptText({ attempt, step, sentence }: FailedAttempt): string {
    const at = step === undefined ? '' : ` at ${step}`
    return `failed in attempt ${attempt + 1}${at}${sentence === undefined ? '' : `: ${sentence}`}`
  }

  function onRunFinished(_payload: RunFinishedPayload): void {
    liveLine.stop()
    println('')
    const tests = [...finished.values()]
    const count = (outcome: FinishedTest['outcome']): number =>
      tests.filter((test) => test.outcome === outcome).length
    const flakyTests = tests.filter((test) => test.flaky !== undefined)
    const testsPassed = count('passed') - flakyTests.length
    const testsCancelled = count('cancelled')
    const failedTests = tests.filter((test) => test.outcome === 'failed')
    // Counted apart and never subtracted from the failed tests, so the member outcome stays true.
    const quarantinedFailures = failedTests.filter((test) => test.quarantined).length
    const totalDurationMs = tests.reduce((total, test) => total + test.durationMs, 0)
    const cancelledSegment = testsCancelled > 0 ? `, ${testsCancelled} cancelled` : ''
    const flakySegment = flakyTests.length > 0 ? `, ${flakyTests.length} flaky` : ''
    if (failedTests.length > 0) {
      println(colors.red('Failed tests:'))
      for (const failure of failedTests) {
        const disposition = failure.quarantined
          ? ` ${colors.yellow(QUARANTINE_TEST_ANNOTATION)}`
          : ''
        const label = infrastructureLabel(failure.infrastructure)
        const lines = [`  ${colors.red('✗')} ${failure.name}${label}${disposition}`]
        if (failure.failureSummary) {
          for (const line of failure.failureSummary.split('\n')) {
            lines.push(`    ${colors.dim(line)}`)
          }
        }
        printBlock(lines)
      }
    }
    if (flakyTests.length > 0) {
      println(colors.yellow('Flaky tests:'))
      for (const test of flakyTests) {
        const [first, ...rest] = test.flaky ?? []
        if (first === undefined) continue
        const lines = [`  ${colors.yellow('✓')} ${test.name} ${failedAttemptText(first)}`]
        for (const each of rest) lines.push(`    ${failedAttemptText(each)}`)
        printBlock(lines)
      }
    }
    const segments =
      `${flakySegment}${cancelledSegment}${renderQuarantineSummarySegment(quarantinedFailures)}`
    println(`Tests:  ${testsPassed} of ${tests.length} passed${segments}`)
    println(`Steps:  ${formatStepsLine(tests)}`)
    println(`Cache:  ${formatCacheLine(tests)}`)
    println(`Time:   ${humanDuration(totalDurationMs)}`)
    println('')
  }

  function handler(envelope: RunEventEnvelope): void {
    // The bus detaches a throwing subscriber, but a detached console mid-run is a UX
    // failure — guard so a single malformed envelope never blanks the terminal.
    try {
      switch (envelope.type) {
        case 'runStarted':
          onRunStarted(envelope.payload as RunStartedPayload)
          break
        case 'testStarted':
          onTestStarted(envelope.payload as TestStartedPayload)
          break
        case 'stepStarted':
          onStepStarted(envelope.payload as StepStartedPayload)
          break
        case 'stepFinalized':
          onStepFinalized(envelope.payload as StepFinalizedPayload)
          break
        case 'hookStarted':
          onHookStarted(envelope.payload as HookStartedPayload)
          break
        case 'hookFinished':
          onHookFinished(envelope.payload as HookFinishedPayload)
          break
        case 'testRetryScheduled':
          onTestRetryScheduled(envelope.payload as TestRetryScheduledPayload)
          break
        case 'testFinished':
          onTestFinished(envelope.payload as TestFinishedPayload)
          break
        case 'runFinished':
          onRunFinished(envelope.payload as RunFinishedPayload)
          break
        default:
          // verdict / diagnostics / sub-action ticks / chips — no console surface
          break
      }
    } catch {
      // swallow: never detach the console mid-run
    }
  }

  async function flush(): Promise<void> {
    // Console does no buffered I/O; the seam exists for interface uniformity.
  }

  return { handler, flush }
}
