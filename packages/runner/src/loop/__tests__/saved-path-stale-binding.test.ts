import { describe, expect, it } from 'vitest'
import type {
  ProcedureGuardTarget,
  ScreenState,
  ToolExchangeEvidence,
} from '@vostride/agent-qa-schema'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { ProcedureFlowCarry } from '../ports.js'
import type { ActionPlan, Planner, PlanResult } from '../types.js'
import { executeStep } from '../index.js'
import { makeActionPlan, makeLoopPorts, makeStepContext, makeVerifier } from './loop-harness.js'
import {
  el,
  forgetCalls,
  outcomeOf,
  planOnScreen,
  recordingCache,
  replacedBeforeDispatch,
  runStep,
  screen,
  scriptedPlanner,
  silentPlanner,
} from './fixtures/saved-path.js'
import {
  INVOICES,
  PROCEDURE_ID,
  invoiceScreen,
  link,
  openInvoiceBody,
  procedureReader,
} from './fixtures/saved-procedure.js'

interface FirstResult {
  name: string
  result: (ref: string, fresh: ScreenState) => ActionResult
  moving: {
    cached: { plannerCalls: number; subActions: number; cacheStatus: 'hit' | 'miss' }
    procedure: { plannerCalls: number; subActions: number }
  }
}

const BINDING_LOST: FirstResult = {
  name: 'a binding-lost refusal',
  result: (ref) => ({
    success: false,
    error: `binding-lost: ref ${ref} — the observed element is no longer on the page; nothing was sent`,
    metadata: { binding: { outcome: 'binding-lost', ref, inputSent: false } },
  }),
  moving: {
    cached: { plannerCalls: 0, subActions: 1, cacheStatus: 'hit' },
    procedure: { plannerCalls: 0, subActions: 1 },
  },
}

const UNKNOWN_REF: FirstResult = {
  name: 'an unknown-ref failure text',
  result: (ref, fresh) => ({
    success: false,
    error: `Unknown ref "${ref}". Available refs: ${fresh.elements.map((e) => e.ref).join(', ')}`,
  }),
  moving: {
    // The entry is kept, but the re-issued turn is live, so the step is not served from cache.
    cached: { plannerCalls: 1, subActions: 2, cacheStatus: 'miss' },
    procedure: { plannerCalls: 0, subActions: 1 },
  },
}

const DRAFT = 'https://notes.test/draft'

function draft(saveRef: string): ScreenState {
  return screen(DRAFT, [
    el('e1', 'textbox', 'Title', 120, 'Plan'),
    el(saveRef, 'button', 'Save', 240),
  ])
}

const SAVED = screen('https://notes.test/saved', [el('e1', 'heading', 'Draft saved', 80)])

const CLICK_SAVE = makeActionPlan({
  reasoning: 'Save the draft',
  action: { type: 'click', ref: 'e2' },
  stepComplete: true,
})

const OPEN_INVOICE = makeActionPlan({
  reasoning: 'Open the invoice',
  action: { type: 'click', ref: 'e1' },
  stepComplete: true,
})

const download: ProcedureGuardTarget = {
  role: 'button',
  nameNormalized: 'download',
  name: 'Download',
}

const INVOICE_947 = `${INVOICES}/947`

const TWO_STEP_BODY = openInvoiceBody(INVOICES, [
  {
    instruction: 'Download the invoice',
    action: { type: 'click', targets: { ref: download }, values: {} },
    guard: { target: download, pageAnchor: { t: 'page', route: INVOICE_947 } },
  },
])

const INVOICE_OPEN = screen(INVOICE_947, [
  el('e1', 'heading', 'Invoice 947', 80),
  el('e2', 'button', 'Download', 140),
])

// Observes screens[n] after n sends; each send takes the next result, a success once they run out.
function adapterBySends(
  screens: ScreenState[],
  results: ActionResult[],
): PlatformAdapter & { executed: Action[] } {
  const executed: Action[] = []
  return {
    platform: 'web',
    executed,
    async setup() {},
    async cleanup() {},
    async observe() {
      return screens[Math.min(executed.length, screens.length - 1)]
    },
    async execute(action: Action): Promise<ActionResult> {
      const result = results[executed.length] ?? { success: true }
      executed.push(action)
      return result
    },
  }
}

type Answer = (screen: ScreenState, turn: number) => ActionPlan | Promise<ActionPlan>

function plannerOf(answer: Answer): Planner & { calls: number } {
  const planner = {
    calls: 0,
    async plan(_step: string, screenState: ScreenState): Promise<PlanResult> {
      return { plan: await answer(screenState, planner.calls++) }
    },
  }
  return planner
}

// Plans on the screen it is handed, so a re-issued click names whatever ref the element has there.
function clickOn(name: string, stepComplete = true): Answer {
  return (screenState) => {
    const element = screenState.elements.find((candidate) => candidate.name === name)
    if (element === undefined) throw new Error(`no element named ${name}`)
    return makeActionPlan({
      reasoning: 'Save the draft',
      action: { type: 'click', ref: element.ref },
      stepComplete,
    })
  }
}

const missOn = (ref: string, fresh: ScreenState): ActionResult => UNKNOWN_REF.result(ref, fresh)

async function savedDraftPath() {
  const cache = recordingCache()
  const first = await runStep({
    cache,
    screens: [draft('e2'), SAVED],
    planner: scriptedPlanner([CLICK_SAVE]),
  })
  expect(first.status).toBe('passed')
  expect(cache.sets).toHaveLength(1)
  const key = cache.sets[0]
  forgetCalls(cache)
  return { cache, key }
}

describe('a saved path whose target is replaced between observation and dispatch', () => {
  describe.each([BINDING_LOST, UNKNOWN_REF])('after $name', (first) => {
    it('a cached step passes, keeps its entry and sends the action to the new ref', async () => {
      const { cache, key } = await savedDraftPath()
      const fresh = draft('e5')
      const adapter = replacedBeforeDispatch(draft('e2'), fresh, SAVED, first.result('e2', fresh))
      const planner = planOnScreen('button', 'Save', CLICK_SAVE)

      const step = await runStep({ cache, adapter, planner })

      expect(step.status).toBe('passed')
      expect(outcomeOf(step)).toBe('passed')
      expect(step.evidence!.selfHeal).toBeUndefined()
      expect(cache.gets).toEqual([{ key, hit: true }])
      expect(cache.sets).toEqual([])
      expect(cache.invalidated).toEqual([])
      expect(adapter.executed).toHaveLength(2)
      expect(adapter.executed[1]).toMatchObject({ type: 'click', ref: 'e5' })

      // These three change when a planning turn takes the place of the re-dispatch.
      expect(planner.calls).toBe(first.moving.cached.plannerCalls)
      expect(step.evidence!.subActions).toHaveLength(first.moving.cached.subActions)
      expect(step.evidence!.cacheStatus).toBe(first.moving.cached.cacheStatus)
    })

    it('the run after it replays the kept entry with no planner call', async () => {
      const { cache, key } = await savedDraftPath()
      const fresh = draft('e5')
      await runStep({
        cache,
        adapter: replacedBeforeDispatch(draft('e2'), fresh, SAVED, first.result('e2', fresh)),
        planner: planOnScreen('button', 'Save', CLICK_SAVE),
      })
      forgetCalls(cache)
      const planner = silentPlanner()

      const step = await runStep({ cache, screens: [draft('e2'), SAVED], planner })

      expect(step.status).toBe('passed')
      expect(planner.calls).toBe(0)
      expect(cache.gets).toEqual([{ key, hit: true }])
      expect(step.evidence!.cacheStatus).toBe('hit')
    })

    it('a procedure step passes, keeps its replay and carries the flow to the next body step', async () => {
      const fresh = invoiceScreen([link('e5', 'Invoice 947')])
      const adapter = replacedBeforeDispatch(
        invoiceScreen([link('e1', 'Invoice 947')]),
        fresh,
        INVOICE_OPEN,
        first.result('e1', fresh),
      )
      const planner = planOnScreen('link', 'Invoice 947', OPEN_INVOICE)
      const flowCell: { carry?: ProcedureFlowCarry } = {}

      const step = await executeStep(
        'Open invoice 947',
        makeLoopPorts({
          adapter,
          planner,
          verifier: makeVerifier(),
          knowledgeReader: procedureReader(TWO_STEP_BODY),
          procedureFlow: flowCell,
        }),
        makeStepContext({ stepInstruction: 'Open invoice 947', testName: 'open an invoice' }),
      )

      expect(step.status).toBe('passed')
      expect(outcomeOf(step)).toBe('passed')
      expect(step.evidence!.selfHeal).toBeUndefined()
      expect(step.evidence!.planSource).toEqual({
        kind: 'procedure-replay',
        procedureId: PROCEDURE_ID,
        guard: { checksPassed: 1, total: 1 },
        flow: { cursor: 0, length: 2 },
      })
      expect(flowCell.carry?.nextIndex).toBe(1)
      expect(adapter.executed).toHaveLength(2)
      expect(adapter.executed[1]).toMatchObject({ type: 'click', ref: 'e5' })

      // These two change when a planning turn takes the place of the re-dispatch.
      expect(planner.calls).toBe(first.moving.procedure.plannerCalls)
      expect(step.evidence!.subActions).toHaveLength(first.moving.procedure.subActions)
    })
  })
})

describe('a ref miss on a cached replay', () => {
  it('records the refused replay as cached and the re-issued turn as live, with its exchange', async () => {
    const { cache } = await savedDraftPath()
    const fresh = draft('e5')
    const exchange: ToolExchangeEvidence = { tool: 'read_screen', args: {}, result: 'Save is e5' }
    const onScreen = planOnScreen('button', 'Save', CLICK_SAVE)
    const planner: Planner = {
      async plan(...args) {
        return { ...(await onScreen.plan(...args)), exchanges: [exchange] }
      },
    }

    const step = await runStep({
      cache,
      adapter: replacedBeforeDispatch(draft('e2'), fresh, SAVED, missOn('e2', fresh)),
      planner,
    })

    expect(step.status).toBe('passed')
    const [refused, reissued] = step.evidence!.subActions
    expect(refused.plan).toBe('Replayed from cache')
    expect(refused.result.success).toBe(false)
    expect(refused.exchanges).toBeUndefined()
    expect(reissued.plan).toBe('Save the draft')
    expect(reissued.plannedAction).toMatchObject({ type: 'click', ref: 'e5' })
    expect(reissued.exchanges).toEqual([exchange])
    expect(step.evidence!.cacheStatus).toBe('miss')
  })

  it('fails the saved path once the planner answers a proposal with another action', async () => {
    const { cache, key } = await savedDraftPath()
    const fresh = draft('e5')
    const invalidatedWhenPlanned: string[][] = []
    const clickTitle = clickOn('Title')
    const planner = plannerOf((screenState, turn) => {
      invalidatedWhenPlanned.push([...cache.invalidated])
      return clickTitle(screenState, turn)
    })

    const step = await runStep({
      cache,
      adapter: adapterBySends([draft('e2'), fresh, SAVED], [missOn('e2', fresh)]),
      planner,
    })

    expect(step.status).toBe('passed')
    expect(planner.calls).toBe(1)
    expect(invalidatedWhenPlanned).toEqual([[]])
    expect(cache.invalidated).toEqual([key])
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })

  it('with nothing proposed, invalidates the key at once and the repaired step reads healed', async () => {
    const { cache, key } = await savedDraftPath()
    const fresh = screen(DRAFT, [
      el('e1', 'textbox', 'Title', 120, 'Plan'),
      el('e5', 'button', 'Save draft', 240),
    ])
    const invalidatedWhenPlanned: string[][] = []
    const clickSaveDraft = clickOn('Save draft')
    const planner = plannerOf((screenState, turn) => {
      invalidatedWhenPlanned.push([...cache.invalidated])
      return clickSaveDraft(screenState, turn)
    })

    const step = await runStep({
      cache,
      adapter: adapterBySends([draft('e2'), fresh, SAVED], [missOn('e2', fresh)]),
      planner,
    })

    expect(step.status).toBe('passed')
    expect(invalidatedWhenPlanned).toEqual([[key]])
    expect(cache.invalidated).toEqual([key])
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })
})
