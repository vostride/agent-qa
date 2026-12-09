import { describe, expect, it } from 'vitest'
import type {
  ProcedureGuardTarget,
  ScreenState,
  ToolExchangeEvidence,
} from '@vostride/agent-qa-schema'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { CtrlStaleRefCause } from '@vostride/agent-qa-ctrl'
import type { LoopPorts, ProcedureFlowCarry } from '../ports.js'
import type { ActionPlan, Planner, PlanResult, StepContext, Verifier } from '../types.js'
import { executeStep } from '../index.js'
import { makeActionPlan, makeLoopPorts, makeStepContext, makeVerifier } from './loop-harness.js'
import {
  CLICK_SAVE as SAVE_CONTACT,
  FILL_EMAIL,
  FILL_NAME,
  el,
  forgetCalls,
  formScreens,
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
}

const BINDING_LOST: FirstResult = {
  name: 'a binding-lost refusal',
  result: (ref) => ({
    success: false,
    error: `binding-lost: ref ${ref} — the observed element is no longer on the page; nothing was sent`,
    metadata: { binding: { outcome: 'binding-lost', ref, inputSent: false } },
  }),
}

function refusedAs(outcome: CtrlStaleRefCause, name: string): FirstResult {
  return {
    name,
    result: (ref) => ({
      success: false,
      error: `${outcome}: ref ${ref}; nothing was sent`,
      metadata: { binding: { outcome, ref, inputSent: false } },
    }),
  }
}

const BINDING_CHANGED = refusedAs('binding-changed', 'a binding-changed refusal')
const NEW_DOCUMENT = refusedAs('stale-observation', 'a refusal as a new document')
const FRAME_DETACHED = refusedAs('frame-detached', 'a refusal as a detached frame')

const UNKNOWN_REF: FirstResult = {
  name: 'an unknown-ref failure text',
  result: (ref, fresh) => ({
    success: false,
    error: `Unknown ref "${ref}". Available refs: ${fresh.elements.map((e) => e.ref).join(', ')}`,
  }),
}

const REPLACED_TARGET = [BINDING_LOST, BINDING_CHANGED, NEW_DOCUMENT, FRAME_DETACHED, UNKNOWN_REF]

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
  describe.each(REPLACED_TARGET)('after $name', (first) => {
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

      // The entry is kept, but the re-issued turn is live, so the step is not served from cache.
      expect(planner.calls).toBe(1)
      expect(step.evidence!.subActions).toHaveLength(2)
      expect(step.evidence!.cacheStatus).toBe('miss')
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

      // The replay carries on through one planning turn and a live re-issue.
      expect(planner.calls).toBe(1)
      expect(step.evidence!.subActions).toHaveLength(2)
    })
  })
})

describe('a cached replay refused because the page loaded a new document', () => {
  const newDocumentOn = (ref: string, fresh: ScreenState): ActionResult =>
    NEW_DOCUMENT.result(ref, fresh)

  it('fails the saved path once the planner answers the proposal with another action', async () => {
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
      adapter: adapterBySends([draft('e2'), fresh, SAVED], [newDocumentOn('e2', fresh)]),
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
      adapter: adapterBySends([draft('e2'), fresh, SAVED], [newDocumentOn('e2', fresh)]),
      planner,
    })

    expect(step.status).toBe('passed')
    expect(invalidatedWhenPlanned).toEqual([[key]])
    expect(cache.invalidated).toEqual([key])
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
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

  it('invalidates the key before the step ends when the planner declares it infeasible', async () => {
    const { cache, key } = await savedDraftPath()
    const fresh = draft('e5')
    const planner = plannerOf(() => makeActionPlan({
      stepComplete: false,
      stepFailed: true,
      failureKind: 'infeasible',
      failureReason: 'The draft is locked',
    }))

    const step = await runStep({
      cache,
      adapter: adapterBySends([draft('e2'), fresh], [missOn('e2', fresh)]),
      planner,
    })

    expect(step.error).toContain('Step declared infeasible')
    expect(cache.invalidated).toEqual([key])
  })

  it('invalidates the key when the step stops at the action limit with a proposal pending', async () => {
    const { cache, key } = await savedDraftPath()
    const fresh = draft('e5')
    const planner = plannerOf(clickOn('Save'))

    const step = await runStep({
      cache,
      adapter: adapterBySends([draft('e2'), fresh], [missOn('e2', fresh)]),
      planner,
      extraPorts: { plannerConfig: { maxActions: 1, maxPlanningTurns: 10, previousStepCount: 0 } },
    })

    expect(step.evidence!.limitStop?.limit).toBe('actions')
    expect(planner.calls).toBe(0)
    expect(cache.invalidated).toEqual([key])
  })

  it('invalidates the key when the step stops at the planning limit with a proposal pending', async () => {
    const { cache, key } = await savedDraftPath()
    const loading = screen(DRAFT, [el('e1', 'button', 'Retry', 120)])
    const fresh = draft('e5')
    const planner = plannerOf(clickOn('Retry', false))

    // A live turn that fails spends the one planning turn; the saved turn then replays and misses.
    const step = await runStep({
      cache,
      adapter: adapterBySends(
        [loading, draft('e2'), fresh],
        [{ success: false, error: 'Element is not interactable' }, missOn('e2', fresh)],
      ),
      planner,
      extraPorts: { plannerConfig: { maxActions: 10, maxPlanningTurns: 1, previousStepCount: 0 } },
    })

    expect(cache.gets).toEqual([{ key: cache.gets[0].key, hit: false }, { key, hit: true }])
    expect(step.evidence!.limitStop?.limit).toBe('planning-turns')
    expect(planner.calls).toBe(1)
    expect(cache.invalidated).toEqual([key])
  })

  it('invalidates the key when the step passes its deadline with a proposal pending', async () => {
    const { cache, key } = await savedDraftPath()
    const fresh = draft('e5')
    const adapter = adapterBySends([draft('e2'), fresh], [missOn('e2', fresh)])
    const send = adapter.execute.bind(adapter)
    adapter.execute = async (action) => {
      if (adapter.executed.length === 0) await new Promise((resolve) => setTimeout(resolve, 60))
      return send(action)
    }

    const step = await runStep({
      cache,
      adapter,
      planner: plannerOf(clickOn('Save')),
      extraPorts: { stepTimeout: 30 },
    })

    expect(step.error).toBe('Step timed out after 30ms')
    expect(cache.invalidated).toEqual([key])
  })

  it('invalidates the key when the run is cancelled during the plan with a proposal pending', async () => {
    const { cache, key } = await savedDraftPath()
    const fresh = draft('e5')
    const controller = new AbortController()
    const planner = plannerOf(() => {
      controller.abort()
      return new Promise<ActionPlan>(() => {})
    })

    const step = await runStep({
      cache,
      adapter: adapterBySends([draft('e2'), fresh], [missOn('e2', fresh)]),
      planner,
      extraPorts: { abortSignal: controller.signal },
    })

    expect(step.status).toBe('cancelled')
    expect(cache.invalidated).toEqual([key])
  })

  it('invalidates the key when the planning turn fails with a proposal pending', async () => {
    const { cache, key } = await savedDraftPath()
    const fresh = draft('e5')
    const planner = plannerOf(() => {
      throw new Error('model unavailable')
    })

    const step = await runStep({
      cache,
      adapter: adapterBySends([draft('e2'), fresh], [missOn('e2', fresh)]),
      planner,
    })

    expect(step.error).toBe('LLM planning failed: model unavailable')
    expect(cache.invalidated).toEqual([key])
  })

  it('keeps the entry through two ref misses in a row resolved on the proposed ref', async () => {
    const { cache } = await savedDraftPath()
    const fresh = draft('e5')
    const fresher = draft('e7')
    const adapter = adapterBySends(
      [draft('e2'), fresh, fresher, SAVED],
      [missOn('e2', fresh), missOn('e5', fresher)],
    )
    const planner = plannerOf(clickOn('Save'))

    const step = await runStep({ cache, adapter, planner })

    expect(step.status).toBe('passed')
    expect(outcomeOf(step)).toBe('passed')
    expect(step.evidence!.selfHeal).toBeUndefined()
    expect(planner.calls).toBe(2)
    expect(adapter.executed.map((action) => Reflect.get(action, 'ref'))).toEqual(['e2', 'e5', 'e7'])
    expect(cache.invalidated).toEqual([])
    expect(cache.sets).toEqual([])
  })

  it('fails the saved path when the re-issue on the proposed ref then fails for another reason', async () => {
    const { cache, key } = await savedDraftPath()
    const fresh = draft('e5')
    const adapter = adapterBySends(
      [draft('e2'), fresh, fresh, SAVED],
      [missOn('e2', fresh), { success: false, error: 'Element is not interactable' }],
    )
    const planner = plannerOf(clickOn('Save'))

    const step = await runStep({ cache, adapter, planner })

    expect(step.status).toBe('passed')
    expect(planner.calls).toBe(2)
    expect(cache.invalidated).toEqual([key])
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })

  it('invalidates every replayed key when the verifier rejects the re-issue on the proposed ref', async () => {
    const cache = recordingCache()
    const saved = await runStep({
      cache,
      planner: scriptedPlanner([FILL_NAME, FILL_EMAIL, SAVE_CONTACT]),
    })
    expect(saved.status).toBe('passed')
    const keys = [...cache.sets]
    expect(new Set(keys).size).toBe(3)
    forgetCalls(cache)
    const forms = formScreens()
    const replaced = screen('https://contacts.test/new', [
      el('e1', 'textbox', 'Name', 120, 'Ada'),
      el('e2', 'textbox', 'Email', 180, 'ada@example.test'),
      el('e7', 'button', 'Save', 240),
    ])
    const adapter = adapterBySends(
      [forms[0], forms[1], forms[2], replaced, forms[3]],
      [{ success: true }, { success: true }, missOn('e3', replaced)],
    )
    const planner = plannerOf((screenState, turn) =>
      clickOn(turn === 0 ? 'Save' : 'Contact saved')(screenState, turn))

    const step = await runStep({
      cache,
      adapter,
      planner,
      verifier: makeVerifier([
        { success: false, reasoning: 'The saved contact is not shown' },
        { success: true, reasoning: 'The contact is saved' },
      ]),
    })

    expect(step.status).toBe('passed')
    expect(cache.gets.slice(0, 3)).toEqual(keys.map((key) => ({ key, hit: true })))
    expect(adapter.executed[3]).toMatchObject({ type: 'click', ref: 'e7' })
    expect(cache.invalidated).toEqual(keys)
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })

  it('writes the entry again when the re-issue on the proposed ref does not claim completion', async () => {
    const { cache, key } = await savedDraftPath()
    expect(cache.store.get(key)!.completesStep).toBe(true)
    const fresh = draft('e5')
    const planner = plannerOf((screenState, turn) => turn === 0
      ? clickOn('Save', false)(screenState, turn)
      : makeActionPlan({ action: { type: 'tapCoordinate', x: 195, y: 102 }, stepComplete: true }))

    const step = await runStep({
      cache,
      adapter: adapterBySends([draft('e2'), fresh, SAVED], [missOn('e2', fresh)]),
      planner,
    })

    expect(step.status).toBe('passed')
    expect(outcomeOf(step)).toBe('passed')
    expect(planner.calls).toBe(2)
    expect(cache.invalidated).toEqual([])
    expect(cache.sets).toEqual([key])
    expect(cache.store.get(key)!.completesStep).toBe(false)
  })
})

const INVOICE_LIST = invoiceScreen([link('e1', 'Invoice 947')])
const REPLAY_FAILED = 'Guarded replay execution failed at procedure step 1'

async function runProcedureStep(options: {
  adapter: PlatformAdapter
  planner: Planner
  verifier?: Verifier
  extraPorts?: Partial<LoopPorts>
}) {
  const flowCell: { carry?: ProcedureFlowCarry } = {}
  const step = await executeStep(
    'Open invoice 947',
    makeLoopPorts({
      ...options.extraPorts,
      adapter: options.adapter,
      planner: options.planner,
      verifier: options.verifier ?? makeVerifier(),
      knowledgeReader: procedureReader(TWO_STEP_BODY),
      procedureFlow: flowCell,
    }),
    makeStepContext({ stepInstruction: 'Open invoice 947', testName: 'open an invoice' }),
  )
  return { step, flowCell }
}

// Notes, per planning turn, whether the replay's failure hint was in the planner's context.
function hintReading(answer: Answer): Planner & { calls: number; hints: boolean[] } {
  const planner = {
    calls: 0,
    hints: [] as boolean[],
    async plan(_step: string, screenState: ScreenState, context: StepContext): Promise<PlanResult> {
      planner.hints.push(context.knowledgeBriefL2?.includes(REPLAY_FAILED) ?? false)
      return { plan: await answer(screenState, planner.calls++) }
    },
  }
  return planner
}

const abortedAtFirstBodyStep = {
  kind: 'procedure-replay',
  procedureId: PROCEDURE_ID,
  guard: { checksPassed: 0, total: 1, executionFailure: { procedureStepIndex: 0 } },
  flow: { cursor: 0, length: 2 },
}

const replayedFirstBodyStep = {
  kind: 'procedure-replay',
  procedureId: PROCEDURE_ID,
  guard: { checksPassed: 1, total: 1 },
  flow: { cursor: 0, length: 2 },
}

describe('a ref miss on a procedure replay', () => {
  it('records the refused replay as the procedure turn and the re-issue as live', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const exchange: ToolExchangeEvidence = { tool: 'read_screen', args: {}, result: 'It is e5' }
    const onScreen = planOnScreen('link', 'Invoice 947', OPEN_INVOICE)
    const planner: Planner = {
      async plan(...args) {
        return { ...(await onScreen.plan(...args)), exchanges: [exchange] }
      },
    }

    const { step, flowCell } = await runProcedureStep({
      adapter: adapterBySends([INVOICE_LIST, fresh, INVOICE_OPEN], [missOn('e1', fresh)]),
      planner,
    })

    expect(step.status).toBe('passed')
    const [refused, reissued] = step.evidence!.subActions
    expect(refused.plan).toBe('Replayed from procedure: Open invoice 947')
    expect(refused.result.success).toBe(false)
    expect(refused.exchanges).toBeUndefined()
    expect(reissued.plan).toBe('Open the invoice')
    expect(reissued.plannedAction).toMatchObject({ type: 'click', ref: 'e5' })
    expect(reissued.exchanges).toEqual([exchange])
    expect(step.evidence!.planSource).toEqual(replayedFirstBodyStep)
    expect(flowCell.carry?.nextIndex).toBe(1)
  })

  it('fails the replay once the planner answers a proposal with another action', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947'), link('e6', 'Invoice 948')])
    const planner = hintReading((screenState, turn) =>
      clickOn(turn === 0 ? 'Invoice 948' : 'Invoice 947', turn > 0)(screenState, turn))

    const { step, flowCell } = await runProcedureStep({
      adapter: adapterBySends([INVOICE_LIST, fresh, fresh, INVOICE_OPEN], [missOn('e1', fresh)]),
      planner,
    })

    expect(step.status).toBe('passed')
    expect(planner.calls).toBe(2)
    // Released only once the planner has answered, so the hint reaches the turn after.
    expect(planner.hints).toEqual([false, true])
    expect(step.evidence!.planSource).toEqual(abortedAtFirstBodyStep)
    expect(flowCell.carry).toBeUndefined()
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })

  it('with nothing proposed, aborts the replay at once and hints the next turn', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 9470')])
    const planner = hintReading(clickOn('Invoice 9470'))

    const { step, flowCell } = await runProcedureStep({
      adapter: adapterBySends([INVOICE_LIST, fresh, INVOICE_OPEN], [missOn('e1', fresh)]),
      planner,
    })

    expect(step.status).toBe('passed')
    expect(planner.hints).toEqual([true])
    expect(step.evidence!.planSource).toEqual(abortedAtFirstBodyStep)
    expect(flowCell.carry).toBeUndefined()
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })

  it('aborts the replay before the step ends when the planner declares it infeasible', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const planner = plannerOf(() => makeActionPlan({
      stepComplete: false,
      stepFailed: true,
      failureKind: 'infeasible',
      failureReason: 'The invoice is archived',
    }))

    const { step, flowCell } = await runProcedureStep({
      adapter: adapterBySends([INVOICE_LIST, fresh], [missOn('e1', fresh)]),
      planner,
    })

    expect(step.error).toContain('Step declared infeasible')
    expect(step.evidence!.planSource).toEqual(abortedAtFirstBodyStep)
    expect(flowCell.carry).toBeUndefined()
  })

  it('aborts the replay when the step stops at the action limit with a proposal pending on a procedure step', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const planner = plannerOf(clickOn('Invoice 947'))

    const { step, flowCell } = await runProcedureStep({
      adapter: adapterBySends([INVOICE_LIST, fresh], [missOn('e1', fresh)]),
      planner,
      extraPorts: { plannerConfig: { maxActions: 1, maxPlanningTurns: 10, previousStepCount: 0 } },
    })

    expect(step.evidence!.limitStop?.limit).toBe('actions')
    expect(planner.calls).toBe(0)
    expect(step.evidence!.planSource).toEqual(abortedAtFirstBodyStep)
    expect(flowCell.carry).toBeUndefined()
  })

  it('aborts the replay when the step stops at the planning limit with a proposal pending on a procedure step', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const planner = plannerOf(clickOn('Invoice 947'))

    // A replay needs no planning turn, so a limit of none lets it run and stops the turn after.
    const { step, flowCell } = await runProcedureStep({
      adapter: adapterBySends([INVOICE_LIST, fresh], [missOn('e1', fresh)]),
      planner,
      extraPorts: { plannerConfig: { maxActions: 10, maxPlanningTurns: 0, previousStepCount: 0 } },
    })

    expect(step.evidence!.limitStop?.limit).toBe('planning-turns')
    expect(planner.calls).toBe(0)
    expect(step.evidence!.planSource).toEqual(abortedAtFirstBodyStep)
    expect(flowCell.carry).toBeUndefined()
  })

  it('aborts the replay when the step passes its deadline with a proposal pending on a procedure step', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const adapter = adapterBySends([INVOICE_LIST, fresh], [missOn('e1', fresh)])
    const send = adapter.execute.bind(adapter)
    adapter.execute = async (action) => {
      if (adapter.executed.length === 0) await new Promise((resolve) => setTimeout(resolve, 60))
      return send(action)
    }

    const { step, flowCell } = await runProcedureStep({
      adapter,
      planner: plannerOf(clickOn('Invoice 947')),
      extraPorts: { stepTimeout: 30 },
    })

    expect(step.error).toBe('Step timed out after 30ms')
    expect(step.evidence!.planSource).toEqual(abortedAtFirstBodyStep)
    expect(flowCell.carry).toBeUndefined()
  })

  it('aborts the replay when the run is cancelled during the plan with a proposal pending on a procedure step', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const controller = new AbortController()
    const planner = plannerOf(() => {
      controller.abort()
      return new Promise<ActionPlan>(() => {})
    })

    const { step, flowCell } = await runProcedureStep({
      adapter: adapterBySends([INVOICE_LIST, fresh], [missOn('e1', fresh)]),
      planner,
      extraPorts: { abortSignal: controller.signal },
    })

    expect(step.status).toBe('cancelled')
    expect(step.evidence!.planSource).toEqual(abortedAtFirstBodyStep)
    expect(flowCell.carry).toBeUndefined()
  })

  it('aborts the replay when the planning turn fails with a proposal pending on a procedure step', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const planner = plannerOf(() => {
      throw new Error('model unavailable')
    })

    const { step, flowCell } = await runProcedureStep({
      adapter: adapterBySends([INVOICE_LIST, fresh], [missOn('e1', fresh)]),
      planner,
    })

    expect(step.error).toBe('LLM planning failed: model unavailable')
    expect(step.evidence!.planSource).toEqual(abortedAtFirstBodyStep)
    expect(flowCell.carry).toBeUndefined()
  })

  it('carries the flow on through two ref misses in a row resolved on the proposed ref', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const fresher = invoiceScreen([link('e7', 'Invoice 947')])
    const adapter = adapterBySends(
      [INVOICE_LIST, fresh, fresher, INVOICE_OPEN],
      [missOn('e1', fresh), missOn('e5', fresher)],
    )
    const planner = plannerOf(clickOn('Invoice 947'))

    const { step, flowCell } = await runProcedureStep({ adapter, planner })

    expect(step.status).toBe('passed')
    expect(outcomeOf(step)).toBe('passed')
    expect(step.evidence!.selfHeal).toBeUndefined()
    expect(planner.calls).toBe(2)
    expect(adapter.executed.map((action) => Reflect.get(action, 'ref'))).toEqual(['e1', 'e5', 'e7'])
    expect(step.evidence!.planSource).toEqual(replayedFirstBodyStep)
    expect(flowCell.carry?.nextIndex).toBe(1)
  })

  it('carries the flow on when the re-issue on the proposed ref claims no completion', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const planner = plannerOf((screenState, turn) =>
      clickOn('Invoice 947', turn > 0)(screenState, turn))

    // The second turn completes the step on the opened invoice's heading.
    const { step, flowCell } = await runProcedureStep({
      adapter: adapterBySends([INVOICE_LIST, fresh, INVOICE_OPEN], [missOn('e1', fresh)]),
      planner,
    })

    expect(step.status).toBe('passed')
    expect(outcomeOf(step)).toBe('passed')
    expect(step.evidence!.selfHeal).toBeUndefined()
    expect(planner.calls).toBe(2)
    expect(step.evidence!.planSource).toEqual(replayedFirstBodyStep)
    expect(flowCell.carry?.nextIndex).toBe(1)
  })

  it('aborts the replay when the re-issue on the proposed ref then fails for another reason', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const adapter = adapterBySends(
      [INVOICE_LIST, fresh, fresh, INVOICE_OPEN],
      [missOn('e1', fresh), { success: false, error: 'Element is not interactable' }],
    )
    const planner = plannerOf(clickOn('Invoice 947'))

    const { step, flowCell } = await runProcedureStep({ adapter, planner })

    expect(step.status).toBe('passed')
    expect(planner.calls).toBe(2)
    expect(step.evidence!.planSource).toEqual(abortedAtFirstBodyStep)
    expect(flowCell.carry).toBeUndefined()
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })

  it('aborts the replay with its verifierRejection when the verifier rejects the re-issue on the proposed ref', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const planner = plannerOf(clickOn('Invoice 947'))

    const { step, flowCell } = await runProcedureStep({
      adapter: adapterBySends([INVOICE_LIST, fresh, INVOICE_OPEN], [missOn('e1', fresh)]),
      planner,
      verifier: makeVerifier([
        { success: false, reasoning: 'The invoice is not open' },
        { success: true, reasoning: 'The invoice is open' },
      ]),
    })

    expect(step.status).toBe('passed')
    expect(planner.calls).toBe(2)
    expect(step.evidence!.planSource).toEqual({
      kind: 'procedure-replay',
      procedureId: PROCEDURE_ID,
      guard: { checksPassed: 1, total: 1, verifierRejection: { procedureStepIndex: 0 } },
      flow: { cursor: 0, length: 2 },
    })
    expect(flowCell.carry).toBeUndefined()
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })

  it('aborts the replay when a later turn fails after the re-issue claimed no completion', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947'), link('e6', 'Invoice 948')])
    const adapter = adapterBySends(
      [INVOICE_LIST, fresh, fresh, fresh, INVOICE_OPEN],
      [missOn('e1', fresh), { success: true }, { success: false, error: 'Element is not interactable' }],
    )
    const planner = plannerOf((screenState, turn) =>
      clickOn(turn === 1 ? 'Invoice 948' : 'Invoice 947', turn === 2)(screenState, turn))

    const { step, flowCell } = await runProcedureStep({ adapter, planner })

    expect(step.status).toBe('passed')
    expect(planner.calls).toBe(3)
    expect(adapter.executed.map((action) => Reflect.get(action, 'ref'))).toEqual(['e1', 'e5', 'e6', 'e5'])
    expect(step.evidence!.planSource).toEqual({
      kind: 'procedure-replay',
      procedureId: PROCEDURE_ID,
      guard: { checksPassed: 1, total: 1, executionFailure: { procedureStepIndex: 0 } },
      flow: { cursor: 0, length: 2 },
    })
    expect(flowCell.carry).toBeUndefined()
  })

  it('aborts the replay with its verifierRejection when the verifier rejects a later turn after the re-issue claimed no completion', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const planner = plannerOf((screenState, turn) =>
      clickOn(turn === 1 ? 'Download' : 'Invoice 947', turn > 0)(screenState, turn))

    const { step, flowCell } = await runProcedureStep({
      adapter: adapterBySends([INVOICE_LIST, fresh, INVOICE_OPEN], [missOn('e1', fresh)]),
      planner,
      verifier: makeVerifier([
        { success: false, reasoning: 'The invoice was not asked to download' },
        { success: true, reasoning: 'The invoice is open' },
      ]),
    })

    expect(step.status).toBe('passed')
    expect(planner.calls).toBe(3)
    expect(step.evidence!.planSource).toEqual({
      kind: 'procedure-replay',
      procedureId: PROCEDURE_ID,
      guard: { checksPassed: 1, total: 1, verifierRejection: { procedureStepIndex: 0 } },
      flow: { cursor: 0, length: 2 },
    })
    expect(flowCell.carry).toBeUndefined()
  })

  it('keeps the replay when a later turn misses its ref and is re-issued on the proposed ref', async () => {
    const fresh = invoiceScreen([link('e5', 'Invoice 947')])
    const fresher = invoiceScreen([link('e7', 'Invoice 947')])
    const adapter = adapterBySends(
      [INVOICE_LIST, fresh, fresh, fresher, INVOICE_OPEN],
      [missOn('e1', fresh), { success: true }, missOn('e5', fresher)],
    )
    const planner = plannerOf((screenState, turn) =>
      clickOn('Invoice 947', turn === 2)(screenState, turn))

    const { step, flowCell } = await runProcedureStep({ adapter, planner })

    expect(step.status).toBe('passed')
    expect(planner.calls).toBe(3)
    expect(adapter.executed.map((action) => Reflect.get(action, 'ref'))).toEqual(['e1', 'e5', 'e5', 'e7'])
    expect(step.evidence!.planSource).toEqual(replayedFirstBodyStep)
    expect(flowCell.carry?.nextIndex).toBe(1)
  })
})
