// An adapter refuses an action because its target cannot take it: what the loop records and
// what the planner's next turn is handed.
import { describe, expect, it } from 'vitest'
import { APP_OBSERVED_DATA_CLOSE, APP_OBSERVED_DATA_OPEN } from '@vostride/agent-qa-safety'
import { readBlockedTargetMeta, type ScreenState } from '@vostride/agent-qa-schema'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { ProcedureFlowCarry } from '../ports.js'
import { executeStep } from '../index.js'
import { composeTurnMessages } from '../prompts.js'
import { renderStepRecord, type VerifierStepRecord } from '../step-record.js'
import type { ActionPlan, Planner, StepContext, Verifier } from '../types.js'
import { makeActionPlan, makeLoopPorts, makeStepContext, makeVerifier } from './loop-harness.js'
import {
  el,
  forgetCalls,
  outcomeOf,
  recordingCache,
  runStep,
  screen,
  scriptedPlanner,
} from './fixtures/saved-path.js'
import {
  INVOICES,
  invoiceScreen,
  link,
  openInvoiceBody,
  procedureReader,
} from './fixtures/saved-procedure.js'

const DRAFT = screen('https://notes.test/draft', [
  el('e1', 'textbox', 'Title', 120, 'Plan'),
  el('e2', 'button', 'Save', 240),
])

const SAVED = screen('https://notes.test/saved', [el('e1', 'heading', 'Draft saved', 80)])

const CLICK_SAVE = makeActionPlan({
  reasoning: 'Save the draft',
  action: { type: 'click', ref: 'e2' },
  stepComplete: true,
})

const HEADING = 'THE TARGET COULD NOT TAKE THE ACTION. Nothing was sent.'

const disabled = (ref: string): ActionResult => ({
  success: false,
  error: `target-disabled: ref ${ref} — the element is disabled; nothing was sent`,
  metadata: { blockedTarget: { reason: 'disabled', ref, inputSent: false } },
})

const covered = (ref: string): ActionResult => ({
  success: false,
  error: `target-covered: ref ${ref} — another element covers the point the action would press; `
    + 'nothing was sent',
  metadata: {
    blockedTarget: {
      reason: 'covered',
      ref,
      inputSent: false,
      blocker: { role: 'dialog', name: 'Cookie settings' },
    },
  },
})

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

function alwaysRefused(result: ActionResult): PlatformAdapter & { executed: Action[] } {
  const executed: Action[] = []
  return {
    platform: 'web',
    executed,
    async setup() {},
    async cleanup() {},
    async observe() {
      return DRAFT
    },
    async execute(action: Action): Promise<ActionResult> {
      executed.push(action)
      return result
    },
  }
}

// Each turn's context is copied with its history as it stood when the planner was called.
function recordingPlanner(
  plans: ActionPlan[],
  onPlan: () => void = () => {},
): Planner & { contexts: StepContext[] } {
  const contexts: StepContext[] = []
  return {
    contexts,
    async plan(_step: string, _screen: ScreenState, context: StepContext) {
      onPlan()
      contexts.push({ ...context, subActionHistory: [...(context.subActionHistory ?? [])] })
      return { plan: plans[Math.min(contexts.length - 1, plans.length - 1)] }
    },
  }
}

function recordingVerifier(): Verifier & { records: VerifierStepRecord[] } {
  const inner = makeVerifier()
  const records: VerifierStepRecord[] = []
  return {
    records,
    async verify(...args: Parameters<Verifier['verify']>) {
      records.push(args[10] as VerifierStepRecord)
      return inner.verify(...args)
    },
  }
}

function historyLine(context: StepContext, screenState: ScreenState, action: string) {
  return composeTurnMessages(context, screenState)
    .map((message) => String(message.content))
    .join('\n')
    .split('\n')
    .find((line) => line.startsWith('  ') && line.includes(action))
}

describe('a live action the adapter refuses as blocked', () => {
  it('records the block, and the next turn reads the reason only', async () => {
    const adapter = adapterBySends([DRAFT, DRAFT, SAVED], [disabled('e2')])
    const planner = recordingPlanner([CLICK_SAVE, CLICK_SAVE])

    const step = await executeStep(
      'Save the draft',
      makeLoopPorts({ adapter, planner, verifier: makeVerifier() }),
      makeStepContext({ stepInstruction: 'Save the draft' }),
    )

    const [refused, saved] = step.evidence!.subActions
    expect(step.evidence!.subActions).toHaveLength(2)
    expect(refused.result.success).toBe(false)
    expect(readBlockedTargetMeta(refused.result)).toEqual({
      reason: 'disabled',
      ref: 'e2',
      inputSent: false,
    })
    const replan = planner.contexts[1]!
    expect(replan.actionNotice).toBe(
      'THE TARGET COULD NOT TAKE THE ACTION. Nothing was sent.\n'
        + 'Sub-action 1 named ref e2. That element is disabled.',
    )
    expect(replan.failureContext).toBeUndefined()
    expect(replan.staleBinding).toBeUndefined()
    expect(saved.result.success).toBe(true)
    expect(step.status).toBe('passed')
    expect(planner.contexts).toHaveLength(2)
    expect(adapter.executed).toHaveLength(2)
  })

  it('reads refused (nothing was sent) in the step record and REFUSED in the history', async () => {
    const error = disabled('e2').error!
    const adapter = adapterBySends([DRAFT, DRAFT, SAVED], [disabled('e2')])
    const planner = recordingPlanner([CLICK_SAVE, CLICK_SAVE])
    const verifier = recordingVerifier()

    const step = await executeStep(
      'Save the draft',
      makeLoopPorts({ adapter, planner, verifier }),
      makeStepContext({ stepInstruction: 'Save the draft' }),
    )

    expect(step.status).toBe('passed')
    const [refused] = step.evidence!.subActions
    expect(refused.result).toMatchObject({ success: false, error })
    const lines = renderStepRecord(verifier.records.at(-1)!).actions.split('\n')
    expect(lines[0]).toBe(
      `1. click on ref="e2" (button "Save") → refused (nothing was sent): ${error}`,
    )
    const entry = planner.contexts[1]!.subActionHistory![0]
    expect(entry).toMatchObject({ result: 'refused', error })
    expect(historyLine(planner.contexts[1]!, DRAFT, entry.action)).toBe(
      `  ⊘ ${entry.action} (Save the draft) — REFUSED (nothing was sent): ${error}`,
    )
  })

  it('hands the turn after a covered target its block, with no failure context', async () => {
    const fillTitle = makeActionPlan({
      reasoning: 'Name the draft',
      action: { type: 'fill', ref: 'e1', text: 'Plan' },
      stepComplete: false,
    })
    const adapter = adapterBySends([DRAFT, DRAFT, DRAFT, SAVED], [{ success: true }, covered('e2')])
    const planner = recordingPlanner([fillTitle, CLICK_SAVE, CLICK_SAVE])

    const step = await executeStep(
      'Save the draft',
      makeLoopPorts({ adapter, planner, verifier: makeVerifier() }),
      makeStepContext({ stepInstruction: 'Save the draft' }),
    )

    expect(step.status).toBe('passed')
    expect(planner.contexts).toHaveLength(3)
    const replan = planner.contexts[2]!
    expect(replan.actionNotice).toBe(
      [
        HEADING,
        'Sub-action 2 named ref e2. Another element covers the point the action would press.',
        'What covers it:',
        APP_OBSERVED_DATA_OPEN,
        'dialog "Cookie settings"',
        APP_OBSERVED_DATA_CLOSE,
      ].join('\n'),
    )
    expect(replan.failureContext).toBeUndefined()
    expect(replan.staleBinding).toBeUndefined()
    expect(replan.subActionHistory!.map((entry) => entry.result)).toEqual(['success', 'refused'])
    expect(adapter.executed).toHaveLength(3)
  })

  it('tells the turn after a refusal that scrolled that the page was scrolled', async () => {
    const scrolled = covered('e2')
    const refusal: ActionResult = {
      ...scrolled,
      error: scrolled.error!.replace(
        /nothing was sent$/,
        'nothing was sent, and the page was scrolled to reach it',
      ),
      metadata: { ...scrolled.metadata, targetScrolled: true },
    }
    const adapter = adapterBySends([DRAFT, DRAFT, SAVED], [refusal])
    const planner = recordingPlanner([CLICK_SAVE, CLICK_SAVE])

    const step = await executeStep(
      'Save the draft',
      makeLoopPorts({ adapter, planner, verifier: makeVerifier() }),
      makeStepContext({ stepInstruction: 'Save the draft' }),
    )

    expect(step.status).toBe('passed')
    expect(planner.contexts[1]!.actionNotice).toBe(
      [
        HEADING,
        'Sub-action 1 named ref e2. Another element covers the point the action would press.',
        'What covers it:',
        APP_OBSERVED_DATA_OPEN,
        'dialog "Cookie settings"',
        APP_OBSERVED_DATA_CLOSE,
        'The page was scrolled to bring the element into view.',
      ].join('\n'),
    )
  })
})

async function savedDraftPath() {
  const cache = recordingCache()
  const first = await runStep({
    cache,
    screens: [DRAFT, SAVED],
    planner: scriptedPlanner([CLICK_SAVE]),
  })
  expect(first.status).toBe('passed')
  expect(cache.sets).toHaveLength(1)
  const key = cache.sets[0]
  forgetCalls(cache)
  return { cache, key }
}

describe('a cached replay the adapter refuses as blocked', () => {
  it('is invalidated at once, and the step that then passes records the heal', async () => {
    const { cache, key } = await savedDraftPath()
    const fresh = screen('https://notes.test/draft', [
      el('e1', 'textbox', 'Title', 120, 'Plan'),
      el('e5', 'button', 'Save draft', 240),
    ])
    const invalidatedWhenPlanned: string[][] = []
    const clickSaveDraft = makeActionPlan({
      reasoning: 'Save the draft',
      action: { type: 'click', ref: 'e5' },
      stepComplete: true,
    })
    const planner = recordingPlanner([clickSaveDraft], () =>
      invalidatedWhenPlanned.push([...cache.invalidated]),
    )

    const step = await runStep({
      cache,
      adapter: adapterBySends([DRAFT, fresh, SAVED], [disabled('e2')]),
      planner,
    })

    expect(step.status).toBe('passed')
    const [refused, live] = step.evidence!.subActions
    expect(refused.plan).toBe('Replayed from cache')
    expect(readBlockedTargetMeta(refused.result)).toEqual({
      reason: 'disabled',
      ref: 'e2',
      inputSent: false,
    })
    expect(live.plannedAction).toMatchObject({ type: 'click', ref: 'e5' })
    expect(invalidatedWhenPlanned).toEqual([[key]])
    expect(cache.invalidated).toEqual([key])
    // The live turn ran on a changed screen, so it is saved under that screen's own key.
    expect(cache.sets).toHaveLength(1)
    expect(planner.contexts[0]!.actionNotice).toBe(
      `${HEADING}\nSub-action 1 named ref e2. That element is disabled.`,
    )
    expect(planner.contexts[0]!.staleBinding).toBeUndefined()
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })

  it('holds no proposal, so the same action sent again still heals and keeps nothing', async () => {
    const { cache, key } = await savedDraftPath()
    const invalidatedWhenPlanned: string[][] = []
    const planner = recordingPlanner([CLICK_SAVE], () =>
      invalidatedWhenPlanned.push([...cache.invalidated]),
    )
    const adapter = adapterBySends([DRAFT, DRAFT, SAVED], [covered('e2')])

    const step = await runStep({ cache, adapter, planner })

    expect(step.status).toBe('passed')
    expect(adapter.executed).toEqual([
      expect.objectContaining({ type: 'click', ref: 'e2' }),
      expect.objectContaining({ type: 'click', ref: 'e2' }),
    ])
    expect(planner.contexts).toHaveLength(1)
    expect(planner.contexts[0]!.staleBinding).toBeUndefined()
    expect(invalidatedWhenPlanned).toEqual([[key]])
    expect(cache.invalidated).toEqual([key])
    expect(cache.sets).toEqual([key])
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })
})

const INVOICE_LIST = invoiceScreen([link('e1', 'Invoice 947')])
const INVOICE_OPEN = screen(`${INVOICES}/947`, [el('e1', 'heading', 'Invoice 947', 80)])

const BODY = openInvoiceBody(INVOICES, [
  {
    instruction: 'Download the invoice',
    action: {
      type: 'click',
      targets: { ref: { role: 'button', nameNormalized: 'download', name: 'Download' } },
      values: {},
    },
    guard: {
      target: { role: 'button', nameNormalized: 'download', name: 'Download' },
      pageAnchor: { t: 'page', route: `${INVOICES}/947` },
    },
  },
])

describe('a procedure replay the adapter refuses as blocked', () => {
  it('is aborted with its hint, and the next turn is planned live', async () => {
    const error = disabled('e1').error!
    const adapter = adapterBySends([INVOICE_LIST, INVOICE_LIST, INVOICE_OPEN], [disabled('e1')])
    const planner = recordingPlanner([
      makeActionPlan({
        reasoning: 'Open the invoice',
        action: { type: 'click', ref: 'e1' },
        stepComplete: true,
      }),
    ])
    const flowCell: { carry?: ProcedureFlowCarry } = {}

    const step = await executeStep(
      'Open invoice 947',
      makeLoopPorts({
        adapter,
        planner,
        verifier: makeVerifier(),
        knowledgeReader: procedureReader(BODY),
        procedureFlow: flowCell,
      }),
      makeStepContext({ stepInstruction: 'Open invoice 947', testName: 'open an invoice' }),
    )

    expect(step.status).toBe('passed')
    const [refused, live] = step.evidence!.subActions
    expect(refused.plan).toBe('Replayed from procedure: Open invoice 947')
    expect(readBlockedTargetMeta(refused.result)).toMatchObject({ reason: 'disabled', ref: 'e1' })
    expect(live.plan).toBe('Open the invoice')
    expect(step.evidence!.planSource).toMatchObject({
      kind: 'procedure-replay',
      guard: { executionFailure: { procedureStepIndex: 0 } },
    })
    expect(flowCell.carry).toBeUndefined()
    expect(planner.contexts).toHaveLength(1)
    const turn = planner.contexts[0]!
    expect(turn.actionNotice).toBe(
      `${HEADING}\nSub-action 1 named ref e1. That element is disabled.`,
    )
    expect(turn.failureContext).toBeUndefined()
    expect(turn.knowledgeBriefL2).toContain(
      `Guarded replay execution failed at procedure step 1 ("Open invoice 947"): ${error}`,
    )
    expect(outcomeOf(step)).toBe('healed')
  })
})

describe('a step whose target keeps being refused as blocked', () => {
  it('ends on the action limit, each refused action debited', async () => {
    const adapter = alwaysRefused(disabled('e2'))
    const planner = recordingPlanner([CLICK_SAVE])

    const step = await executeStep(
      'Save the draft',
      makeLoopPorts({
        adapter,
        planner,
        plannerConfig: { maxActions: 2, maxPlanningTurns: 10, previousStepCount: 0 },
      }),
      makeStepContext({ stepInstruction: 'Save the draft' }),
    )

    const reason = 'Stopped: action limit reached — 2 of 2 actions used'
    expect(adapter.executed).toHaveLength(2)
    expect(step.status).toBe('failed')
    expect(step.error).toBe(reason)
    expect(step.evidence?.limitStop).toMatchObject({
      limit: 'actions',
      configured: 2,
      used: 2,
      reason,
    })
    expect(step.evidence?.limitUsage).toMatchObject({ actionsUsed: 2, planningCallsUsed: 2 })
  })

  it('ends on the planning limit when the planner keeps planning after refusals', async () => {
    const adapter = alwaysRefused(covered('e2'))
    const planner = recordingPlanner([CLICK_SAVE])

    const step = await executeStep(
      'Save the draft',
      makeLoopPorts({
        adapter,
        planner,
        plannerConfig: { maxActions: 10, maxPlanningTurns: 2, previousStepCount: 0 },
      }),
      makeStepContext({ stepInstruction: 'Save the draft' }),
    )

    const reason = 'Stopped: planning-turn limit reached — 2 of 2 planner calls used'
    expect(planner.contexts).toHaveLength(2)
    expect(adapter.executed).toHaveLength(2)
    expect(step.status).toBe('failed')
    expect(step.error).toBe(reason)
    expect(step.evidence?.limitStop).toMatchObject({
      limit: 'planning-turns',
      configured: 2,
      used: 2,
      reason,
    })
    expect(step.evidence?.limitUsage).toMatchObject({ actionsUsed: 2, planningCallsUsed: 2 })
  })
})

const UNKNOWN_LINES = (subAction: number) => [
  'THE OUTCOME OF THE LAST ACTION IS NOT KNOWN.',
  `Sub-action ${subAction} ran out of time after input may have reached the page. Whether it took `
    + 'effect is not known.',
].join('\n')

const outcomeUnknown = (): ActionResult => ({
  success: false,
  error: 'outcome-unknown: the click was cut short after input may have reached the page; whether '
    + 'it took effect is not known',
  metadata: { cutShort: { by: 'timeout', input: 'sent' } },
})

describe('a live action whose outcome is not known', () => {
  it('hands the next turn the block alone, and the step goes on from the next observation', async () => {
    const adapter = adapterBySends([DRAFT, DRAFT, SAVED], [outcomeUnknown()])
    const planner = recordingPlanner([CLICK_SAVE, CLICK_SAVE])
    const screens: (string | undefined)[] = []
    const watched: Planner = {
      async plan(step, screenState, context) {
        screens.push(screenState.url)
        return planner.plan(step, screenState, context)
      },
    }

    const step = await executeStep(
      'Save the draft',
      makeLoopPorts({ adapter, planner: watched, verifier: makeVerifier() }),
      makeStepContext({ stepInstruction: 'Save the draft' }),
    )

    const replan = planner.contexts[1]!
    expect(replan.actionNotice).toBe(UNKNOWN_LINES(1))
    expect(replan.failureContext).toBeUndefined()
    expect(replan.staleBinding).toBeUndefined()
    expect(screens).toEqual(['https://notes.test/draft', 'https://notes.test/draft'])
    const [unknown, saved] = step.evidence!.subActions
    expect(unknown.result).toMatchObject({ success: false, error: outcomeUnknown().error })
    expect(saved.result.success).toBe(true)
    expect(step.status).toBe('passed')
    expect(adapter.executed).toHaveLength(2)
  })

  it('hands the next turn the failure context, and no notice, for a timeout with no block', async () => {
    const error = 'page.goto: Timeout 30000ms exceeded.'
    const navigate = makeActionPlan({
      reasoning: 'Open the draft',
      action: { type: 'navigate', url: 'https://notes.test/draft' },
      stepComplete: true,
    })
    const adapter = adapterBySends([DRAFT, DRAFT, SAVED], [{ success: false, error }])
    const planner = recordingPlanner([navigate, CLICK_SAVE])

    const step = await executeStep(
      'Save the draft',
      makeLoopPorts({ adapter, planner, verifier: makeVerifier() }),
      makeStepContext({ stepInstruction: 'Save the draft' }),
    )

    const replan = planner.contexts[1]!
    expect(replan.failureContext).toBe(
      `Sub-action 1 failed: ${error}\n`
        + `Failed action: ${JSON.stringify(navigate.action)}\n`
        + 'Adapt your approach — try a different element or strategy.',
    )
    expect(replan.actionNotice).toBeUndefined()
    expect(step.status).toBe('passed')
  })
})

describe('a saved path whose replayed action has an unknown outcome', () => {
  it('invalidates the cached key, and the step that then passes reads healed', async () => {
    const { cache, key } = await savedDraftPath()
    const planner = recordingPlanner([CLICK_SAVE])
    const adapter = adapterBySends([DRAFT, DRAFT, SAVED], [outcomeUnknown()])

    const step = await runStep({ cache, adapter, planner })

    expect(step.status).toBe('passed')
    expect(cache.invalidated).toEqual([key])
    expect(planner.contexts[0]!.actionNotice).toBe(UNKNOWN_LINES(1))
    expect(planner.contexts[0]!.failureContext).toBeUndefined()
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })

  it('aborts a procedure replay, and the next turn is planned live', async () => {
    const adapter = adapterBySends([INVOICE_LIST, INVOICE_LIST, INVOICE_OPEN], [outcomeUnknown()])
    const planner = recordingPlanner([
      makeActionPlan({
        reasoning: 'Open the invoice',
        action: { type: 'click', ref: 'e1' },
        stepComplete: true,
      }),
    ])
    const flowCell: { carry?: ProcedureFlowCarry } = {}

    const step = await executeStep(
      'Open invoice 947',
      makeLoopPorts({
        adapter,
        planner,
        verifier: makeVerifier(),
        knowledgeReader: procedureReader(BODY),
        procedureFlow: flowCell,
      }),
      makeStepContext({ stepInstruction: 'Open invoice 947', testName: 'open an invoice' }),
    )

    expect(step.status).toBe('passed')
    const [unknown, live] = step.evidence!.subActions
    expect(unknown.plan).toBe('Replayed from procedure: Open invoice 947')
    expect(live.plan).toBe('Open the invoice')
    expect(step.evidence!.planSource).toMatchObject({
      kind: 'procedure-replay',
      guard: { executionFailure: { procedureStepIndex: 0 } },
    })
    expect(flowCell.carry).toBeUndefined()
    expect(planner.contexts[0]!.actionNotice).toBe(UNKNOWN_LINES(1))
    expect(outcomeOf(step)).toBe('healed')
  })
})
