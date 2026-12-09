// The loop ends at its action limit, a timeout, an abort or a verdict; there is no attempt counter.
import { describe, it, expect } from 'vitest'
import type { LoopPorts } from '../ports.js'
import type { Planner } from '../types.js'
import { executeStep } from '../index.js'
import { createTimeoutAbortReason } from '@vostride/agent-qa-ctrl'
import { readBindingOutcomeMeta } from '@vostride/agent-qa-schema'
import {
  makeActionPlan,
  makeAdapter,
  makePlanner,
  makeStepContext,
  makeVerifier,
  makeLoopPorts,
  type LoopTestPorts,
} from './loop-harness.js'
import type { FakeAdapterOptions } from './loop-harness.js'

function ports(overrides: LoopTestPorts): LoopPorts {
  return makeLoopPorts(overrides)
}

describe('loop bounds', () => {
  it('an always-failing adapter terminates at the action limit with a failed result and no counter', async () => {
    let planCalls = 0
    const planner: Planner = {
      async plan() { planCalls++; return { plan: makeActionPlan({ stepComplete: false }) } },
    }
    const result = await executeStep(
      'Do something that always fails',
      ports({
        adapter: makeAdapter({ executeResult: { success: false, error: 'Always fails' } }),
        planner,
        plannerConfig: { maxActions: 5, maxPlanningTurns: 5, previousStepCount: 0 },
      }),
      makeStepContext(),
    )
    expect(result.status).toBe('failed')
    expect(result.error).toBe('Stopped: action limit reached — 5 of 5 actions used')
    // Each failed dispatch is one action, so the loop replanned exactly maxActions times —
    // bounded by the limit, not a consecutive-failure counter (which would have bailed at 3).
    expect(planCalls).toBe(5)
  })

  it('an adapter that refuses every send as a new document terminates at the action limit', async () => {
    let planCalls = 0
    const planner: Planner = {
      async plan() { planCalls++; return { plan: makeActionPlan({ stepComplete: false }) } },
    }
    const newDocument = {
      success: false,
      error: 'stale-observation: ref e2; nothing was sent',
      metadata: { binding: { outcome: 'stale-observation', ref: 'e2', inputSent: false } },
    }
    const result = await executeStep(
      'Click the button on a page that keeps reloading',
      ports({
        adapter: makeAdapter({ executeResult: newDocument }),
        planner,
        plannerConfig: { maxActions: 5, maxPlanningTurns: 10, previousStepCount: 0 },
      }),
      makeStepContext(),
    )
    expect(result.status).toBe('failed')
    expect(result.error).toBe('Stopped: action limit reached — 5 of 5 actions used')
    expect(result.evidence?.limitStop?.limit).toBe('actions')
    expect(planCalls).toBe(5)
    expect(
      result.evidence?.subActions.map((sub) => readBindingOutcomeMeta(sub.result)?.outcome),
    ).toEqual(Array(5).fill('stale-observation'))
  })

  it('a never-completing successful adapter also terminates at the action limit', async () => {
    let planCalls = 0
    const planner: Planner = {
      async plan() { planCalls++; return { plan: makeActionPlan({ stepComplete: false }) } },
    }
    const result = await executeStep(
      'Loop forever',
      ports({ adapter: makeAdapter({ executeResult: { success: true } }), planner, plannerConfig: { maxActions: 4, maxPlanningTurns: 4, previousStepCount: 0 } }),
      makeStepContext(),
    )
    expect(result.status).toBe('failed')
    expect(result.error).toBe('Stopped: action limit reached — 4 of 4 actions used')
    expect(planCalls).toBe(4)
  })

  it('a pre-aborted (timeout) signal returns the v1 timeout-reason failure', async () => {
    const controller = new AbortController()
    controller.abort(createTimeoutAbortReason('step', 30))
    const result = await executeStep(
      'Click Log in',
      ports({ adapter: makeAdapter(), planner: makePlanner(), abortSignal: controller.signal }),
      makeStepContext(),
    )
    expect(result.status).toBe('failed')
    expect(result.error).toBe('Step timed out after 30ms')
  })

  it('a pre-aborted (cancel) signal returns cancelled without calling the planner', async () => {
    const controller = new AbortController()
    controller.abort(new Error('User cancelled'))
    let planCalls = 0
    const planner: Planner = { async plan() { planCalls++; return { plan: makeActionPlan() } } }
    const result = await executeStep(
      'Click Log in',
      ports({ adapter: makeAdapter(), planner, abortSignal: controller.signal }),
      makeStepContext(),
    )
    expect(result.status).toBe('cancelled')
    expect(result.error).toBe('The run was cancelled before this step finished.')
    expect(planCalls).toBe(0)
  })

  it('a timeout abort raised during the planner call cannot be converted to passed', async () => {
    const controller = new AbortController()
    const planner: Planner = {
      async plan(_step, _screen, _context, abortSignal) {
        return new Promise((resolve, reject) => {
          abortSignal?.addEventListener('abort', () => reject(new Error('planner aborted')), { once: true })
          setTimeout(() => controller.abort(createTimeoutAbortReason('step', 30)), 5)
          setTimeout(() => resolve({ plan: makeActionPlan() }), 100)
        })
      },
    }
    const result = await executeStep('Click Log in', ports({ adapter: makeAdapter(), planner, abortSignal: controller.signal }), makeStepContext())
    expect(result.status).toBe('failed')
    expect(result.error).toBe('Step timed out after 30ms')
  })
})

// Settles after a tick so the loop is already waiting on it, then aborts the run if asked.
function throwing(message: string, abort?: () => void): () => Promise<never> {
  return async () => {
    await Promise.resolve()
    abort?.()
    throw new Error(message)
  }
}

interface ThrowingPort {
  port: string
  message: string
  ports: (fail: () => Promise<never>) => LoopPorts
}

// Observes normally until the first action is dispatched; every observe after that fails.
function observeFailingOnceExecuted(fail: () => Promise<never>, options?: FakeAdapterOptions) {
  const adapter = makeAdapter(options)
  const observe = adapter.observe.bind(adapter)
  const execute = adapter.execute.bind(adapter)
  let executed = 0
  adapter.execute = async (action, executeOptions) => {
    executed++
    return execute(action, executeOptions)
  }
  adapter.observe = async () => (executed === 0 ? observe() : fail())
  return adapter
}

const THROWING_PORTS: ThrowingPort[] = [
  {
    port: "the adapter's observe",
    message: 'The page closed while it was observed',
    ports: (fail) => ports({
      adapter: observeFailingOnceExecuted(fail),
      planner: makePlanner([makeActionPlan({ stepComplete: false })]),
    }),
  },
  {
    port: "the adapter's observe after a lost binding",
    message: 'The page closed while it was observed after a lost binding',
    ports: (fail) => ports({
      adapter: observeFailingOnceExecuted(fail, {
        executeResults: [{
          success: false,
          error: 'binding-lost: ref e2 is no longer on the page; nothing was sent',
          metadata: { binding: { outcome: 'binding-lost', ref: 'e2', inputSent: false } },
        }],
      }),
      planner: makePlanner([makeActionPlan({ stepComplete: false })]),
    }),
  },
  {
    port: "the adapter's observe before verification",
    message: 'The page closed before the step was verified',
    ports: (fail) => ports({
      adapter: observeFailingOnceExecuted(fail),
      planner: makePlanner([makeActionPlan({ stepComplete: true })]),
      verifier: makeVerifier(),
    }),
  },
  {
    port: 'the screenshot compressor',
    message: 'The screenshot could not be compressed',
    ports: (fail) => ports({
      adapter: makeAdapter({ screenshot: async () => Buffer.from('raw') }),
      planner: makePlanner(),
      compressor: { compress: fail, dimensions: async () => ({ width: 1280, height: 720 }) },
      vision: { effectiveResolution: 1024, screenshotSize: 100_000 },
      visionGate: { attachImage: true, captureMode: 'full', promptNote: '' },
    }),
  },
  {
    port: "the screenshot compressor's dimensions",
    message: 'The screenshot could not be measured',
    ports: (fail) => ports({
      adapter: makeAdapter({ screenshot: async () => Buffer.from('raw') }),
      planner: makePlanner(),
      compressor: {
        compress: async (buffer) => ({ buffer, imageWidth: 1280, imageHeight: 720 }),
        dimensions: fail,
      },
      visionGate: { attachImage: true, captureMode: 'full', promptNote: '' },
    }),
  },
  {
    port: 'the verifier',
    message: 'The verifier lost its connection',
    ports: (fail) => ports({ adapter: makeAdapter(), planner: makePlanner(), verifier: { verify: fail } }),
  },
]

describe('a port that throws while the run is aborted, and the same throw with no abort', () => {
  for (const { port, message, ports: portsFor } of THROWING_PORTS) {
    it(`${port} throwing after a cancel ends the step as cancelled, with its evidence`, async () => {
      const controller = new AbortController()
      const result = await executeStep(
        'Click Log in',
        {
          ...portsFor(throwing(message, () => controller.abort())),
          abortSignal: controller.signal,
        },
        makeStepContext(),
      )
      expect(result.status).toBe('cancelled')
      expect(result.error).toBe('The run was cancelled before this step finished.')
      expect(result.evidence?.conditionVerdicts?.ending).toBe('cancelled')
    })

    it(`${port} throwing after a timeout abort ends the step as failed with the timeout's message`, async () => {
      const controller = new AbortController()
      const reason = createTimeoutAbortReason('step', 250)
      const result = await executeStep(
        'Click Log in',
        {
          ...portsFor(throwing(message, () => controller.abort(reason))),
          abortSignal: controller.signal,
        },
        makeStepContext(),
      )
      expect(result.status).toBe('failed')
      expect(result.error).toBe(reason.message)
      expect(result.evidence?.conditionVerdicts?.ending).toBe('timeout')
    })

    it(`${port} throwing with no abort rejects executeStep with that error`, async () => {
      await expect(
        executeStep('Click Log in', portsFor(throwing(message)), makeStepContext()),
      ).rejects.toThrow(message)
    })
  }
})
