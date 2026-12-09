import { describe, expect, it } from 'vitest'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { LoopPorts } from '../ports.js'
import type { StepContext } from '../types.js'
import { executeStep } from '../index.js'
import {
  makeActionPlan,
  makeAdapter,
  makePlanner,
  makeStepContext,
  makeLoopPorts,
  type LoopTestPorts,
} from './loop-harness.js'

function ports(overrides: LoopTestPorts): LoopPorts {
  return makeLoopPorts(overrides)
}

function loggingAdapter(executeResults: ActionResult[]): {
  adapter: PlatformAdapter
  calls: string[]
  executed: Action[]
} {
  const calls: string[] = []
  const executed: Action[] = []
  const base = makeAdapter({ executeResults })
  const adapter: PlatformAdapter = {
    ...base,
    async observe() {
      calls.push('observe')
      return base.observe()
    },
    async screenshot() {
      calls.push('screenshot')
      return Buffer.from('raw')
    },
    async execute(action: Action) {
      calls.push('execute')
      executed.push(action)
      return base.execute(action)
    },
  }
  return { adapter, calls, executed }
}

const giveUp = makeActionPlan({ reasoning: 'giving up', stepComplete: false, stepFailed: true })

describe("which actions are debited from the step's action budget", () => {
  it('an action the adapter refuses, sending nothing, is still debited', async () => {
    const refused: ActionResult = {
      success: false,
      error: 'The page was replaced before the click, so nothing was sent',
      metadata: { binding: { outcome: 'stale-observation', ref: 'e2', inputSent: false } },
    }
    const { adapter, calls, executed } = loggingAdapter([refused, { success: true }])
    const inner = makePlanner([makeActionPlan(), giveUp])
    const contexts: StepContext[] = []
    const result = await executeStep(
      'Click the Log in button',
      ports({
        adapter,
        planner: {
          plan(step, screen, context) {
            calls.push('plan')
            contexts.push({ ...context })
            return inner.plan(step, screen, context)
          },
        },
      }),
      makeStepContext(),
    )

    expect(executed).toHaveLength(1)
    // The core's settled fresh observe with its screenshot, then the loop's own screenshot of the
    // sub-action, and no observe of the loop's before the next planning turn.
    const sent = calls.indexOf('execute')
    expect(calls.slice(sent + 1, calls.indexOf('plan', sent))).toEqual([
      'observe',
      'observe',
      'screenshot',
      'screenshot',
    ])
    expect(contexts[1]?.staleBinding).toContain('Sub-action 1 named ref e2.')
    expect(contexts[1]?.failureContext).toBeUndefined()
    expect(result.status).toBe('failed')
    expect(result.evidence?.subActions[0]?.result.success).toBe(false)
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 1 })
  })

  it('an action whose stated target the loop refuses is not debited', async () => {
    const { adapter, executed } = loggingAdapter([{ success: true }])
    const result = await executeStep(
      'Click the Log in button',
      ports({
        adapter,
        planner: makePlanner([
          makeActionPlan({
            action: { type: 'click', ref: 'e1', target: { role: 'button', name: 'Log in' } },
          }),
          giveUp,
        ]),
      }),
      makeStepContext(),
    )

    expect(executed).toHaveLength(0)
    expect(result.evidence?.subActions[0]?.result.error).toMatch(/^target-mismatch: /)
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 0 })
  })

  it('a lost binding costs one debit, and the action the planner re-issues its own', async () => {
    const bindingLost: ActionResult = {
      success: false,
      error: 'binding-lost: ref e2 is no longer on the page; nothing was sent',
      metadata: { binding: { outcome: 'binding-lost', ref: 'e2', inputSent: false } },
    }
    const { adapter, executed } = loggingAdapter([bindingLost, { success: true }])
    const inner = makePlanner([makeActionPlan(), makeActionPlan()])
    let plannerCalls = 0
    const result = await executeStep(
      'Click the Log in button',
      ports({
        adapter,
        planner: {
          plan(...args) {
            plannerCalls++
            return inner.plan(...args)
          },
        },
      }),
      makeStepContext(),
    )

    expect(executed).toHaveLength(2)
    expect(plannerCalls).toBe(2)
    expect(result.status).toBe('passed')
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 2 })
  })
})
