import { describe, expect, it } from 'vitest'
import type { ProcedureGuardTarget, ScreenState } from '@vostride/agent-qa-schema'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import type { ProcedureFlowCarry } from '../ports.js'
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
  moving: { plannerCalls: number; subActions: number; cacheStatus: 'hit' | 'miss' }
}

const BINDING_LOST: FirstResult = {
  name: 'a binding-lost refusal',
  result: (ref) => ({
    success: false,
    error: `binding-lost: ref ${ref} — the observed element is no longer on the page; nothing was sent`,
    metadata: { binding: { outcome: 'binding-lost', ref, inputSent: false } },
  }),
  moving: { plannerCalls: 0, subActions: 1, cacheStatus: 'hit' },
}

const UNKNOWN_REF: FirstResult = {
  name: 'an unknown-ref failure text',
  result: (ref, fresh) => ({
    success: false,
    error: `Unknown ref "${ref}". Available refs: ${fresh.elements.map((e) => e.ref).join(', ')}`,
  }),
  moving: { plannerCalls: 0, subActions: 1, cacheStatus: 'hit' },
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
      expect(planner.calls).toBe(first.moving.plannerCalls)
      expect(step.evidence!.subActions).toHaveLength(first.moving.subActions)
      expect(step.evidence!.cacheStatus).toBe(first.moving.cacheStatus)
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
      expect(planner.calls).toBe(first.moving.plannerCalls)
      expect(step.evidence!.subActions).toHaveLength(first.moving.subActions)
    })
  })
})
