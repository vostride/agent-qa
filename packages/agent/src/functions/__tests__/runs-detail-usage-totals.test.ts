import { expect, test } from 'vitest'
import { asRunId, RunDetailProjectionSchema, RunDetailStepSchema } from '@vostride/agent-qa-schema'
import type { ModelUsage, RunDetailRows, RunDetailStep, RunStepTokenUsage } from '@vostride/agent-qa-schema'
import { projectRunTokenTotals, projectRunModelSummary, runsDetailSpec } from '../ops/runs-detail.js'
import type { FunctionDeps } from '../spec.js'

function step(stepIndex: number, tokenUsage?: RunStepTokenUsage, modelUsage?: ModelUsage) {
  return { testIndex: 0, stepIndex, cacheStatus: 'hit' as const,
    verifierVerdict: { pass: true, reasoning: 'ok' }, selfHealOccurred: false, briefDigest: 'digest',
    ...(tokenUsage === undefined ? {} : { tokenUsage }),
    ...(modelUsage === undefined ? {} : { modelUsage }),
  }
}
function tokens(input: number, output: number, cached?: number) {
  return { promptTokens: input, completionTokens: output, totalTokens: input + output,
    ...(cached === undefined ? {} : { cachedInputTokens: cached }) }
}
const model: ModelUsage = { calls: { started: 3, succeeded: 3, failed: 0 }, roles: {
  planner: { declared: { provider: 'provider-[secret]', modelId: 'alias-[secret]' },
    respondingModelIds: ['response-[secret]', 'response-[secret]'] },
  verifier: { declared: { provider: 'provider-[secret]', modelId: 'alias-[secret]' },
    respondingModelIds: ['response-[secret]'] },
} }
async function read(steps: RunDetailStep[]) {
  const runId = asRunId('usage-contract')
  return runsDetailSpec.invoke({ runId }, { runDetail: {
    read: async () => ({ runId, members: [], steps, subActions: [] }),
  } } as unknown as FunctionDeps)
}

test('TOTALS-MIXED-COVERAGE: cache sums and denominator use exactly cache-measured steps', () => {
  const rows = [step(0, tokens(100, 7, 60)), step(1, tokens(900, 13)),
    step(2, tokens(200, 11, 0)), step(3)]
  expect(projectRunTokenTotals(rows)).toEqual({ measuredSteps: 3, unmeasuredSteps: 1,
    promptTokens: 1200, completionTokens: 31, totalTokens: 1231,
    cachedInputTokens: 60, cachedMeasuredSteps: 2, cachedInputMeasuredTokens: 300 })
})

test('TOTALS-REPORTED-ZERO: explicit zero survives, execution hits never create coverage', () => {
  expect(projectRunTokenTotals([step(0, tokens(0, 0, 0))])).toEqual({
    measuredSteps: 1, unmeasuredSteps: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
    cachedInputTokens: 0, cachedMeasuredSteps: 1, cachedInputMeasuredTokens: 0,
  })
  expect(projectRunTokenTotals([step(0), step(1, tokens(10, 2))])).toEqual({
    measuredSteps: 1, unmeasuredSteps: 1, promptTokens: 10, completionTokens: 2, totalTokens: 12,
  })
})

test('MODEL-MIXED-STEPS: duplicate calls and roles count each step once per identity', async () => {
  const other: ModelUsage = { calls: { started: 1, succeeded: 1, failed: 0 }, roles: {
    planner: { declared: { provider: 'provider-[secret]', modelId: 'second' },
      respondingModelIds: ['response-[secret]', 'second-response'] },
  } }
  const result = await read([step(0, undefined, model), step(1, undefined, model),
    step(2, undefined, other), step(3)])
  expect(result).toHaveProperty('models', {
    declared: [{ provider: 'provider-[secret]', modelId: 'alias-[secret]', stepCount: 2 },
      { provider: 'provider-[secret]', modelId: 'second', stepCount: 1 }],
    responding: [{ provider: 'provider-[secret]', modelId: 'response-[secret]', stepCount: 3 },
      { provider: 'provider-[secret]', modelId: 'second-response', stepCount: 1 }],
  })
  expect(RunDetailProjectionSchema.safeParse(result).success).toBe(true)
})

test('HISTORICAL-USAGE-ABSENT: persisted old DTOs keep optional identity and cache fields absent', async () => {
  const old = RunDetailStepSchema.parse(JSON.parse(JSON.stringify(step(0, tokens(9, 2)))))
  expect(old).not.toHaveProperty('modelUsage')
  expect(old.tokenUsage).not.toHaveProperty('cachedInputTokens')
  const result = await read([old, step(1)])
  expect(result).not.toHaveProperty('models')
  expect(result.tokens).not.toHaveProperty('cachedInputTokens')
  expect(RunDetailProjectionSchema.safeParse(result).success).toBe(true)
})

test('HISTORICAL-USAGE-ABSENT: persisted new DTO accepts exact usage and rejects unknown fields', () => {
  const row = JSON.parse(JSON.stringify(step(0, tokens(100, 3, 0), model)))
  const parsed = RunDetailStepSchema.safeParse(row)
  expect(parsed.success).toBe(true)
  if (!parsed.success) return
  expect(parsed.data).toEqual(row)
  expect(RunDetailStepSchema.safeParse({ ...row, modelUsage: { ...model,
    roles: { ...model.roles, healer: {} } } }).success).toBe(false)
  expect(RunDetailStepSchema.safeParse({ ...row, tokenUsage: {
    ...row.tokenUsage, cacheWriteTokens: 4 } }).success).toBe(false)
})

test('MODEL-MIXED-STEPS: unique member-step keys and provider identity prevent conflation', () => {
  const first = step(0, undefined, model)
  const second = { ...first, testIndex: 1 }
  const third = step(2, undefined, { calls: { started: 0, succeeded: 0, failed: 0 },
    roles: { planner: { declared: { provider: 'another', modelId: 'alias-[secret]' } } } })
  expect(projectRunModelSummary([first, first, second, third])).toEqual({
    declared: [{ provider: 'provider-[secret]', modelId: 'alias-[secret]', stepCount: 2 },
      { provider: 'another', modelId: 'alias-[secret]', stepCount: 1 }],
    responding: [{ provider: 'provider-[secret]', modelId: 'response-[secret]', stepCount: 2 }],
  })
})

test('HISTORICAL-USAGE-ABSENT: unknown identities stay absent despite measured calls', () => {
  expect(projectRunModelSummary([step(0, tokens(0, 0, 0), {
    calls: { started: 1, succeeded: 1, failed: 0 }, roles: {},
  })])).toBeUndefined()
  expect(projectRunTokenTotals([step(0), step(1)])).toEqual({ measuredSteps: 0, unmeasuredSteps: 2 })
  expect(projectRunModelSummary([step(0, undefined, {
    calls: { started: 1, succeeded: 1, failed: 0 },
    roles: { verifier: { respondingModelIds: ['reported-only'] } },
  })])).toEqual({ responding: [{ modelId: 'reported-only', stepCount: 1 }] })
})

test('MODEL-MIXED-STEPS: the op uses the pure folds and preserves persisted inputs', async () => {
  const rows = [step(0, tokens(80, 9, 0), model), step(1)]
  const before = JSON.stringify(rows)
  const result = await read(rows)
  expect(result.models).toEqual(projectRunModelSummary(rows))
  expect(result.tokens).toEqual(projectRunTokenTotals(rows))
  expect(JSON.stringify(rows)).toBe(before)
  expect(RunDetailProjectionSchema.parse(result)).toEqual(result)
})

function attemptStep(testIndex: number, attempt: number, stepIndex: number, tokenUsage?: RunStepTokenUsage) {
  return { ...step(stepIndex, tokenUsage), testIndex, attempt }
}
function topStep(testIndex: number, stepIndex: number, tokenUsage?: RunStepTokenUsage) {
  return { ...step(stepIndex, tokenUsage), testIndex }
}
function without<T extends { attempt: number }>(rows: T[]): Array<Omit<T, 'attempt'>> {
  return rows.map(({ attempt: _attempt, ...row }) => row)
}
async function readRows(rows: Omit<RunDetailRows, 'runId'>) {
  const runId = asRunId('every-attempt')
  return runsDetailSpec.invoke({ runId }, { runDetail: {
    read: async () => ({ runId, ...rows }),
  } } as unknown as FunctionDeps)
}

test('a test retried once totals its tokens over every attempt, with each attempt its own subtotal', async () => {
  const first = [attemptStep(0, 0, 0, tokens(200, 20)), attemptStep(0, 0, 1, tokens(300, 30))]
  const last = [topStep(0, 0, tokens(100, 10)), topStep(0, 1, tokens(50, 5))]
  const earlierAttempts = {
    members: [{ testIndex: 0, attempt: 0, outcome: 'failed' as const, durationMs: 1200 }],
    steps: first, subActions: [],
  }
  const result = await readRows({
    members: [{ testIndex: 0, name: 'Checkout', outcome: 'passed', attempts: 1, attempt: 1,
      durationMs: 2100, attemptDurationMs: 900 }],
    steps: last, subActions: [], earlierAttempts,
  })
  expect(result.tokens).toEqual(projectRunTokenTotals([...last, ...without(first)]))
  expect(result.tokens).toMatchObject({ measuredSteps: 4, totalTokens: 715 })
  expect(result.units).toEqual([{ handle: 0, name: 'Checkout', testIndexes: [0], attempts: [
    { attempt: 0, durationMs: 1200, tokens: projectRunTokenTotals(without(first)) },
    { attempt: 1, durationMs: 900, tokens: projectRunTokenTotals(last) },
  ] }])
  expect(result.lastAttemptTokens).toEqual(projectRunTokenTotals(last))
  expect(result.earlierAttempts).toEqual({
    ...earlierAttempts,
    steps: first.map(one => ({ ...one, evidence: result.steps[0]?.evidence })),
  })
  expect(RunDetailProjectionSchema.parse(result)).toEqual(result)
})

test('a suite of three that ran twice is one unit over every attempt, each attempt lasting its members together', async () => {
  const suite = { suiteId: 's-checkout', suiteName: 'Checkout suite' }
  const members = [0, 1, 2].map(testIndex => ({ testIndex, ...suite, suiteIndex: testIndex,
    outcome: 'passed' as const, attempts: testIndex === 2 ? 2 : 1, attempt: 1, attemptDurationMs: 100 * (testIndex + 1) }))
  const result = await readRows({
    members,
    steps: [0, 1, 2].map(testIndex => topStep(testIndex, 0, tokens(10, 1))),
    subActions: [],
    earlierAttempts: {
      members: [0, 1, 2].map(testIndex => ({ testIndex, attempt: 0,
        outcome: testIndex === 2 ? 'failed' as const : 'passed' as const, durationMs: 1000 * (testIndex + 1) })),
      steps: [0, 1, 2].map(testIndex => attemptStep(testIndex, 0, 0, tokens(20, 2))),
      subActions: [],
    },
  })
  expect(result.units).toHaveLength(1)
  const [unit] = result.units!
  expect(unit).toMatchObject({ handle: 0, name: 'Checkout suite', testIndexes: [0, 1, 2] })
  expect(unit!.attempts.map(one => [one.attempt, one.durationMs, one.tokens.totalTokens]))
    .toEqual([[0, 6000, 66], [1, 600, 33]])
  expect(result.tokens.totalTokens).toBe(99)
  expect(result.lastAttemptTokens?.totalTokens).toBe(33)
})

test('a run of two suites lists over every attempt only the suite that was retried', async () => {
  const member = (testIndex: number, suiteId: string, retried: boolean) => ({
    testIndex, suiteId, suiteName: suiteId, outcome: 'passed' as const, attempts: 1,
    ...(retried ? { attempt: 1, attemptDurationMs: 50 } : {}),
  })
  const result = await readRows({
    members: [member(0, 'first', false), member(1, 'first', false), member(2, 'second', true), member(3, 'second', true)],
    steps: [0, 1, 2, 3].map(testIndex => topStep(testIndex, 0, tokens(10, 1))),
    subActions: [],
    earlierAttempts: {
      members: [2, 3].map(testIndex => ({ testIndex, attempt: 0, outcome: 'failed' as const })),
      steps: [attemptStep(2, 0, 0, tokens(30, 3))],
      subActions: [],
    },
  })
  expect(result.units?.map(unit => [unit.handle, unit.name, unit.testIndexes])).toEqual([[2, 'second', [2, 3]]])
  expect(result.units?.[0]?.attempts.map(one => [one.attempt, one.durationMs])).toEqual([[0, undefined], [1, 100]])
  expect(result.tokens.totalTokens).toBe(77)
  expect(result.lastAttemptTokens?.totalTokens).toBe(44)
})

test('a member skipped in every attempt belongs to its suite unit over every attempt', async () => {
  const suite = { suiteId: 's-receipt', suiteName: 'Receipt suite' }
  const result = await readRows({
    members: [
      { testIndex: 0, ...suite, outcome: 'failed', attempts: 2, attempt: 1, attemptDurationMs: 400 },
      { testIndex: 1, ...suite, outcome: 'skipped', attempts: 1, attempt: 1 },
    ],
    steps: [topStep(0, 0, tokens(10, 1))],
    subActions: [],
    earlierAttempts: {
      members: [
        { testIndex: 0, attempt: 0, outcome: 'failed', durationMs: 300 },
        { testIndex: 1, attempt: 0, outcome: 'skipped' },
      ],
      steps: [attemptStep(0, 0, 0, tokens(10, 1))],
      subActions: [],
    },
  })
  expect(result.units?.map(unit => [unit.handle, unit.testIndexes])).toEqual([[0, [0, 1]]])
  expect(result.units?.[0]?.attempts.map(one => [one.attempt, one.durationMs])).toEqual([[0, 300], [1, 400]])
})

test('an attempt with no measured step says so in its subtotal, as a run over every attempt does', async () => {
  const result = await readRows({
    members: [{ testIndex: 0, outcome: 'passed', attempts: 3, attempt: 2, attemptDurationMs: 10 }],
    steps: [topStep(0, 0, tokens(40, 4))],
    subActions: [],
    earlierAttempts: {
      members: [{ testIndex: 0, attempt: 0, outcome: 'failed' }, { testIndex: 0, attempt: 1, outcome: 'failed' }],
      steps: [attemptStep(0, 0, 0)],
      subActions: [],
    },
  })
  expect(result.units?.[0]?.attempts.map(one => [one.attempt, one.tokens])).toEqual([
    [0, { measuredSteps: 0, unmeasuredSteps: 1 }],
    [1, { measuredSteps: 0, unmeasuredSteps: 0 }],
    [2, projectRunTokenTotals([topStep(0, 0, tokens(40, 4))])],
  ])
  expect(result.tokens).toEqual({ measuredSteps: 1, unmeasuredSteps: 1,
    promptTokens: 40, completionTokens: 4, totalTokens: 44 })
})

test('a run with no retry reads its tokens as before, every attempt being its only one, with no units', async () => {
  const steps = [topStep(0, 0, tokens(80, 9)), topStep(1, 0)]
  const result = await readRows({
    members: [{ testIndex: 0, attempts: 1 }, { testIndex: 1, attempts: 1 }], steps, subActions: [],
  })
  expect(Object.keys(result).sort()).toEqual(['members', 'runId', 'steps', 'subActions', 'tokens'])
  expect(result.tokens).toEqual(projectRunTokenTotals(steps))
})
