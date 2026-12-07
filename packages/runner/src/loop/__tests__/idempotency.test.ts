import { describe, it, expect } from 'vitest'
import type { ScreenState, ElementInfo, ElementState } from '@vostride/agent-qa-schema'
import { asRef } from '@vostride/agent-qa-schema'
import type { PlatformAdapter, Action, ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import type { LoopPorts } from '../ports.js'
import { executeStep } from '../index.js'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import { buildAgentScreenState } from './screen-fixtures.js'
import {
  makeActionPlan,
  makeStepContext,
  makeVerifier,
  makePlanner,
  makeLoopPorts,
  type LoopTestPorts,
} from './loop-harness.js'
import { ToolRegistry } from '@vostride/agent-qa-ctrl'
import { registerAllActions } from '@vostride/agent-qa-ctrl'
import { toolCallToActionPlan } from '../../tools/builder.js'
import { desiredStateSatisfied } from '@vostride/agent-qa-ctrl'

// Block A: pure comparator fixtures

function checkable(
  state: Partial<ElementState>,
  opts: {
    role?: string
    value?: string
    attributes?: Record<string, string>
    selectedOptions?: { label: string; value: string }[]
  } = {},
): ScreenState {
  const element: ElementInfo = {
    ref: asRef('e1'),
    role: opts.role ?? 'checkbox',
    name: 'Wi-Fi',
    nameNormalized: 'wi-fi',
    state: { enabled: true, focused: false, visible: true, ...state },
    labels: {},
    attributes: opts.attributes ?? {},
    ...(opts.value !== undefined ? { value: opts.value } : {}),
    ...(opts.selectedOptions !== undefined ? { selectedOptions: opts.selectedOptions } : {}),
  }
  return makeScreenState({ elements: [element] })
}

const TAP_WORDS = ['checked', 'unchecked', 'selected', 'unselected'] as const
const CHECKED_HIT = { currentState: 'checked', property: 'checked' }
const UNCHECKED_HIT = { currentState: 'unchecked', property: 'checked' }

const TOGGLE_FIXTURES: { label: string; role: string; attributes?: Record<string, string> }[] = [
  { label: 'role checkbox', role: 'checkbox' },
  { label: 'role switch', role: 'switch' },
  { label: 'role radio', role: 'radio' },
  { label: 'role button with checkable "true"', role: 'button', attributes: { checkable: 'true' } },
]

function ordinary(selected: boolean): ScreenState {
  return checkable(
    { selected },
    { role: 'button', attributes: { checkable: 'false', selected: String(selected) } },
  )
}

describe('desiredStateSatisfied: real toggles read checked for the four toggle words, on a tap and a click', () => {
  for (const fx of TOGGLE_FIXTURES) {
    it(`${fx.label} with checked true satisfies checked and selected as 'checked', and neither of the others`, () => {
      const screen = checkable({ checked: true }, { role: fx.role, ...(fx.attributes ? { attributes: fx.attributes } : {}) })
      for (const type of ['tap', 'click']) {
        expect(desiredStateSatisfied({ type, ref: 'e1', desiredState: 'checked' }, screen))
          .toEqual(CHECKED_HIT)
        expect(desiredStateSatisfied({ type, ref: 'e1', desiredState: 'selected' }, screen))
          .toEqual(CHECKED_HIT)
        expect(desiredStateSatisfied({ type, ref: 'e1', desiredState: 'unchecked' }, screen)).toBeUndefined()
        expect(desiredStateSatisfied({ type, ref: 'e1', desiredState: 'unselected' }, screen)).toBeUndefined()
      }
    })

    it(`${fx.label} with checked false satisfies unchecked and unselected as 'unchecked', and neither of the others`, () => {
      const screen = checkable({ checked: false }, { role: fx.role, ...(fx.attributes ? { attributes: fx.attributes } : {}) })
      for (const type of ['tap', 'click']) {
        expect(desiredStateSatisfied({ type, ref: 'e1', desiredState: 'unchecked' }, screen))
          .toEqual(UNCHECKED_HIT)
        expect(desiredStateSatisfied({ type, ref: 'e1', desiredState: 'unselected' }, screen))
          .toEqual(UNCHECKED_HIT)
        expect(desiredStateSatisfied({ type, ref: 'e1', desiredState: 'checked' }, screen)).toBeUndefined()
        expect(desiredStateSatisfied({ type, ref: 'e1', desiredState: 'selected' }, screen)).toBeUndefined()
      }
    })

    it(`${fx.label} with checked ABSENT satisfies none of the four — positive evidence only`, () => {
      for (const selected of [undefined, true, false]) {
        const state: Partial<ElementState> = selected === undefined ? {} : { selected }
        const screen = checkable(state, { role: fx.role, ...(fx.attributes ? { attributes: fx.attributes } : {}) })
        for (const desiredState of TAP_WORDS) {
          expect(desiredStateSatisfied({ type: 'tap', ref: 'e1', desiredState }, screen)).toBeUndefined()
        }
      }
    })
  }
})

describe('desiredStateSatisfied: an ordinary node exposing selected', () => {
  it('a tap keeps acting on an ordinary role-button whatever its selected state, for all four words', () => {
    for (const selected of [true, false]) {
      for (const desiredState of TAP_WORDS) {
        expect(desiredStateSatisfied({ type: 'tap', ref: 'e1', desiredState }, ordinary(selected))).toBeUndefined()
      }
    }
  })

  it('a click on an ordinary role-button reads selected, and not checked', () => {
    const click = (desiredState: (typeof TAP_WORDS)[number]) => ({ type: 'click', ref: 'e1', desiredState })
    expect(desiredStateSatisfied(click('selected'), ordinary(true)))
      .toEqual({ currentState: 'selected', property: 'selected' })
    expect(desiredStateSatisfied(click('unselected'), ordinary(false)))
      .toEqual({ currentState: 'unselected', property: 'selected' })
    for (const selected of [true, false]) {
      expect(desiredStateSatisfied(click(selected ? 'unselected' : 'selected'), ordinary(selected))).toBeUndefined()
      expect(desiredStateSatisfied(click('checked'), ordinary(selected))).toBeUndefined()
      expect(desiredStateSatisfied(click('unchecked'), ordinary(selected))).toBeUndefined()
    }
  })

  it('an ordinary role-button carrying a hand-built checked state still acts', () => {
    for (const checked of [true, false]) {
      const screen = checkable({ checked, selected: checked }, { role: 'button', attributes: { checkable: 'false' } })
      for (const desiredState of TAP_WORDS) {
        expect(desiredStateSatisfied({ type: 'tap', ref: 'e1', desiredState }, screen)).toBeUndefined()
      }
    }
  })
})

describe('desiredStateSatisfied: pickers act on the persisted value', () => {
  it('nativeSelect and pickerSelect no-op when the persisted value already equals the requested value', () => {
    for (const type of ['nativeSelect', 'pickerSelect']) {
      // Already on Option A ⇒ suppress.
      expect(desiredStateSatisfied({ type, ref: 'e1', value: 'Option A' }, checkable({}, { role: 'combobox', value: 'Option A' }))).toBeDefined()
      // Different requested value ⇒ act.
      expect(desiredStateSatisfied({ type, ref: 'e1', value: 'Option B' }, checkable({}, { role: 'combobox', value: 'Option A' }))).toBeUndefined()
      // Persisted value absent ⇒ act (positive evidence only).
      expect(desiredStateSatisfied({ type, ref: 'e1', value: 'Option A' }, checkable({}, { role: 'combobox' }))).toBeUndefined()
    }
  })

  it('a select no-ops on its one chosen option, and acts on a value with no chosen option', () => {
    const select = { type: 'select', ref: 'e1', value: 'Option A' }
    const chosen = checkable({}, {
      role: 'combobox',
      value: 'Option A',
      selectedOptions: [{ label: 'Option A', value: 'a' }],
    })
    expect(desiredStateSatisfied(select, chosen)).toEqual({ currentState: 'Option A', property: 'value' })
    expect(desiredStateSatisfied(select, checkable({}, { role: 'combobox', value: 'Option A' }))).toBeUndefined()
  })

  it('an action with no desiredState and a non-picker type is always undefined (no idempotency claim)', () => {
    expect(desiredStateSatisfied({ type: 'tap', ref: 'e1' }, checkable({ checked: true }))).toBeUndefined()
  })

  it('a hit holds the state it found and the property it read', () => {
    const toggle = { type: 'tap', ref: 'e1', desiredState: 'checked' } as const
    expect(desiredStateSatisfied(toggle, checkable({ checked: true }))).toEqual(CHECKED_HIT)
    const picker = { type: 'nativeSelect', ref: 'e1', value: 'Option A' }
    expect(desiredStateSatisfied(picker, checkable({}, { role: 'combobox', value: 'Option A' })))
      .toEqual({ currentState: 'Option A', property: 'value' })
  })
})

function ports(overrides: LoopTestPorts): LoopPorts {
  return makeLoopPorts(overrides)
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

interface LooseSub {
  result?: { success?: boolean; error?: string; metadata?: Record<string, unknown> }
}

function firstSub(result: Awaited<ReturnType<typeof executeStep>>): LooseSub | undefined {
  const ev = result.evidence as { subActions?: LooseSub[] } | undefined
  return ev?.subActions?.[0]
}

describe('the seam suppresses a satisfied desiredState', () => {
  it('a checked toggle with desiredState=checked never calls adapter.execute and records idempotentNoop', async () => {
    const observation = buildAgentScreenState({
      url: 'https://x.test/settings',
      elements: [{ ref: 'e1', role: 'checkbox', name: 'Wi-Fi', state: { checked: true }, bounds: { x: 20, y: 80, width: 300, height: 44 } }],
      metadata: { coordSpace: 'viewport', viewportWidth: 390, viewportHeight: 844 },
    })
    const calls: Action[] = []
    const adapter = recordingAdapter(observation, calls)
    const plans = [makeActionPlan({ action: { type: 'tap', ref: 'e1', desiredState: 'checked' }, stepComplete: true })]

    const result = await executeStep(
      'Ensure Wi-Fi is on',
      ports({ adapter, planner: makePlanner(plans), verifier: makeVerifier(), plannerConfig: { maxActions: 4, maxPlanningTurns: 4, previousStepCount: 0 } }),
      makeStepContext(),
    )

    // The check runs before `adapter.execute`, so a satisfied state sends no adapter call.
    expect(calls.length).toBe(0)
    const sub = firstSub(result)
    const noop = sub?.result?.metadata?.['idempotentNoop'] as { currentState?: unknown } | undefined
    expect(noop).toEqual({ currentState: 'checked', property: 'checked', inputSent: false })
    expect(sub?.result?.success).toBe(false)
    expect(sub?.result?.error).toBeUndefined()
  })

  it('an UNsatisfied desiredState=checked (state.checked false) falls through to a plain tap', async () => {
    const observation = buildAgentScreenState({
      url: 'https://x.test/settings',
      elements: [{ ref: 'e1', role: 'checkbox', name: 'Wi-Fi', state: { checked: false }, bounds: { x: 20, y: 80, width: 300, height: 44 } }],
      metadata: { coordSpace: 'viewport', viewportWidth: 390, viewportHeight: 844 },
    })
    const calls: Action[] = []
    const adapter = recordingAdapter(observation, calls)
    const plans = [makeActionPlan({ action: { type: 'tap', ref: 'e1', desiredState: 'checked' }, stepComplete: true })]

    await executeStep(
      'Turn Wi-Fi on',
      ports({ adapter, planner: makePlanner(plans), verifier: makeVerifier(), plannerConfig: { maxActions: 4, maxPlanningTurns: 4, previousStepCount: 0 } }),
      makeStepContext(),
    )

    // Un-satisfied ⇒ the seam does NOT suppress; the adapter executes the plain tap.
    expect(calls.length).toBeGreaterThanOrEqual(1)
  })
})

describe('desiredState survives toolCallToActionPlan to the seam', () => {
  it('a click tool call carrying desiredState spreads it onto the produced action plan', () => {
    const registry = new ToolRegistry()
    registerAllActions(registry)
    const plan = toolCallToActionPlan(
      'web_click',
      { reasoning: 'toggle wifi', confidence: 1, stepComplete: false, ref: 'e1', desiredState: 'checked' },
      registry,
    ) as { action: Record<string, unknown> }
    expect(plan.action['desiredState']).toBe('checked')
  })
})
