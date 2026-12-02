import { describe, expect, it } from 'vitest'
import type { ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import { scriptedVerification } from '../../testing/condition-verdicts.js'
import { executeStep } from '../index.js'
import type { Planner, Verifier } from '../types.js'
import { makeActionPlan, makeLoopPorts, makeStepContext } from './loop-harness.js'

function markingAdapter(calls: string[], withScreenshot: boolean): PlatformAdapter {
  const screen = makeScreenState()
  const adapter: PlatformAdapter = {
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      calls.push('observe')
      return screen
    },
    async execute(): Promise<ActionResult> {
      calls.push('execute')
      return { success: true }
    },
  }
  if (withScreenshot) {
    adapter.screenshot = async () => {
      calls.push('screenshot')
      return Buffer.from('png')
    }
  }
  return adapter
}

function markingPlanner(calls: string[]): Planner {
  return {
    async plan() {
      calls.push('plan')
      return { plan: makeActionPlan({ action: { type: 'click', ref: 'e2' }, stepComplete: true }) }
    },
  }
}

function markingVerifier(calls: string[]): Verifier {
  return {
    async verify(step, _before, after, action) {
      calls.push('verify')
      return {
        verification: scriptedVerification({ step, after, action, pass: true, reasoning: 'done' }),
      }
    },
  }
}

async function run(withScreenshot: boolean): Promise<string[]> {
  const calls: string[] = []
  const result = await executeStep(
    'Click the Log in button',
    makeLoopPorts({
      adapter: markingAdapter(calls, withScreenshot),
      planner: markingPlanner(calls),
      verifier: markingVerifier(calls),
    }),
    makeStepContext(),
  )
  expect(result.status).toBe('passed')
  return calls
}

describe('the adapter calls one action makes', () => {
  it('a step of one action makes these adapter calls, in this order', async () => {
    expect(await run(true)).toEqual([
      'screenshot',
      'observe',
      'observe',
      'screenshot',
      'plan',
      'execute',
      'screenshot',
      'observe',
      'observe',
      'screenshot',
      'verify',
    ])
  })

  it('an adapter with no screenshot is only observed and executed', async () => {
    expect(await run(false)).toEqual([
      'observe',
      'observe',
      'plan',
      'execute',
      'observe',
      'observe',
      'verify',
    ])
  })
})
