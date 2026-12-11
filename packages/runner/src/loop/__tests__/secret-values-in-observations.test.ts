import { describe, it, expect } from 'vitest'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { PlatformAdapter, Action, ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import { SecretRedactor, SecretStore, buildScreenState } from '@vostride/agent-qa-ctrl'
import { executeStep } from '../index.js'
import type { Planner } from '../types.js'
import { buildAgentScreenState } from './screen-fixtures.js'
import { makeActionPlan, makeLoopPorts, makeStepContext, makeVerifier } from './loop-harness.js'

const SECRET = 'opal-harbour-71'
const MARKER = '[secret:VAULT_CODE]'
const BOUNDS = { x: 0, y: 0, width: 300, height: 40 }

function redactor(): SecretRedactor {
  return new SecretRedactor(new SecretStore({ VAULT_CODE: SECRET }))
}

function recordingAdapter(observation: ScreenState, calls: Action[]): PlatformAdapter {
  return {
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      return observation
    },
    async execute(action: Action): Promise<ActionResult> {
      calls.push(action)
      return { success: true }
    },
  }
}

function screenPlanner(
  screens: ScreenState[],
  action: Record<string, unknown> & { type: string },
): Planner {
  return {
    async plan(_step, screen) {
      screens.push(screen)
      return { plan: makeActionPlan({ action, stepComplete: true }) }
    },
  }
}

async function run(observation: ScreenState, action: Record<string, unknown> & { type: string }) {
  const calls: Action[] = []
  const screens: ScreenState[] = []
  const ports = makeLoopPorts({
    adapter: recordingAdapter(observation, calls),
    planner: screenPlanner(screens, action),
    verifier: makeVerifier(),
    plannerConfig: { maxActions: 4, maxPlanningTurns: 4, previousStepCount: 0 },
    secretRedactor: redactor(),
  })
  const result = await executeStep('Fill in the vault code', ports, makeStepContext())
  return { calls, screens, result }
}

describe('a declared secret inside an observed value', () => {
  it('the planner never reads a declared secret, nor does the recorded state', async () => {
    const { state: observation } = buildScreenState({
      platform: 'web',
      nodes: [{ role: 'textbox', name: 'Vault code', value: SECRET, bounds: BOUNDS }],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
    })
    expect(observation.tree).toContain(`value: ${JSON.stringify(SECRET)}`)
    const { screens, result } = await run(observation, { type: 'click', ref: 'e1' })
    expect(screens).toHaveLength(1)
    expect(screens[0].elements[0].value).toBe(MARKER)
    expect(screens[0].tree).toContain(`value: ${JSON.stringify(MARKER)}`)
    expect(screens[0].tree).not.toContain(SECRET)
    expect(JSON.stringify(screens[0])).not.toContain(SECRET)
    const stateBefore = result.evidence?.subActions[0]?.stateBefore
    expect(stateBefore?.elements[0].value).toBe(MARKER)
    expect(stateBefore?.tree).toContain(`value: ${JSON.stringify(MARKER)}`)
    expect(stateBefore?.tree).not.toContain(SECRET)
    expect(JSON.stringify(stateBefore)).not.toContain(SECRET)
  })

  it('a select already on an option labelled with a secret is still skipped', async () => {
    const observation = buildAgentScreenState({
      platform: 'web',
      elements: [{ ref: 'e1', role: 'combobox', name: 'Vault', value: SECRET, bounds: BOUNDS }],
    })
    observation.elements[0].selectedOptions = [{ label: SECRET, value: 'vault-opal' }]
    const { calls, result } = await run(observation, { type: 'select', ref: 'e1', value: SECRET })
    expect(calls).toHaveLength(0)
    const sub = result.evidence?.subActions[0]
    expect(sub?.operationEvidence?.input?.[0]).toEqual({
      verb: 'select',
      inputSent: false,
      currentState: MARKER,
      property: 'value',
    })
    expect(sub?.result.metadata?.['idempotentNoop']).toEqual({
      currentState: MARKER,
      property: 'value',
      inputSent: false,
    })
  })
})
