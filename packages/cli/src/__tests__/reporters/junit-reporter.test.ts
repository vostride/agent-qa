import { describe, expect, it } from 'vitest'

import type { QuarantineAppliedEntry, RunEventEnvelope, RunEventType } from '@vostride/agent-qa-schema'

import {
  JUNIT_QUARANTINE_MARKER_BLOCK,
  createJunitReporter,
} from '../../reporters/junit-reporter.js'
import {
  QUARANTINED_CHECKOUT,
  QUARANTINED_ELSEWHERE,
  buildReporterFixture,
  buildSingleTestAttemptsStream,
  buildSuiteAttemptsStream,
} from './fixtures.js'

async function runJunit(
  quarantined?: readonly QuarantineAppliedEntry[],
): Promise<{ path: string; xml: string; fixture: ReturnType<typeof buildReporterFixture> }> {
  const fixture = buildReporterFixture()
  let path = ''
  let xml = ''
  const reporter = createJunitReporter({
    outputPath: 'out/junit.xml',
    write: async (p: string, content: string) => {
      path = p
      xml = content
    },
    ...(quarantined === undefined ? {} : { quarantined }),
  })
  for (const envelope of fixture.envelopes) reporter.handler(envelope)
  await reporter.flush()
  return { path, xml, fixture }
}

describe('createJunitReporter', () => {
  it('writes file from testStarted.filePath and per-step status', async () => {
    const { xml } = await runJunit()
    // the file= attribute carries testStarted.filePath verbatim
    expect(xml).toContain('file="tests/login.yaml"')
    expect(xml).toContain('file="tests/checkout.yaml"')
    // every testcase carries a classname (suite name in dual-mode)
    expect(xml).toMatch(/classname="[^"]+"/)
    // per-step status appears in the system-out step summary
    expect(xml).toMatch(/\[PASSED\]/)
    expect(xml).toMatch(/\[FAILED\]/)
  })

  it('stays MASKED — placeholders preserved, originals never written', async () => {
    const { xml, fixture } = await runJunit()
    // The declared `[secret:<name>]` marker survives XML-escaping.
    expect(xml).toMatch(/\[secret:\w+\]/)
    expect(xml).not.toContain(fixture.stepSecret)
    expect(xml).not.toContain(fixture.hookSecret)
    expect(xml).not.toContain(fixture.summarySecret)
  })

  it('emits a failure element for the failed member test', async () => {
    const { xml } = await runJunit()
    expect(xml).toContain('<failure')
    expect(xml).toContain('Checkout test')
  })

  it('dual-mode: a suite-grouped stream produces one suite-level document', async () => {
    const { xml } = await runJunit()
    // one suite-level <testsuite name="Auth"> holding both member testcases
    expect(xml).toContain('name="Auth"')
    const suiteOpens = xml.match(/<testsuite\s/g) ?? []
    expect(suiteOpens.length).toBe(1)
  })

  it('flush() resolves only after the XML is fully written to the injected target', async () => {
    const fixture = buildReporterFixture()
    let written = false
    let capturedXml = ''
    const reporter = createJunitReporter({
      outputPath: 'out/junit.xml',
      write: async (_p: string, content: string) => {
        await Promise.resolve()
        capturedXml = content
        written = true
      },
    })
    for (const envelope of fixture.envelopes) reporter.handler(envelope)
    expect(written).toBe(false)
    await reporter.flush()
    expect(written).toBe(true)
    expect(capturedXml).toContain('<testsuites')
  })
})

function abortSkippedStream(): RunEventEnvelope[] {
  let seq = 0
  const env = (type: RunEventType, payload: object): RunEventEnvelope =>
    ({ seq: seq++, ts: 1_000 + seq, runId: 'run-junit', type, payload }) as RunEventEnvelope
  return [
    env('testStarted', { testId: 't0', testIndex: 0, name: 'Login flow', filePath: 'tests/login.yaml' }),
    env('testFinished', { testId: 't0', testIndex: 0, outcome: 'cancelled', durationMs: 500 }),
    env('testFinished', {
      testId: 't1',
      testIndex: 1,
      outcome: 'skipped',
      name: 'Checkout flow',
      filePath: 'tests/checkout.yaml',
    }),
  ]
}

async function junitOf(envelopes: readonly RunEventEnvelope[]): Promise<string> {
  let xml = ''
  const reporter = createJunitReporter({
    outputPath: 'out/junit.xml',
    write: async (_p: string, content: string) => {
      xml = content
    },
  })
  for (const envelope of envelopes) reporter.handler(envelope)
  await reporter.flush()
  return xml
}

describe('JUnit words for abort-skipped and cancelled members', () => {
  it('JUnit names an abort-skipped member by its test', async () => {
    const xml = await junitOf(abortSkippedStream())
    expect(xml).toContain(
      '    <testcase name="Checkout flow" classname="tests/checkout.yaml" time="0.000" file="tests/checkout.yaml">\n'
      + '      <skipped message="skipped"/>\n',
    )
    expect(xml).not.toContain('Test 2')
  })

  it('JUnit writes a cancelled member as skipped with the message cancelled', async () => {
    const xml = await junitOf(abortSkippedStream())
    expect(xml).toContain(
      '    <testcase name="Login flow" classname="tests/login.yaml" time="0.500" file="tests/login.yaml">\n'
      + '      <skipped message="cancelled"/>\n',
    )
    expect(xml).toContain('<testsuites name="agent-qa" tests="2" failures="0" skipped="2"')
  })
})

// A quarantined failure stays a red row: an additive marker, never `<skipped>` or fewer failures.

describe('createJunitReporter — the quarantine marker', () => {
  it('keeps the REAL <failure> and adds the marker — never a <skipped>, never an outcome rewrite', async () => {
    const { xml } = await runJunit([QUARANTINED_CHECKOUT])
    // the failure element the CI UI counts is still there, unchanged in kind
    expect(xml).toContain('<failure message=')
    expect(xml).toContain('type="TestFailure"')
    // and the quarantined member was NOT routed into the skipped branch
    expect(xml).not.toContain('<skipped')
    // the marker itself
    expect(xml).toContain('<property name="quarantined" value="true"/>')
  })

  it('pins the quarantined testcase bytes EXACTLY — marker first, then the real failure', async () => {
    const { xml } = await runJunit([QUARANTINED_CHECKOUT])
    expect(xml).toContain(
      '    <testcase name="Checkout test" classname="Auth" time="1.500" file="tests/checkout.yaml">\n'
      + '      <properties>\n'
      + '        <property name="quarantined" value="true"/>\n'
      + '      </properties>\n'
      + '      <failure message=',
    )
  })

  it('the marker block is the ONLY byte difference, and it appears exactly once', async () => {
    const withoutSnapshot = (await runJunit()).xml
    const withSnapshot = (await runJunit([QUARANTINED_CHECKOUT])).xml

    // (a) the same stream DID change — the zero-quarantine pin below is about a reachable branch
    expect(withSnapshot).not.toBe(withoutSnapshot)
    // (b) exactly one testcase carries it (the failing member, not the passing one)
    expect(withSnapshot.split(JUNIT_QUARANTINE_MARKER_BLOCK)).toHaveLength(2)
    // (c) removing it reproduces the un-quarantined document BYTE for BYTE
    expect(withSnapshot.split(JUNIT_QUARANTINE_MARKER_BLOCK).join('')).toBe(withoutSnapshot)
  })

  it('emits zero new bytes when the snapshot is empty or addresses another test', async () => {
    const baseline = (await runJunit()).xml
    expect((await runJunit([])).xml).toBe(baseline)
    expect((await runJunit([QUARANTINED_ELSEWHERE])).xml).toBe(baseline)
    expect(baseline).not.toContain('quarantin')
  })

  it('leaves failures= truthful — a quarantined failure is still counted as red', async () => {
    const { xml } = await runJunit([QUARANTINED_CHECKOUT])
    // the fixture has exactly one failing member; the marker must not decrement anything
    expect(xml).toContain('<testsuites name="agent-qa" tests="2" failures="1" skipped="0"')
    expect(xml).toContain('failures="1"')
  })

  it('marks only the FAILED member — a passing test carrying an entry gains nothing', async () => {
    const { xml } = await runJunit([
      { ...QUARANTINED_CHECKOUT, filePath: 'tests/login.yaml', testName: 'Login test' },
    ])
    // Login test passed; its disposition is irrelevant and must never be rendered
    expect(xml).not.toContain('quarantin')
  })
})

describe('JUnit when a suite starts again', () => {
  const testcases = (xml: string): string[] =>
    xml.split('    <testcase ').slice(1).map((chunk) => chunk.split('    </testcase>')[0] ?? '')

  it('writes each test once, with its last attempt and a flakyFailure for the attempt that failed, when the suite passes on its second attempt', async () => {
    const xml = await junitOf(
      buildSuiteAttemptsStream({
        attempts: [
          ['passed', 'passed', 'failed'],
          ['passed', 'passed', 'passed'],
        ],
      }),
    )
    const cases = testcases(xml)
    expect(cases.map((each) => /name="([^"]+)"/u.exec(each)?.[1])).toEqual([
      'Login',
      'Cart',
      'Checkout',
    ])
    expect(xml).toContain('<testsuites name="agent-qa" tests="3" failures="0" skipped="0" time="6.300">')
    expect(xml).not.toContain('<failure')
    expect(cases[2]).toContain('time="3.100"')
    expect(cases[2]).toContain('1. [PASSED] Checkout step 1 (0.100s)\n2. [PASSED] Checkout step 2 (0.100s)')
    expect(cases[2]).toContain(
      '      <flakyFailure message="Expected the order total\nsee the screenshot" type="TestFailure">\n'
      + '        <stackTrace>Attempt: 1\nTest: Checkout\nFile: tests/checkout.yaml\n'
      + 'Failure summary: Expected the order total\nsee the screenshot\n\n'
      + 'Failed step 2: Checkout step 2\nDuration: 0.100s\nError: Element not found\n</stackTrace>\n'
      + '      </flakyFailure>\n',
    )
    expect(cases[0]).not.toContain('flakyFailure')
    expect(cases[1]).not.toContain('flakyFailure')
  })

  it('writes the test that failed again once, with its last failure and a rerunFailure for the attempt before', async () => {
    const xml = await junitOf(
      buildSuiteAttemptsStream({
        attempts: [
          ['passed', 'passed', 'failed'],
          ['passed', 'passed', 'failed'],
        ],
      }),
    )
    const cases = testcases(xml)
    expect(cases).toHaveLength(3)
    expect(xml.split('<failure ')).toHaveLength(2)
    expect(xml).toContain('tests="3" failures="1" skipped="0"')
    expect(xml).toContain('type="TestFailure"')
    expect(cases[2]?.split('<rerunFailure ')).toHaveLength(2)
    expect(cases[2]).toContain('<stackTrace>Attempt: 1\nTest: Checkout')
    expect(xml).not.toContain('flakyFailure')
  })
})

describe('JUnit for a test that failed in an earlier attempt', () => {
  const testcases = (xml: string): string[] =>
    xml.split('    <testcase ').slice(1).map((chunk) => chunk.split('    </testcase>')[0] ?? '')
  const tags = (testcase: string): string[] =>
    [...testcase.matchAll(/^ {6}<([A-Za-z-]+)/gmu)].map((match) => match[1] ?? '')

  it('gives only the member of a suite that failed in an earlier attempt a flakyFailure', async () => {
    const xml = await junitOf(
      buildSuiteAttemptsStream({
        attempts: [
          ['passed', 'passed', 'failed'],
          ['passed', 'passed', 'passed'],
        ],
      }),
    )
    expect(testcases(xml).map((each) => each.split('<flakyFailure ').length - 1)).toEqual([0, 0, 1])
  })

  it('gives each member that failed in the ended attempt its own flakyFailure, the quarantined one included', async () => {
    const xml = await junitOf(
      buildSuiteAttemptsStream({
        attempts: [
          ['failed', 'failed', 'skipped'],
          ['passed', 'passed', 'passed'],
        ],
        failedTestIndex: 1,
        failureSummary: (member) => `${member} could not finish`,
      }),
    )
    const [login, cart, checkout] = testcases(xml)
    expect(login).toContain('<flakyFailure message="Login could not finish" type="TestFailure">')
    expect(login).toContain('<stackTrace>Attempt: 1\nTest: Login\nFile: tests/login.yaml\n')
    expect(login?.split('<flakyFailure ')).toHaveLength(2)
    expect(cart).toContain('<flakyFailure message="Cart could not finish" type="TestFailure">')
    expect(cart).toContain('<stackTrace>Attempt: 1\nTest: Cart\nFile: tests/cart.yaml\n')
    expect(cart?.split('<flakyFailure ')).toHaveLength(2)
    expect(checkout).not.toContain('flakyFailure')
    expect(xml).toContain('<testsuites name="agent-qa" tests="3" failures="0" skipped="0"')
  })

  it('gives a test run on its own one flakyFailure per failed attempt, in attempt order', async () => {
    const xml = await junitOf(buildSingleTestAttemptsStream({ attempts: ['failed', 'failed', 'passed'] }))
    const flaky = [...xml.matchAll(/<flakyFailure message="([^"]*)" type="TestFailure">/gu)]
    expect(flaky.map((match) => match[1])).toEqual([
      'The order total was missing in attempt 1',
      'The order total was missing in attempt 2',
    ])
    expect(xml).toContain(
      '<stackTrace>Attempt: 2\nTest: Pay\nFile: tests/pay.yaml\n'
      + 'Failure summary: The order total was missing in attempt 2\n\n'
      + 'Failed step 2: Click Pay\nDuration: 0.100s\nError: The Pay button stayed disabled in attempt 2\n'
      + '</stackTrace>',
    )
    expect(xml).toContain('tests="1" failures="0" skipped="0"')
    expect(xml).not.toContain('<failure')
  })

  it('keeps the last attempt in failure and puts each earlier one in a rerunFailure, counted once', async () => {
    const xml = await junitOf(buildSingleTestAttemptsStream({ attempts: ['failed', 'failed', 'failed'] }))
    expect(xml).toContain('<failure message="The order total was missing in attempt 3" type="TestFailure">')
    const reruns = [...xml.matchAll(/<rerunFailure message="([^"]*)" type="TestFailure">\n {8}<stackTrace>/gu)]
    expect(reruns.map((match) => match[1])).toEqual([
      'The order total was missing in attempt 1',
      'The order total was missing in attempt 2',
    ])
    expect(xml).toContain('<testsuites name="agent-qa" tests="1" failures="1" skipped="0"')
  })

  it('writes the elements inside a testcase in the order failure, rerunFailure, flakyFailure, skipped, system-out', async () => {
    const failedAgain = testcases(
      await junitOf(buildSingleTestAttemptsStream({ attempts: ['failed', 'failed'] })),
    )[0]
    const passedLater = testcases(
      await junitOf(buildSingleTestAttemptsStream({ attempts: ['failed', 'passed'] })),
    )[0]
    const skippedLater = testcases(
      await junitOf(
        buildSuiteAttemptsStream({
          attempts: [
            ['passed', 'failed', 'passed'],
            ['failed', 'skipped', 'skipped'],
          ],
        }),
      ),
    )[1]
    const order = ['failure', 'rerunFailure', 'flakyFailure', 'skipped', 'system-out']
    const seen = [failedAgain, passedLater, skippedLater].map((each) => tags(each ?? ''))
    expect(seen).toEqual([
      ['failure', 'rerunFailure', 'system-out'],
      ['flakyFailure', 'system-out'],
      ['rerunFailure', 'skipped', 'system-out'],
    ])
    for (const each of seen) {
      expect([...each].sort((a, b) => order.indexOf(a) - order.indexOf(b))).toEqual(each)
    }
  })

  it('writes the rerunFailure of a member that failed in the first attempt before the skipped of the last', async () => {
    const xml = await junitOf(
      buildSuiteAttemptsStream({
        attempts: [
          ['passed', 'failed', 'passed'],
          ['failed', 'skipped', 'skipped'],
        ],
      }),
    )
    const cart = testcases(xml)[1] ?? ''
    expect(tags(cart)).toEqual(['rerunFailure', 'skipped', 'system-out'])
    expect(cart).toContain('<stackTrace>Attempt: 1\nTest: Cart')
    expect(xml).toContain('tests="3" failures="1" skipped="2"')
  })

  it('writes an earlier attempt that timed out with the same elements', async () => {
    const xml = await junitOf(buildSingleTestAttemptsStream({ attempts: ['timeout', 'passed'] }))
    expect(xml).toContain('<flakyFailure message="The order total was missing in attempt 1" type="TestFailure">')
    const suite = await junitOf(
      buildSuiteAttemptsStream({
        attempts: [
          ['passed', 'timeout', 'passed'],
          ['passed', 'passed', 'passed'],
        ],
      }),
    )
    expect(testcases(suite)[1]).toContain('<flakyFailure message="Expected the order total')
  })

  it('types an earlier attempt the infrastructure ended InfrastructureFailure, with its sentence', async () => {
    const message = 'The remote browser dropped the session.'
    const xml = await junitOf(
      buildSingleTestAttemptsStream({
        attempts: ['failed', 'passed'],
        earlierInfrastructure: { cause: 'session-disconnected', message },
      }),
    )
    expect(xml).toContain(`<flakyFailure message="${message}" type="InfrastructureFailure">`)
    const suite = await junitOf(
      buildSuiteAttemptsStream({
        attempts: [
          ['passed', 'passed', 'failed'],
          ['passed', 'passed', 'passed'],
        ],
        earlierInfrastructure: { cause: 'session-unavailable', message },
      }),
    )
    expect(suite).toContain(`<flakyFailure message="${message}" type="InfrastructureFailure">`)
    expect(suite).not.toContain('type="TestFailure"')
  })

  it('escapes every value inside the new elements', async () => {
    const sentence = `Total <b>"0" & 'none'</b>`
    const escaped = 'Total &lt;b&gt;&quot;0&quot; &amp; &apos;none&apos;&lt;/b&gt;'
    const xml = await junitOf(
      buildSingleTestAttemptsStream({ attempts: ['failed', 'passed'], failureSummary: () => sentence }),
    )
    expect(xml).toContain(`<flakyFailure message="${escaped}" type="TestFailure">`)
    expect(xml).toContain(`Failure summary: ${escaped}\n`)
    expect(xml).not.toContain(sentence)
  })

  it('leaves out the characters XML forbids and keeps the words, tab, newline and carriage return', async () => {
    const sentence =
      '\u001b[31mSetup hook "seed" failed:\u001b[0m\tcode\u0000 7\r\nsee \u001bthe log\uffff'
    const stepError = '\u001b[1;33mThe Pay button\u0007 stayed disabled\u001b[0m'
    const written = 'Setup hook &quot;seed&quot; failed:\tcode 7\r\nsee the log'
    const withColour = (envelopes: RunEventEnvelope[]): RunEventEnvelope[] =>
      envelopes.map((envelope) =>
        envelope.type === 'stepFinalized' && 'error' in envelope.payload
          ? ({ ...envelope, payload: { ...envelope.payload, error: stepError } } as
              RunEventEnvelope)
          : envelope,
      )
    const forbidden = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u
    const junitWith = (attempts: ('failed' | 'passed')[]): Promise<string> =>
      junitOf(
        withColour(buildSingleTestAttemptsStream({ attempts, failureSummary: () => sentence })),
      )
    const passing = await junitWith(['failed', 'passed'])
    const failing = await junitWith(['failed', 'failed'])
    for (const xml of [passing, failing]) {
      expect(xml).not.toMatch(forbidden)
      expect(xml).toContain(`Failure summary: ${written}\n`)
      expect(xml).toContain('Error: The Pay button stayed disabled\n')
    }
    expect(passing).toContain(`<flakyFailure message="${written}" type="TestFailure">`)
    expect(failing).toContain(`<failure message="${written}" type="TestFailure">`)
    expect(failing).toContain(`<rerunFailure message="${written}" type="TestFailure">`)
    expect(failing).toMatch(/<system-out>[^<]*\n {3}Error: The Pay button stayed disabled\n/u)
  })
})

describe('JUnit for a test that ended on the infrastructure', () => {
  it('writes the failure with the type InfrastructureFailure and the outcome sentence as its message', async () => {
    const message = 'No browser could be had for this attempt.'
    const xml = await junitOf(
      buildSuiteAttemptsStream({
        attempts: [['passed', 'passed', 'failed']],
        infrastructure: { cause: 'session-unavailable', message },
      }),
    )
    expect(xml).toContain(`<failure message="${message}" type="InfrastructureFailure">`)
    expect(xml).not.toContain('type="TestFailure"')
    expect(xml.split('<testcase ')).toHaveLength(4)
  })
})
