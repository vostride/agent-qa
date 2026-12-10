// A saved path replayed onto a target the adapter reports blocked: the verdict, the cache calls
// and the plan sources, written to hold whether the core reads the block as a failure or a refusal.
import { describe, expect, it } from 'vitest'
import type { CacheKey, ScreenState } from '@vostride/agent-qa-schema'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { ProcedureFlowCarry } from '../ports.js'
import type { ActionPlan, Planner, PlanResult } from '../types.js'
import { executeStep } from '../index.js'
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
  PROCEDURE_ID,
  invoiceScreen,
  link,
  openInvoiceBody,
  procedureReader,
} from './fixtures/saved-procedure.js'

interface BlockedEntry {
  reason: string
  result: (ref: string) => ActionResult
}

function blockedAs(
  reason: string,
  what: string,
  blocker?: { role: string; name: string },
): BlockedEntry {
  return {
    reason,
    result: (ref) => ({
      success: false,
      error: `target-${reason}: ref ${ref} — ${what}; nothing was sent`,
      metadata: {
        blockedTarget: { reason, ref, inputSent: false, ...(blocker ? { blocker } : {}) },
      },
    }),
  }
}

const BLOCKED: BlockedEntry[] = [
  blockedAs('hidden', 'the element is not visible'),
  blockedAs('disabled', 'the element is disabled'),
  blockedAs('read-only', 'the field is read-only'),
  blockedAs('inert', 'the element is in inert content'),
  blockedAs('outside-modal', 'the element is outside the open modal dialog'),
  blockedAs('covered', 'another element covers the point the action would press', {
    role: 'dialog',
    name: 'Cookie settings',
  }),
]

const DRAFT = 'https://notes.test/draft'

const DRAFT_SCREEN = screen(DRAFT, [
  el('e1', 'textbox', 'Title', 120, 'Plan'),
  el('e2', 'button', 'Save', 240),
])

const SAVED = screen('https://notes.test/saved', [el('e1', 'heading', 'Draft saved', 80)])

const CLICK_SAVE = makeActionPlan({
  reasoning: 'Save the draft',
  action: { type: 'click', ref: 'e2' },
  stepComplete: true,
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

// Plans on the screen it is handed, clicking the one element with the given name.
function clickOn(name: string, reasoning: string): Planner & { calls: number } {
  const planner = {
    calls: 0,
    async plan(_step: string, screenState: ScreenState): Promise<PlanResult> {
      planner.calls++
      const element = screenState.elements.find((candidate) => candidate.name === name)
      if (element === undefined) throw new Error(`no element named ${name}`)
      const plan: ActionPlan = makeActionPlan({
        reasoning,
        action: { type: 'click', ref: element.ref },
        stepComplete: true,
      })
      return { plan }
    },
  }
  return planner
}

async function savedDraftPath() {
  const cache = recordingCache()
  const first = await runStep({
    cache,
    screens: [DRAFT_SCREEN, SAVED],
    planner: scriptedPlanner([CLICK_SAVE]),
  })
  expect(first.status).toBe('passed')
  expect(cache.sets).toHaveLength(1)
  const key = cache.sets[0]
  forgetCalls(cache)

  const calls: string[] = []
  const get = cache.get.bind(cache)
  const set = cache.set.bind(cache)
  const invalidate = cache.invalidate.bind(cache)
  cache.get = async (k: CacheKey) => {
    calls.push('get')
    return get(k)
  }
  cache.set = async (k, value) => {
    calls.push('set')
    return set(k, value)
  }
  cache.invalidate = async (k: CacheKey) => {
    calls.push('invalidate')
    return invalidate(k)
  }
  return { cache, key, calls }
}

describe('a cached replay onto a blocked target', () => {
  it.each(BLOCKED)('fails the saved path and heals live when the target is $reason', async (entry) => {
    const { cache, key, calls } = await savedDraftPath()
    const adapter = adapterBySends([DRAFT_SCREEN, DRAFT_SCREEN, SAVED], [entry.result('e2')])
    const planner = clickOn('Save', 'Save the draft')

    const step = await runStep({ cache, adapter, planner })

    expect(step.status).toBe('passed')
    const [refused, live] = step.evidence!.subActions
    expect(step.evidence!.subActions).toHaveLength(2)
    expect(refused.plan).toBe('Replayed from cache')
    expect(refused.result.success).toBe(false)
    expect(live.plan).toBe('Save the draft')
    expect(live.plannedAction).toMatchObject({ type: 'click', ref: 'e2' })
    // Each sub-action's cached flag is stored only folded into the step's cache status.
    expect(step.evidence!.cacheStatus).toBe('miss')
    expect(planner.calls).toBe(1)
    expect(calls).toEqual(['get', 'invalidate', 'get', 'set'])
    expect(cache.gets).toEqual([{ key, hit: true }, { key, hit: false }])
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

const abortedAtFirstBodyStep = {
  kind: 'procedure-replay',
  procedureId: PROCEDURE_ID,
  guard: { checksPassed: 0, total: 1, executionFailure: { procedureStepIndex: 0 } },
  flow: { cursor: 0, length: 2 },
}

describe('a procedure replay onto a blocked target', () => {
  it.each(BLOCKED)('aborts the replay and plans live when the target is $reason', async (entry) => {
    const adapter = adapterBySends([INVOICE_LIST, INVOICE_LIST, INVOICE_OPEN], [entry.result('e1')])
    const planner = clickOn('Invoice 947', 'Open the invoice')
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
    expect(step.evidence!.subActions).toHaveLength(2)
    expect(refused.plan).toBe('Replayed from procedure: Open invoice 947')
    expect(refused.result.success).toBe(false)
    expect(live.plan).toBe('Open the invoice')
    expect(live.plannedAction).toMatchObject({ type: 'click', ref: 'e1' })
    expect(step.evidence!.planSource).toEqual(abortedAtFirstBodyStep)
    expect(flowCell.carry).toBeUndefined()
    expect(planner.calls).toBe(1)
    expect(step.evidence!.selfHeal).toBeDefined()
    expect(outcomeOf(step)).toBe('healed')
  })
})
