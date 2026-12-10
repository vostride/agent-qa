import { describe, expect, it } from 'vitest'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { CarriedArtifacts, LoopPorts } from '../ports.js'
import type { Planner } from '../types.js'
import { CANCELLED_MESSAGE, executeStep } from '../index.js'
import { createTimeoutAbortReason } from '@vostride/agent-qa-ctrl'
import {
  makeActionPlan,
  makeAdapter,
  makeStepContext,
  makeVerifier,
  makeLoopPorts,
  type LoopTestPorts,
} from './loop-harness.js'

function ports(overrides: LoopTestPorts): LoopPorts {
  return makeLoopPorts(overrides)
}

const CLICK = { type: 'click', ref: 'e2' } as const

const CANCELLED_BEFORE_INPUT =
  'cancelled-before-input: the click was cut short before any input reached the page'
const OUTCOME_UNKNOWN =
  'outcome-unknown: the click was cut short after input may have reached the page; whether it '
  + 'took effect is not known'

async function runWithAbortInsideExecute(
  abort: (controller: AbortController) => void,
  returned: ActionResult = { success: true },
  carried?: CarriedArtifacts,
) {
  const controller = new AbortController()
  const adapterCalls: string[] = []
  let planned = 0
  const base = makeAdapter()
  const adapter: PlatformAdapter = {
    ...base,
    async observe() {
      adapterCalls.push('observe')
      return base.observe()
    },
    async screenshot() {
      adapterCalls.push('screenshot')
      return Buffer.from('raw')
    },
    async execute(_action: Action) {
      adapterCalls.push('execute')
      abort(controller)
      return returned
    },
  }
  const planner: Planner = {
    async plan() {
      planned += 1
      return { plan: makeActionPlan({ action: CLICK }) }
    },
  }
  const result = await executeStep(
    'Click the Log in button',
    ports({
      adapter,
      planner,
      verifier: makeVerifier(),
      abortSignal: controller.signal,
      ...(carried !== undefined ? { carriedArtifacts: carried } : {}),
    }),
    makeStepContext(carried !== undefined ? { stepNumber: 2 } : {}),
  )
  const afterExecute = adapterCalls.slice(adapterCalls.indexOf('execute') + 1)
  const executed = adapterCalls.filter((call) => call === 'execute').length
  const subActions = result.evidence?.subActions ?? []
  return { result, executed, planned, afterExecute, subActions }
}

describe('an abort seen right after the adapter returns', () => {
  it("ends the step as cancelled with nothing more asked of the adapter, and the action the adapter ran is in the step's sub-action record", async () => {
    const { result, executed, planned, afterExecute, subActions } = await runWithAbortInsideExecute(
      (controller) => controller.abort(),
    )

    expect(executed).toBe(1)
    expect(planned).toBe(1)
    expect(afterExecute).toEqual([])
    expect(result.status).toBe('cancelled')
    expect(result.error).toBe(CANCELLED_MESSAGE)
    expect(subActions).toHaveLength(1)
    expect(subActions[0]).toMatchObject({ plannedAction: CLICK, result: { success: true } })
  })

  it("ends the step as failed with the timeout's message and nothing more asked of the adapter, and the action the adapter ran is in the step's sub-action record", async () => {
    const reason = createTimeoutAbortReason('test', 30)
    const { result, executed, planned, afterExecute, subActions } = await runWithAbortInsideExecute(
      (controller) => controller.abort(reason),
    )

    expect(executed).toBe(1)
    expect(planned).toBe(1)
    expect(afterExecute).toEqual([])
    expect(result.status).toBe('failed')
    expect(result.error).toBe(reason.message)
    expect(subActions).toHaveLength(1)
    expect(subActions[0]).toMatchObject({ plannedAction: CLICK, result: { success: true } })
  })

  it('writes the action into the step record, which carries what it copied to a later step', async () => {
    const carried: CarriedArtifacts = { downloads: [] }
    const write = { source: 'writeText', text: 'ORDER-1', readBack: 'matched' }
    const { result } = await runWithAbortInsideExecute(
      (controller) => controller.abort(),
      { success: true, metadata: { clipboard: [write] } },
      carried,
    )

    expect(result.status).toBe('cancelled')
    expect(carried.clipboard).toMatchObject({ stepNumber: 2, actionIndex: 1 })
  })

  it('records an action the core returned as cancelled before input with nothing sent', async () => {
    const { result, subActions } = await runWithAbortInsideExecute(
      (controller) => controller.abort(),
      {
        success: false,
        error: CANCELLED_BEFORE_INPUT,
        metadata: { cutShort: { by: 'abort', input: 'none' } },
      },
    )

    expect(result.status).toBe('cancelled')
    expect(result.error).toBe(CANCELLED_MESSAGE)
    expect(subActions).toHaveLength(1)
    expect(subActions[0]).toMatchObject({
      plannedAction: CLICK,
      result: { success: false, error: CANCELLED_BEFORE_INPUT },
    })
  })

  it('records an action whose outcome the core could not know, and the step keeps its message', async () => {
    const reason = createTimeoutAbortReason('test', 30)
    const { result, subActions, afterExecute, planned } = await runWithAbortInsideExecute(
      (controller) => controller.abort(reason),
      {
        success: false,
        error: OUTCOME_UNKNOWN,
        metadata: { cutShort: { by: 'abort', input: 'sent' } },
      },
    )

    expect(planned).toBe(1)
    expect(afterExecute).toEqual([])
    expect(result.status).toBe('failed')
    expect(result.error).toBe(reason.message)
    expect(subActions).toHaveLength(1)
    expect(subActions[0]).toMatchObject({
      plannedAction: CLICK,
      result: { success: false, error: OUTCOME_UNKNOWN },
    })
  })
})
