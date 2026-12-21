import { describe, it, expect, vi } from 'vitest'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { PlatformAdapter, Action, ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import { SecretRedactor, SecretStore, buildScreenState } from '@vostride/agent-qa-ctrl'
import { APP_OBSERVED_DATA_CLOSE, APP_OBSERVED_DATA_OPEN } from '@vostride/agent-qa-safety'
import { executeStep } from '../index.js'
import { buildVerificationPrompt, composeTurnMessages } from '../prompts.js'
import type { Planner, StepContext, Verifier } from '../types.js'
import { buildAgentScreenState } from './screen-fixtures.js'
import {
  makeActionPlan,
  makeLoopPorts,
  makePlanner,
  makeStepContext,
  makeVerifier,
} from './loop-harness.js'

const SECRET = 'opal-harbour-71'
const MARKER = '[secret:VAULT_CODE]'
const BOUNDS = { x: 0, y: 0, width: 300, height: 40 }

function redactor(value = SECRET): SecretRedactor {
  return new SecretRedactor(new SecretStore({ VAULT_CODE: value }))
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
  contexts: StepContext[],
  action: Record<string, unknown> & { type: string },
): Planner {
  return {
    async plan(_step, screen, context) {
      screens.push(screen)
      contexts.push({ ...context })
      return { plan: makeActionPlan({ action, stepComplete: true }) }
    },
  }
}

async function run(
  observation: ScreenState,
  action: Record<string, unknown> & { type: string },
  value = SECRET,
) {
  const calls: Action[] = []
  const screens: ScreenState[] = []
  const contexts: StepContext[] = []
  const ports = makeLoopPorts({
    adapter: recordingAdapter(observation, calls),
    planner: screenPlanner(screens, contexts, action),
    verifier: makeVerifier(),
    plannerConfig: { maxActions: 4, maxPlanningTurns: 4, previousStepCount: 0 },
    secretRedactor: redactor(value),
  })
  const result = await executeStep('Fill in the vault code', ports, makeStepContext())
  return { calls, screens, contexts, result }
}

describe('a declared secret inside an observed value', () => {
  it.each([
    {
      reader: 'the judge',
      method: 'judgeClaim',
      action: { type: 'assertAI', claim: 'the vault button is visible', mode: 'text' },
    },
    {
      reader: 'the extractor',
      method: 'extractData',
      action: {
        type: 'extractAI',
        query: 'read the button label',
        schema: [{ name: 'label', type: 'string', description: 'the button label' }],
      },
    },
  ] as const)("hands $reader the run's mask before the frame", async ({ method, action }) => {
    const { state } = buildScreenState({
      platform: 'web',
      nodes: [{ role: 'button', name: `Vault ${SECRET}`, bounds: BOUNDS }],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
    })
    const verifier = {
      ...makeVerifier(),
      judgeClaim: vi.fn<NonNullable<Verifier['judgeClaim']>>().mockResolvedValue({
        outcome: 'judged',
        verdict: true,
        rationale: 'the button is visible',
      }),
      extractData: vi.fn<NonNullable<Verifier['extractData']>>().mockResolvedValue({
        outcome: 'extracted',
        fields: { label: 'Vault' },
      }),
    }
    const ports = makeLoopPorts({
      adapter: recordingAdapter(state, []),
      planner: makePlanner([makeActionPlan({ action, stepComplete: true })]),
      verifier,
      secretRedactor: redactor(),
    })
    await executeStep('Read the vault button', ports, makeStepContext())
    const [, screen, options] = verifier[method].mock.calls[0]
    expect(screen.tree.includes(SECRET)).toBe(true)
    expect(typeof options.mask === 'function').toBe(true)
    const masked = options.mask?.(screen.tree)
    expect(masked === screen.tree.replace(SECRET, MARKER)).toBe(true)
    expect(masked?.includes(SECRET)).toBe(false)
  })

  describe.each([
    ['opening', APP_OBSERVED_DATA_OPEN],
    ['closing', APP_OBSERVED_DATA_CLOSE],
  ])('a declared value spanning the %s marker', (_, marker) => {
    for (const stepFailed of [false, true]) {
      const path = stepFailed ? 'when the planner gives up' : 'after a click'
      it(`masks the verifier's request before the frame ${path}`, async () => {
        const value = `orchard${marker}sprout`
        const secretRedactor = redactor(value)
        const { state } = buildScreenState({
          platform: 'web',
          nodes: [{ role: 'button', name: `Open ${value}`, bounds: BOUNDS }],
          viewport: { width: 390, height: 844 },
          scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
          coordSpace: 'viewport',
          timestamp: 1700000000000,
        })
        const verify = vi.fn(makeVerifier().verify)
        const plan = makeActionPlan({
          action: { type: 'click', ref: 'e1' },
          stepComplete: !stepFailed,
          stepFailed,
        })
        const ports = makeLoopPorts({
          adapter: recordingAdapter(state, []),
          planner: makePlanner([plan]),
          verifier: { verify },
          secretRedactor,
        })
        await executeStep('Open the vault', ports, makeStepContext())
        const [
          step, before, after, action, shot, , note, predicate, author, evidence, record, mask,
        ] = verify.mock.calls[0]
        expect(record?.observations?.at(-1)?.for).toBe(stepFailed ? 'ending' : 'verify')
        const request = buildVerificationPrompt(
          step, before, after, action, !!shot, note, predicate, author, evidence, record, mask,
        )
        const line = after.tree.split('\n').find((part) => part.startsWith('- button '))!
        expect(line.includes(value)).toBe(true)
        const final = request.split('Screen now (settled, after the last action):\n')[1]
        expect(final.includes(secretRedactor.redactString(line))).toBe(true)
        expect(request.includes(line)).toBe(false)
        expect(request.includes(value)).toBe(false)
      })
    }
  })

  it.each([
    ['opening', APP_OBSERVED_DATA_OPEN],
    ['closing', APP_OBSERVED_DATA_CLOSE],
  ])("masks the %s marker in the planner's observation before the frame", async (_, marker) => {
    const value = `orchard${marker}sprout`
    const { state } = buildScreenState({
      platform: 'web',
      nodes: [{ role: 'button', name: `Open ${value}`, bounds: BOUNDS }],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
    })
    const { screens, contexts } = await run(state, { type: 'click', ref: 'e1' }, value)
    const printed = screens[0].tree.split('\n').find((line) => line.startsWith('- button '))
    if (!printed) throw new Error('Expected a button line')
    expect(printed.includes(value)).toBe(true)
    const content = composeTurnMessages(contexts[0], screens[0]).at(-2)?.content
    if (typeof content !== 'string') throw new Error('Expected a text observation')
    expect(content.includes(`- button "Open ${MARKER}"`)).toBe(true)
    expect(content.includes(printed)).toBe(false)
    expect(content.includes(value)).toBe(false)
  })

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
