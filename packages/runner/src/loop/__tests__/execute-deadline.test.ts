import { describe, expect, it } from 'vitest'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { Action, ExecuteOptions, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { LoopPorts } from '../ports.js'
import { executeStep } from '../index.js'
import {
  makeActionPlan,
  makeAdapter,
  makePlanner,
  makeStepContext,
  makeVerifier,
  makeLoopPorts,
} from './loop-harness.js'
import { timerRowsScreen } from './fixtures/timer-rows.js'

function recordingAdapter(
  observeResults?: ScreenState[],
): { adapter: PlatformAdapter; calls: unknown[][] } {
  const calls: unknown[][] = []
  const base = makeAdapter({ observeResults })
  const adapter: PlatformAdapter = {
    ...base,
    async execute(action: Action, options?: ExecuteOptions) {
      calls.push([action, options])
      return base.execute(action)
    },
  }
  return { adapter, calls }
}

async function runOnce(
  overrides: Partial<LoopPorts>,
  observeResults?: ScreenState[],
): Promise<unknown[][]> {
  const { adapter, calls } = recordingAdapter(observeResults)
  const result = await executeStep(
    'Click the Log in button',
    makeLoopPorts({ adapter, planner: makePlanner(), verifier: makeVerifier(), ...overrides }),
    makeStepContext(),
  )
  expect(result.status).toBe('passed')
  expect(calls).toHaveLength(1)
  return calls
}

describe('the time left to the step deadline reaches execute', () => {
  it('the loop hands execute the time left to the step deadline and the abort signal', async () => {
    const controller = new AbortController()
    const [[, options]] = await runOnce({ stepTimeout: 5_000, abortSignal: controller.signal })

    const handed = options as ExecuteOptions | undefined
    expect(handed?.abortSignal).toBe(controller.signal)
    expect(Number.isInteger(handed?.remainingStepMs)).toBe(true)
    expect(handed!.remainingStepMs!).toBeGreaterThan(0)
    expect(handed!.remainingStepMs!).toBeLessThanOrEqual(5_000)
  })

  it('without a step deadline execute gets no remaining time', async () => {
    for (const overrides of [{ stepTimeout: 0 }, {}] satisfies Partial<LoopPorts>[]) {
      const [[, options]] = await runOnce(overrides)
      expect(JSON.stringify(options ?? {})).toBe('{}')
    }
  })

  it('a plan with stated row words hands execute those words beside the time left and the signal', async () => {
    const controller = new AbortController()
    const planner = makePlanner([makeActionPlan({
      action: { type: 'click', ref: 'e2' },
      statedTargets: { ref: { role: 'button', name: 'Stop', row: 'Build web' } },
    })])
    const [[, options]] = await runOnce(
      { stepTimeout: 5_000, abortSignal: controller.signal, planner },
      [timerRowsScreen('0:01')],
    )

    const handed = options as ExecuteOptions
    expect(handed).toEqual({
      remainingStepMs: handed.remainingStepMs,
      abortSignal: controller.signal,
      statedRowWords: { ref: 'Build web' },
    })
    expect(handed.remainingStepMs!).toBeGreaterThan(0)
    expect(handed.remainingStepMs!).toBeLessThanOrEqual(5_000)
  })
})
