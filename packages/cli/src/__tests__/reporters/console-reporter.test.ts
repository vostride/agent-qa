import pc from 'picocolors'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CURRENT_BUS_SCHEMA_VERSION } from '@vostride/agent-qa-schema'
import type {
  QuarantineAppliedEntry,
  RunEventEnvelope,
  RunEventType,
  StepStartedPayload,
  TestRetryScheduledPayload,
} from '@vostride/agent-qa-schema'

import {
  QUARANTINE_TEST_ANNOTATION,
  createConsoleReporter,
  humanDuration,
  renderQuarantineSummarySegment,
} from '../../reporters/console-reporter.js'
import type { ConsoleReporterOptions } from '../../reporters/console-reporter.js'
import type { LiveLine } from '../../reporters/live-line.js'
import {
  QUARANTINED_CHECKOUT,
  QUARANTINED_ELSEWHERE,
  buildReporterFixture,
  buildSingleTestAttemptsStream,
  buildSuiteAttemptsStream,
  createCapture,
} from './fixtures.js'
import type { SuiteAttemptsOptions } from './fixtures.js'

const COLOURS_OFF = pc.createColors(false)
const COLOURS_ON = pc.createColors(true)
const ESC = '\x1B'

function renderFixture(
  verbose = true,
  quarantined?: readonly QuarantineAppliedEntry[],
): { output: string; secrets: ReturnType<typeof buildReporterFixture> } {
  const fixture = buildReporterFixture()
  const capture = createCapture()
  const reporter = createConsoleReporter({
    colors: COLOURS_OFF,
    verbose,
    write: capture.write,
    ...(quarantined === undefined ? {} : { quarantined }),
  })
  for (const envelope of fixture.envelopes) reporter.handler(envelope)
  return { output: capture.output(), secrets: fixture }
}

describe('createConsoleReporter', () => {
  it('renders the v1 console surface — step, hook, per-test, and summary lines', () => {
    const { output } = renderFixture(true)
    expect(output).toContain('Open login page')
    expect(output).toContain('Submit credentials')
    expect(output).toContain('seed-db')
    expect(output).toContain('Login test')
    expect(output).toContain('Checkout test')
    // aggregate summary block; the test that passed on its retry counts as flaky
    expect(output).toContain('Tests:')
    expect(output).toMatch(/0 of 2 passed, 1 flaky/)
  })

  it('testRetryScheduled resets per-test step accumulation (no double count)', () => {
    const { output } = renderFixture(true)
    // test 0 retries: only the final attempt's 1 step counts; test 1 adds 1 → 2 total.
    // Without the reset the aggregate would read 4 total.
    expect(output).toMatch(/2 total/)
    expect(output).not.toMatch(/4 total/)
    expect(output).toMatch(/1 passed/)
    expect(output).toMatch(/1 failed/)
  })

  it('is replay-equivalent — identical envelope stream yields byte-identical output', () => {
    const fixture = buildReporterFixture()
    const a = createCapture()
    const b = createCapture()
    const repA = createConsoleReporter({ colors: COLOURS_OFF, verbose: true, write: a.write })
    const repB = createConsoleReporter({ colors: COLOURS_OFF, verbose: true, write: b.write })
    for (const envelope of fixture.envelopes) repA.handler(envelope)
    for (const envelope of fixture.envelopes) repB.handler(envelope)
    expect(a.output()).toBe(b.output())
  })

  it('exposes an awaitable flush()', async () => {
    const fixture = buildReporterFixture()
    const capture = createCapture()
    const reporter = createConsoleReporter({ colors: COLOURS_OFF, write: capture.write })
    for (const envelope of fixture.envelopes) reporter.handler(envelope)
    await expect(reporter.flush()).resolves.toBeUndefined()
  })
})

function renderWith(options: ConsoleReporterOptions): { output: string; chunks: string[] } {
  const chunks: string[] = []
  const reporter = createConsoleReporter({
    verbose: true,
    ...options,
    write: (chunk) => {
      chunks.push(chunk)
    },
  })
  for (const envelope of buildReporterFixture().envelopes) reporter.handler(envelope)
  return { output: chunks.join(''), chunks }
}

describe('humanDuration', () => {
  it.each([
    [400, '400ms'],
    [948.2520420000001, '948ms'],
    [0.4, '0ms'],
    [999.6, '1s'],
    [6141.698375, '6s'],
    [146_000, '2m 26s'],
  ])('prints %s milliseconds as %s', (milliseconds, expected) => {
    expect(humanDuration(milliseconds)).toBe(expected)
  })
})

describe('the console reporter prints one text form', () => {
  it('prints icons and padded badges, never the words ok, x or an unpadded FAIL', () => {
    const { output } = renderFixture(true)
    expect(output).toContain('✓ Open login page')
    expect(output).toContain(' FAIL  Checkout test 1s')
    expect(output).toContain(' PASS  Login test')
    expect(output).toContain('  ✗ Checkout test')
    expect(output).not.toMatch(/^(ok |x |FAIL )/mu)
    for (const line of output.split('\n')) {
      expect(line.trimStart()).not.toMatch(/^(ok|x|->) /u)
    }
  })

  it('prints the same text in CI as outside it when handed the same colours', () => {
    for (const colors of [COLOURS_OFF, COLOURS_ON]) {
      const inCi = renderWith({ colors, env: { CI: 'true' } }).output
      const outside = renderWith({ colors, env: {} }).output
      expect(inCi).toBe(outside)
    }
  })

  it('colours a passed step green and a failed test on a red background when colour is on', () => {
    const coloured = renderWith({ colors: COLOURS_ON, env: {} }).output
    expect(coloured).toContain(COLOURS_ON.green('✓'))
    expect(coloured).toContain(COLOURS_ON.bgRed(COLOURS_ON.white(' FAIL ')))
    expect(renderWith({ colors: COLOURS_OFF, env: {} }).output).not.toContain(ESC)
  })

  it('writes no escape character or carriage return with colour off, only result lines', () => {
    const { chunks } = renderWith({ colors: COLOURS_OFF, env: {} })
    expect(chunks.length).toBeGreaterThan(0)
    for (const chunk of chunks) {
      expect(chunk).not.toContain(ESC)
      expect(chunk).not.toContain('\r')
    }

    const started: string[] = []
    const reporter = createConsoleReporter({
      colors: COLOURS_OFF,
      write: (chunk) => {
        started.push(chunk)
      },
    })
    const startedOnly = actionsStream([
      ['testStarted', { testId: 't0', testIndex: 0, name: 'Login test' }],
      ['stepStarted', { testIndex: 0, stepIndex: 0, stepText: 'Open login page' }],
    ])
    for (const envelope of startedOnly) reporter.handler(envelope)
    expect(started).toEqual([])
  })
})

describe('the console reporter colours for stdout when it is handed no colours', () => {
  const saved = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  const savedStderr = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY')

  afterEach(() => {
    if (saved === undefined) Reflect.deleteProperty(process.stdout, 'isTTY')
    else Object.defineProperty(process.stdout, 'isTTY', saved)
    if (savedStderr === undefined) Reflect.deleteProperty(process.stderr, 'isTTY')
    else Object.defineProperty(process.stderr, 'isTTY', savedStderr)
  })

  function withTerminals(terminals: { stdout: boolean; stderr: boolean }): string {
    Object.defineProperty(process.stdout, 'isTTY', {
      value: terminals.stdout,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(process.stderr, 'isTTY', {
      value: terminals.stderr,
      configurable: true,
      writable: true,
    })
    return renderWith({ env: {} }).output
  }

  it('colours when stdout is a terminal and stderr is not', () => {
    expect(withTerminals({ stdout: true, stderr: false })).toContain(ESC)
  })

  it('does not colour when stderr is a terminal and stdout is not', () => {
    expect(withTerminals({ stdout: false, stderr: true })).not.toContain(ESC)
  })

  function withStdoutNotATerminal(env: Record<string, string>): string {
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true, writable: true })
    return renderWith({ env }).output
  }

  it('colours in CI, where stdout is not a terminal', () => {
    expect(withStdoutNotATerminal({ CI: 'true' })).toContain(ESC)
  })

  it('does not colour outside CI when stdout is not a terminal', () => {
    expect(withStdoutNotATerminal({})).not.toContain(ESC)
  })

  it('does not colour in CI when NO_COLOR is set', () => {
    expect(withStdoutNotATerminal({ CI: 'true', NO_COLOR: '1' })).not.toContain(ESC)
  })
})

// A differential over one envelope stream, so the zero case is shown to leave the output unchanged.

describe('createConsoleReporter — the quarantine disposition', () => {
  const ANNOTATION = ` ${QUARANTINE_TEST_ANNOTATION}`
  const SEGMENT = ' · 1 quarantined failure'

  it('annotates the failing member and counts it separately in the summary', () => {
    const { output } = renderFixture(true, [QUARANTINED_CHECKOUT])
    expect(output).toContain(` FAIL  Checkout test 1s${ANNOTATION}`)
    expect(output).toContain(`Tests:  0 of 2 passed, 1 flaky${SEGMENT}`)
    // the failed-tests block names it too — the reader scanning red rows learns why the build is green
    expect(output).toContain(`  ✗ Checkout test${ANNOTATION}`)
  })

  it('never rewrites the outcome — the member still reads FAIL and still counts as failed', () => {
    const { output } = renderFixture(true, [QUARANTINED_CHECKOUT])
    expect(output).toContain(' FAIL  Checkout test')
    expect(output).not.toContain(' PASS  Checkout test')
    // 0 of 2 passed beside 1 flaky: the quarantined failure is NOT promoted into the passed tally
    expect(output).toMatch(/Tests:  0 of 2 passed, 1 flaky/)
    // the failed-tests block is still rendered at all
    expect(output).toContain('Failed tests:')
  })

  it('the annotation and the segment are the ONLY byte differences', () => {
    const baseline = renderFixture(true).output
    const marked = renderFixture(true, [QUARANTINED_CHECKOUT]).output

    // (a) the same stream DID change
    expect(marked).not.toBe(baseline)
    // (b) the annotation appears exactly twice: the per-test line and the failed-tests entry
    expect(marked.split(ANNOTATION)).toHaveLength(3)
    // (c) stripping both additions reproduces the un-quarantined output BYTE for BYTE
    expect(marked.split(ANNOTATION).join('').split(SEGMENT).join('')).toBe(baseline)
  })

  it('renders byte-identically when the snapshot is empty or addresses another test', () => {
    const baseline = renderFixture(true).output
    expect(renderFixture(true, []).output).toBe(baseline)
    expect(renderFixture(true, [QUARANTINED_ELSEWHERE]).output).toBe(baseline)
    expect(baseline).not.toContain('QUARANTINED')
  })

  it('says nothing about a PASSING member carrying an entry', () => {
    const { output } = renderFixture(true, [
      { ...QUARANTINED_CHECKOUT, filePath: 'tests/login.yaml', testName: 'Login test' },
    ])
    expect(output).toBe(renderFixture(true).output)
  })
})

describe('the console reporter prints masked payloads', () => {
  it('the console reporter prints the masked payload as it is', () => {
    const fixture = buildReporterFixture()
    const capture = createCapture()
    const reporter = createConsoleReporter({ colors: COLOURS_OFF, write: capture.write })
    for (const envelope of fixture.envelopes) {
      const payload = envelope.payload as StepStartedPayload
      const masked = envelope.type === 'stepStarted' && payload.stepIndex === 0
        ? { ...envelope, payload: { ...payload, stepText: 'Log in with [secret:PW_KEY]' } }
        : envelope
      reporter.handler(masked)
    }
    expect(capture.output()).toContain('Log in with [secret:PW_KEY]')
  })

  it('the console reporter prints a numbered placeholder unchanged and restores nothing', () => {
    const { output, secrets } = renderFixture(true)
    const placeholder = secrets.mask(secrets.stepSecret)
    expect(placeholder).not.toBe(secrets.stepSecret)
    expect(output).toContain(`Timeout waiting for token ${placeholder}`)
    for (const secret of [secrets.stepSecret, secrets.hookSecret, secrets.summarySecret]) {
      expect(output).not.toContain(secret)
    }
  })
})

function abortSkippedStream(): RunEventEnvelope[] {
  let seq = 0
  const env = (type: RunEventType, payload: object): RunEventEnvelope =>
    ({ seq: seq++, ts: 1_000 + seq, runId: 'run-console', type, payload }) as RunEventEnvelope
  return [
    env('runStarted', {
      busSchemaVersion: CURRENT_BUS_SCHEMA_VERSION,
      scope: { tier: 'suite', key: 'shop' },
      executionContext: 'local-headless',
      buildOrdinal: 1,
      configDigests: { suiteConfigDigest: 'aaaa', testConfigDigest: 'bbbb' },
      memberTestCount: 2,
    }),
    env('testStarted', { testId: 't0', testIndex: 0, name: 'Login flow', filePath: 'tests/login.yaml' }),
    env('testFinished', { testId: 't0', testIndex: 0, outcome: 'cancelled', durationMs: 500 }),
    env('testFinished', {
      testId: 't1',
      testIndex: 1,
      outcome: 'skipped',
      name: 'Checkout flow',
      filePath: 'tests/checkout.yaml',
    }),
    env('runFinished', { aggregateVerdict: 'cancelled' }),
  ]
}

describe('console words for abort-skipped and cancelled members', () => {
  it('the console names an abort-skipped member by its test', () => {
    const capture = createCapture()
    const reporter = createConsoleReporter({ colors: COLOURS_OFF, write: capture.write })
    for (const envelope of abortSkippedStream()) reporter.handler(envelope)
    const output = capture.output()
    expect(output).toContain('○ Checkout flow (skipped)')
    expect(output).not.toContain('Test 2')
  })

  it('the console prints a cancelled member and step as cancelled with their own glyph and counts', () => {
    const capture = createCapture()
    const reporter = createConsoleReporter({ colors: COLOURS_OFF, write: capture.write })
    for (const envelope of cancelledStream()) reporter.handler(envelope)
    const output = capture.output()

    expect(output).toContain('⊘ Pay now 0ms\n')
    expect(output).toContain('⊘ Checkout flow (cancelled)\n')
    expect(output).toContain('Tests:  1 of 2 passed, 1 cancelled\n')
    expect(output).toContain('Steps:  1 passed, 1 cancelled, 2 total\n')
    expect(output).not.toContain('skipped')
    expect(output.split('⊘')).toHaveLength(3)
    expect(output).not.toContain('○')
  })
})

describe('the Cache line', () => {
  const render = (statusesByTest: readonly (readonly string[])[]): string => {
    const capture = createCapture()
    const reporter = createConsoleReporter({ colors: COLOURS_OFF, write: capture.write })
    for (const envelope of cacheStream(statusesByTest)) reporter.handler(envelope)
    return capture.output()
  }
  const cacheLine = (output: string): string =>
    output.split('\n').find((line) => line.startsWith('Cache:')) ?? ''

  it('a run where no test used the cache prints Cache: disabled', () => {
    const line = cacheLine(render([['disabled', 'disabled']]))
    expect(line).toBe('Cache:  disabled')
    expect(line).not.toContain('hits,')
  })

  it('a run where one test had the cache off names it', () => {
    expect(cacheLine(render([['hit'], ['disabled']]))).toBe(
      'Cache:  1 hits, 0 misses (disabled for 1 test)',
    )
  })

  it('two tests with the cache off are counted as tests', () => {
    expect(cacheLine(render([['miss'], ['disabled', 'disabled'], ['disabled']]))).toContain(
      '(disabled for 2 tests)',
    )
  })

  it('a run with the cache on prints hits and misses as before', () => {
    expect(cacheLine(render([['hit'], ['miss']]))).toBe('Cache:  1 hits, 1 misses')
  })
})

function cacheStream(statusesByTest: readonly (readonly string[])[]): RunEventEnvelope[] {
  let seq = 0
  const env = (type: RunEventType, payload: object): RunEventEnvelope =>
    ({ seq: seq++, ts: 1_000 + seq, runId: 'run-cache-line', type, payload }) as RunEventEnvelope
  return [
    env('runStarted', {
      busSchemaVersion: CURRENT_BUS_SCHEMA_VERSION,
      scope: { tier: 'suite', key: 'shop' },
      executionContext: 'local-headless',
      buildOrdinal: 1,
      configDigests: { suiteConfigDigest: 'aaaa', testConfigDigest: 'bbbb' },
      memberTestCount: statusesByTest.length,
    }),
    ...statusesByTest.flatMap((statuses, testIndex) => [
      env('testStarted', {
        testId: `t${testIndex}`,
        testIndex,
        name: `Test ${testIndex}`,
        filePath: `tests/t${testIndex}.yaml`,
      }),
      ...statuses.flatMap((cacheStatus, stepIndex) => [
        env('stepStarted', { testIndex, stepIndex, stepText: `Step ${stepIndex}` }),
        env('stepFinalized', {
          testIndex,
          stepIndex,
          cacheStatus,
          verifierVerdict: { pass: true, reasoning: 'passed' },
          selfHealOccurred: false,
          briefDigest: 'digest',
          status: 'passed',
          durationMs: 100,
        }),
      ]),
      env('testFinished', { testId: `t${testIndex}`, testIndex, outcome: 'passed', durationMs: 100 }),
    ]),
    env('runFinished', { aggregateVerdict: 'passed' }),
  ]
}

function cancelledStream(): RunEventEnvelope[] {
  let seq = 0
  const env = (type: RunEventType, payload: object): RunEventEnvelope =>
    ({ seq: seq++, ts: 1_000 + seq, runId: 'run-console', type, payload }) as RunEventEnvelope
  const step = (testIndex: number, status: string, durationMs: number): object => ({
    testIndex,
    stepIndex: 0,
    cacheStatus: 'miss',
    verifierVerdict: { pass: status === 'passed', reasoning: status },
    selfHealOccurred: false,
    briefDigest: 'digest',
    status,
    durationMs,
  })
  return [
    env('runStarted', {
      busSchemaVersion: CURRENT_BUS_SCHEMA_VERSION,
      scope: { tier: 'suite', key: 'shop' },
      executionContext: 'local-headless',
      buildOrdinal: 1,
      configDigests: { suiteConfigDigest: 'aaaa', testConfigDigest: 'bbbb' },
      memberTestCount: 2,
    }),
    env('testStarted', { testId: 't0', testIndex: 0, name: 'Login flow', filePath: 'tests/login.yaml' }),
    env('stepStarted', { testIndex: 0, stepIndex: 0, stepText: 'Open login' }),
    env('stepFinalized', step(0, 'passed', 400)),
    env('testFinished', { testId: 't0', testIndex: 0, outcome: 'passed', durationMs: 400 }),
    env('testStarted', {
      testId: 't1',
      testIndex: 1,
      name: 'Checkout flow',
      filePath: 'tests/checkout.yaml',
    }),
    env('stepStarted', { testIndex: 1, stepIndex: 0, stepText: 'Pay now' }),
    env('stepFinalized', step(1, 'cancelled', 0)),
    env('testFinished', { testId: 't1', testIndex: 1, outcome: 'cancelled', durationMs: 700 }),
    env('runFinished', { aggregateVerdict: 'cancelled' }),
  ]
}

const ACTIONS_ENV = { GITHUB_ACTIONS: 'true' }
const WRAPPED_BLOCK = /^::stop-commands::([0-9a-f]{32})\n[\s\S]*\n::\1::\n$/u

function failedStepStream(errors: readonly string[]): RunEventEnvelope[] {
  let seq = 0
  const env = (type: RunEventType, payload: object): RunEventEnvelope =>
    ({ seq: seq++, ts: 1_000 + seq, runId: 'run-actions-output', type, payload }) as RunEventEnvelope
  return errors.flatMap((error, stepIndex) => [
    env('stepStarted', { testIndex: 0, stepIndex, stepText: `Submit form ${stepIndex}` }),
    env('stepFinalized', {
      testIndex: 0,
      stepIndex,
      cacheStatus: 'miss',
      verifierVerdict: { pass: false, reasoning: 'failed' },
      selfHealOccurred: false,
      briefDigest: 'digest',
      status: 'failed',
      durationMs: 100,
      error,
    }),
  ])
}

function actionsStream(events: readonly (readonly [RunEventType, object])[]): RunEventEnvelope[] {
  return events.map(
    ([type, payload], seq) =>
      ({ seq, ts: 1_000 + seq, runId: 'run-actions-output', type, payload }) as RunEventEnvelope,
  )
}

function recordChunks(
  envelopes: readonly RunEventEnvelope[],
  options: ConsoleReporterOptions = {},
): string[] {
  const chunks: string[] = []
  const reporter = createConsoleReporter({
    ...options,
    colors: COLOURS_OFF,
    write: (chunk) => {
      chunks.push(chunk)
    },
    env: ACTIONS_ENV,
  })
  for (const envelope of envelopes) reporter.handler(envelope)
  return chunks
}

describe('the console reporter under GitHub Actions', () => {
  it('wraps a failing step and its error in one stop-commands pair', () => {
    const chunks = recordChunks(failedStepStream(['::set-output name=x::y\n##[error]x']))
    const blocks = chunks.filter((chunk) => chunk.includes('set-output'))
    expect(blocks).toHaveLength(1)
    const [block] = blocks
    expect(block).toMatch(WRAPPED_BLOCK)
    expect(block).toContain('✗ Submit form 0 100ms\n')
    expect(block).toContain('  Error: ::set-output name=x::y\n##[error]x\n')
  })

  it('gives each failing step its own token', () => {
    const chunks = recordChunks(failedStepStream(['::set-output name=a::b', '##[error]c']))
    const tokens = chunks
      .filter((chunk) => chunk.includes('Error:'))
      .map((chunk) => WRAPPED_BLOCK.exec(chunk)?.[1])
    expect(tokens).toHaveLength(2)
    expect(tokens[0]).toBeDefined()
    expect(tokens[1]).toBeDefined()
    expect(tokens[0]).not.toBe(tokens[1])
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  const runStarted = {
    busSchemaVersion: CURRENT_BUS_SCHEMA_VERSION,
    scope: { tier: 'suite', key: 'shop' },
    executionContext: 'local-headless',
    buildOrdinal: 1,
    configDigests: { suiteConfigDigest: 'aaaa', testConfigDigest: 'bbbb' },
    memberTestCount: 1,
  }

  it('wraps the run start line that names the model', () => {
    vi.stubEnv('AGENT_QA_LLM_MODEL', '::set-output name=x::y')
    const chunks = recordChunks(actionsStream([['runStarted', runStarted]]))
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatch(WRAPPED_BLOCK)
    expect(chunks[0]).toContain('Model: ::set-output name=x::y')
  })

  it('wraps a failing hook, its error and its variables in one stop-commands pair', () => {
    const chunks = recordChunks(
      actionsStream([
        [
          'hookFinished',
          {
            hookName: 'seed-db',
            phase: 'setup',
            hookExecutionId: 'h1',
            scope: 'test',
            status: 'failed',
            durationMs: 300,
            stdout: '',
            stderr: '',
            error: '::add-mask::x',
            variables: { REGION: '##[error]v' },
            kind: 'hook',
          },
        ],
      ]),
      { verbose: true },
    )
    expect(chunks).toHaveLength(1)
    const [block] = chunks
    expect(block).toMatch(WRAPPED_BLOCK)
    expect(block).toContain('  ✗ seed-db 300ms\n')
    expect(block).toContain('    Error: ::add-mask::x\n')
    expect(block).toContain('    ↳ REGION=##[error]v\n')
  })

  it('wraps the suite line, a named hook label and a test result line in separate pairs', () => {
    const crafted = '::set-output name=x::y'
    const chunks = recordChunks(
      actionsStream([
        [
          'testStarted',
          { testId: 't0', testIndex: 0, name: crafted, suiteId: 's1', suiteName: crafted },
        ],
        [
          'hookStarted',
          { hookName: crafted, phase: 'inline', hookExecutionId: 'h1', scope: 'test' },
        ],
        ['testFinished', { testId: 't0', testIndex: 0, outcome: 'passed', durationMs: 100 }],
      ]),
    )
    const suite = chunks.find((chunk) => chunk.includes('Suite:'))
    const hook = chunks.find((chunk) => chunk.includes('Running hook:'))
    const result = chunks.find((chunk) => chunk.includes('PASS'))
    for (const block of [suite, hook, result]) {
      expect(block).toMatch(WRAPPED_BLOCK)
      expect(block).toContain(crafted)
    }
  })

  it('wraps each failed test with its summary and leaves the labels and totals bare', () => {
    const chunks = recordChunks(
      actionsStream([
        ['runStarted', runStarted],
        ['testStarted', { testId: 't0', testIndex: 0, name: '##[error]x' }],
        [
          'testFinished',
          {
            testId: 't0',
            testIndex: 0,
            outcome: 'failed',
            durationMs: 100,
            failureSummary: 'first ::warning::a\nsecond ##[error]b',
          },
        ],
        ['runFinished', { aggregateVerdict: 'failed' }],
      ]),
    )
    const failure = chunks.find((chunk) => chunk.includes('first ::warning::a'))
    expect(failure).toMatch(WRAPPED_BLOCK)
    expect(failure).toContain('  ✗ ##[error]x\n    first ::warning::a\n    second ##[error]b\n')
    expect(chunks).toContain('Failed tests:\n')
    const totals = chunks.filter((chunk) => /^(Tests|Steps|Cache|Time):/u.test(chunk))
    expect(totals).toHaveLength(4)
  })
})

function withLiveLine(
  envelopes: readonly RunEventEnvelope[],
  liveLine?: LiveLine,
): { events: string[]; output: string } {
  const events: string[] = []
  const recorded: LiveLine = liveLine ?? {
    start: (text) => {
      events.push(`start ${text}`)
    },
    stop: () => {
      events.push('stop')
    },
  }
  const reporter = createConsoleReporter({
    colors: COLOURS_OFF,
    verbose: true,
    env: {},
    liveLine: recorded,
    write: (chunk) => {
      events.push(chunk)
    },
  })
  for (const envelope of envelopes) reporter.handler(envelope)
  const output = events.filter((event) => event !== 'stop' && !event.startsWith('start ')).join('')
  return { events, output }
}

function withoutLiveLine(envelopes: readonly RunEventEnvelope[]): string {
  const capture = createCapture()
  const reporter = createConsoleReporter({
    colors: COLOURS_OFF,
    verbose: true,
    env: {},
    write: capture.write,
  })
  for (const envelope of envelopes) reporter.handler(envelope)
  return capture.output()
}

const passedStep = {
  testIndex: 0,
  stepIndex: 0,
  cacheStatus: 'miss',
  verifierVerdict: { pass: true, reasoning: 'ok' },
  selfHealOccurred: false,
  briefDigest: 'digest',
  status: 'passed',
  durationMs: 1_200,
}

describe('the console reporter drives the live line it is handed', () => {
  it('starts the live line for a step and stops it before the step result line', () => {
    const { events } = withLiveLine(
      actionsStream([
        ['stepStarted', { testIndex: 0, stepIndex: 0, stepText: 'Open login page' }],
        ['stepFinalized', passedStep],
      ]),
    )
    expect(events).toEqual(['start Open login page', 'stop', '✓ Open login page 1s\n'])
  })

  it('starts the live line with the file path of a test, or its name when it has none', () => {
    const { events } = withLiveLine(
      actionsStream([
        [
          'testStarted',
          { testId: 't0', testIndex: 0, name: 'Login test', filePath: 'tests/login.yaml' },
        ],
        ['testStarted', { testId: 't1', testIndex: 1, name: 'Checkout test' }],
      ]),
    )
    expect(events).toEqual(['start tests/login.yaml', 'start Checkout test'])
  })

  it('stops the live line before a test result, a hook line and the run summary', () => {
    const { events } = withLiveLine(
      actionsStream([
        ['testStarted', { testId: 't0', testIndex: 0, name: 'Login test' }],
        [
          'hookStarted',
          { hookName: 'seed-db', phase: 'setup', hookExecutionId: 'h1', scope: 'test' },
        ],
        [
          'hookFinished',
          {
            hookName: 'seed-db',
            phase: 'setup',
            hookExecutionId: 'h1',
            scope: 'test',
            status: 'passed',
            durationMs: 300,
            stdout: '',
            stderr: '',
            kind: 'hook',
          },
        ],
        ['testFinished', { testId: 't0', testIndex: 0, outcome: 'passed', durationMs: 2_000 }],
        ['runFinished', { aggregateVerdict: 'passed' }],
      ]),
    )
    expect(events.slice(0, 3)).toEqual(['start Login test', 'stop', '▶ Running setup hooks\n'])
    expect(events.slice(3, 5)).toEqual(['stop', '  ✓ seed-db 300ms\n'])
    expect(events.slice(5, 8)).toEqual(['stop', ' PASS  Login test 2s\n', '\n'])
    expect(events[8]).toBe('stop')
    expect(events.slice(9).join('')).toContain('Tests:  1 of 1 passed')
  })

  it('writes nothing while the live line is drawn, across a whole run', () => {
    const { events } = withLiveLine(buildReporterFixture().envelopes)
    let drawn = false
    let starts = 0
    for (const event of events) {
      if (event.startsWith('start ')) {
        drawn = true
        starts++
      } else if (event === 'stop') drawn = false
      else expect(drawn, `written while drawn: ${JSON.stringify(event)}`).toBe(false)
    }
    expect(starts).toBeGreaterThan(0)
    expect(drawn).toBe(false)
  })

  it('hands a step text of three lines to the live line as it is and prints it whole', () => {
    const stepText = 'Open the cart\n  then add the mug\n  then check the total'
    const { events } = withLiveLine(
      actionsStream([
        ['stepStarted', { testIndex: 0, stepIndex: 0, stepText }],
        ['stepFinalized', passedStep],
      ]),
    )
    expect(events).toEqual([`start ${stepText}`, 'stop', `✓ ${stepText} 1s\n`])
  })

  it('prints the same bytes with a live line as without one', () => {
    const envelopes = buildReporterFixture().envelopes
    expect(withLiveLine(envelopes).output).toBe(withoutLiveLine(envelopes))
  })

  it('still prints every result line when the live line throws', () => {
    const envelopes = buildReporterFixture().envelopes
    const throwing: LiveLine = {
      start: () => {
        throw new Error('start failed')
      },
      stop: () => {
        throw new Error('stop failed')
      },
    }
    expect(withLiveLine(envelopes, throwing).output).toBe(withoutLiveLine(envelopes))
  })
})

describe('the console when a suite starts again', () => {
  const render = (
    options: SuiteAttemptsOptions,
    quarantined?: readonly QuarantineAppliedEntry[],
  ): string => {
    const capture = createCapture()
    const reporter = createConsoleReporter({
      colors: COLOURS_OFF,
      env: {},
      write: capture.write,
      ...(quarantined === undefined ? {} : { quarantined }),
    })
    for (const envelope of buildSuiteAttemptsStream(options)) reporter.handler(envelope)
    return capture.output()
  }
  const retryLines = (output: string): string[] =>
    output.split('\n').filter((line) => line.startsWith('↻'))

  it('totals the last attempt and counts the test that failed in the first apart as flaky when the suite passes on its second attempt', () => {
    const output = render({
      attempts: [
        ['passed', 'passed', 'failed'],
        ['passed', 'passed', 'passed'],
      ],
    })
    expect(output).toContain('Tests:  2 of 3 passed, 1 flaky\n')
    expect(output).toContain('Steps:  6 passed, 6 total\n')
    expect(output).toContain('Cache:  3 hits, 3 misses\n')
    expect(output).toContain('Time:   6s\n')
    expect(output).not.toContain('Failed tests:')
  })

  it('prints one line naming the test that failed, its first reason line and the attempt', () => {
    const output = render({
      attempts: [
        ['passed', 'passed', 'failed'],
        ['passed', 'passed', 'passed'],
      ],
    })
    expect(retryLines(output)).toEqual([
      '↻ "Checkout" failed: Expected the order total. Running the suite again, attempt 2 of 2.',
    ])
    expect(output).not.toContain('?')
  })

  it('prints the line on the retry event of the failed test, whichever member it is', () => {
    const output = render({
      attempts: [
        ['failed', 'passed', 'passed'],
        ['passed', 'failed', 'passed'],
        ['passed', 'passed', 'passed'],
      ],
    })
    expect(retryLines(output)).toEqual([
      '↻ "Login" failed: Expected the order total. Running the suite again, attempt 2 of 3.',
      '↻ "Cart" failed: Expected the order total. Running the suite again, attempt 3 of 3.',
    ])
  })

  it('lists a test that fails again on the last attempt once', () => {
    const output = render({
      attempts: [
        ['passed', 'passed', 'failed'],
        ['passed', 'passed', 'failed'],
      ],
    })
    expect(output.split('Failed tests:')).toHaveLength(2)
    expect(output.split('  ✗ Checkout\n')).toHaveLength(2)
    expect(output).toContain('Tests:  2 of 3 passed\n')
    expect(output).toContain('Steps:  5 passed, 1 failed, 6 total\n')
  })

  it('counts a quarantined failure that ran in both attempts once', () => {
    const output = render(
      {
        attempts: [
          ['failed', 'passed', 'failed'],
          ['failed', 'passed', 'passed'],
        ],
        failedTestIndex: 2,
      },
      [{ ...QUARANTINED_CHECKOUT, filePath: 'tests/login.yaml', testName: 'Login' }],
    )
    expect(output).toContain('Tests:  1 of 3 passed, 1 flaky · 1 quarantined failure\n')
    expect(output.split(`  ✗ Login ${QUARANTINE_TEST_ANNOTATION}\n`)).toHaveLength(2)
  })

  const quarantinedLoginFailsBesideCart: SuiteAttemptsOptions = {
    attempts: [
      ['failed', 'failed', 'skipped'],
      ['passed', 'passed', 'passed'],
    ],
    failedTestIndex: 1,
    failureSummary: (member) => `${member} could not finish`,
  }
  const quarantinedLogin = [
    { ...QUARANTINED_CHECKOUT, filePath: 'tests/login.yaml', testName: 'Login' },
  ]

  it('counts a quarantined member that failed and then passed as flaky, beside the member the retry names', () => {
    const output = render(quarantinedLoginFailsBesideCart, quarantinedLogin)
    expect(output).toContain(
      'Flaky tests:\n'
      + '  ✓ Login failed in attempt 1 at step 2 (Login step 2): Login could not finish\n'
      + '  ✓ Cart failed in attempt 1 at step 2 (Cart step 2): Cart could not finish\n'
      + 'Tests:  1 of 3 passed, 2 flaky\n',
    )
    expect(output).not.toContain('Checkout failed in attempt')
    expect(retryLines(output)).toEqual([
      '↻ "Cart" failed: Cart could not finish. Running the suite again, attempt 2 of 2.',
    ])
  })

  it('prints no other member\'s sentence on the flaky line of a member that failed with no sentence of its own', () => {
    const output = render(
      {
        members: ['Login', 'Cart'],
        attempts: [
          ['threw', 'failed'],
          ['passed', 'passed'],
        ],
        failedTestIndex: 1,
        failureSummary: (member) => `${member} could not finish`,
      },
      quarantinedLogin,
    )
    expect(output).toContain(
      'Flaky tests:\n'
      + '  ✓ Login failed in attempt 1\n'
      + '  ✓ Cart failed in attempt 1 at step 2 (Cart step 2): Cart could not finish\n'
      + 'Tests:  0 of 2 passed, 2 flaky\n',
    )
  })

  it('counts only the member a retry names when its events say nothing of the ended attempt', () => {
    const capture = createCapture()
    const reporter = createConsoleReporter({
      colors: COLOURS_OFF,
      env: {},
      write: capture.write,
      quarantined: quarantinedLogin,
    })
    for (const envelope of buildSuiteAttemptsStream(quarantinedLoginFailsBesideCart)) {
      if (envelope.type !== 'testRetryScheduled') {
        reporter.handler(envelope)
        continue
      }
      const { previous: _previous, ...payload } = envelope.payload as TestRetryScheduledPayload
      reporter.handler({ ...envelope, payload } as RunEventEnvelope)
    }
    const output = capture.output()
    expect(output).toContain('Tests:  2 of 3 passed, 1 flaky\n')
    expect(output).not.toContain('Login failed in attempt')
    expect(output).toContain('  ✓ Cart failed in attempt 1 at step 2 (Cart step 2): Cart could not finish\n')
  })

  it('prints no suite line when a single test retries', () => {
    const { output } = renderFixture(true)
    expect(output).not.toContain('↻')
    expect(output).not.toContain('Running the suite again')
  })
})

describe('the console counts flaky tests apart from passes', () => {
  const render = (envelopes: readonly RunEventEnvelope[]): string => {
    const capture = createCapture()
    const reporter = createConsoleReporter({ colors: COLOURS_OFF, env: {}, write: capture.write })
    for (const envelope of envelopes) reporter.handler(envelope)
    return capture.output()
  }
  const block = (output: string): string[] => {
    const lines = output.split('\n')
    const start = lines.indexOf('Flaky tests:')
    if (start < 0) return []
    const end = lines.findIndex((line, index) => index > start && line.startsWith('Tests:'))
    return lines.slice(start, end)
  }

  it('prints 3 of 4 passed, 1 flaky and a line with the attempt, the step and the sentence', () => {
    const output = render(
      buildSuiteAttemptsStream({
        members: ['Login', 'Cart', 'Search', 'Checkout'],
        attempts: [
          ['passed', 'passed', 'passed', 'failed'],
          ['passed', 'passed', 'passed', 'passed'],
        ],
      }),
    )
    expect(output).toContain('Tests:  3 of 4 passed, 1 flaky\n')
    expect(block(output)).toEqual([
      'Flaky tests:',
      '  ✓ Checkout failed in attempt 1 at step 2 (Checkout step 2): Expected the order total',
    ])
    expect(output).not.toContain('Failed tests:')
  })

  it('prints a line for each failed attempt of a test that failed twice before passing', () => {
    const output = render(buildSingleTestAttemptsStream({ attempts: ['failed', 'failed', 'passed'] }))
    expect(block(output)).toEqual([
      'Flaky tests:',
      '  ✓ Pay failed in attempt 1 at step 2 (Click Pay): The order total was missing in attempt 1',
      '    failed in attempt 2 at step 2 (Click Pay): The order total was missing in attempt 2',
    ])
    expect(output).toContain('Tests:  0 of 1 passed, 1 flaky\n')
  })

  it('prints no flaky count and no flaky block when no test is flaky', () => {
    const output = render(
      buildSuiteAttemptsStream({ attempts: [['passed', 'passed', 'passed']] }),
    )
    expect(output).toContain('Tests:  3 of 3 passed\n')
    expect(output).not.toContain('flaky')
    expect(output).not.toContain('Flaky tests:')
  })

  it('lists a test that failed every attempt under failed tests and not as flaky', () => {
    const output = render(buildSingleTestAttemptsStream({ attempts: ['failed', 'failed'] }))
    expect(output).toContain('Failed tests:\n  ✗ Pay\n    The order total was missing in attempt 2\n')
    expect(output).toContain('Tests:  0 of 1 passed\n')
    expect(output).not.toContain('flaky')
  })

  it('prints no failed test for a run whose only failures were retried away', () => {
    const output = render(
      buildSuiteAttemptsStream({
        attempts: [
          ['failed', 'passed', 'passed'],
          ['passed', 'failed', 'passed'],
          ['passed', 'passed', 'passed'],
        ],
      }),
    )
    expect(output).not.toContain('Failed tests:')
    expect(output).toContain('Tests:  1 of 3 passed, 2 flaky\n')
  })

  it('keeps the line printed when a suite starts again', () => {
    const output = render(
      buildSuiteAttemptsStream({
        attempts: [
          ['passed', 'passed', 'failed'],
          ['passed', 'passed', 'passed'],
        ],
      }),
    )
    expect(output.split('\n').filter((line) => line.startsWith('↻'))).toEqual([
      '↻ "Checkout" failed: Expected the order total. Running the suite again, attempt 2 of 2.',
    ])
  })

  it('colours the flaky heading and the flaky line icon yellow', () => {
    const capture = createCapture()
    const reporter = createConsoleReporter({ colors: COLOURS_ON, env: {}, write: capture.write })
    for (const envelope of buildSingleTestAttemptsStream({ attempts: ['failed', 'passed'] })) {
      reporter.handler(envelope)
    }
    expect(capture.output()).toContain(`${COLOURS_ON.yellow('Flaky tests:')}\n`)
    expect(capture.output()).toContain(`  ${COLOURS_ON.yellow('✓')} Pay failed in attempt 1`)
  })
})

describe('the console labels a test that ended on the infrastructure', () => {
  it.each([
    ['remote-refused', 'the remote refused'],
    ['session-unavailable', 'no browser or device session'],
    ['session-disconnected', 'the session dropped'],
  ] as const)('labels the cause %s as %s on its line and under Failed tests', (cause, words) => {
    const capture = createCapture()
    const reporter = createConsoleReporter({ colors: COLOURS_OFF, env: {}, write: capture.write })
    const stream = buildSuiteAttemptsStream({
      attempts: [['passed', 'passed', 'failed']],
      infrastructure: { cause, message: 'No browser could be had for this attempt.' },
    })
    for (const envelope of stream) reporter.handler(envelope)
    const output = capture.output()
    expect(output).toContain(` FAIL  Checkout (infrastructure: ${words}) 3s\n`)
    expect(output).toContain(`  ✗ Checkout (infrastructure: ${words})\n`)
    expect(output).not.toContain('Login (infrastructure')
  })
})

describe('renderQuarantineSummarySegment (the pure composer)', () => {
  it('is SILENT at zero — a summary line with no quarantined failure stays byte-frozen', () => {
    expect(renderQuarantineSummarySegment(0)).toBe('')
    expect(renderQuarantineSummarySegment(-1)).toBe('')
  })

  it('pins the rendered bytes and the plural', () => {
    expect(renderQuarantineSummarySegment(1)).toBe(' · 1 quarantined failure')
    expect(renderQuarantineSummarySegment(2)).toBe(' · 2 quarantined failures')
  })
})
