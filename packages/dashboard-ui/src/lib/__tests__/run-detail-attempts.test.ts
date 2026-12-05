import { describe, expect, it } from 'vitest'
import type {
  MemberTestOutcome,
  RunDetailEarlierMember,
  RunDetailEarlierStep,
  RunDetailEarlierSubAction,
  RunDetailMember,
  RunDetailProjection,
  RunDetailStep,
  RunDetailSubAction,
  RunDetailUnit,
  RunTokenTotals,
} from '@vostride/agent-qa-schema'
import { asRef } from '@vostride/agent-qa-schema'

import {
  attemptOutcome,
  attemptSummaryLine,
  groupRunDetail,
  parseAttemptSelection,
  runDetailUnits,
  selectionAfterPick,
  tokenPairLine,
  writeAttemptSelection,
} from '@/lib/run-detail-view'
import type { RunDetailUnitView } from '@/lib/run-detail-view'

function member(testIndex: number, extra: Partial<RunDetailMember> = {}): RunDetailMember {
  return { testIndex, attempts: 1, ...extra }
}

function step(testIndex: number, stepIndex: number, stepText = 'do it'): RunDetailStep {
  return {
    testIndex,
    stepIndex,
    stepText,
    cacheStatus: 'miss',
    verifierVerdict: { pass: true, reasoning: 'looks right' },
    selfHealOccurred: false,
    briefDigest: `d${String(testIndex)}${String(stepIndex)}`,
  }
}

function subAction(testIndex: number, stepIndex: number, plan: string): RunDetailSubAction {
  return {
    testIndex,
    stepIndex,
    subActionIndex: 0,
    plan,
    plannedAction: { type: 'click', ref: asRef('e1') },
    result: { success: true },
    screenStateHash: 'abcdef0123456789'.repeat(4),
  }
}

function earlierStep(testIndex: number, stepIndex: number, attempt: number): RunDetailEarlierStep {
  return { ...step(testIndex, stepIndex, `attempt ${String(attempt)}`), attempt }
}

function earlierSub(
  testIndex: number,
  stepIndex: number,
  attempt: number,
): RunDetailEarlierSubAction {
  return { ...subAction(testIndex, stepIndex, `attempt ${String(attempt)}`), attempt }
}

function earlierMember(
  testIndex: number,
  attempt: number,
  outcome: MemberTestOutcome,
  extra: Partial<RunDetailEarlierMember> = {},
): RunDetailEarlierMember {
  return { testIndex, attempt, outcome, ...extra }
}

function tokens(totalTokens: number): RunTokenTotals {
  return {
    measuredSteps: 1,
    unmeasuredSteps: 0,
    promptTokens: totalTokens - 1,
    completionTokens: 1,
    totalTokens,
  }
}

function projection(over: Partial<RunDetailProjection> = {}): RunDetailProjection {
  return {
    runId: 'run_1',
    members: [],
    steps: [],
    subActions: [],
    tokens: { measuredSteps: 0, unmeasuredSteps: 0 },
    ...over,
  }
}

const suite = { suiteId: 'suite_checkout', suiteName: 'checkout', filePath: 'checkout.yaml' }

function unit(handle: number, testIndexes: number[], attempts: number): RunDetailUnit {
  return {
    handle,
    name: 'checkout',
    testIndexes,
    attempts: Array.from({ length: attempts }, (_, attempt) => ({
      attempt,
      durationMs: 1000 * (attempt + 1),
      tokens: tokens(100 * (attempt + 1)),
    })),
  }
}

// A suite of three tests: the third failed in attempt 1, and attempt 2 passed every test.
function retriedSuite(): RunDetailProjection {
  const lastMember = (testIndex: number) =>
    member(testIndex, { ...suite, name: `test ${String(testIndex)}`, attempts: 2, attempt: 1,
      outcome: 'passed', durationMs: 500, marks: [] })
  return projection({
    members: [lastMember(0), lastMember(1), lastMember(2)],
    steps: [step(0, 0), step(1, 0), step(2, 0), step(2, 1)],
    subActions: [subAction(2, 0, 'last')],
    earlierAttempts: {
      members: [
        earlierMember(0, 0, 'passed', { durationMs: 100 }),
        earlierMember(1, 0, 'passed', { durationMs: 200 }),
        earlierMember(2, 0, 'failed', { durationMs: 300, failureSummary: 'no pay button' }),
      ],
      steps: [earlierStep(0, 0, 0), earlierStep(1, 0, 0), earlierStep(2, 0, 0)],
      subActions: [earlierSub(2, 0, 0)],
    },
    units: [unit(0, [0, 1, 2], 2)],
  })
}

describe('the units of a retried run', () => {
  it('gives each retried unit its kept attempts in order, each with its outcome word', () => {
    const [view, ...rest] = runDetailUnits(retriedSuite())

    expect(rest).toEqual([])
    expect(view).toEqual({
      handle: 0,
      name: 'checkout',
      testIndexes: [0, 1, 2],
      lastAttempt: 1,
      attempts: [
        { attempt: 0, outcome: 'failed', durationMs: 1000, tokens: tokens(100) },
        { attempt: 1, outcome: 'passed', durationMs: 2000, tokens: tokens(200) },
      ],
    })
  })

  it('gives no unit view for a run whose read lists no units', () => {
    expect(runDetailUnits(projection({ members: [member(0)], steps: [step(0, 0)] }))).toEqual([])
  })
})

describe("the outcome of a unit's attempt", () => {
  it('reads skipped when every member was skipped', () => {
    expect(attemptOutcome(['skipped', 'skipped'], false)).toBe('skipped')
  })

  it('reads cancelled when a member was cancelled, whatever the others are', () => {
    expect(attemptOutcome(['failed', 'cancelled', 'timeout', 'passed'], false)).toBe('cancelled')
  })

  it('reads failed over timed out, and timed out when none failed', () => {
    expect(attemptOutcome(['timeout', 'failed', 'passed'], false)).toBe('failed')
    expect(attemptOutcome(['passed', 'timeout', 'healed'], false)).toBe('timeout')
  })

  it('reads healed over passed, and passed over skipped', () => {
    expect(attemptOutcome(['passed', 'healed', 'skipped'], false)).toBe('healed')
    expect(attemptOutcome(['skipped', 'passed'], false)).toBe('passed')
  })

  it('reads running on a live run while a member has no outcome', () => {
    expect(attemptOutcome(['failed', undefined], true)).toBe('running')
  })

  it('has no word when no member has an outcome and the run is not live', () => {
    expect(attemptOutcome([undefined, undefined], false)).toBeUndefined()
    expect(attemptOutcome(['failed', undefined], false)).toBe('failed')
  })
})

describe('the groups of a picked attempt', () => {
  it("shows the first attempt's outcomes, steps and sub-actions for that unit's members", () => {
    const groups = groupRunDetail(retriedSuite(), new Map([[0, 0]]))

    expect(groups.map((group) => group.member.outcome)).toEqual(['passed', 'passed', 'failed'])
    expect(groups.map((group) => group.steps.map((s) => s.step.stepText))).toEqual([
      ['attempt 0'],
      ['attempt 0'],
      ['attempt 0'],
    ])
    expect(groups[2]?.steps[0]?.subActions.map((sub) => sub.plan)).toEqual(['attempt 0'])
  })

  it("keeps the member's identity and takes its result from the picked attempt alone", () => {
    const third = groupRunDetail(retriedSuite(), new Map([[0, 0]]))[2]

    expect(third?.member).toEqual({
      testIndex: 2,
      attempts: 2,
      attempt: 0,
      name: 'test 2',
      ...suite,
      outcome: 'failed',
      durationMs: 300,
      failureSummary: 'no pay button',
    })
  })

  it('gives a member skipped in the picked attempt no steps and the outcome skipped', () => {
    const over = retriedSuite()
    const skipped = projection({
      ...over,
      earlierAttempts: {
        members: [
          earlierMember(0, 0, 'failed'),
          earlierMember(1, 0, 'skipped'),
          earlierMember(2, 0, 'skipped'),
        ],
        steps: [earlierStep(0, 0, 0)],
        subActions: [],
      },
    })

    const groups = groupRunDetail(skipped, new Map([[0, 0]]))

    expect(groups[1]?.member.outcome).toBe('skipped')
    expect(groups[1]?.steps).toEqual([])
    expect(runDetailUnits(skipped)[0]?.attempts[0]?.outcome).toBe('failed')
  })

  it('groups exactly as before with no selection or with the last attempt selected', () => {
    const run = retriedSuite()
    const before = groupRunDetail(run)

    expect(groupRunDetail(run, new Map())).toEqual(before)
    expect(groupRunDetail(run, new Map([[0, 1]]))).toEqual(before)
    expect(before.map((group) => group.steps.map((s) => s.step.stepText))).toEqual([
      ['do it'],
      ['do it'],
      ['do it', 'do it'],
    ])
    expect(before[2]?.steps[0]?.subActions.map((sub) => sub.plan)).toEqual(['last'])
  })

  it("leaves another unit's groups as they were when one unit's earlier attempt is picked", () => {
    const run = retriedSuite()
    const two = projection({
      ...run,
      members: [
        ...run.members,
        member(3, { name: 'alone', attempts: 2, attempt: 1, outcome: 'passed' }),
      ],
      steps: [...run.steps, step(3, 0)],
      earlierAttempts: {
        members: [...(run.earlierAttempts?.members ?? []), earlierMember(3, 0, 'failed')],
        steps: [...(run.earlierAttempts?.steps ?? []), earlierStep(3, 0, 0)],
        subActions: run.earlierAttempts?.subActions ?? [],
      },
      units: [...(run.units ?? []), { ...unit(3, [3], 2), name: 'alone' }],
    })
    const before = groupRunDetail(two)

    const picked = groupRunDetail(two, new Map([[3, 0]]))

    expect(picked.slice(0, 3)).toEqual(before.slice(0, 3))
    expect(picked[3]?.member.outcome).toBe('failed')
    expect(picked[3]?.steps.map((s) => s.step.stepText)).toEqual(['attempt 0'])
  })

  it('ignores a selection naming an unknown unit or an attempt the unit did not keep', () => {
    const run = retriedSuite()
    const before = groupRunDetail(run)

    expect(groupRunDetail(run, new Map([[9, 0]]))).toEqual(before)
    expect(groupRunDetail(run, new Map([[0, 5]]))).toEqual(before)
  })
})

function unitView(handle: number, attempts: number): RunDetailUnitView {
  return {
    handle,
    testIndexes: [handle],
    attempts: Array.from({ length: attempts }, (_, attempt) => ({ attempt, tokens: tokens(1) })),
    lastAttempt: attempts - 1,
  }
}

describe('the selected attempt read from the address', () => {
  const one = [unitView(0, 2)]
  const several = [unitView(0, 3), unitView(4, 2)]

  it('reads a bare number as the attempt of the only retried unit, and the last as nothing', () => {
    expect(parseAttemptSelection(['1'], one)).toEqual(new Map([[0, 0]]))
    expect(parseAttemptSelection(['2'], one)).toEqual(new Map())
  })

  it('reads a handle and a number for each unit when several were retried', () => {
    expect(parseAttemptSelection(['4:1'], several)).toEqual(new Map([[4, 0]]))
    expect(parseAttemptSelection(['0:2', '4:1'], several)).toEqual(
      new Map([
        [0, 1],
        [4, 0],
      ]),
    )
    expect(parseAttemptSelection(['1'], several)).toEqual(new Map())
  })

  it.each([
    ['an empty value', ''],
    ['a word', 'first'],
    ['zero', '0'],
    ['a negative number', '-1'],
    ['a fraction', '1.5'],
    ['a number above the kept attempts', '3'],
    ['a huge number', '99999999999999999999'],
    ['an unknown handle', '7:1'],
    ['a handle with no number', '0:'],
  ])('selects nothing for %s', (_name, value) => {
    expect(parseAttemptSelection([value], one)).toEqual(new Map())
    expect(parseAttemptSelection([value], several)).toEqual(new Map())
  })

  it('selects nothing for a handle and a number above the kept attempts', () => {
    expect(parseAttemptSelection(['4:3'], several)).toEqual(new Map())
    expect(parseAttemptSelection(['0:0'], several)).toEqual(new Map())
  })

  it('selects nothing for any value on a run with no retried unit', () => {
    expect(parseAttemptSelection(['1', '0:1'], [])).toEqual(new Map())
    expect(parseAttemptSelection(['1', '0:1'], [unitView(0, 1)])).toEqual(new Map())
  })
})

describe('the selected attempt written to the address', () => {
  const one = [unitView(0, 2)]
  const several = [unitView(0, 3), unitView(4, 2)]

  it('removes the parameter when every unit is on its last attempt', () => {
    const last = new Map([[0, 1]])
    const next = writeAttemptSelection(new URLSearchParams('attempt=1&attempt=junk'), one, last)
    expect(next.getAll('attempt')).toEqual([])
    const none = writeAttemptSelection(new URLSearchParams('attempt=1'), one, new Map())
    expect(none.has('attempt')).toBe(false)
  })

  it('writes the bare number for an earlier attempt of the only retried unit', () => {
    const next = writeAttemptSelection(new URLSearchParams(), one, new Map([[0, 0]]))
    expect(next.getAll('attempt')).toEqual(['1'])
  })

  it('writes the handle and the number for each unit off its last attempt among several', () => {
    const next = writeAttemptSelection(
      new URLSearchParams(),
      several,
      new Map([
        [0, 1],
        [4, 1],
      ]),
    )
    expect(next.getAll('attempt')).toEqual(['0:2'])
    const alone = writeAttemptSelection(new URLSearchParams(), several, new Map([[4, 0]]))
    expect(alone.getAll('attempt')).toEqual(['4:1'])
  })

  it("leaves the page's other parameters as they were", () => {
    const params = new URLSearchParams('tab=network&step=0%3A1&attempt=2&member=0&sub=3')
    const next = writeAttemptSelection(params, one, new Map([[0, 0]]))

    expect(next.get('tab')).toBe('network')
    expect(next.get('step')).toBe('0:1')
    expect(next.get('member')).toBe('0')
    expect(next.get('sub')).toBe('3')
    expect(next.getAll('attempt')).toEqual(['1'])
    expect(params.getAll('attempt')).toEqual(['2'])
  })

  it('reads back what it writes', () => {
    const selection = new Map([[4, 0]])
    const next = writeAttemptSelection(new URLSearchParams(), several, selection)
    expect(parseAttemptSelection(next.getAll('attempt'), several)).toEqual(selection)
  })
})

describe('the selection after a pick', () => {
  const groups = groupRunDetail(retriedSuite(), new Map([[0, 0]]))

  it('keeps the same test and step when the picked attempt has it', () => {
    expect(selectionAfterPick(groups, { type: 'subaction', stepId: '2:0', subIndex: 0 })).toEqual({
      type: 'step',
      stepId: '2:0',
    })
  })

  it('selects the first step of the same test when the picked attempt lacks the step', () => {
    expect(selectionAfterPick(groups, { type: 'step', stepId: '2:1' })).toEqual({
      type: 'step',
      stepId: '2:0',
    })
  })

  it('selects the first step shown when the picked attempt has no step of the test', () => {
    const thin = groups.map((group) =>
      group.member.testIndex === 0 ? { ...group, steps: [] } : group,
    )
    expect(selectionAfterPick(thin, { type: 'step', stepId: '0:0' })).toEqual({
      type: 'step',
      stepId: '1:0',
    })
    expect(selectionAfterPick(groups, null)).toEqual({ type: 'step', stepId: '0:0' })
  })

  it('selects nothing when the picked attempt shows no step', () => {
    const empty = groups.map((group) => ({ ...group, steps: [] }))
    expect(selectionAfterPick(empty, { type: 'step', stepId: '0:0' })).toBeNull()
  })
})

describe('the summary line of an attempt', () => {
  it("says the attempt's duration and its compact token pair", () => {
    const measured: RunTokenTotals = {
      measuredSteps: 3,
      unmeasuredSteps: 0,
      promptTokens: 6100,
      completionTokens: 500,
      totalTokens: 6600,
    }
    const line = attemptSummaryLine({ durationMs: 41000, tokens: measured })
    expect(line).toBe(`This attempt: 41s · ${tokenPairLine(measured)}`)
    expect(line).toContain(' in · ')
  })

  it('says the tokens were not measured for an attempt with no measurement', () => {
    expect(
      attemptSummaryLine({ durationMs: 41000, tokens: { measuredSteps: 0, unmeasuredSteps: 2 } }),
    ).toBe('This attempt: 41s · tokens not measured')
  })

  it('gives no line for an attempt with no recorded duration', () => {
    expect(attemptSummaryLine({ tokens: tokens(100) })).toBeUndefined()
  })
})
