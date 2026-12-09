import { describe, expect, it } from 'vitest'
import {
  BINDING_OUTCOME_KEYS,
  readBindingOutcomeMeta,
  type ScreenState,
} from '@vostride/agent-qa-schema'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import {
  buildScreenState,
  createCtrlSession,
  SecretRedactor,
  SecretStore,
  type CtrlSession,
  type InterimNode,
} from '@vostride/agent-qa-ctrl'
import { executeStep } from '../index.js'
import type { StepResult } from '../../result.js'
import type { ActionPlan, Planner, StepContext } from '../types.js'
import { makeLoopPorts, makeStepContext } from './loop-harness.js'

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

function refOf(screen: ScreenState, name: string): string {
  const element = screen.elements.find((candidate) => candidate.name === name)
  if (element?.ref === undefined) throw new Error(`no element named ${name}`)
  return element.ref
}

const PRIOR = screenOf([
  { role: 'button', name: 'Back' },
  { role: 'button', name: 'Next' },
  { role: 'textbox', name: 'Card number' },
])
// A banner is inserted ahead, so every element carries another ref.
const FRESH = screenOf([
  { role: 'button', name: 'Banner' },
  { role: 'button', name: 'Back' },
  { role: 'button', name: 'Next' },
  { role: 'textbox', name: 'Card number' },
])
const PRIOR_NEXT = refOf(PRIOR, 'Next')
const FRESH_NEXT = refOf(FRESH, 'Next')

const OK: ActionResult = { success: true }
const missOn = (ref: string): ActionResult => ({
  success: false,
  error: `Unknown ref "${ref}". Available refs: e1`,
})

// The screen is keyed on whether anything was sent: the page changed under the first send.
function adapter(prior: ScreenState, fresh: ScreenState, results: ActionResult[]): PlatformAdapter {
  const executed: Action[] = []
  return {
    platform: 'android',
    async setup() {},
    async cleanup() {},
    async observe() {
      return executed.length === 0 ? prior : fresh
    },
    async execute(action: Action) {
      const result = results[Math.min(executed.length, results.length - 1)]!
      executed.push(action)
      return result
    },
  }
}

type Answer = (screen: ScreenState, turn: number) => ActionPlan

function plan(action: ActionPlan['action'], stepComplete = true): ActionPlan {
  return { reasoning: 'scripted', action, confidence: 0.9, stepComplete, stepFailed: false }
}

const GIVE_UP: ActionPlan = {
  reasoning: 'giving up',
  action: { type: 'delay', ms: 0 },
  confidence: 0.9,
  stepComplete: false,
  stepFailed: true,
}

// Plans from the screen it is handed, so a re-issued action names whatever ref is there.
function readingPlanner(answer: Answer): Planner {
  let turn = 0
  return {
    async plan(_step, screen) {
      return { plan: answer(screen, turn++) }
    },
  }
}

const clickOn = (name: string): Answer => (screen) =>
  plan({ type: 'click', ref: refOf(screen, name) })

function thenAnswer(second: Answer, first: Answer = clickOn('Next')): Answer {
  return (screen, turn) => (turn === 0 ? first(screen, turn) : second(screen, turn))
}

// The first send misses "Next"; every later send succeeds.
const missThenOk = (): PlatformAdapter => adapter(PRIOR, FRESH, [missOn(PRIOR_NEXT), OK])

const giveUpAfter = (first?: Answer): Planner => readingPlanner(thenAnswer(() => GIVE_UP, first))

const limits = { maxActions: 10, maxPlanningTurns: 10, previousStepCount: 0 }

function run(a: PlatformAdapter, planner: Planner, extra: Record<string, unknown> = {}) {
  return executeStep(
    'Go to the next step',
    makeLoopPorts({ adapter: a, planner, plannerConfig: limits, ...extra }),
    makeStepContext(),
  )
}

function blockOf(result: StepResult, index = 0) {
  return readBindingOutcomeMeta(result.evidence?.subActions[index]?.result)
}

function keysOf(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, into)
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      into.add(key)
      keysOf(child, into)
    }
  }
  return into
}

const DRAG_PRIOR = screenOf([
  { role: 'button', name: 'Card' },
  { role: 'button', name: 'Drop A' },
])
const DRAG_FRESH = screenOf([
  { role: 'button', name: 'Banner' },
  { role: 'button', name: 'Card' },
  { role: 'button', name: 'Promo' },
  { role: 'button', name: 'Drop A' },
])
const CARD = refOf(DRAG_PRIOR, 'Card')
const DROP = refOf(DRAG_PRIOR, 'Drop A')
const BOTH_LANES = { fromRef: refOf(DRAG_FRESH, 'Card'), toRef: refOf(DRAG_FRESH, 'Drop A') }

describe('what a run records of a stale-binding result', () => {
  it('records the proposed ref for each lane after a text-matched miss with one match', async () => {
    const click = await run(missThenOk(), readingPlanner(clickOn('Next')))
    expect(blockOf(click)).toEqual({
      outcome: 'ref-unresolved',
      ref: PRIOR_NEXT,
      inputSent: false,
      proposal: { ref: FRESH_NEXT },
    })

    const drag = await run(
      adapter(DRAG_PRIOR, DRAG_FRESH, [missOn(DROP)]),
      giveUpAfter(() => plan({ type: 'drag', fromRef: CARD, toRef: DROP })),
    )
    expect(blockOf(drag)).toEqual({
      outcome: 'ref-unresolved',
      ref: DROP,
      inputSent: false,
      proposal: BOTH_LANES,
    })
  })

  it('records why nothing is proposed, or neither when the planned element is unknown', async () => {
    const gone = screenOf([
      { role: 'button', name: 'Banner' },
      { role: 'button', name: 'Back' },
    ])
    const absent = await run(adapter(PRIOR, gone, [missOn(PRIOR_NEXT)]), giveUpAfter())
    expect(blockOf(absent)).toEqual({
      outcome: 'ref-unresolved',
      ref: PRIOR_NEXT,
      inputSent: false,
      heal: 'absent',
    })

    const twice = screenOf([
      { role: 'button', name: 'Banner' },
      { role: 'button', name: 'Next' },
      { role: 'button', name: 'Next' },
    ])
    const notUnique = await run(adapter(PRIOR, twice, [missOn(PRIOR_NEXT)]), giveUpAfter())
    expect(blockOf(notUnique)).toEqual({
      outcome: 'ref-unresolved',
      ref: PRIOR_NEXT,
      inputSent: false,
      heal: 'not-unique',
    })

    const unlisted = await run(
      adapter(PRIOR, FRESH, [missOn('e99')]),
      giveUpAfter(() => plan({ type: 'click', ref: 'e99' })),
    )
    expect(blockOf(unlisted)).toEqual({ outcome: 'ref-unresolved', ref: 'e99', inputSent: false })
  })

  it('records why nothing is proposed after a lost binding with no match, and keeps its evidence', async () => {
    const gone = screenOf([
      { role: 'button', name: 'Banner' },
      { role: 'button', name: 'Back' },
    ])
    const lost: ActionResult = {
      success: false,
      error: `binding-lost: ref ${PRIOR_NEXT} is no longer on the page; nothing was sent`,
      metadata: {
        binding: { outcome: 'binding-lost', ref: PRIOR_NEXT, inputSent: false },
        clipboard: [{ source: 'writeText', text: 'ORDER-4471', readBack: 'matched' }],
      },
    }
    const contexts: StepContext[] = []
    const inner = giveUpAfter()
    const planner: Planner = {
      async plan(step, screen, context) {
        contexts.push({ ...context })
        return inner.plan(step, screen, context)
      },
    }
    const result = await run(adapter(PRIOR, gone, [lost]), planner)

    expect(blockOf(result)).toEqual({
      outcome: 'binding-lost',
      ref: PRIOR_NEXT,
      inputSent: false,
      heal: 'absent',
    })
    expect(result.evidence?.subActions[0]?.operationEvidence).toEqual({
      clipboard: [{ source: 'writeText', text: 'ORDER-4471', truncated: false, readBack: 'matched' }],
    })
    expect(contexts[1]!.staleBinding).toContain(
      'On the current screen no element has the same role, exact name and row.',
    )
    expect(contexts[1]!.failureContext).toBeUndefined()
  })

  it('records a refusal as a new document with its proposal, and marks the re-issue on it', async () => {
    const newDocument: ActionResult = {
      success: false,
      error: `stale-observation: ref ${PRIOR_NEXT}; nothing was sent`,
      metadata: { binding: { outcome: 'stale-observation', ref: PRIOR_NEXT, inputSent: false } },
    }
    const result = await run(
      adapter(PRIOR, FRESH, [newDocument, OK]),
      readingPlanner(clickOn('Next')),
    )

    expect(blockOf(result)).toEqual({
      outcome: 'stale-observation',
      ref: PRIOR_NEXT,
      inputSent: false,
      proposal: { ref: FRESH_NEXT },
    })
    expect(result.evidence?.subActions[1]?.plannedAction).toMatchObject({
      type: 'click',
      ref: FRESH_NEXT,
    })
    expect(result.evidence?.subActions[1]?.grounding?.usedProposedRef).toBe(true)
    expect(result.status).toBe('passed')
  })

  it("records a block of the same shape for the gate's ref miss on a live plan", async () => {
    // The drop target is listed but no longer in the ref map, so the gate does not find its ref.
    const unmapped: ScreenState = {
      ...DRAG_PRIOR,
      refMap: Object.fromEntries(Object.entries(DRAG_PRIOR.refMap).filter(([ref]) => ref !== DROP)),
    }
    // The page re-renders while the first plan is made; nothing is sent to it before that.
    const page = { rerendered: false }
    const a: PlatformAdapter = {
      ...adapter(unmapped, DRAG_FRESH, [OK]),
      async observe() {
        return page.rerendered ? DRAG_FRESH : unmapped
      },
    }
    const first: Answer = () => plan({
      type: 'drag',
      fromRef: CARD,
      fromTarget: { role: 'button', name: 'Card' },
      toRef: DROP,
    })
    const inner = giveUpAfter(first)
    const rerendering: Planner = {
      async plan(step, screen, context) {
        const planned = await inner.plan(step, screen, context)
        page.rerendered = true
        return planned
      },
    }
    const result = await run(a, rerendering)

    const refused = result.evidence?.subActions[0]?.result
    expect(refused?.error).toContain('is not in the current screen snapshot')
    expect(blockOf(result)).toEqual({
      outcome: 'ref-unresolved',
      ref: DROP,
      inputSent: false,
      proposal: BOTH_LANES,
    })
  })

  it("marks the next sub-action's grounding when it uses the proposed ref, whatever its verb", async () => {
    const reissued = await run(missThenOk(), readingPlanner(clickOn('Next')))
    expect(reissued.evidence?.subActions[1]?.grounding?.usedProposedRef).toBe(true)

    const longpress: Answer = (screen) => plan({ type: 'longpress', ref: refOf(screen, 'Next') })
    const pressed = await run(missThenOk(), readingPlanner(thenAnswer(longpress)))
    expect(pressed.evidence?.subActions[1]?.plannedAction.type).toBe('longpress')
    expect(pressed.evidence?.subActions[1]?.grounding?.usedProposedRef).toBe(true)
  })

  it('leaves the mark out for another ref, an action with no ref and a declared failure', async () => {
    const otherRef = await run(missThenOk(), readingPlanner(thenAnswer(clickOn('Back'))))
    expect(otherRef.evidence?.subActions[1]?.grounding).toBeDefined()
    expect(otherRef.evidence?.subActions[1]?.grounding).not.toHaveProperty('usedProposedRef')

    const pause: Answer = () => plan({ type: 'delay', ms: 0 })
    const noRef = await run(missThenOk(), readingPlanner(thenAnswer(pause)))
    expect(noRef.evidence?.subActions[1]).toBeDefined()
    expect(noRef.evidence?.subActions[1]).not.toHaveProperty('grounding.usedProposedRef')

    const failsOnNext: Answer = (screen, turn) => ({
      ...clickOn('Next')(screen, turn),
      stepComplete: false,
      stepFailed: true,
    })
    const declared = await run(missThenOk(), readingPlanner(thenAnswer(failsOnNext)))
    expect(declared.evidence?.subActions[1]?.grounding).toBeDefined()
    expect(declared.evidence?.subActions[1]?.grounding).not.toHaveProperty('usedProposedRef')
  })

  it('stores only the block keys, and no observation id, status or decider', async () => {
    const a = missThenOk()
    const inner = createCtrlSession(a)
    const observationIds: string[] = []
    const session: CtrlSession = {
      dispatch: (action, context) => inner.dispatch(action, context),
      async reportRefMiss(action, miss, context) {
        const reported = await inner.reportRefMiss(action, miss, context)
        observationIds.push(reported.staleBinding.observation.id)
        return reported
      },
      observe: (options) => inner.observe(options),
      screenshot: (options) => inner.screenshot(options),
      readDownloadBytes: (sha256) => inner.readDownloadBytes(sha256),
      get operationCaptureSupport() {
        return inner.operationCaptureSupport
      },
    }
    const result = await run(a, readingPlanner(clickOn('Next')), { session })

    const stored = result.evidence?.subActions[0]?.result.metadata?.['binding'] as object
    for (const key of Object.keys(stored)) {
      expect(BINDING_OUTCOME_KEYS as readonly string[]).toContain(key)
    }
    expect(observationIds).toHaveLength(1)
    for (const subAction of result.evidence!.subActions.slice(0, 2)) {
      const keys = keysOf(subAction)
      expect(keys).not.toContain('status')
      expect(keys).not.toContain('decidedBy')
      expect(keys).not.toContain('staleBinding')
      expect(JSON.stringify(subAction)).not.toContain(`"${observationIds[0]}"`)
    }
  })

  it('holds no plain secret in the block or in either sub-action of a fill with a declared secret', async () => {
    const secret = 'zz-4111-secret'
    const fill: Answer = (screen) =>
      plan({ type: 'fill', ref: refOf(screen, 'Card number'), text: secret })
    const result = await run(
      adapter(PRIOR, FRESH, [missOn(refOf(PRIOR, 'Card number')), OK]),
      readingPlanner(fill),
      { secretRedactor: new SecretRedactor(new SecretStore({ CARD: secret })) },
    )

    expect(blockOf(result)?.proposal).toEqual({ ref: refOf(FRESH, 'Card number') })
    expect(result.evidence?.subActions[1]?.grounding?.usedProposedRef).toBe(true)
    expect(JSON.stringify(result.evidence?.subActions[0])).not.toContain(secret)
    expect(JSON.stringify(result.evidence?.subActions[1])).not.toContain(secret)
  })
})
