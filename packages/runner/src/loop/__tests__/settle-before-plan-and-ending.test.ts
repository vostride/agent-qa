import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { scriptedVerification } from '../../testing/condition-verdicts.js'
import type { StepResult } from '../../result.js'
import { executeStep } from '../index.js'
import type { ActionPlan, Planner, Verifier } from '../types.js'
import { buildAgentScreenState } from './screen-fixtures.js'
import { makeActionPlan, makeLoopPorts, makeStepContext } from './loop-harness.js'

type Entry = { kind: 'observe'; at: number } | { kind: 'plan' } | { kind: 'verify' }

// Names differ by letters: digits are dropped before the screen is hashed.
const WORDS = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India']

function unsettledAdapter(log: Entry[]): PlatformAdapter {
  let n = 0
  return {
    platform: 'ios',
    async setup() {},
    async cleanup() {},
    async observe(): Promise<ScreenState> {
      log.push({ kind: 'observe', at: Date.now() })
      const name = WORDS[n++ % WORDS.length]
      const bounds = { x: 0, y: 0, width: 50, height: 44 }
      return buildAgentScreenState({
        platform: 'ios',
        elements: [{ ref: 'e1', role: 'button', name, bounds }],
      })
    },
    async execute(): Promise<ActionResult> {
      return { success: true }
    },
  }
}

function markingPlanner(log: Entry[], plan: ActionPlan): Planner {
  return {
    async plan() {
      log.push({ kind: 'plan' })
      return { plan }
    },
  }
}

function markingVerifier(log: Entry[]): Verifier {
  return {
    async verify(step, _before, after, action) {
      log.push({ kind: 'verify' })
      return {
        verification: scriptedVerification({ step, after, action, pass: false, reasoning: 'no' }),
      }
    },
  }
}

async function driveWithFakeClock<T>(pending: Promise<T>): Promise<T> {
  let done = false
  let failed = false
  let value: T | undefined
  let error: unknown
  pending.then(
    v => { done = true; value = v },
    e => { done = true; failed = true; error = e },
  )
  for (let step = 0; step < 1000 && !done; step++) await vi.advanceTimersByTimeAsync(10)
  if (!done) throw new Error('executeStep did not settle within 1000 fake-clock steps')
  if (failed) throw error
  return value as T
}

function observeTimesBetween(log: Entry[], from: number, to: number): number[] {
  const times = log
    .slice(from, to)
    .flatMap((entry) => (entry.kind === 'observe' ? [entry.at] : []))
  return times.map((at) => at - times[0]!)
}

const GIVE_UP = makeActionPlan({
  reasoning: 'The step cannot be done',
  action: { type: 'delay', ms: 0 },
  stepComplete: false,
  stepFailed: true,
})

async function run(log: Entry[], verifier?: Verifier): Promise<StepResult> {
  return driveWithFakeClock(executeStep(
    'Tap the button',
    makeLoopPorts({
      adapter: unsettledAdapter(log),
      planner: markingPlanner(log, GIVE_UP),
      ...(verifier !== undefined ? { verifier } : {}),
    }),
    makeStepContext(),
  ))
}

describe('settle before a plan and before an ending is judged', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('before a plan, one observe and three more, back to back', async () => {
    const log: Entry[] = []
    await run(log)

    const firstPlan = log.findIndex((entry) => entry.kind === 'plan')
    expect(firstPlan).toBe(4)
    expect(observeTimesBetween(log, 0, firstPlan)).toEqual([0, 0, 0, 0])
  })

  it('before an ending is judged, one observe and three more, the polls 500 ms apart', async () => {
    const log: Entry[] = []
    const result = await run(log, markingVerifier(log))

    const plan = log.findIndex((entry) => entry.kind === 'plan')
    const verify = log.findIndex((entry) => entry.kind === 'verify')
    expect(result.evidence?.conditionVerdicts?.ending).toBe('give-up')
    expect(verify - plan - 1).toBe(4)
    expect(observeTimesBetween(log, plan + 1, verify)).toEqual([0, 500, 1000, 1500])
  })
})
