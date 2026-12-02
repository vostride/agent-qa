import { describe, expect, it } from 'vitest'
import type { Action, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { LoopPorts } from '../ports.js'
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

async function runWithAbortInsideExecute(abort: (controller: AbortController) => void) {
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
      return { success: true }
    },
  }
  const planner: Planner = {
    async plan() {
      planned += 1
      return { plan: makeActionPlan({ action: { type: 'click', ref: 'e2' } }) }
    },
  }
  const result = await executeStep(
    'Click the Log in button',
    ports({ adapter, planner, verifier: makeVerifier(), abortSignal: controller.signal }),
    makeStepContext(),
  )
  const afterExecute = adapterCalls.slice(adapterCalls.indexOf('execute') + 1)
  const executed = adapterCalls.filter((call) => call === 'execute').length
  return { result, executed, planned, afterExecute }
}

describe('an abort seen right after the adapter returns', () => {
  it('ends the step as cancelled with nothing more asked of the adapter, and the action the adapter ran is in no sub-action record', async () => {
    const { result, executed, planned, afterExecute } = await runWithAbortInsideExecute(
      (controller) => controller.abort(),
    )

    expect(executed).toBe(1)
    expect(planned).toBe(1)
    expect(afterExecute).toEqual([])
    expect(result.status).toBe('cancelled')
    expect(result.error).toBe(CANCELLED_MESSAGE)
    expect(result.evidence?.subActions ?? []).toEqual([])
  })

  it("ends the step as failed with the timeout's message and nothing more asked of the adapter, and the action the adapter ran is in no sub-action record", async () => {
    const reason = createTimeoutAbortReason('test', 30)
    const { result, executed, planned, afterExecute } = await runWithAbortInsideExecute(
      (controller) => controller.abort(reason),
    )

    expect(executed).toBe(1)
    expect(planned).toBe(1)
    expect(afterExecute).toEqual([])
    expect(result.status).toBe('failed')
    expect(result.error).toBe(reason.message)
    expect(result.evidence?.subActions ?? []).toEqual([])
  })
})
