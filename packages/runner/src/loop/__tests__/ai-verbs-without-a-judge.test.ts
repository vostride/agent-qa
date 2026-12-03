import { describe, expect, it } from 'vitest'
import type { Action, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { executeStep } from '../index.js'
import type { Planner, Verifier } from '../types.js'
import {
  makeActionPlan,
  makeAdapter,
  makePlanner,
  makeStepContext,
  makeVerifier,
  makeLoopPorts,
} from './loop-harness.js'

function recordingAdapter(): { adapter: PlatformAdapter; executed: Action[] } {
  const executed: Action[] = []
  const adapter: PlatformAdapter = {
    ...makeAdapter(),
    async execute(action: Action) {
      executed.push(action)
      return { success: true }
    },
  }
  return { adapter, executed }
}

const unreachable = async (): Promise<never> => {
  throw new Error('the other model verb was called')
}

const loopOnly = (verb: string) =>
  `${verb} is not dispatched by the control core: the run loop answers it. Nothing was sent.`

async function run(action: Record<string, unknown> & { type: string }, verifier: Verifier) {
  const { adapter, executed } = recordingAdapter()
  const planned = makePlanner([
    makeActionPlan({ action, stepComplete: true }),
    makeActionPlan({ reasoning: 'giving up', stepComplete: false, stepFailed: true }),
  ])
  // The failure context each planning turn was handed, copied before the loop changes it.
  const handed: Array<string | undefined> = []
  const planner: Planner = {
    async plan(step, screen, context, signal) {
      handed.push(context.failureContext)
      return planned.plan(step, screen, context, signal)
    },
  }
  const result = await executeStep(
    'Check the page',
    makeLoopPorts({ adapter, planner, verifier }),
    makeStepContext(),
  )
  return { result, executed, handed }
}

describe('assertAI and extractAI with no judge bound', () => {
  it('an assertAI with no judgeClaim is refused by the core, reaches no adapter and is debited', async () => {
    const { result, executed, handed } = await run(
      { type: 'assertAI', claim: 'the banner is visible', mode: 'text' },
      { ...makeVerifier(), extractData: unreachable },
    )

    expect(executed).toEqual([])
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 1 })
    expect(result.evidence?.subActions[0]?.result.error).toBe(loopOnly('assertAI'))
    expect(handed[1]).toContain(loopOnly('assertAI'))
  })

  it('an extractAI with no extractData is refused by the core, reaches no adapter and is debited', async () => {
    const { result, executed, handed } = await run(
      { type: 'extractAI', query: 'the order id' },
      { ...makeVerifier(), judgeClaim: unreachable },
    )

    expect(executed).toEqual([])
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 1 })
    expect(result.evidence?.subActions[0]?.result.error).toBe(loopOnly('extractAI'))
    expect(handed[1]).toContain(loopOnly('extractAI'))
  })
})
