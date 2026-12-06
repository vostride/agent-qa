import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { quarantineAppliesToTest } from '@vostride/agent-qa-schema'
import type {
  InfrastructureOutcome,
  QuarantineAppliedEntry,
  RunEventEnvelope,
  StepFinalizedPayload,
  TestFinishedPayload,
  TestRetryScheduledPayload,
  TestStartedPayload,
} from '@vostride/agent-qa-schema'

import { retryEndsFailedAttempt } from './console-reporter.js'

// A durable artifact CI archives, so it stays masked and never restores originals.

export interface JunitReporterOptions {
  outputPath: string
  /** Injectable write target — defaults to fs. Receives (path, xmlString). */
  write?: (path: string, content: string) => Promise<void>
  // Snapshotted at construction, so the bus schemas stay untouched and the disposition is fixed.
  quarantined?: readonly QuarantineAppliedEntry[]
}

// First inside the testcase, where xunit2 puts properties; strict validators may still reject it.
export const JUNIT_QUARANTINE_MARKER_BLOCK =
  '      <properties>\n'
  + '        <property name="quarantined" value="true"/>\n'
  + '      </properties>\n'

export interface JunitReporterHandle {
  handler: (envelope: RunEventEnvelope) => void
  flush: () => Promise<void>
}

interface StepRecord {
  stepIndex: number
  stepText: string
  status: string
  durationMs: number
  error?: string
}

interface TestRecord {
  testIndex: number
  name: string
  filePath: string
  suiteId?: string
  suiteName?: string
  outcome: string
  durationMs: number
  failureSummary?: string
  steps: StepRecord[]
  // Beside `outcome`, never instead: a failed member never routes into `<skipped>`.
  quarantined: boolean
  infrastructure?: InfrastructureOutcome
}

interface FailedAttempt {
  message: string
  details: string
  infrastructure: boolean
}

const ANSI_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]/gu
// XML 1.0 allows only tab, newline and carriage return below U+0020.
const XML_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu

function escapeXml(str: string): string {
  return str
    .replace(ANSI_SEQUENCE, '')
    .replace(XML_FORBIDDEN, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

// Writes the file in `flush()`, never in the `runFinished` handler, because bus delivery is sync.
export function createJunitReporter(options: JunitReporterOptions): JunitReporterHandle {
  const writeTarget =
    options.write ??
    (async (path: string, content: string): Promise<void> => {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content, 'utf-8')
    })

  const started = new Map<number, TestStartedPayload>()
  const stepText = new Map<string, string>() // `${testIndex}:${stepIndex}` -> text
  const stepsByTest = new Map<number, StepRecord[]>()
  // By test index: a later attempt's record replaces the earlier one, and a retry event removes it.
  const finished = new Map<number, TestRecord>()
  // By test index, in attempt order: each earlier attempt that failed.
  const failedAttempts = new Map<number, FailedAttempt[]>()
  let suiteMode = false
  let suiteName: string | undefined

  function onTestStarted(payload: TestStartedPayload): void {
    started.set(payload.testIndex, payload)
    // a retry re-runs steps for the same test index — reset the bucket
    stepsByTest.set(payload.testIndex, [])
    if (payload.suiteId) {
      suiteMode = true
      suiteName ??= payload.suiteName ?? payload.suiteId
    }
  }

  function onStepFinalized(payload: StepFinalizedPayload): void {
    const bucket = stepsByTest.get(payload.testIndex) ?? []
    bucket.push({
      stepIndex: payload.stepIndex,
      stepText: stepText.get(`${payload.testIndex}:${payload.stepIndex}`) ?? `Step ${payload.stepIndex + 1}`,
      status: payload.status ?? 'passed',
      durationMs: payload.durationMs ?? 0,
      error: payload.error,
    })
    stepsByTest.set(payload.testIndex, bucket)
  }

  function onTestFinished(payload: TestFinishedPayload): void {
    const start = started.get(payload.testIndex)
    const name = start?.name ?? payload.name ?? `Test ${payload.testIndex + 1}`
    const filePath = start?.filePath ?? start?.name ?? payload.filePath ?? payload.name ?? ''
    finished.set(payload.testIndex, {
      testIndex: payload.testIndex,
      name,
      filePath,
      suiteId: start?.suiteId,
      suiteName: start?.suiteName,
      outcome: payload.outcome,
      durationMs: payload.durationMs ?? 0,
      failureSummary: payload.failureSummary,
      steps: stepsByTest.get(payload.testIndex) ?? [],
      // Rendered only for a failed member: a green row cannot be a failure that did not count.
      quarantined:
        isFailed(payload.outcome)
        && quarantineAppliesToTest(options.quarantined, { filePath, testName: name }),
      ...(isFailed(payload.outcome) && payload.infrastructure !== undefined
        ? { infrastructure: payload.infrastructure }
        : {}),
    })
  }

  // A suite member's ended attempt is its own finished record; a test run on its own has none yet.
  function endedAttemptRecord(payload: TestRetryScheduledPayload): TestRecord {
    const own = finished.get(payload.testIndex)
    if (own !== undefined) return own
    const start = started.get(payload.testIndex)
    const name = start?.name ?? `Test ${payload.testIndex + 1}`
    const infrastructure = payload.previous?.infrastructure
    return {
      testIndex: payload.testIndex,
      name,
      filePath: start?.filePath ?? name,
      outcome: payload.previous?.outcome ?? 'failed',
      durationMs: payload.previous?.durationMs ?? 0,
      ...(payload.reason === undefined ? {} : { failureSummary: payload.reason }),
      steps: stepsByTest.get(payload.testIndex) ?? [],
      quarantined: false,
      ...(infrastructure === undefined ? {} : { infrastructure }),
    }
  }

  function onTestRetryScheduled(payload: TestRetryScheduledPayload): void {
    if (retryEndsFailedAttempt(payload)) {
      const ended = endedAttemptRecord(payload)
      const attempt = payload.attempt - 1
      const kept = failedAttempts.get(payload.testIndex) ?? []
      kept.push({
        message: failureMessage(ended),
        details: `Attempt: ${attempt + 1}\n${failureDetails(ended)}`,
        infrastructure: ended.infrastructure !== undefined,
      })
      failedAttempts.set(payload.testIndex, kept)
    }
    // The next attempt starts with no steps, and a suite member with no finished record.
    stepsByTest.set(payload.testIndex, [])
    finished.delete(payload.testIndex)
  }

  function handler(envelope: RunEventEnvelope): void {
    switch (envelope.type) {
      case 'testStarted':
        onTestStarted(envelope.payload as TestStartedPayload)
        break
      case 'stepStarted': {
        const p = envelope.payload as { testIndex: number; stepIndex: number; stepText: string }
        stepText.set(`${p.testIndex}:${p.stepIndex}`, p.stepText)
        break
      }
      case 'stepFinalized':
        onStepFinalized(envelope.payload as StepFinalizedPayload)
        break
      case 'testRetryScheduled':
        onTestRetryScheduled(envelope.payload as TestRetryScheduledPayload)
        break
      case 'testFinished':
        onTestFinished(envelope.payload as TestFinishedPayload)
        break
      default:
        break
    }
  }

  function isFailed(outcome: string): boolean {
    return outcome === 'failed' || outcome === 'timeout'
  }

  function isSkipped(outcome: string): boolean {
    return outcome === 'skipped' || outcome === 'cancelled'
  }

  function isPassed(outcome: string): boolean {
    return outcome === 'passed' || outcome === 'healed'
  }

  function stepSummary(test: TestRecord): string {
    if (test.steps.length === 0) return 'Steps: none recorded\n'
    const lines = ['Steps:']
    test.steps.forEach((step, index) => {
      lines.push(`${index + 1}. [${step.status.toUpperCase()}] ${step.stepText} (${(step.durationMs / 1000).toFixed(3)}s)`)
      if (step.error) lines.push(`   Error: ${step.error}`)
    })
    return `${lines.join('\n')}\n`
  }

  function failureMessage(test: TestRecord): string {
    if (test.failureSummary) return test.failureSummary
    if (test.infrastructure) return test.infrastructure.message
    const failedStep = test.steps.find(step => step.status === 'failed')
    if (failedStep?.error) return failedStep.error
    if (failedStep) return `Step failed: ${failedStep.stepText}`
    return 'Test failed'
  }

  function failureDetails(test: TestRecord): string {
    const lines = [`Test: ${test.name}`, `File: ${test.filePath}`]
    if (test.failureSummary) lines.push(`Failure summary: ${test.failureSummary}`)
    for (const step of test.steps.filter(s => s.status === 'failed')) {
      lines.push('')
      lines.push(`Failed step ${step.stepIndex + 1}: ${step.stepText}`)
      lines.push(`Duration: ${(step.durationMs / 1000).toFixed(3)}s`)
      lines.push(`Error: ${step.error ?? 'Unknown error'}`)
    }
    return `${lines.join('\n')}\n`
  }

  function buildTestCase(test: TestRecord, className: string): string {
    let xml = `    <testcase name="${escapeXml(test.name)}" classname="${escapeXml(className)}" time="${(test.durationMs / 1000).toFixed(3)}" file="${escapeXml(test.filePath)}">\n`
    // Additive only: `failures=` still counts this member, so CI shows a red row on a green build.
    if (test.quarantined) xml += JUNIT_QUARANTINE_MARKER_BLOCK
    if (isFailed(test.outcome)) {
      const type = test.infrastructure ? 'InfrastructureFailure' : 'TestFailure'
      xml += `      <failure message="${escapeXml(failureMessage(test))}" type="${type}">\n`
      xml += escapeXml(failureDetails(test))
      xml += '      </failure>\n'
    }
    // Surefire's rerun elements; a strict validator may still reject them. Here `failure` is the
    // last attempt and `rerunFailure` an earlier one, where Surefire's `failure` is the first.
    const element = isPassed(test.outcome) ? 'flakyFailure' : 'rerunFailure'
    for (const earlier of failedAttempts.get(test.testIndex) ?? []) {
      const type = earlier.infrastructure ? 'InfrastructureFailure' : 'TestFailure'
      xml += `      <${element} message="${escapeXml(earlier.message)}" type="${type}">\n`
      xml += `        <stackTrace>${escapeXml(earlier.details)}</stackTrace>\n`
      xml += `      </${element}>\n`
    }
    if (isSkipped(test.outcome)) {
      xml += `      <skipped message="${escapeXml(test.outcome)}"/>\n`
    }
    xml += `      <system-out>${escapeXml(stepSummary(test))}</system-out>\n`
    xml += '    </testcase>\n'
    return xml
  }

  function buildXml(): string {
    const tests = [...finished.values()].sort((a, b) => a.testIndex - b.testIndex)
    const failures = tests.filter(t => isFailed(t.outcome)).length
    const skipped = tests.filter(t => isSkipped(t.outcome)).length
    const totalTime = tests.reduce((sum, t) => sum + t.durationMs, 0)

    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n'
    xml += `<testsuites name="agent-qa" tests="${tests.length}" failures="${failures}" skipped="${skipped}" time="${(totalTime / 1000).toFixed(3)}">\n`

    if (suiteMode) {
      // dual-mode: one suite-level document
      xml += `  <testsuite name="${escapeXml(suiteName ?? 'agent-qa')}" tests="${tests.length}" failures="${failures}" skipped="${skipped}" time="${(totalTime / 1000).toFixed(3)}">\n`
      for (const test of tests) xml += buildTestCase(test, suiteName ?? test.filePath)
      xml += '  </testsuite>\n'
    } else {
      for (const test of tests) {
        const testFailures = isFailed(test.outcome) ? 1 : 0
        const testSkipped = isSkipped(test.outcome) ? 1 : 0
        xml += `  <testsuite name="${escapeXml(test.name)}" tests="1" failures="${testFailures}" skipped="${testSkipped}" time="${(test.durationMs / 1000).toFixed(3)}" file="${escapeXml(test.filePath)}">\n`
        xml += buildTestCase(test, test.filePath)
        xml += '  </testsuite>\n'
      }
    }

    xml += '</testsuites>\n'
    return xml
  }

  async function flush(): Promise<void> {
    await writeTarget(options.outputPath, buildXml())
  }

  return { handler, flush }
}
