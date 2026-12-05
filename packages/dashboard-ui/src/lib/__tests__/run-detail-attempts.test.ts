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

import { attemptOutcome, groupRunDetail, runDetailUnits } from '@/lib/run-detail-view'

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

function earlierSub(testIndex: number, stepIndex: number, attempt: number): RunDetailEarlierSubAction {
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
      members: [...run.members, member(3, { name: 'alone', attempts: 2, attempt: 1, outcome: 'passed' })],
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
