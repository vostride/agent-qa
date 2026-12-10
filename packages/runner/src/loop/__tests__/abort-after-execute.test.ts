import { describe, expect, it } from 'vitest'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { CarriedArtifacts, LoopEventEmitPort, LoopPorts } from '../ports.js'
import type { Planner, Verifier } from '../types.js'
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

type LaterWindow =
  | 'the after screenshot'
  | 'the verify observe'
  | "the verify observe's screenshot"
  | "the verifier's call"

async function runWithAbortLaterInTurn(
  window: LaterWindow,
  options: {
    abort?: (controller: AbortController) => void
    returned?: ActionResult
    events?: LoopEventEmitPort
  } = {},
) {
  const abort = options.abort ?? ((controller: AbortController) => controller.abort())
  const controller = new AbortController()
  let executed = 0
  let planned = 0
  let observesAfterExecute = 0
  let screenshotsAfterExecute = 0
  const base = makeAdapter()
  const adapter: PlatformAdapter = {
    ...base,
    async observe() {
      if (executed > 0) {
        observesAfterExecute += 1
        if (window === 'the verify observe' && observesAfterExecute === 1) abort(controller)
      }
      return base.observe()
    },
    async screenshot() {
      if (executed > 0) {
        screenshotsAfterExecute += 1
        if (window === 'the after screenshot' && screenshotsAfterExecute === 1) abort(controller)
        if (window === "the verify observe's screenshot" && screenshotsAfterExecute === 2) {
          abort(controller)
        }
      }
      return Buffer.from('raw')
    },
    async execute(_action: Action) {
      executed += 1
      return options.returned ?? { success: true }
    },
  }
  const planner: Planner = {
    async plan() {
      planned += 1
      return { plan: makeActionPlan({ action: CLICK }) }
    },
  }
  const scripted = makeVerifier()
  const verifier: Verifier = {
    async verify(...args: Parameters<Verifier['verify']>) {
      if (window === "the verifier's call") abort(controller)
      return scripted.verify(...args)
    },
  }
  const result = await executeStep(
    'Click the Log in button',
    ports({
      adapter,
      planner,
      verifier,
      abortSignal: controller.signal,
      ...(options.events !== undefined ? { events: options.events } : {}),
    }),
    makeStepContext(),
  )
  const subActions = result.evidence?.subActions ?? []
  return { result, executed, planned, subActions }
}

describe('an abort later in the turn, after the adapter ran the action', () => {
  it('records the click when the step is cancelled during the after screenshot', async () => {
    const { result, executed, planned, subActions } = await runWithAbortLaterInTurn(
      'the after screenshot',
    )

    expect(executed).toBe(1)
    expect(planned).toBe(1)
    expect(result.status).toBe('cancelled')
    expect(result.error).toBe(CANCELLED_MESSAGE)
    expect(subActions).toHaveLength(1)
    expect(subActions[0]).toMatchObject({ plannedAction: CLICK, result: { success: true } })
    expect(result.trace?.subActions).toHaveLength(1)
    expect(result.trace?.plannedAction).toEqual(CLICK)
  })

  it('records the click when the step is cancelled during the verify observe', async () => {
    const { result, executed, planned, subActions } = await runWithAbortLaterInTurn(
      'the verify observe',
    )

    expect(executed).toBe(1)
    expect(planned).toBe(1)
    expect(result.status).toBe('cancelled')
    expect(result.error).toBe(CANCELLED_MESSAGE)
    expect(subActions).toHaveLength(1)
    expect(subActions[0]).toMatchObject({ plannedAction: CLICK, result: { success: true } })
    expect(result.trace?.subActions).toHaveLength(1)
    expect(result.trace?.plannedAction).toEqual(CLICK)
  })

  it("records the click when the step is cancelled during the verify observe's screenshot, which ends it before the verifier", async () => {
    const { result, executed, planned, subActions } = await runWithAbortLaterInTurn(
      "the verify observe's screenshot",
    )

    expect(executed).toBe(1)
    expect(planned).toBe(1)
    expect(result.status).toBe('cancelled')
    expect(result.error).toBe(CANCELLED_MESSAGE)
    expect(subActions).toHaveLength(1)
    expect(subActions[0]).toMatchObject({ plannedAction: CLICK, result: { success: true } })
    expect(result.trace?.subActions).toHaveLength(1)
    expect(result.trace?.plannedAction).toEqual(CLICK)
  })

  it("records the click when the step is cancelled while the verifier's call is pending", async () => {
    const { result, executed, planned, subActions } = await runWithAbortLaterInTurn(
      "the verifier's call",
    )

    expect(executed).toBe(1)
    expect(planned).toBe(1)
    expect(result.status).toBe('cancelled')
    expect(result.error).toBe(CANCELLED_MESSAGE)
    expect(subActions).toHaveLength(1)
    expect(subActions[0]).toMatchObject({ plannedAction: CLICK, result: { success: true } })
    expect(result.trace?.subActions).toHaveLength(1)
    expect(result.trace?.plannedAction).toEqual(CLICK)
  })

  it("records the click when the step times out while the verifier's call is pending, and the step keeps the timeout's message", async () => {
    const reason = createTimeoutAbortReason('test', 30)
    const { result, executed, planned, subActions } = await runWithAbortLaterInTurn(
      "the verifier's call",
      { abort: (controller) => controller.abort(reason) },
    )

    expect(executed).toBe(1)
    expect(planned).toBe(1)
    expect(result.status).toBe('failed')
    expect(result.error).toBe(reason.message)
    expect(subActions).toHaveLength(1)
    expect(subActions[0]).toMatchObject({ plannedAction: CLICK, result: { success: true } })
    expect(result.trace?.subActions).toHaveLength(1)
    expect(result.trace?.plannedAction).toEqual(CLICK)
  })

  it('records an action that failed with its failed result when the step is cancelled during the after screenshot', async () => {
    const error = 'the click did not reach its target'
    const { result, executed, planned, subActions } = await runWithAbortLaterInTurn(
      'the after screenshot',
      { returned: { success: false, error } },
    )

    expect(executed).toBe(1)
    expect(planned).toBe(1)
    expect(result.status).toBe('cancelled')
    expect(result.error).toBe(CANCELLED_MESSAGE)
    expect(subActions).toHaveLength(1)
    expect(subActions[0]).toMatchObject({ plannedAction: CLICK, result: { success: false, error } })
    expect(result.trace?.subActions).toHaveLength(1)
    expect(result.trace?.plannedAction).toEqual(CLICK)
  })

  it('hands the step-finalized event evidence that already holds the click, for a step cancelled during the after screenshot', async () => {
    const atFinalize: unknown[][] = []
    const events: LoopEventEmitPort = {
      stepFinalized(evidence) {
        atFinalize.push([...evidence.subActions])
      },
      subActionRecorded() {},
    }
    const { result, executed, planned } = await runWithAbortLaterInTurn('the after screenshot', {
      events,
    })

    expect(executed).toBe(1)
    expect(planned).toBe(1)
    expect(result.status).toBe('cancelled')
    expect(result.error).toBe(CANCELLED_MESSAGE)
    expect(atFinalize).toHaveLength(1)
    expect(atFinalize[0]).toHaveLength(1)
    expect(atFinalize[0][0]).toMatchObject({ plannedAction: CLICK, result: { success: true } })
  })
})
