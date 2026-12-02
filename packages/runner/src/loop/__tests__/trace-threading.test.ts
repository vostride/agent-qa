// What a step's evidence records of the knowledge the reader served, however the step ends.
import {
  asRecordId,
  computeBriefDigest,
  servingRecordMetadata,
  type BriefBlock,
  type BriefLine,
  type CautionBlock,
  type CautionLine,
  type ServedRetrievalTraceV1,
  type TraceLine,
  RETRIEVAL_TRACE_SCHEMA_VERSION,
} from '@vostride/agent-qa-schema'
import { describe, expect, it, vi } from 'vitest'

import type { KnowledgeHintReader, ServedCautions } from '../../knowledge-hint-reader.js'
import type { ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { createTimeoutAbortReason } from '@vostride/agent-qa-ctrl'
import { executeStep } from '../index.js'
import type { LoopPorts } from '../ports.js'
import type { ActionPlan, Planner } from '../types.js'
import {
  makeActionPlan,
  makeAdapter,
  makePlanner,
  makeStepContext,
  makeLoopPorts,
  type LoopTestPorts,
} from './loop-harness.js'
import { noCautions, servedBrief, servedCautions } from './fixtures/served-trace.js'

// A turn that injects nothing must still hand the reader's trace to the recorder.
const EMPTY_BRIEF: BriefBlock = {
  tiers: { L0: '', L1: '', L2: '' },
  lines: [],
  truncation: '',
  admissions: [],
}

const BUDGETS = { brief: 64, searchResults: 64, caution: 24, readBody: 64, recordCap: 8 }

function cut(recordId: string, rank: number, score: number): TraceLine {
  return { recordId, leg: 'anchor', rank, score }
}

// Serves are scripted per lookup; a single entry answers every lookup because the index clamps.
function readerServing(...serves: ServedCautions[]): KnowledgeHintReader {
  let call = 0
  return {
    // The Channel-1 trace is deliberately empty, so any cut candidate reaching evidence can only
    // have come through Channel 3. A brief-borne cut would make the assertion below pass for a
    // reason that has nothing to do with the caution turn.
    getRunBrief: () => servedBrief(EMPTY_BRIEF),
    search: () => [],
    read: () => { throw new Error('not used') },
    getCautions: () => serves[Math.min(call++, serves.length - 1)]!,
    getProcedure: () => undefined,
    emitCanaryOutcome: () => {},
  }
}

const ACTION_FAILED: ActionResult = { success: false, error: 'Browser process disconnected' }

interface LoopShape {
  /** Scripted adapter results; the last entry repeats, so `[ACTION_FAILED]` never succeeds. */
  executeResults?: ActionResult[]
  plans?: ActionPlan[]
  /** The per-step action limit. Absent ⇒ the schema default (30 actions), i.e. no early exit. */
  maxActions?: number
}

function ports(serves: ServedCautions[], shape: LoopShape = {}): LoopPorts {
  const loopPorts: LoopTestPorts = {
    adapter: makeAdapter({
      executeResults: shape.executeResults ?? [ACTION_FAILED, { success: true }],
    }),
    planner: makePlanner(shape.plans ?? [
      makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
      makeActionPlan({ action: { type: 'click', ref: 'e1' } }),
    ]),
    knowledgeReader: readerServing(...serves),
    knowledgeBudgets: BUDGETS,
  }
  if (shape.maxActions !== undefined) {
    loopPorts.plannerConfig = { maxActions: shape.maxActions, maxPlanningTurns: shape.maxActions, previousStepCount: 0 }
  }
  return makeLoopPorts(loopPorts)
}

/** One action failure followed by a success — the shape that triggers exactly one caution turn. */
async function replanAfterFailure(cautions: ServedCautions): ReturnType<typeof executeStep> {
  return executeStep('Click Log in', ports([cautions]), makeStepContext({ testName: 'Checkout Flow' }))
}

describe('a turn that injected ZERO cautions still lands the reader cut ledger', () => {
  it('the reader ranked candidates and cut them all', async () => {
    const served = await replanAfterFailure(servedCautions(
      { cautions: [], budgetUsed: 0, admissions: [] },
      {
        schemaVersion: RETRIEVAL_TRACE_SCHEMA_VERSION,
        servedLines: [],
        truncated: [cut('caution-cut-a', 4, 0.31), cut('caution-cut-b', 5, 0.22)],
      },
    ))

    const persisted = served.evidence?.retrievalTrace
    expect(persisted?.truncated.map(({ recordId }) => recordId))
      .toEqual(['caution-cut-a', 'caution-cut-b'])
    // Nothing is rendered into the turn, so nothing counts as served.
    expect(persisted?.servedLines).toEqual([])
  })

  it('a ranked-and-cut brief leaves the ServedBrief bytes where the no-caution baseline left them', async () => {
    // Compared with a real replan that served no caution trace, so only the trace differs.
    const laden = await replanAfterFailure(servedCautions(
      { cautions: [], budgetUsed: 0, admissions: [] },
      { schemaVersion: RETRIEVAL_TRACE_SCHEMA_VERSION, servedLines: [], truncated: [cut('caution-cut-a', 4, 0.31)] },
    ))
    const baseline = await replanAfterFailure(noCautions())

    expect(laden.evidence?.servedBrief.channel3).toHaveLength(0)
    expect(JSON.stringify(laden.evidence?.servedBrief))
      .toBe(JSON.stringify(baseline.evidence?.servedBrief))
    expect(laden.evidence?.servedBrief.briefDigest)
      .toBe(computeBriefDigest({ ...laden.evidence!.servedBrief, briefDigest: '' }))
    // The guard is not vacuously true over two empty things: the laden run really did carry a cut.
    expect(laden.evidence?.retrievalTrace?.truncated).toHaveLength(1)
  })
})

// Steps ending at the deadline or action limit still drain staged cautions in `finish()`.
/**
 * A staged composite whose block renders NOTHING. `served` are lines the reader handed over for a
 * turn that never came; `cutCandidates` are the ones it had already dropped. Both must reach
 * evidence as candidates — a line the reader served to a turn that never ran was still not shown
 * to anybody, and `cut` builds either side because the two differ only in which array they sit in.
 */
function stagedServe(served: TraceLine[], cutCandidates: TraceLine[]): ServedCautions {
  return servedCautions(
    { cautions: [], budgetUsed: 0, admissions: [] },
    { schemaVersion: RETRIEVAL_TRACE_SCHEMA_VERSION, servedLines: served, truncated: cutCandidates },
  )
}

/** A step whose every action fails and whose action limit ends it after `maxActions` actions. */
async function endsAtBudget(
  serves: ServedCautions[],
  maxActions: number,
): ReturnType<typeof executeStep> {
  return executeStep(
    'Click Log in',
    ports(serves, {
      executeResults: [ACTION_FAILED],
      plans: [
        makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
        makeActionPlan({ action: { type: 'click', ref: 'e1' } }),
      ],
      maxActions,
    }),
    makeStepContext({ testName: 'Checkout Flow' }),
  )
}

describe('a step that ENDS before its staged ledger is consumed still lands it', () => {
  it('terminal budget exit: the staged cut ledger survives the step that never replanned', async () => {
    const served = await endsAtBudget([stagedServe(
      // A line the reader SERVED for the turn that never came. Its presence is what makes the
      // honesty assertion below non-vacuous: with a served-lines-empty trace, no implementation
      // could populate `servedLines` at all, so the assertion would hold for a reason having
      // nothing to do with the drain.
      [cut('caution-served-x', 1, 0.88)],
      [cut('caution-cut-a', 4, 0.31), cut('caution-cut-b', 5, 0.22)],
    )], 1)

    // The step really did end at the budget, not at a replan that happened to work.
    expect(served.status).toBe('failed')
    expect(served.error).toContain('Stopped: action limit reached')

    const persisted = served.evidence?.retrievalTrace
    // Non-injected served lines first, then the reader's own cuts — the recorder's uniform split,
    // applied to the terminal turn with no special case.
    expect(persisted?.truncated.map(({ recordId }) => recordId))
      .toEqual(['caution-served-x', 'caution-cut-a', 'caution-cut-b'])
    // Nothing is rendered into any turn, so nothing counts as served.
    expect(persisted?.servedLines).toEqual([])
  })

  it('two stagings: the terminal drain APPENDS to the consumed one, it does not replace it', async () => {
    const served = await endsAtBudget(
      [stagedServe([], [cut('staged-a-cut', 4, 0.31)]), stagedServe([], [cut('staged-b-cut', 6, 0.19)])],
      2,
    )

    expect(served.error).toContain('Stopped: action limit reached')
    expect(served.evidence?.retrievalTrace?.truncated.map(({ recordId }) => recordId))
      .toEqual(['staged-a-cut', 'staged-b-cut'])
    expect(served.evidence?.retrievalTrace?.servedLines).toEqual([])
  })

  it('the terminal drain leaves the ServedBrief bytes where a cut-free budget exit left them', async () => {
    // The drain injects nothing, so the brief cannot move; the control carried no cut candidates.
    const laden = await endsAtBudget([stagedServe([], [cut('caution-cut-a', 4, 0.31)])], 1)
    const baseline = await endsAtBudget([noCautions()], 1)

    expect(laden.evidence?.servedBrief.channel3).toHaveLength(0)
    expect(JSON.stringify(laden.evidence?.servedBrief))
      .toBe(JSON.stringify(baseline.evidence?.servedBrief))
    expect(laden.evidence?.servedBrief.briefDigest)
      .toBe(computeBriefDigest({ ...laden.evidence!.servedBrief, briefDigest: '' }))
    // Not vacuous over two empty things: the laden run really did carry a cut through the drain.
    expect(laden.evidence?.retrievalTrace?.truncated).toHaveLength(1)
  })
})

type StepOutcome = Awaited<ReturnType<typeof executeStep>>

function truncatedIds(result: StepOutcome): string[] | undefined {
  return result.evidence?.retrievalTrace?.truncated.map(({ recordId }) => recordId)
}

// The first observation after the failed action aborts the run, before the next planning turn.
function abortsAfterFailedAction(abort: () => void): PlatformAdapter {
  const adapter = makeAdapter({ executeResults: [ACTION_FAILED] })
  const observe = adapter.observe.bind(adapter)
  const execute = adapter.execute.bind(adapter)
  let executed = 0
  adapter.execute = async (action, options) => {
    executed++
    return execute(action, options)
  }
  adapter.observe = async () => {
    if (executed > 0) abort()
    return observe()
  }
  return adapter
}

describe('every way a step ends carries the staged ledger in its evidence', () => {
  it('a cancel seen in the observation before the next turn', async () => {
    const controller = new AbortController()
    const result = await executeStep(
      'Click Log in',
      makeLoopPorts({
        ...ports([stagedServe([cut('cancel-served', 1, 0.9)], [cut('cancel-cut', 4, 0.3)])]),
        adapter: abortsAfterFailedAction(() => controller.abort()),
        abortSignal: controller.signal,
      }),
      makeStepContext({ testName: 'Checkout Flow' }),
    )

    expect(result.status).toBe('cancelled')
    expect(result.error).toBe('The run was cancelled before this step finished.')
    expect(truncatedIds(result)).toEqual(['cancel-served', 'cancel-cut'])
    expect(result.evidence?.retrievalTrace?.servedLines).toEqual([])
  })

  it('a timeout abort seen in the observation before the next turn', async () => {
    const controller = new AbortController()
    const reason = createTimeoutAbortReason('step', 250)
    const result = await executeStep(
      'Click Log in',
      makeLoopPorts({
        ...ports([stagedServe([cut('timeout-served', 1, 0.9)], [cut('timeout-cut', 4, 0.3)])]),
        adapter: abortsAfterFailedAction(() => controller.abort(reason)),
        abortSignal: controller.signal,
      }),
      makeStepContext({ testName: 'Checkout Flow' }),
    )

    expect(result.status).toBe('failed')
    expect(result.error).toBe(reason.message)
    expect(truncatedIds(result)).toEqual(['timeout-served', 'timeout-cut'])
    expect(result.evidence?.retrievalTrace?.servedLines).toEqual([])
  })

  it('the step deadline passing during the failed action', async () => {
    // The failed action moves the step's clock past its deadline, so no real wait is needed.
    let now = performance.now()
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const adapter = makeAdapter({ executeResults: [ACTION_FAILED] })
      const execute = adapter.execute.bind(adapter)
      adapter.execute = async (action, options) => {
        now += 2_000
        return execute(action, options)
      }
      const result = await executeStep(
        'Click Log in',
        makeLoopPorts({
          ...ports([stagedServe([cut('deadline-served', 1, 0.9)], [cut('deadline-cut', 4, 0.3)])]),
          adapter,
          stepTimeout: 1_000,
        }),
        makeStepContext({ testName: 'Checkout Flow' }),
      )

      expect(result.status).toBe('failed')
      expect(result.error).toBe('Step timed out after 1000ms')
      expect(result.evidence?.conditionVerdicts?.ending).toBe('timeout')
      expect(truncatedIds(result)).toEqual(['deadline-served', 'deadline-cut'])
      expect(result.evidence?.retrievalTrace?.servedLines).toEqual([])
    } finally {
      clock.mockRestore()
    }
  })

  it('the planning-turn limit reached before the next turn', async () => {
    const result = await executeStep(
      'Click Log in',
      {
        ...ports(
          [stagedServe([cut('turns-served', 1, 0.9)], [cut('turns-cut', 4, 0.3)])],
          { executeResults: [ACTION_FAILED] },
        ),
        plannerConfig: { maxActions: 10, maxPlanningTurns: 1, previousStepCount: 0 },
      },
      makeStepContext({ testName: 'Checkout Flow' }),
    )

    expect(result.status).toBe('failed')
    expect(result.error).toContain('Stopped: planning-turn limit reached')
    expect(result.evidence?.limitStop?.limit).toBe('planning-turns')
    expect(truncatedIds(result)).toEqual(['turns-served', 'turns-cut'])
    expect(result.evidence?.retrievalTrace?.servedLines).toEqual([])
  })

  it('the planner giving up in the next turn, which records the ledger it was handed', async () => {
    const result = await executeStep(
      'Click Log in',
      ports([stagedServe([cut('give-up-served', 1, 0.9)], [cut('give-up-cut', 4, 0.3)])], {
        executeResults: [ACTION_FAILED],
        plans: [
          makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
          makeActionPlan({
            reasoning: 'The Log in button never responds',
            stepComplete: false,
            stepFailed: true,
          }),
        ],
      }),
      makeStepContext({ testName: 'Checkout Flow' }),
    )

    expect(result.status).toBe('failed')
    expect(result.error).toBe('Step failed: The Log in button never responds')
    expect(truncatedIds(result)).toEqual(['give-up-served', 'give-up-cut'])
    expect(result.evidence?.retrievalTrace?.servedLines).toEqual([])
  })
})

const BRIEF_ANCHORS = [{ t: 'page' as const, route: '/login' }]
const CAUTION_ANCHORS = [{ t: 'page' as const, route: '/checkout' }]

const BRIEF_LINE: BriefLine = {
  id: asRecordId('brief-served-line'),
  kind: 'fact',
  summary: 'The Log in button sits below the password field.',
  trust: 0.9,
  status: 'active',
  servedAsCanary: false,
  tier: 'L1',
}

const SERVED_BRIEF_BLOCK: BriefBlock = {
  tiers: { L0: '', L1: BRIEF_LINE.summary, L2: '' },
  lines: [BRIEF_LINE],
  truncation: '',
  admissions: [
    servingRecordMetadata({ id: BRIEF_LINE.id, anchors: BRIEF_ANCHORS, renderedCost: 1 }),
  ],
}

const BRIEF_TRACE: ServedRetrievalTraceV1 = {
  schemaVersion: RETRIEVAL_TRACE_SCHEMA_VERSION,
  servedLines: [cut('brief-served-line', 1, 0.91)],
  truncated: [cut('brief-cut-line', 6, 0.14)],
}

const CAUTION_LINE: CautionLine = {
  id: asRecordId('caution-served-line'),
  anchors: CAUTION_ANCHORS,
  summary: 'The first click on Log in is often swallowed by an overlay.',
}

const CAUTION_BLOCK: CautionBlock = {
  cautions: [CAUTION_LINE],
  budgetUsed: 1,
  admissions: [
    servingRecordMetadata({ id: CAUTION_LINE.id, anchors: CAUTION_ANCHORS, renderedCost: 1 }),
  ],
}

const CAUTION_TRACE: ServedRetrievalTraceV1 = {
  schemaVersion: RETRIEVAL_TRACE_SCHEMA_VERSION,
  servedLines: [cut('caution-served-line', 1, 0.83)],
  truncated: [cut('caution-cut-line', 3, 0.27)],
}

describe('the trace the reader serves is the trace the evidence records', () => {
  it('one failed action and one replan record exactly the lines the reader served', async () => {
    const getRunBrief = vi.fn(() => servedBrief(SERVED_BRIEF_BLOCK, BRIEF_TRACE))
    const getCautions = vi.fn(() => servedCautions(CAUTION_BLOCK, CAUTION_TRACE))
    const reader: KnowledgeHintReader = {
      getRunBrief,
      search: () => [],
      read: () => { throw new Error('not used') },
      getCautions,
      getProcedure: () => undefined,
      emitCanaryOutcome: () => {},
    }
    const scripted = makePlanner([
      makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
      makeActionPlan({ action: { type: 'click', ref: 'e1' } }),
    ])
    let planningTurns = 0
    const planner: Planner = {
      plan: (...args) => {
        planningTurns++
        return scripted.plan(...args)
      },
    }

    const result = await executeStep(
      'Click Log in',
      { ...ports([noCautions()]), planner, knowledgeReader: reader },
      makeStepContext({ testName: 'Checkout Flow' }),
    )
    const failedActions = result.evidence?.subActions.filter(({ result: r }) => !r.success)

    expect(result.status).toBe('passed')
    expect(planningTurns).toBe(2)
    expect(failedActions).toHaveLength(1)
    expect(getRunBrief).toHaveBeenCalledTimes(planningTurns)
    expect(getCautions).toHaveBeenCalledTimes(failedActions!.length)
    expect(result.evidence?.retrievalTrace).toEqual({
      schemaVersion: RETRIEVAL_TRACE_SCHEMA_VERSION,
      servedLines: [...BRIEF_TRACE.servedLines, ...CAUTION_TRACE.servedLines],
      truncated: [...BRIEF_TRACE.truncated, ...CAUTION_TRACE.truncated],
    })
    expect(result.evidence?.servedBrief.channel1).toEqual(SERVED_BRIEF_BLOCK.lines)
    expect(result.evidence?.servedBrief.channel3).toEqual([CAUTION_LINE])
    expect(result.evidence?.servedBrief.briefDigest)
      .toBe(computeBriefDigest({ ...result.evidence!.servedBrief, briefDigest: '' }))
  })
})
