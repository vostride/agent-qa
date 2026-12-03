// The adapter changes page at the first execute, because the loop's settle needs two equal reads.
import { describe, expect, it, vi } from 'vitest'
import type { ModelMessage } from 'ai'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import {
  buildScreenState,
  createCtrlSession,
  SecretRedactor,
  SecretStore,
  type BindingProposal,
  type CtrlSession,
  type InterimNode,
} from '@vostride/agent-qa-ctrl'
import { APP_OBSERVED_DATA_CLOSE, APP_OBSERVED_DATA_OPEN } from '@vostride/agent-qa-safety'
import type { KnowledgeHintReader } from '../../knowledge-hint-reader.js'
import type { CacheablePlannedAction, CachedPlanValue } from '../../cache/port.js'
import { executeStep } from '../index.js'
import { composeTurnMessages } from '../prompts.js'
import {
  isSameActionOnProposal,
  renderStaleBindingBlock,
  usesProposedRefs,
  type StaleBindingLane,
} from '../stale-binding.js'
import type { StepLimitMeter } from '../step-limits.js'
import { renderStepRecord, type VerifierStepRecord } from '../step-record.js'
import type { ActionPlan, Planner, StepContext, Verifier } from '../types.js'
import { scriptedVerification } from '../../testing/condition-verdicts.js'
import { makeLoopPorts, makeStepContext } from './loop-harness.js'
import { servedBrief, servedCautions } from './fixtures/served-trace.js'
import { el, screen } from './fixtures/saved-path.js'

function screenOf(nodes: InterimNode[]): ScreenState {
  return buildScreenState({
    platform: 'android',
    nodes: nodes.map((node, i) => ({
      bounds: { x: 0, y: i * 60, width: 400, height: 50 },
      ...node,
    })),
    viewport: { width: 400, height: 800 },
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 400, contentHeight: 800 },
    coordSpace: 'viewport',
    timestamp: 0,
  }).state
}

function refNamed(screen: ScreenState, name: string): string {
  const element = screen.elements.find((candidate) => candidate.name === name)
  if (element === undefined) throw new Error(`no element named ${name}`)
  return element.ref
}

const PRIOR = screenOf([
  { role: 'button', name: 'Back' },
  { role: 'button', name: 'Next' },
])
// A banner is inserted ahead, so the fresh "Next" carries another ref.
const FRESH = screenOf([
  { role: 'button', name: 'Banner' },
  { role: 'button', name: 'Back' },
  { role: 'button', name: 'Next' },
])
const FRESH_NEXT = refNamed(FRESH, 'Next')
const PRIOR_NEXT = refNamed(PRIOR, 'Next')

const unknownRef = (ref: string): string => `Unknown ref "${ref}". Available refs: e1`
const missOn = (ref: string): ActionResult => ({ success: false, error: unknownRef(ref) })
const UNKNOWN_REF = unknownRef(PRIOR_NEXT)
const MISS = missOn(PRIOR_NEXT)
const OK: ActionResult = { success: true }

type RecordingAdapter = PlatformAdapter & { executed: Action[] }

function adapter(
  prior: ScreenState,
  fresh: ScreenState,
  results: ActionResult[],
  overrides: Partial<PlatformAdapter> = {},
): RecordingAdapter {
  const executed: Action[] = []
  return {
    executed,
    platform: 'android',
    async setup() {},
    async cleanup() {},
    async observe() {
      return executed.length === 0 ? prior : fresh
    },
    async screenshot() {
      return Buffer.from(executed.length === 0 ? 'prior screen' : 'fresh screen')
    },
    async execute(action: Action) {
      const result = results[Math.min(executed.length, results.length - 1)]!
      executed.push(action)
      return result
    },
    ...overrides,
  }
}

function plan(action: ActionPlan['action'], stepComplete = true): ActionPlan {
  return { reasoning: 'scripted', action, confidence: 0.9, stepComplete, stepFailed: false }
}

const clickNext = plan({ type: 'click', ref: PRIOR_NEXT })
const clickFreshNext = plan({ type: 'click', ref: FRESH_NEXT })

interface Turn {
  screen: ScreenState
  context: StepContext
}

function recordingPlanner(
  turns: ActionPlan[],
  log?: string[],
): Planner & { turns: Turn[] } {
  const seen: Turn[] = []
  return {
    turns: seen,
    async plan(_step: string, screen: ScreenState, context: StepContext) {
      log?.push('plan')
      seen.push({ screen, context: { ...context } })
      return { plan: turns[Math.min(seen.length - 1, turns.length - 1)]! }
    },
  }
}

// Logs each call the loop makes through the session, in order.
function loggedSession(inner: CtrlSession, log: string[]): CtrlSession {
  return {
    async dispatch(action, context) {
      log.push('dispatch')
      return inner.dispatch(action, context)
    },
    async reportRefMiss(action, miss, context) {
      log.push('reportRefMiss')
      return inner.reportRefMiss(action, miss, context)
    },
    async observe(options) {
      log.push('observe')
      return inner.observe(options)
    },
    async screenshot(options) {
      log.push('screenshot')
      return inner.screenshot(options)
    },
    readDownloadBytes: (sha256) => inner.readDownloadBytes(sha256),
    get operationCaptureSupport() {
      return inner.operationCaptureSupport
    },
  }
}

const limits = { maxActions: 10, maxPlanningTurns: 10, previousStepCount: 0 }

async function run(
  a: RecordingAdapter,
  planner: Planner,
  extra: Record<string, unknown> = {},
) {
  return executeStep(
    'Go to the next step',
    makeLoopPorts({ adapter: a, planner, plannerConfig: limits, ...extra }),
    makeStepContext(),
  )
}

function textOf(message: ModelMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : message.content.map((p) => ('text' in p && typeof p.text === 'string' ? p.text : '')).join('')
}

function turnText(turn: Turn): string {
  return composeTurnMessages(turn.context, turn.screen).map(textOf).join('\n')
}

const unmasked = (value: string): string => value

function nextLane(ref: string, screen: ScreenState): StaleBindingLane {
  const element = screen.elements.find((candidate) => candidate.ref === ref)!
  return { lane: 'ref', ref, element: { role: element.role, name: element.name } }
}

function knowledgeReader(): KnowledgeHintReader & { getCautions: ReturnType<typeof vi.fn> } {
  const getCautions = vi.fn((_anchors: unknown, _budget?: unknown) =>
    servedCautions({ cautions: [], budgetUsed: 0, admissions: [] }),
  )
  return {
    getRunBrief: () =>
      servedBrief({ tiers: { L0: '', L1: '', L2: '' }, lines: [], truncation: '', admissions: [] }),
    search: () => [],
    read: () => {
      throw new Error('not used')
    },
    getCautions,
    getProcedure: () => undefined,
    emitCanaryOutcome: () => {},
  }
}

const BUDGETS = { brief: 64, searchResults: 64, caution: 24, readBody: 64, recordCap: 8 }

describe('a ref the adapter cannot find goes to one planning turn', () => {
  it('sends nothing more and plans once on the screen the core returned, with its image', async () => {
    const log: string[] = []
    const a = adapter(PRIOR, FRESH, [MISS, OK])
    const planner = recordingPlanner([clickNext, clickFreshNext], log)
    const session = loggedSession(createCtrlSession(a), log)
    const result = await run(a, planner, { session })

    expect(log.filter((call) => call === 'reportRefMiss')).toEqual(['reportRefMiss'])
    expect(a.executed).toEqual([
      { type: 'click', ref: PRIOR_NEXT },
      { type: 'click', ref: FRESH_NEXT },
    ])
    const firstPlan = log.indexOf('plan')
    const replan = log.indexOf('plan', firstPlan + 1)
    expect(log.slice(firstPlan, replan).filter((call) => call === 'dispatch')).toEqual(['dispatch'])
    expect(planner.turns).toHaveLength(2)
    expect(planner.turns[1]!.screen.elements).toEqual(FRESH.elements)
    expect(planner.turns[1]!.context.screenshot).toEqual(Buffer.from('fresh screen'))
    expect(result.status).toBe('passed')
  })

  it('observes nothing between the core returning and the planning turn', async () => {
    const log: string[] = []
    const a = adapter(PRIOR, FRESH, [MISS, OK])
    const planner = recordingPlanner([clickNext, clickFreshNext], log)
    await run(a, planner, { session: loggedSession(createCtrlSession(a), log) })

    const missAt = log.indexOf('reportRefMiss')
    const planAt = log.indexOf('plan', missAt)
    expect(missAt).toBeGreaterThan(0)
    expect(log.slice(missAt + 1, planAt)).toEqual(['screenshot'])
  })

  it('debits the failed send and the re-issued action, and two planning calls', async () => {
    const a = adapter(PRIOR, FRESH, [MISS, OK])
    const result = await run(a, recordingPlanner([clickNext, clickFreshNext]))

    expect(result.status).toBe('passed')
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 2, planningCallsUsed: 2 })
  })

  it('reads no cache entry and replays no procedure step on the turn after the miss', async () => {
    let gets = 0
    const cachedNext: CachedPlanValue = {
      plannedActions: [{ type: 'click' } as unknown as CacheablePlannedAction],
      groundedLocator: [{ role: 'button', name: 'Next' }],
      completesStep: true,
    }
    const cache = {
      async get() {
        return gets++ === 0 ? null : cachedNext
      },
      async set() {},
      async invalidate() {},
    }
    const a = adapter(PRIOR, FRESH, [MISS, OK])
    const planner = recordingPlanner([clickNext, clickFreshNext])
    const result = await run(a, planner, { cache })

    expect(gets).toBe(1)
    expect(planner.turns).toHaveLength(2)
    expect(result.evidence?.cacheStatus).toBe('miss')
    expect(result.evidence?.planSource?.kind).not.toBe('procedure-replay')
  })

  it('keeps the failed send in the refused sub-action, with the core binding block', async () => {
    const records: VerifierStepRecord[] = []
    const verifier: Verifier = {
      async verify(...args: Parameters<Verifier['verify']>) {
        const [step, , after, action] = args
        records.push(args[10]!)
        return {
          verification: scriptedVerification({ step, after, action, pass: true, reasoning: 'ok' }),
        }
      },
    }
    const a = adapter(PRIOR, FRESH, [MISS, OK])
    const result = await run(a, recordingPlanner([clickNext, clickFreshNext]), { verifier })

    const refused = result.evidence?.subActions[0]?.result
    expect(refused?.success).toBe(false)
    expect(refused?.error).toBe(UNKNOWN_REF)
    expect(refused?.metadata?.['binding']).toEqual({
      outcome: 'ref-unresolved',
      ref: PRIOR_NEXT,
      inputSent: false,
      proposal: { ref: FRESH_NEXT },
    })
    const lines = renderStepRecord(records.at(-1)!).actions
    expect(lines).toContain(
      `1. click on ref="${PRIOR_NEXT}" (button "Next") → refused (nothing was sent)`,
    )
    expect(records.at(-1)!.actions.at(-1)?.action).toEqual({ type: 'click', ref: FRESH_NEXT })
  })

  it('handles a second miss in a row like the first', async () => {
    const log: string[] = []
    const a = adapter(PRIOR, FRESH, [MISS, MISS, OK])
    const planner = recordingPlanner([clickNext, clickFreshNext, clickFreshNext], log)
    const result = await run(a, planner, { session: loggedSession(createCtrlSession(a), log) })

    expect(planner.turns).toHaveLength(3)
    expect(log.filter((call) => call === 'reportRefMiss')).toHaveLength(2)
    expect(a.executed).toHaveLength(3)
    expect(planner.turns[2]!.context.staleBinding).toContain('Sub-action 2 named ref')
    expect(result.status).toBe('passed')
  })

  it('hands a timeout, a miss with no ref and a rejection the failure context, no block', async () => {
    const timeout = 'Timeout 30000ms exceeded waiting for locator'
    const timedOut = recordingPlanner([clickNext, clickFreshNext])
    await run(adapter(PRIOR, FRESH, [{ success: false, error: timeout }, OK]), timedOut)
    expect(timedOut.turns[1]!.context.failureContext).toBe(
      `Sub-action 1 failed: ${timeout}\n`
        + `Failed action: {"type":"click","ref":"${PRIOR_NEXT}"}\n`
        + 'Adapt your approach — try a different element or strategy.',
    )
    expect(timedOut.turns[1]!.context.staleBinding).toBeUndefined()

    const noRef = recordingPlanner([plan({ type: 'scroll', direction: 'down' }), clickFreshNext])
    await run(adapter(PRIOR, FRESH, [MISS, OK]), noRef)
    expect(noRef.turns[1]!.context.failureContext).toBe(
      `Sub-action 1 failed: ${UNKNOWN_REF}\n`
        + 'Failed action: {"type":"scroll","direction":"down"}\n'
        + 'Adapt your approach — try a different element or strategy.',
    )
    expect(noRef.turns[1]!.context.staleBinding).toBeUndefined()

    let verdicts = 0
    const rejectingVerifier: Verifier = {
      async verify(...args: Parameters<Verifier['verify']>) {
        const [step, , after, action] = args
        const pass = verdicts++ > 0
        const reasoning = 'Not done yet'
        return { verification: scriptedVerification({ step, after, action, pass, reasoning }) }
      },
    }
    const rejected = recordingPlanner([clickNext, clickFreshNext])
    await run(adapter(PRIOR, FRESH, [OK]), rejected, { verifier: rejectingVerifier })
    expect(rejected.turns[1]!.context.failureContext).toBe(
      'Sub-action 1 did not accomplish the goal: Not met: "Go to the next step" (Not done yet)\n'
        + 'Adapt your approach — try a different element or strategy.',
    )
    expect(rejected.turns[1]!.context.staleBinding).toBeUndefined()
  })

  it('shows the block for exactly one turn, with no failure context and no steer away', async () => {
    const a = adapter(PRIOR, FRESH, [MISS, OK, OK])
    const planner = recordingPlanner([
      clickNext,
      plan({ type: 'click', ref: FRESH_NEXT }, false),
      clickFreshNext,
    ])
    await run(a, planner)

    const proposal: BindingProposal = {
      kind: 'proposed',
      refs: { ref: FRESH_NEXT as never },
      rowsCompared: false,
    }
    const replan = planner.turns[1]!
    expect(replan.context.staleBinding).toBe(
      renderStaleBindingBlock({
        subActionNumber: 1,
        action: { type: 'click', ref: PRIOR_NEXT } as never,
        lanes: [nextLane(PRIOR_NEXT, PRIOR)],
        proposal,
        mask: unmasked,
      }),
    )
    expect(replan.context.failureContext).toBeUndefined()
    const text = turnText(replan)
    expect(text).toContain(replan.context.staleBinding!)
    expect(text.toLowerCase()).not.toContain('try a different element')
    expect(text).not.toContain('PREVIOUS ATTEMPT FAILED')
    expect(planner.turns[2]!.context.staleBinding).toBeUndefined()
  })

  it('quotes the planned element inside the app-observed-data wrapper and masks a secret', async () => {
    const secret = 'zz-secret-label'
    const prior = screenOf([
      { role: 'button', name: 'Back' },
      { role: 'textbox', name: `Card for ${secret}` },
    ])
    const fresh = screenOf([
      { role: 'button', name: 'Banner' },
      { role: 'button', name: 'Back' },
      { role: 'textbox', name: `Card for ${secret}` },
    ])
    const priorRef = refNamed(prior, `Card for ${secret}`)
    const a = adapter(prior, fresh, [missOn(priorRef)])
    const planner = recordingPlanner([
      plan({ type: 'fill', ref: priorRef, value: secret }),
      { ...clickNext, stepComplete: false, stepFailed: true },
    ])
    await run(a, planner, {
      secretRedactor: new SecretRedactor(new SecretStore({ CARD_LABEL: secret })),
    })

    const block = planner.turns[1]!.context.staleBinding!
    expect(block).not.toContain(secret)
    expect(block).toContain('"value":"[secret:CARD_LABEL]"')
    const wrapped = block.slice(
      block.indexOf(APP_OBSERVED_DATA_OPEN),
      block.indexOf(APP_OBSERVED_DATA_CLOSE),
    )
    expect(wrapped).toContain(`ref ${priorRef}: textbox "Card for [secret:CARD_LABEL]"`)
    expect(turnText(planner.turns[1]!)).toContain(wrapped)
  })

  it('proposes both lanes of a drag whose drop target the adapter cannot find', async () => {
    const prior = screenOf([
      { role: 'button', name: 'Card' },
      { role: 'button', name: 'Drop A' },
    ])
    const fresh = screenOf([
      { role: 'button', name: 'Banner' },
      { role: 'button', name: 'Card' },
      { role: 'button', name: 'Promo' },
      { role: 'button', name: 'Drop A' },
    ])
    const from = refNamed(prior, 'Card')
    const to = refNamed(prior, 'Drop A')
    const a = adapter(prior, fresh, [missOn(to)])
    const planner = recordingPlanner([
      plan({ type: 'drag', fromRef: from, toRef: to }),
      { ...clickNext, stepComplete: false, stepFailed: true },
    ])
    const result = await run(a, planner)

    expect(a.executed).toHaveLength(1)
    const proposal = { fromRef: refNamed(fresh, 'Card'), toRef: refNamed(fresh, 'Drop A') }
    expect(result.evidence?.subActions[0]?.result.metadata?.['binding']).toMatchObject({ proposal })
    expect(planner.turns[1]!.context.staleBinding).toContain(
      `fromRef → ${proposal.fromRef}, toRef → ${proposal.toRef}.`,
    )
  })

  it('ends the step as cancelled when the run is cancelled during the fresh observe', async () => {
    const controller = new AbortController()
    const a = adapter(PRIOR, FRESH, [MISS])
    a.observe = async () => {
      if (a.executed.length === 0) return PRIOR
      controller.abort()
      return new Promise<ScreenState>(() => {})
    }
    const planner = recordingPlanner([clickNext])
    const result = await run(a, planner, { abortSignal: controller.signal })

    expect(result.status).toBe('cancelled')
    expect(planner.turns).toHaveLength(1)
  })

  it('rejects the step when the fresh observe fails for any other reason', async () => {
    const a = adapter(PRIOR, FRESH, [MISS])
    a.observe = async () => {
      if (a.executed.length === 0) return PRIOR
      throw new Error('device went away')
    }
    await expect(run(a, recordingPlanner([clickNext]))).rejects.toThrow('device went away')
  })

  it('holds the caution lookup while a proposal is pending, and makes it at once without one', async () => {
    const proposed = knowledgeReader()
    await run(adapter(PRIOR, FRESH, [MISS, OK]), recordingPlanner([clickNext, clickFreshNext]), {
      knowledgeReader: proposed,
      knowledgeBudgets: BUDGETS,
    })
    expect(proposed.getCautions).not.toHaveBeenCalled()

    const gone = screenOf([
      { role: 'button', name: 'Banner' },
      { role: 'button', name: 'Back' },
    ])
    const absent = knowledgeReader()
    const backOnGone = plan({ type: 'click', ref: refNamed(gone, 'Back') })
    await run(adapter(PRIOR, gone, [MISS, OK]), recordingPlanner([clickNext, backOnGone]), {
      knowledgeReader: absent,
      knowledgeBudgets: BUDGETS,
    })
    expect(absent.getCautions).toHaveBeenCalledOnce()
  })
})

const DRAG_PRIOR = screenOf([
  { role: 'button', name: 'Card' },
  { role: 'button', name: 'Drop A' },
])
const CARD = refNamed(DRAG_PRIOR, 'Card')
const DROP = refNamed(DRAG_PRIOR, 'Drop A')
// The drop target is listed but no longer in the ref map, so the gate does not find its ref.
const UNMAPPED: ScreenState = {
  ...DRAG_PRIOR,
  refMap: Object.fromEntries(Object.entries(DRAG_PRIOR.refMap).filter(([ref]) => ref !== DROP)),
}
const DRAG_FRESH = screenOf([
  { role: 'button', name: 'Banner' },
  { role: 'button', name: 'Card' },
  { role: 'button', name: 'Promo' },
  { role: 'button', name: 'Drop A' },
])
const GATE_MISS = `Ref "${DROP}" is not in the current screen snapshot for tool "drag".`

// The gate grounds fromRef by its ref, and a bare toRef has no target to fall back on.
const dragOntoDrop = plan({
  type: 'drag',
  fromRef: CARD,
  fromTarget: { role: 'button', name: 'Card' },
  toRef: DROP,
})
const reissued = plan({
  type: 'drag',
  fromRef: refNamed(DRAG_FRESH, 'Card'),
  toRef: refNamed(DRAG_FRESH, 'Drop A'),
})

// The page re-renders while the first plan is made; nothing is sent to it before that.
function gateRun(
  prior: ScreenState,
  turns: ActionPlan[] = [dragOntoDrop, reissued],
  extra: Record<string, unknown> = {},
) {
  const page = { rerendered: false }
  const a = adapter(prior, DRAG_FRESH, [OK], {
    async observe() {
      return page.rerendered ? DRAG_FRESH : prior
    },
  })
  const sentAtPlan: number[] = []
  const debitedAtPlan: number[] = []
  const planner = recordingPlanner(turns)
  const rerendering: Planner = {
    async plan(step, screen, context) {
      sentAtPlan.push(a.executed.length)
      debitedAtPlan.push((context.planningCallGate as StepLimitMeter).snapshot().actionsUsed)
      const planned = await planner.plan(step, screen, context)
      page.rerendered = true
      return planned
    },
  }
  const misses: string[] = []
  const inner = createCtrlSession(a)
  const session: CtrlSession = {
    ...loggedSession(inner, []),
    async reportRefMiss(action, miss, context) {
      misses.push(miss.error)
      return inner.reportRefMiss(action, miss, context)
    },
  }
  return {
    a,
    planner,
    sentAtPlan,
    debitedAtPlan,
    misses,
    result: run(a, rerendering, { session, ...extra }),
  }
}

type AdapterBindingOutcome = 'binding-lost' | 'binding-changed' | 'stale-observation' | 'frame-detached'

const refusedAs = (outcome: AdapterBindingOutcome): ActionResult => ({
  success: false,
  error: `${outcome}: ref ${PRIOR_NEXT}; nothing was sent`,
  metadata: { binding: { outcome, ref: PRIOR_NEXT, inputSent: false } },
})

describe('a binding the adapter finds lost or changed goes to one planning turn', () => {
  it.each(['binding-lost', 'binding-changed'] as const)(
    'after %s sends nothing more and plans once on the observation the dispatch returned',
    async (outcome) => {
      const log: string[] = []
      const a = adapter(PRIOR, FRESH, [refusedAs(outcome), OK])
      const planner = recordingPlanner([clickNext, clickFreshNext], log)
      const result = await run(a, planner, { session: loggedSession(createCtrlSession(a), log) })

      expect(a.executed).toEqual([
        { type: 'click', ref: PRIOR_NEXT },
        { type: 'click', ref: FRESH_NEXT },
      ])
      const firstPlan = log.indexOf('plan')
      const sentAt = log.indexOf('dispatch', firstPlan)
      const replan = log.indexOf('plan', firstPlan + 1)
      expect(log.slice(sentAt + 1, replan)).toEqual(['screenshot'])
      expect(log).not.toContain('reportRefMiss')
      expect(planner.turns).toHaveLength(2)
      expect(planner.turns[1]!.screen.elements).toEqual(FRESH.elements)
      expect(planner.turns[1]!.context.screenshot).toEqual(Buffer.from('fresh screen'))
      expect(planner.turns[1]!.context.failureContext).toBeUndefined()
      expect(planner.turns[1]!.context.staleBinding).toContain(
        `Sub-action 1 named ref ${PRIOR_NEXT}.`,
      )
      expect(result.evidence?.subActions[0]?.result.metadata?.['binding']).toEqual({
        outcome,
        ref: PRIOR_NEXT,
        inputSent: false,
        proposal: { ref: FRESH_NEXT },
      })
      expect(result.evidence?.subActions[1]?.grounding?.usedProposedRef).toBe(true)
      expect(result.status).toBe('passed')
    },
  )

  it.each(['stale-observation', 'frame-detached'] as const)(
    'leaves %s to the ordinary failure context, with no fresh observation and no block',
    async (outcome) => {
      const log: string[] = []
      const a = adapter(PRIOR, FRESH, [refusedAs(outcome), OK])
      const planner = recordingPlanner([clickNext, clickFreshNext], log)
      const result = await run(a, planner, { session: loggedSession(createCtrlSession(a), log) })

      const firstPlan = log.indexOf('plan')
      const sentAt = log.indexOf('dispatch', firstPlan)
      const replan = log.indexOf('plan', firstPlan + 1)
      expect(log.slice(sentAt + 1, replan)).toEqual(['screenshot', 'observe'])
      expect(planner.turns[1]!.context.staleBinding).toBeUndefined()
      expect(planner.turns[1]!.context.failureContext).toBe(
        `Sub-action 1 failed: ${outcome}: ref ${PRIOR_NEXT}; nothing was sent\n`
          + `Failed action: {"type":"click","ref":"${PRIOR_NEXT}"}\n`
          + 'Adapt your approach — try a different element or strategy.',
      )
      expect(result.evidence?.subActions[0]?.result.metadata?.['binding']).toEqual({
        outcome,
        ref: PRIOR_NEXT,
        inputSent: false,
      })
    },
  )
})

describe('a ref the gate does not find goes to one planning turn', () => {
  it('sends nothing, debits nothing and plans once on the screen the core returned', async () => {
    const run = gateRun(UNMAPPED)
    const result = await run.result

    expect(run.misses).toEqual([GATE_MISS])
    expect(run.sentAtPlan).toEqual([0, 0])
    expect(run.debitedAtPlan).toEqual([0, 0])
    expect(run.planner.turns).toHaveLength(2)
    expect(run.planner.turns[1]!.screen.elements).toEqual(DRAG_FRESH.elements)
    expect(result.status).toBe('passed')
  })

  it("records the core's result for the refused sub-action", async () => {
    const records: VerifierStepRecord[] = []
    const verifier: Verifier = {
      async verify(...args: Parameters<Verifier['verify']>) {
        const [step, , after, action] = args
        records.push(args[10]!)
        return {
          verification: scriptedVerification({ step, after, action, pass: true, reasoning: 'ok' }),
        }
      },
    }
    const result = await gateRun(UNMAPPED, undefined, { verifier }).result

    const refused = result.evidence?.subActions[0]?.result
    expect(refused?.success).toBe(false)
    expect(refused?.error).toBe(GATE_MISS)
    expect(refused?.metadata?.['binding']).toMatchObject({
      outcome: 'ref-unresolved',
      inputSent: false,
    })
    expect(renderStepRecord(records.at(-1)!).actions).toContain(
      `1. drag from ref="${CARD}" to ref="${DROP}" → refused (nothing was sent): ${GATE_MISS}`,
    )
  })

  it('proposes the one match for a listed element and says an unlisted one cannot be compared', async () => {
    const listed = gateRun(UNMAPPED)
    const listedResult = await listed.result
    const proposal = {
      fromRef: refNamed(DRAG_FRESH, 'Card'),
      toRef: refNamed(DRAG_FRESH, 'Drop A'),
    }
    expect(listedResult.evidence?.subActions[0]?.result.metadata?.['binding']).toMatchObject({
      proposal,
    })
    const freshRefs = listed.planner.turns[1]!.screen.elements.map((element) => element.ref)
    expect(freshRefs).toEqual(expect.arrayContaining(Object.values(proposal)))
    expect(listed.planner.turns[1]!.context.staleBinding).toContain(
      `fromRef → ${proposal.fromRef}, toRef → ${proposal.toRef}.`,
    )

    const unlisted = screenOf([{ role: 'button', name: 'Card' }])
    const neither = gateRun(unlisted)
    const neitherResult = await neither.result
    const binding = neitherResult.evidence?.subActions[0]?.result.metadata?.['binding']
    expect(binding).not.toHaveProperty('proposal')
    expect(binding).not.toHaveProperty('heal')
    expect(neither.planner.turns[1]!.context.staleBinding).toContain(
      'The element the action named could not be compared with the current screen.',
    )
  })

  it('costs one action and two planning calls when the re-issued drag succeeds', async () => {
    const run = gateRun(UNMAPPED)
    const result = await run.result

    expect(run.a.executed).toEqual([reissued.action])
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 1, planningCallsUsed: 2 })
  })
})

const act = (fields: Record<string, unknown>): Action => fields as unknown as Action
const ON_E7 = { ref: 'e7' } as Parameters<typeof usesProposedRefs>[1]

describe('the same action on the proposed ref', () => {
  it('counts a click re-issued on the proposed ref as the same action', () => {
    expect(
      isSameActionOnProposal(
        act({ type: 'click', ref: 'e2' }),
        act({ type: 'click', ref: 'e7' }),
        ON_E7,
      ),
    ).toBe(true)
  })

  it('does not compare the element description or the stated target', () => {
    expect(
      isSameActionOnProposal(
        act({
          type: 'fill',
          ref: 'e2',
          text: 'Ada',
          elementDescription: 'the name field',
          target: { role: 'textbox', name: 'Name' },
        }),
        act({
          type: 'fill',
          ref: 'e7',
          text: 'Ada',
          elementDescription: 'Name input, first row',
          target: { role: 'textbox', name: 'Full name' },
        }),
        ON_E7,
      ),
    ).toBe(true)
  })

  it('counts a fill on the proposed ref with another text as another action', () => {
    expect(
      isSameActionOnProposal(
        act({ type: 'fill', ref: 'e2', text: 'Ada' }),
        act({ type: 'fill', ref: 'e7', text: 'Grace' }),
        ON_E7,
      ),
    ).toBe(false)
  })

  it('counts a double-click on the proposed ref as another action', () => {
    expect(
      isSameActionOnProposal(
        act({ type: 'click', ref: 'e2' }),
        act({ type: 'doubleClick', ref: 'e7' }),
        ON_E7,
      ),
    ).toBe(false)
  })

  it('counts a click on another ref as another action', () => {
    expect(
      isSameActionOnProposal(
        act({ type: 'click', ref: 'e2' }),
        act({ type: 'click', ref: 'e8' }),
        ON_E7,
      ),
    ).toBe(false)
  })

  it('counts a drag as the same action only with both lanes on the proposed refs', () => {
    const refs = { fromRef: 'e31', toRef: 'e40' } as Parameters<typeof usesProposedRefs>[1]
    const refused = act({ type: 'drag', fromRef: 'e3', toRef: 'e9' })
    expect(
      isSameActionOnProposal(refused, act({ type: 'drag', fromRef: 'e31', toRef: 'e40' }), refs),
    ).toBe(true)
    expect(
      isSameActionOnProposal(refused, act({ type: 'drag', fromRef: 'e3', toRef: 'e40' }), refs),
    ).toBe(false)
    expect(
      isSameActionOnProposal(refused, act({ type: 'drag', fromRef: 'e31', toRef: 'e9' }), refs),
    ).toBe(false)
  })

  it('says a double-click on the proposed ref uses the proposed ref', () => {
    expect(usesProposedRefs(act({ type: 'doubleClick', ref: 'e7' }), ON_E7)).toBe(true)
  })

  it('says an action with no ref does not use the proposed ref', () => {
    expect(usesProposedRefs(act({ type: 'scroll', direction: 'down' }), ON_E7)).toBe(false)
  })
})

const STEP_ONE = screen('https://wizard.test/signup', [
  el('e1', 'heading', 'Step 1 of 3', 40),
  el('e2', 'textbox', 'Name', 120),
  el('e3', 'button', 'Next', 240),
])
// Step 2's Next is another element with the same role and name.
const STEP_TWO = screen('https://wizard.test/signup', [
  el('e4', 'heading', 'Step 2 of 3', 40),
  el('e5', 'textbox', 'Company', 120),
  el('e6', 'button', 'Next', 240),
])
const STEP_ONE_NEXT = refNamed(STEP_ONE, 'Next')
const STEP_TWO_NEXT = refNamed(STEP_TWO, 'Next')
const COMPANY = refNamed(STEP_TWO, 'Company')

const clickStepOneNext = plan({ type: 'click', ref: STEP_ONE_NEXT }, false)
const fillCompany = plan({ type: 'fill', ref: COMPANY, text: 'Acme' })
const clickStepTwoNext = plan({ type: 'click', ref: STEP_TWO_NEXT })

type WizardAdapter = PlatformAdapter & { sent: Action[]; accepted: Action[] }

// The wizard moves to step 2 by itself between the observation and the first dispatch.
function wizard(): WizardAdapter {
  const sent: Action[] = []
  const accepted: Action[] = []
  return {
    sent,
    accepted,
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      return sent.length === 0 ? STEP_ONE : STEP_TWO
    },
    async execute(action: Action) {
      sent.push(action)
      if (sent.length === 1) {
        return {
          success: false,
          error: `binding-lost: ref ${STEP_ONE_NEXT}; nothing was sent`,
          metadata: { binding: { outcome: 'binding-lost', ref: STEP_ONE_NEXT, inputSent: false } },
        }
      }
      accepted.push(action)
      return OK
    },
  }
}

interface WizardTurn {
  sent: Action[]
  accepted: Action[]
  screen: ScreenState
  staleBinding: string | undefined
}

async function runWizard(second: ActionPlan) {
  const a = wizard()
  const turns: WizardTurn[] = []
  const scripted = [clickStepOneNext, second]
  const planner: Planner = {
    async plan(_step, handed, context) {
      turns.push({
        sent: [...a.sent],
        accepted: [...a.accepted],
        screen: handed,
        staleBinding: context.staleBinding,
      })
      return { plan: scripted[Math.min(turns.length - 1, scripted.length - 1)]! }
    },
  }
  const result = await executeStep(
    'Fill in the wizard',
    makeLoopPorts({ adapter: a, planner, plannerConfig: limits }),
    makeStepContext(),
  )
  return { a, turns, result }
}

describe('a wizard whose Next is replaced before dispatch', () => {
  it('sends nothing past the refusal before the planner is handed step 2, and never its Next', async () => {
    const { a, turns, result } = await runWizard(fillCompany)

    expect(turns).toHaveLength(2)
    expect(turns[1]!.sent).toEqual([{ type: 'click', ref: STEP_ONE_NEXT }])
    expect(turns[1]!.accepted).toEqual([])
    expect(turns[1]!.screen.elements).toEqual(STEP_TWO.elements)
    expect(turns[1]!.staleBinding).toContain(
      `exactly one element has the same role and exact name: ref ${STEP_TWO_NEXT}. `
        + 'Neither element is in a row, so nothing else was compared: it may be a different '
        + 'element.',
    )
    expect(a.accepted).toEqual([fillCompany.action])
    expect(a.accepted.filter((action) => 'ref' in action && action.ref === STEP_TWO_NEXT)).toEqual(
      [],
    )
    expect(result.status).toBe('passed')
  })

  it("sends the proposed Next once, as the planner's own decision", async () => {
    const { a, turns, result } = await runWizard(clickStepTwoNext)

    expect(turns).toHaveLength(2)
    expect(turns[1]!.accepted).toEqual([])
    expect(turns[1]!.staleBinding).toContain(`ref ${STEP_TWO_NEXT}`)
    expect(a.sent).toEqual([
      { type: 'click', ref: STEP_ONE_NEXT },
      { type: 'click', ref: STEP_TWO_NEXT },
    ])
    expect(a.accepted).toEqual([{ type: 'click', ref: STEP_TWO_NEXT }])
    expect(result.status).toBe('passed')
  })
})
