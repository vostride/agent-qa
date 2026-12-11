import { describe, expect, it } from 'vitest'

import {
  guardCompletedRunHandoff,
  HandoffVersionError,
  HANDOFF_MIGRATIONS,
} from '../handoff/load-completed-run-handoff'
import {
  CURRENT_HANDOFF_SCHEMA_VERSION,
  type CompletedRunHandoff,
} from '../handoff/completed-run-handoff'
import { asRunId } from '../run/run-id'
import { asRef } from '../primitives/ref'
import { canonicalJson } from '../determinism/canonical-json'
import { screenStateHash } from '../determinism/screen-hash'
import { sha256hex } from '../determinism/sha256'
import type { ScreenState } from '../screen/screen-state'
import { PlannerLimitsRecordSchema, RunKnowledgePlanSourceSchema } from '../functions/runs'
import type { ScopeKey } from '../identity/scope-key'

const scope: ScopeKey = { tier: 'suite', key: 'checkout' }

function makeValidHandoff(): CompletedRunHandoff {
  return {
    schemaVersion: CURRENT_HANDOFF_SCHEMA_VERSION,
    runId: asRunId('run-abc'),
    scope,
    buildOrdinal: 1,
    executionContext: 'ci',
    aggregateVerdict: 'passed',
    configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_010_000,
    tests: [],
  }
}

describe('guardCompletedRunHandoff (§A8 version discipline)', () => {
  it('returns a typed handoff for a document at the current schemaVersion', () => {
    const doc = makeValidHandoff()
    const guarded = guardCompletedRunHandoff(doc)
    expect(guarded.schemaVersion).toBe(CURRENT_HANDOFF_SCHEMA_VERSION)
    expect(guarded.runId).toBe('run-abc')
    expect(guarded.aggregateVerdict).toBe('passed')
  })

  it('loads a stored schemaVersion 2 document as the current shape', () => {
    const doc = { ...makeValidHandoff(), schemaVersion: 2 }
    const guarded = guardCompletedRunHandoff(doc)
    expect(guarded.runId).toBe('run-abc')
    expect(guarded.aggregateVerdict).toBe('passed')
    expect(guarded.tests).toEqual([])
  })

  it('rejects a stored schemaVersion 1 with no migration registered', () => {
    const doc = { ...makeValidHandoff(), schemaVersion: 1 }
    let thrown: unknown
    try {
      guardCompletedRunHandoff(doc)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(HandoffVersionError)
    const err = thrown as HandoffVersionError
    expect(err.message).toContain('schemaVersion 1')
    expect(err.message).toContain(`supports ${CURRENT_HANDOFF_SCHEMA_VERSION}`)
    expect(err.foundVersion).toBe(1)
    expect(err.supportedVersion).toBe(CURRENT_HANDOFF_SCHEMA_VERSION)
  })

  it('rejects a newer-than-known schemaVersion with a typed HandoffVersionError', () => {
    const newer = 8
    const doc = { ...makeValidHandoff(), schemaVersion: newer }
    let thrown: unknown
    try {
      guardCompletedRunHandoff(doc)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(HandoffVersionError)
    const err = thrown as HandoffVersionError
    expect(err.foundVersion).toBe(8)
    expect(err.supportedVersion).toBe(CURRENT_HANDOFF_SCHEMA_VERSION)
  })

  it('a handoff stamped 2 is returned as the same object', () => {
    const doc = { ...makeValidHandoff(), schemaVersion: 2 }
    expect(guardCompletedRunHandoff(doc)).toBe(doc)
  })

  it.each([1, 3, 4, 5, 6, 7, 8])('a handoff stamped %i is refused', (stamp) => {
    let thrown: unknown
    try {
      guardCompletedRunHandoff({ ...makeValidHandoff(), schemaVersion: stamp })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(HandoffVersionError)
    expect((thrown as HandoffVersionError).foundVersion).toBe(stamp)
  })

  it('throws for a non-numeric schemaVersion', () => {
    const doc = { ...makeValidHandoff(), schemaVersion: 'one' as unknown as number }
    expect(() => guardCompletedRunHandoff(doc)).toThrow()
  })

  it('throws for a missing schemaVersion', () => {
    const { schemaVersion: _omit, ...withoutVersion } = makeValidHandoff()
    void _omit
    expect(() => guardCompletedRunHandoff(withoutVersion as CompletedRunHandoff)).toThrow()
  })

  it('registers no migration, so schemaVersion 1 stays unreadable', () => {
    expect(HANDOFF_MIGRATIONS).toBeDefined()
    expect(Object.keys(HANDOFF_MIGRATIONS)).toEqual([])
  })
})

// The rung sits beside the served brief, never inside it, so an older handoff stays loadable.

function makeStepWithRung(rung?: unknown): unknown {
  return {
    stepIndex: 0,
    stepText: 'Save the record',
    cacheStatus: 'miss',
    servedBrief: {
      scope,
      asOfBuild: 1,
      budget: 4096,
      truncation: 'none',
      channel1: [],
      channel2: [],
      channel3: [],
      briefDigest: 'brief-digest-deadbeef',
    },
    subActions: [],
    verifierVerdict: { pass: true, reasoning: 'saved' },
    ...(rung !== undefined ? { retrievalRung: rung } : {}),
  }
}

function makeHandoffWithStep(rung?: unknown): Record<string, unknown> {
  return {
    ...makeValidHandoff(),
    tests: [
      {
        testId: 't-1',
        testName: 'checkout happy path',
        filePath: 'tests/checkout.test.yaml',
        testIndex: 0,
        outcome: 'passed',
        steps: [makeStepWithRung(rung)],
      },
    ],
  }
}

describe('member-grain rerun markers at the load boundary', () => {
  function handoffWithRerunFields(fields: Record<string, unknown>) {
    const doc = makeHandoffWithStep()
    const tests = doc.tests as Record<string, unknown>[]
    return { ...doc, tests: tests.map((test) => ({ ...test, ...fields })) }
  }

  it.each([1, 3])('preserves a literal rerun marker and attempt %s', (rerunAttempt) => {
    const doc = handoffWithRerunFields({ isRerun: true, rerunAttempt })
    const guarded = guardCompletedRunHandoff(doc)
    expect(guarded.tests[0]?.isRerun).toBe(true)
    expect(guarded.tests[0]?.rerunAttempt).toBe(rerunAttempt)
    expect(guarded).toEqual(doc)
    expect(guarded).not.toHaveProperty('isRerun')
  })

  it.each([false, 'yes', 1, null, undefined])('refuses a present isRerun value of %s', (isRerun) => {
    expect(() => guardCompletedRunHandoff(handoffWithRerunFields({ isRerun }))).toThrow(
      /failed structural validation/,
    )
  })

  it.each([0, -1, 1.5, '1', Number.NaN, Infinity, null, undefined])(
    'refuses a present rerunAttempt value of %s',
    (rerunAttempt) => {
      expect(() =>
        guardCompletedRunHandoff(handoffWithRerunFields({ isRerun: true, rerunAttempt })),
      ).toThrow(/failed structural validation/)
    },
  )

  it('loads an ordinary member unchanged with both keys absent', () => {
    const doc = makeHandoffWithStep()
    const guarded = guardCompletedRunHandoff(doc)
    expect(guarded).toEqual(doc)
    expect(guarded.tests[0]).not.toHaveProperty('isRerun')
    expect(guarded.tests[0]).not.toHaveProperty('rerunAttempt')
  })
})

describe('an infrastructure outcome on a failed test at the load boundary', () => {
  function failedWith(infrastructure?: unknown) {
    const doc = makeHandoffWithStep()
    const tests = doc.tests as Record<string, unknown>[]
    return {
      ...doc,
      tests: tests.map((test) => ({
        ...test,
        outcome: 'failed',
        ...(infrastructure !== undefined ? { infrastructure } : {}),
      })),
    }
  }

  it('loads a failed test that carries no infrastructure outcome', () => {
    const doc = failedWith()
    const guarded = guardCompletedRunHandoff(doc)
    expect(guarded).toEqual(doc)
    expect(guarded.tests[0]).not.toHaveProperty('infrastructure')
  })

  it('loads a failed test whose infrastructure outcome parses, field intact', () => {
    const infrastructure = {
      cause: 'session-disconnected',
      message: 'The connection to remote grid was lost while this test ran.',
      remote: { name: 'grid', protocol: 'webdriver', origin: 'https://grid.example.com' },
    }
    const guarded = guardCompletedRunHandoff(failedWith(infrastructure))
    expect(guarded.tests[0]?.infrastructure).toEqual(infrastructure)
    expect(guarded.tests[0]?.outcome).toBe('failed')
  })

  it('refuses an infrastructure outcome whose cause is unknown', () => {
    const doc = failedWith({ cause: 'app-broken', message: 'The app is broken.' })
    expect(() => guardCompletedRunHandoff(doc)).toThrow(/failed structural validation/)
  })
})

describe("a test's attempts at the load boundary", () => {
  const rootCause = {
    class: 'app_bug',
    producer: 'deterministic-classifier',
    confidence: 0.7,
    evidence: { citedSteps: [0], citedAnchors: [], citedArtifacts: [], rationale: 'r' },
    memoryMisdirectionRuledOut: false,
    perTest: 0,
  }

  function threeAttempts(): Record<string, unknown>[] {
    return [
      {
        attempt: 0,
        outcome: 'failed',
        durationMs: 1200,
        failureSummary: 'The status read BROKEN.',
        recording: { state: 'absent', reason: 'not-captured' },
        infrastructure: { cause: 'session-disconnected', message: 'The session was lost.' },
        rootCause,
        steps: [makeStepWithRung()],
      },
      { attempt: 1, outcome: 'timeout', durationMs: 3000, steps: [] },
      { attempt: 2, outcome: 'passed', durationMs: 900 },
    ]
  }

  function withAttempts(attempts: unknown): Record<string, unknown> {
    const doc = makeHandoffWithStep()
    const tests = doc.tests as Record<string, unknown>[]
    return {
      ...doc,
      tests: tests.map((test) => ({ ...test, isRerun: true, rerunAttempt: 2, attempts })),
    }
  }

  it('loads a test with three attempts and returns them as stored', () => {
    const doc = withAttempts(threeAttempts())
    const guarded = guardCompletedRunHandoff(JSON.parse(JSON.stringify(doc)))
    expect(guarded.tests[0]?.attempts).toEqual(threeAttempts())
  })

  it('loads a test with no attempts as one attempt, unchanged', () => {
    const doc = makeHandoffWithStep()
    const guarded = guardCompletedRunHandoff(doc)
    expect(guarded).toEqual(doc)
    expect(guarded.tests[0]).not.toHaveProperty('attempts')
  })

  function withEntry(index: number, patch: Record<string, unknown>): unknown {
    const attempts = threeAttempts()
    attempts[index] = { ...attempts[index], ...patch }
    return attempts
  }

  it.each([
    ['not an array', { attempt: 0, outcome: 'passed' }],
    ['empty', []],
    ['an entry that is not an object', ['passed']],
    ['a negative attempt', withEntry(0, { attempt: -1 })],
    ['a fractional attempt', withEntry(1, { attempt: 1.5 })],
    ['a missing attempt', withEntry(2, { attempt: undefined })],
    ['entries out of order', withEntry(2, { attempt: 1 })],
    ['an outcome outside the member outcomes', withEntry(1, { outcome: 'flaky' })],
    ['a negative duration', withEntry(0, { durationMs: -5 })],
    ['a failure sentence that is not a string', withEntry(0, { failureSummary: 42 })],
    ['a recording entry that does not parse', withEntry(0, { recording: { state: 'gone' } })],
    [
      'an infrastructure outcome that does not parse',
      withEntry(0, { infrastructure: { cause: 'x' } }),
    ],
    ['steps that are not an array', withEntry(0, { steps: {} })],
    ['a step that fails the step check', withEntry(0, { steps: [{ stepIndex: 0 }] })],
    ['a root cause that fails the root-cause check', withEntry(0, { rootCause: { class: 'x' } })],
  ])('refuses attempts that are %s', (_shape, attempts) => {
    const doc = JSON.parse(JSON.stringify(withAttempts(attempts))) as unknown
    expect(() => guardCompletedRunHandoff(doc)).toThrow(/failed structural validation/)
  })
})

describe('step cache status at the load boundary', () => {
  it('a handoff whose step records a disabled cache loads', () => {
    const doc = makeHandoffWithStep()
    const tests = doc.tests as Array<{ steps: Record<string, unknown>[] }>
    tests[0]!.steps[0]!.cacheStatus = 'disabled'
    const guarded = guardCompletedRunHandoff(doc)
    expect(guarded.tests[0]?.steps[0]?.cacheStatus).toBe('disabled')
  })
})

describe('StepEvidence.retrievalRung at the load boundary', () => {
  it('the current handoff schemaVersion is 2', () => {
    expect(CURRENT_HANDOFF_SCHEMA_VERSION).toBe(2)
  })

  it('loads a document whose step carries a recorded rung, field intact', () => {
    const recorded = {
      schemaVersion: 2,
      rung: 'static-floor',
      reason: 'native-runtime-unavailable',
    }
    const guarded = guardCompletedRunHandoff(makeHandoffWithStep(recorded))
    expect(guarded.tests[0]?.steps[0]?.retrievalRung).toEqual(recorded)
  })

  it('admits a memidex rung carrying no reason key (the top rung names no cause)', () => {
    const recorded = { schemaVersion: 2, rung: 'memidex' }
    const guarded = guardCompletedRunHandoff(makeHandoffWithStep(recorded))
    expect(guarded.tests[0]?.steps[0]?.retrievalRung).toEqual(recorded)
  })

  it('refuses a step whose retrievalRung is present but not a RecordedRetrievalRung', () => {
    // Present-implies-valid: the same refusal an invalid `retrievalTrace` earns.
    expect(() => guardCompletedRunHandoff(makeHandoffWithStep({ rung: 'fast' }))).toThrow(
      /failed structural validation/,
    )
  })

  it('refuses a rung whose word is outside the closed vocabulary', () => {
    expect(() =>
      guardCompletedRunHandoff(makeHandoffWithStep({ schemaVersion: 2, rung: 'dense-only' })),
    ).toThrow(/failed structural validation/)
  })
})

// Plan-source counters load only as non-negative integers, the domain the strict wire declares.

function makeReplayStep(planSource: unknown): unknown {
  return {
    stepIndex: 0,
    stepText: 'Save the record',
    cacheStatus: 'miss',
    servedBrief: {
      scope,
      asOfBuild: 1,
      budget: 4096,
      truncation: 'none',
      channel1: [],
      channel2: [],
      channel3: [],
      briefDigest: 'brief-digest-deadbeef',
    },
    subActions: [],
    verifierVerdict: { pass: true, reasoning: 'saved' },
    planSource,
  }
}

function replayHandoff(planSource: unknown): Record<string, unknown> {
  return {
    ...makeValidHandoff(),
    tests: [
      {
        testId: 't-1',
        testName: 'checkout happy path',
        filePath: 'tests/checkout.test.yaml',
        testIndex: 0,
        outcome: 'passed',
        steps: [makeReplayStep(planSource)],
      },
    ],
  }
}

/** The shape `recordProcedureReplaySource` (runner loop/index.ts:406) really writes. */
function replaySource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'procedure-replay',
    procedureId: 'p',
    guard: { checksPassed: 3, total: 3 },
    flow: { cursor: 1, length: 3 },
    ...overrides,
  }
}

describe("a replay plan source is admitted only in the wire's own domain", () => {
  it('loads a step whose replay plan source carries the ordinals the runner writes', () => {
    const guarded = guardCompletedRunHandoff(replayHandoff(replaySource()))
    expect(guarded.tests[0]?.steps[0]?.planSource).toEqual({
      kind: 'procedure-replay',
      procedureId: 'p',
      guard: { checksPassed: 3, total: 3 },
      flow: { cursor: 1, length: 3 },
    })
  })

  it.each([
    ['flow.cursor: -1', replaySource({ flow: { cursor: -1, length: 3 } })],
    ['flow.length: 1.5', replaySource({ flow: { cursor: 1, length: 1.5 } })],
    ['flow.cursor: Number.NaN', replaySource({ flow: { cursor: Number.NaN, length: 3 } })],
    ['guard.checksPassed: -1', replaySource({ guard: { checksPassed: -1, total: 3 } })],
    ['guard.total: 2.5', replaySource({ guard: { checksPassed: 2, total: 2.5 } })],
    [
      'guard.miss.procedureStepIndex: 1.5',
      replaySource({
        guard: {
          checksPassed: 1,
          total: 3,
          miss: { procedureStepIndex: 1.5, reason: 'descriptor-missing' },
        },
      }),
    ],
    [
      'guard.executionFailure.procedureStepIndex: -1',
      replaySource({
        guard: { checksPassed: 1, total: 3, executionFailure: { procedureStepIndex: -1 } },
      }),
    ],
    [
      'guard.verifierRejection.procedureStepIndex: 0.5',
      replaySource({
        guard: { checksPassed: 1, total: 3, verifierRejection: { procedureStepIndex: 0.5 } },
      }),
    ],
  ])('refuses a replay plan source carrying %s', (_label, planSource) => {
    // The same refusal arm an unknown `miss.reason` earns today — never admitted here and
    // then thrown at by `spec.output.parse` as a `read_failed` page.
    expect(() => guardCompletedRunHandoff(replayHandoff(planSource))).toThrow(
      /failed structural validation/,
    )
  })

  it('leaves an ordinary procedure-hint plan source untouched', () => {
    const hint = { kind: 'procedure-hint', procedureId: 'p' }
    expect(guardCompletedRunHandoff(replayHandoff(hint)).tests[0]?.steps[0]?.planSource).toEqual(
      hint,
    )
  })

  it('leaves a procedure-hint carrying a declared demotion untouched', () => {
    const hint = { kind: 'procedure-hint', procedureId: 'p', demotion: 'body-empty' }
    expect(guardCompletedRunHandoff(replayHandoff(hint)).tests[0]?.steps[0]?.planSource).toEqual(
      hint,
    )
  })

  it('still refuses a procedure-hint whose demotion is outside the closed union', () => {
    const hint = { kind: 'procedure-hint', procedureId: 'p', demotion: 'body-elsewhere' }
    expect(() => guardCompletedRunHandoff(replayHandoff(hint))).toThrow(
      /failed structural validation/,
    )
  })
})

// `planSourceOf` copies what the loader admits onto the wire schema, so the two must agree.

const ORDINAL_SLOTS = [
  'flow.cursor',
  'flow.length',
  'guard.checksPassed',
  'guard.total',
  'guard.miss.procedureStepIndex',
  'guard.executionFailure.procedureStepIndex',
  'guard.verifierRejection.procedureStepIndex',
] as const

const ORDINAL_CORPUS = [-1, 1.5, Number.NaN, 0, 3] as const

/** Every optional replay member present and valid, so each slot can be varied in isolation. */
function fullReplaySource(): Record<string, unknown> {
  return {
    kind: 'procedure-replay',
    procedureId: 'p',
    guard: {
      checksPassed: 3,
      total: 3,
      miss: { procedureStepIndex: 1, reason: 'descriptor-missing' },
      executionFailure: { procedureStepIndex: 2 },
      verifierRejection: { procedureStepIndex: 0 },
    },
    flow: { cursor: 1, length: 3 },
  }
}

function setPath(
  target: Record<string, unknown>,
  path: string,
  value: unknown,
): Record<string, unknown> {
  const keys = path.split('.')
  const leaf = keys.pop() as string
  let cursor = target
  for (const key of keys) {
    cursor = cursor[key] as Record<string, unknown>
  }
  cursor[leaf] = value
  return target
}

/** Whether the load boundary lets the document through at all (the version is always current). */
function loaderAdmits(planSource: Record<string, unknown>): boolean {
  try {
    guardCompletedRunHandoff(replayHandoff(planSource))
    return true
  } catch {
    return false
  }
}

describe('the loader and the wire admit the same replay shapes — member for member', () => {
  it.each(
    ORDINAL_SLOTS.flatMap((slot) =>
      ORDINAL_CORPUS.map((value) => [slot, String(value)] as const),
    ),
  )('agrees on %s = %s', (slot, rendered) => {
    const value = ORDINAL_CORPUS.find((candidate) => String(candidate) === rendered)
    const planSource = setPath(fullReplaySource(), slot, value)
    const admitted = loaderAdmits(planSource)
    const onWire = RunKnowledgePlanSourceSchema.safeParse(planSource).success
    expect(
      admitted,
      `${slot} = ${rendered}: the loader ${admitted ? 'ADMITS' : 'REFUSES'} what the wire ` +
        `${onWire ? 'ADMITS' : 'REFUSES'} — the disagreeing side is the ` +
        `${admitted ? 'loader' : 'wire'}`,
    ).toBe(onWire)
  })

  it('is not vacuous — every slot admits an ordinal and refuses a negative, on both sides', () => {
    for (const slot of ORDINAL_SLOTS) {
      for (const admissible of [0, 3]) {
        const planSource = setPath(fullReplaySource(), slot, admissible)
        expect(loaderAdmits(planSource), `${slot} = ${admissible} loads`).toBe(true)
        expect(
          RunKnowledgePlanSourceSchema.safeParse(planSource).success,
          `${slot} = ${admissible} is on the wire`,
        ).toBe(true)
      }
      const refused = setPath(fullReplaySource(), slot, -1)
      expect(loaderAdmits(refused), `${slot} = -1 is refused at load`).toBe(false)
      expect(
        RunKnowledgePlanSourceSchema.safeParse(refused).success,
        `${slot} = -1 is refused on the wire`,
      ).toBe(false)
    }
  })
})

// Limits are copied onto the strict acknowledgement, so the loader admits only what it accepts.
describe('the loader and the acknowledgement agree on plannerLimits', () => {
  const entry = { testName: 'Bulk archive', filePath: 'tests/bulk.yaml', maxActions: 60, maxPlanningTurns: 30 }
  const corpus: readonly (readonly [string, unknown])[] = [
    ['run limits only', { maxActions: 30, maxPlanningTurns: 30 }],
    ['with one per-test entry', { maxActions: 30, maxPlanningTurns: 30, perTest: [entry] }],
    ['empty perTest', { maxActions: 30, maxPlanningTurns: 30, perTest: [] }],
    ['retired overrides key', { maxActions: 30, maxPlanningTurns: 30, overrides: [entry] }],
    ['zero actions', { maxActions: 0, maxPlanningTurns: 30 }],
    ['fractional turns', { maxActions: 30, maxPlanningTurns: 2.5 }],
    ['string limit', { maxActions: '30', maxPlanningTurns: 30 }],
    ['missing turns', { maxActions: 30 }],
    ['unknown key', { maxActions: 30, maxPlanningTurns: 30, extra: true }],
    ['per-test entry with unknown key', { maxActions: 30, maxPlanningTurns: 30, perTest: [{ ...entry, extra: 1 }] }],
    ['per-test entry missing name', { maxActions: 30, maxPlanningTurns: 30, perTest: [{ ...entry, testName: undefined }] }],
    ['per-test entry negative limit', { maxActions: 30, maxPlanningTurns: 30, perTest: [{ ...entry, maxActions: -1 }] }],
    ['perTest not an array', { maxActions: 30, maxPlanningTurns: 30, perTest: entry }],
    ['not an object', 30],
  ]

  function loads(plannerLimits: unknown): boolean {
    try {
      guardCompletedRunHandoff(JSON.parse(JSON.stringify({ ...makeValidHandoff(), plannerLimits })))
      return true
    } catch {
      return false
    }
  }

  it.each(corpus)('agrees on %s', (_name, plannerLimits) => {
    expect(loads(plannerLimits)).toBe(PlannerLimitsRecordSchema.safeParse(plannerLimits).success)
  })

  it('is not vacuous and leaves an absent record absent', () => {
    expect(loads({ maxActions: 30, maxPlanningTurns: 30, perTest: [entry] })).toBe(true)
    expect(loads({ maxActions: 30, maxPlanningTurns: 30, overrides: [entry] })).toBe(false)
    expect(loads({ maxActions: 0, maxPlanningTurns: 30 })).toBe(false)
    expect(guardCompletedRunHandoff(makeValidHandoff())).not.toHaveProperty('plannerLimits')
  })
})

describe('a healed sub-action dispatch pair at the load boundary', () => {
  const saveElement = {
    ref: 'e3',
    role: 'button',
    name: 'Save',
    nameNormalized: 'save',
    labels: {},
    attributes: {},
  }
  const dispatchState = {
    platform: 'web',
    url: 'https://shop.example/editor',
    tree: 'button Save',
    elements: [saveElement],
    refMap: {},
    timestamp: 0,
    metadata: {},
  }

  function healedHandoff(healedDispatch?: unknown): Record<string, unknown> {
    const subAction = {
      plan: 'Save the record',
      plannedAction: { type: 'click', ref: 'e2' },
      stateBefore: { ...dispatchState, elements: [{ ...saveElement, ref: 'e2' }] },
      result: { success: true },
      ...(healedDispatch === undefined ? {} : { healedDispatch }),
    }
    const step = { ...(makeStepWithRung() as Record<string, unknown>), subActions: [subAction] }
    const handoff = makeHandoffWithStep()
    const [test] = handoff.tests as Record<string, unknown>[]
    return { ...handoff, tests: [{ ...test, steps: [step] }] }
  }

  it('the loader refuses a healed sub-action whose dispatch pair is malformed', () => {
    const malformed: readonly unknown[] = [
      { action: 'click', stateBefore: {} },
      null,
      { action: [], stateBefore: dispatchState },
      { stateBefore: dispatchState },
      { action: { type: 'click', ref: 'e3' } },
      { action: { type: 'click', ref: 'e3' }, stateBefore: { ...dispatchState, url: 7 } },
      { action: { type: 'click', ref: 'e3' }, stateBefore: { ...dispatchState, elements: [{}] } },
      { action: { type: 'click', ref: 'e3' }, stateBefore: { ...dispatchState, elements: undefined } },
    ]
    for (const healedDispatch of malformed) {
      expect(() => guardCompletedRunHandoff(healedHandoff(healedDispatch))).toThrow(
        /failed structural validation/,
      )
    }

    const pair = { action: { type: 'click', ref: 'e3' }, stateBefore: dispatchState }
    const loaded = guardCompletedRunHandoff(healedHandoff(pair))
    expect(loaded.tests[0]?.steps[0]?.subActions[0]).toHaveProperty('healedDispatch', pair)
    const unhealed = guardCompletedRunHandoff(healedHandoff())
    expect(unhealed.tests[0]?.steps[0]?.subActions[0]).not.toHaveProperty('healedDispatch')
  })

  it('loads a proposal in a binding block and the next sub-action that used it', () => {
    const binding = {
      outcome: 'binding-lost',
      ref: 'e2',
      inputSent: false,
      proposal: { ref: 'e3' },
    }
    const grounding = {
      descriptor: { role: 'button', name: 'Save' },
      attempts: [{ stage: 'ref', outcome: 'resolved', resolvedRef: 'e3' }],
      usedProposedRef: true,
    }
    const refused = {
      plan: 'Save the record',
      plannedAction: { type: 'click', ref: 'e2' },
      stateBefore: { ...dispatchState, elements: [{ ...saveElement, ref: 'e2' }] },
      result: { success: false, error: 'binding lost', metadata: { binding } },
    }
    const reissued = {
      plan: 'Save the record',
      plannedAction: { type: 'click', ref: 'e3' },
      stateBefore: dispatchState,
      grounding,
      result: { success: true },
    }
    const step = {
      ...(makeStepWithRung() as Record<string, unknown>),
      subActions: [refused, reissued],
    }
    const handoff = makeHandoffWithStep()
    const [test] = handoff.tests as Record<string, unknown>[]
    const doc = { ...handoff, tests: [{ ...test, steps: [step] }] }

    const loaded = guardCompletedRunHandoff(JSON.parse(JSON.stringify(doc)))
    expect(loaded.schemaVersion).toBe(CURRENT_HANDOFF_SCHEMA_VERSION)
    const [first, second] = loaded.tests[0]?.steps[0]?.subActions ?? []
    expect(first?.result.metadata?.['binding']).toEqual(binding)
    expect(second?.grounding).toEqual(grounding)
  })
})

describe('a persisted rootCause memoryOnPath at the load boundary', () => {
  function withRootCause(rootCause: Record<string, unknown>): unknown {
    return JSON.parse(
      JSON.stringify({
        ...makeValidHandoff(),
        aggregateVerdict: 'failed',
        tests: [
          {
            testId: 't_checkout',
            testName: 'checkout submits',
            filePath: 'tests/checkout.yaml',
            testIndex: 0,
            outcome: 'failed',
            steps: [],
            rootCause: {
              class: 'app_bug',
              producer: 'analyze-run',
              confidence: 0.8,
              evidence: { citedSteps: [], citedAnchors: [], citedArtifacts: [], rationale: 'r' },
              memoryMisdirectionRuledOut: true,
              perTest: 0,
              ...rootCause,
            },
          },
        ],
      }),
    ) as unknown
  }

  it('round-trips a declared memoryOnPath and leaves an absent one absent', () => {
    const memoryOnPath = [
      { recordId: 'rec_mem_candidate', trust: 'candidate' },
      { recordId: 'rec_mem_canary', trust: 'candidate' },
    ]
    const loaded = guardCompletedRunHandoff(withRootCause({ memoryOnPath }))
    expect(loaded.tests[0]?.rootCause?.memoryOnPath).toEqual(memoryOnPath)
    const bare = guardCompletedRunHandoff(withRootCause({}))
    expect('memoryOnPath' in (bare.tests[0]?.rootCause ?? {})).toBe(false)
  })

  it('refuses a memoryOnPath entry outside the closed trust vocabulary or not an array', () => {
    expect(() =>
      guardCompletedRunHandoff(
        withRootCause({ memoryOnPath: [{ recordId: 'rec_mem_candidate', trust: 'canary' }] }),
      ),
    ).toThrow()
    expect(() =>
      guardCompletedRunHandoff(withRootCause({ memoryOnPath: { recordId: 'rec_mem_candidate' } })),
    ).toThrow()
  })
})

// A retried test whose first attempt's decision stores `stateBefore` with its hash.
function retriedHandoff(stateBefore: ScreenState): Record<string, unknown> {
  const handoff = makeHandoffWithStep()
  const [test] = handoff.tests as Record<string, unknown>[]
  const step = {
    ...(makeStepWithRung() as Record<string, unknown>),
    subActions: [{
      plan: 'Save the record',
      plannedAction: { type: 'click', ref: 'e1' },
      stateBefore,
      result: { success: false, error: 'not saved' },
    }],
  }
  const facts = {
    runId: handoff.runId,
    testId: test.testId,
    testIndex: test.testIndex,
    stepIndex: 0,
    decisionOrdinal: 0,
    evidence: step,
  }
  const decision = {
    ...facts,
    screenStateHash: screenStateHash(stateBefore),
    evidenceDigest: sha256hex(canonicalJson(facts)),
  }
  const origin = { attempt: 0, outcome: 'failed', decisions: [decision] }
  return {
    ...handoff,
    tests: [{
      ...test,
      steps: [step],
      isRerun: true,
      rerunAttempt: 1,
      rerunOrigin: { ...origin, evidenceDigest: sha256hex(canonicalJson(origin)) },
    }],
  }
}

describe('a stored state with an element that has no ref at the load boundary', () => {
  const stateBefore: ScreenState = {
    platform: 'web',
    url: 'https://shop.example/editor',
    tree: '- img "Spacer"\n- button "Save" [ref=e1]',
    elements: [
      {
        noRef: 'zero-size',
        role: 'img',
        name: 'Spacer',
        nameNormalized: 'spacer',
        state: { enabled: true, focused: false, visible: true },
        labels: {},
        attributes: {},
      },
      {
        ref: asRef('e1'),
        role: 'button',
        name: 'Save',
        nameNormalized: 'save',
        state: { enabled: true, focused: false, visible: true },
        labels: {},
        attributes: {},
      },
    ],
    refMap: {},
    timestamp: 0,
    metadata: {
      captureMode: 'textOnly',
      coordSpace: 'viewport',
      viewportWidth: 1280,
      viewportHeight: 720,
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 1280, contentHeight: 720 },
    },
  }

  it('loads, with the hash screenStateHash gives the state', () => {
    const loaded = guardCompletedRunHandoff(JSON.parse(JSON.stringify(retriedHandoff(stateBefore))))
    const [decision] = loaded.tests[0]?.rerunOrigin?.decisions ?? []
    const [unreffed] = decision?.evidence.subActions[0]?.stateBefore.elements ?? []

    expect(decision?.screenStateHash).toBe(screenStateHash(stateBefore))
    expect(unreffed).toEqual(stateBefore.elements[0])
    expect(unreffed).not.toHaveProperty('ref')
  })
})

describe('a stored web state with text runs and tabs at the load boundary', () => {
  const stateBefore: ScreenState = {
    platform: 'web',
    url: 'https://shop.example/sign-in',
    tree: [
      '[Viewport: 1280x720] [2 elements]',
      '- heading "Sign in" [ref=e1]',
      '- text "Use your work email."',
      '- button "Log in" [ref=e2]',
      'Tabs:',
      '  0. [acting] "Sign in" "https://shop.example/sign-in"',
    ].join('\n'),
    elements: [
      {
        ref: asRef('e1'),
        role: 'heading',
        name: 'Sign in',
        nameNormalized: 'sign in',
        state: { enabled: true, focused: false, visible: true },
        labels: {},
        attributes: {},
      },
      {
        ref: asRef('e2'),
        role: 'button',
        name: 'Log in',
        nameNormalized: 'log in',
        state: { enabled: true, focused: false, visible: true },
        labels: {},
        attributes: {},
      },
    ],
    refMap: {},
    textRuns: [{ text: 'Use your work email.', before: 1 }],
    tabs: [{ index: 0, title: 'Sign in', url: 'https://shop.example/sign-in', acting: true }],
    timestamp: 0,
    metadata: {
      captureMode: 'textOnly',
      coordSpace: 'viewport',
      viewportWidth: 1280,
      viewportHeight: 720,
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 1280, contentHeight: 720 },
    },
  }

  it('loads with its text runs and tabs intact, and its recomputed hash equals the stored one', () => {
    const loaded = guardCompletedRunHandoff(JSON.parse(JSON.stringify(retriedHandoff(stateBefore))))
    const [decision] = loaded.tests[0]?.rerunOrigin?.decisions ?? []
    const stored = decision?.evidence.subActions[0]?.stateBefore

    expect(decision?.screenStateHash).toBe(screenStateHash(stateBefore))
    expect(stored && screenStateHash(stored)).toBe(decision?.screenStateHash)
    expect(stored?.textRuns).toEqual(stateBefore.textRuns)
    expect(stored?.tabs).toEqual(stateBefore.tabs)
    expect(stored?.tree).toBe(stateBefore.tree)
  })
})
