import { describe, expect, it } from 'vitest'
import type { Action, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { executeStep } from '../index.js'
import type { Verifier } from '../types.js'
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

async function run(action: Record<string, unknown> & { type: string }, verifier: Verifier) {
  const { adapter, executed } = recordingAdapter()
  const result = await executeStep(
    'Check the page',
    makeLoopPorts({
      adapter,
      planner: makePlanner([makeActionPlan({ action, stepComplete: true })]),
      verifier,
    }),
    makeStepContext(),
  )
  return { result, executed }
}

describe('assertAI and extractAI with no judge bound', () => {
  it('an assertAI with no judgeClaim is sent to the adapter today and debited', async () => {
    const { result, executed } = await run(
      { type: 'assertAI', claim: 'the banner is visible', mode: 'text' },
      { ...makeVerifier(), extractData: unreachable },
    )

    expect(executed.map((sent) => sent.type)).toEqual(['assertAI'])
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 1 })
  })

  it('an extractAI with no extractData is sent to the adapter today and debited', async () => {
    const { result, executed } = await run(
      { type: 'extractAI', query: 'the order id' },
      { ...makeVerifier(), judgeClaim: unreachable },
    )

    expect(executed.map((sent) => sent.type)).toEqual(['extractAI'])
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 1 })
  })
})
