import { describe, expect, it } from 'vitest'
import type { Action } from '@vostride/agent-qa-ctrl/adapter'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import type { LoopPorts } from '../ports.js'
import type { Planner, VerificationResult, Verifier } from '../types.js'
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

// The planner sets the variable and claims completion, then gives up on its next turn.
async function runFailedSetVariable(value: string, sink: (name: string, value: string) => void) {
  const sunk: Array<[string, string]> = []
  const planned = makePlanner([
    makeActionPlan({
      action: { type: 'setVariable', name: 'ORDER', value } as never,
      stepComplete: true,
    }),
    makeActionPlan({ reasoning: 'giving up', stepComplete: false, stepFailed: true }),
  ])
  const handed: Array<string | undefined> = []
  const planner: Planner = {
    async plan(step, screen, context, signal) {
      handed.push(context.failureContext)
      return planned.plan(step, screen, context, signal)
    },
  }
  const secretStore = new SecretStore({ TOKEN: 'tok-9f8e7d6c' })
  const result = await executeStep(
    'Remember the order number as ORDER',
    ports({
      adapter: makeAdapter(),
      planner,
      verifier: recordingVerifier({
        conditions: [],
        dialogs: [],
        isAppError: false,
        reasoning: '',
      }),
      secretStore,
      secretRedactor: new SecretRedactor(secretStore),
      onSetVariable: (name, set) => {
        sunk.push([name, set])
        sink(name, set)
      },
    }),
    makeStepContext(),
  )
  return { result, handed, sunk }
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

  it('a setVariable whose callback throws does not pass the step and goes back to the planner', async () => {
    const { result, handed } = await runFailedSetVariable('1042', () => {
      throw new Error('store is closed')
    })

    expect(result.status).not.toBe('passed')
    expect(result.evidence?.subActions[0]?.result).toMatchObject({
      success: false,
      error: 'store is closed',
    })
    expect(handed).toHaveLength(2)
    expect(handed[1]).toContain('Sub-action 1 failed: store is closed')
  })

  it('a setVariable whose value is a literal secret marker is refused and does not pass the step', async () => {
    const { result, handed, sunk } = await runFailedSetVariable('[secret:TOKEN]', () => {})

    expect(sunk).toEqual([])
    expect(result.status).not.toBe('passed')
    expect(result.evidence?.subActions[0]?.result.error).toContain(
      'contains the masked placeholder [secret:TOKEN]',
    )
    expect(handed).toHaveLength(2)
    expect(handed[1]).toContain('contains the masked placeholder [secret:TOKEN]')
  })

  it('a setVariable whose template names no declared secret is refused and does not pass the step', async () => {
    const { result, handed, sunk } = await runFailedSetVariable('{{secret:NEVER}}', () => {})

    expect(sunk).toEqual([])
    expect(result.status).not.toBe('passed')
    expect(result.evidence?.subActions[0]?.result.error).toBe('Secret not found: NEVER')
    expect(handed).toHaveLength(2)
    expect(handed[1]).toContain('Secret not found: NEVER')
  })
})
