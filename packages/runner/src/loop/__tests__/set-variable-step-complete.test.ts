import { describe, expect, it } from 'vitest'
import type { Action } from '@vostride/agent-qa-ctrl/adapter'
import type { LoopPorts } from '../ports.js'
import type { VerificationResult, Verifier } from '../types.js'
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

function recordingVerifier(result: VerificationResult): Verifier & { actions: Action[] } {
  const actions: Action[] = []
  return {
    actions,
    async verify(_step, _before, _after, action) {
      actions.push(action)
      return { verification: result }
    },
  }
}

async function runSetVariable(onSetVariable: (name: string, value: string) => void) {
  const markers: string[] = []
  const adapter = makeAdapter({
    screenshot: async () => {
      markers.push('screenshot')
      return Buffer.from('raw')
    },
  })
  const verifier = recordingVerifier({
    conditions: [],
    dialogs: [],
    isAppError: false,
    reasoning: '',
  })
  const result = await executeStep(
    'Remember the order number as ORDER',
    ports({
      adapter,
      planner: makePlanner([
        makeActionPlan({
          action: { type: 'setVariable', name: 'ORDER', value: '1042' } as never,
          stepComplete: true,
        }),
      ]),
      verifier,
      onSetVariable: (name, value) => {
        markers.push('setVariable')
        onSetVariable(name, value)
      },
    }),
    makeStepContext(),
  )
  return { result, verifier, markers }
}

describe('setVariable that completes the step', () => {
  it('passes the step with no verification, no after-action screenshot and no annotation', async () => {
    const set: Record<string, string> = {}
    const { result, verifier, markers } = await runSetVariable((name, value) => {
      set[name] = value
    })

    expect(verifier.actions).toEqual([])
    expect(result.status).toBe('passed')
    expect(result.annotation).toBeUndefined()
    expect(set).toEqual({ ORDER: '1042' })
    const setAt = markers.indexOf('setVariable')
    expect(setAt).toBeGreaterThan(0)
    expect(markers.slice(0, setAt)).toContain('screenshot')
    expect(markers.slice(setAt + 1)).not.toContain('screenshot')
  })

  it('a setVariable whose callback throws still ends the step as passed, with the failed sub-action recorded', async () => {
    const { result, verifier } = await runSetVariable(() => {
      throw new Error('store is closed')
    })

    expect(verifier.actions).toEqual([])
    expect(result.status).toBe('passed')
    expect(result.evidence?.subActions[0]?.result.success).toBe(false)
  })
})
