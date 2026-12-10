// An adapter refuses an action because its target cannot take it: what the loop records and
// what the planner's next turn is handed.
import { describe, expect, it } from 'vitest'
import { readBlockedTargetMeta, type ScreenState } from '@vostride/agent-qa-schema'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { executeStep } from '../index.js'
import type { ActionPlan, Planner, StepContext } from '../types.js'
import { makeActionPlan, makeLoopPorts, makeStepContext, makeVerifier } from './loop-harness.js'
import { el, screen } from './fixtures/saved-path.js'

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

const disabled = (ref: string): ActionResult => ({
  success: false,
  error: `target-disabled: ref ${ref} — the element is disabled; nothing was sent`,
  metadata: { blockedTarget: { reason: 'disabled', ref, inputSent: false } },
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

function recordingPlanner(plans: ActionPlan[]): Planner & { contexts: StepContext[] } {
  const contexts: StepContext[] = []
  return {
    contexts,
    async plan(_step: string, _screen: ScreenState, context: StepContext) {
      contexts.push({ ...context })
      return { plan: plans[Math.min(contexts.length - 1, plans.length - 1)] }
    },
  }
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
})
