import { describe, expect, it } from 'vitest'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { buildScreenState, type InterimNode } from '@vostride/agent-qa-ctrl'
import { executeStep } from '../index.js'
import type { ActionPlan } from '../types.js'
import { makeLoopPorts, makePlanner, makeStepContext } from './loop-harness.js'

function screenOf(nodes: InterimNode[]): ScreenState {
  return buildScreenState({
    platform: 'web',
    nodes: nodes.map((node, i) => ({
      bounds: { x: 0, y: i * 60, width: 400, height: 50 },
      ...node,
    })),
    viewport: { width: 400, height: 800 },
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 400, contentHeight: 800 },
    coordSpace: 'viewport',
    timestamp: 0,
  }).state
}

function refNamed(screen: ScreenState, name: string): string {
  const element = screen.elements.find((candidate) => candidate.name === name)
  if (element === undefined) throw new Error(`no element named ${name}`)
  return element.ref
}

const PRIOR = screenOf([
  { role: 'button', name: 'Save' },
  { role: 'button', name: 'Cancel' },
])
// A banner is inserted first, so the fresh "Save" sits at the prior "Cancel"'s ref.
const FRESH = screenOf([
  { role: 'button', name: 'Banner' },
  { role: 'button', name: 'Save' },
  { role: 'button', name: 'Cancel' },
])

const STALE: ActionResult = { success: false, error: 'Unknown ref "e1"' }
const READ: ActionResult = { success: true, data: 'https://app.test/actual' }

describe('a healed value verb', () => {
  it("keeps the adapter's result and records no assert outcome", async () => {
    const executed: Action[] = []
    const adapter: PlatformAdapter = {
      platform: 'web',
      async setup() {},
      async cleanup() {},
      async observe() {
        return executed.length === 0 ? PRIOR : FRESH
      },
      async execute(action: Action) {
        executed.push(action)
        return executed.length === 1 ? STALE : READ
      },
    }
    const assertValue = {
      type: 'assertValue',
      source: 'url',
      op: 'equals',
      expected: 'https://app.test/expected',
      ref: 'e1',
    } as unknown as ActionPlan['action']

    const result = await executeStep(
      'Check the address',
      makeLoopPorts({
        adapter,
        planner: makePlanner([{
          reasoning: 'scripted',
          action: assertValue,
          confidence: 0.9,
          stepComplete: true,
          stepFailed: false,
        }]),
        plannerConfig: { maxActions: 10, maxPlanningTurns: 10, previousStepCount: 0 },
      }),
      makeStepContext(),
    )

    expect(executed).toEqual([
      assertValue,
      { ...assertValue, ref: refNamed(FRESH, 'Save') },
    ])
    expect(result.evidence?.subActions).toHaveLength(1)
    expect(result.evidence?.subActions[0]?.result).toEqual(READ)
    expect(result.evidence).not.toHaveProperty('assertOutcome')
  })
})
