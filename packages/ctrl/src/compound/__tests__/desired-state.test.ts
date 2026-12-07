import { describe, expect, it } from 'vitest'

import {
  asRef,
  type ElementInfo,
  type ElementState,
  type ScreenState,
} from '@vostride/agent-qa-schema'

import { maskObservedValues } from '../../mask-observation.js'
import { SecretRedactor, SecretStore } from '../../secrets.js'
import { makeScreenState } from '../../testing/screen-fixtures.js'
import { ACTION_DEFINITIONS } from '../../tools/actions/index.js'
import { desiredStateSatisfied, type DesiredState } from '../idempotency.js'

function screenOf(
  role: string,
  state: Partial<ElementState> = {},
  extra: Partial<ElementInfo> = {},
): ScreenState {
  const element: ElementInfo = {
    ref: asRef('e1'),
    role,
    name: 'Target',
    nameNormalized: 'target',
    state: { enabled: true, focused: false, visible: true, ...state },
    labels: {},
    attributes: {},
    ...extra,
  }
  return makeScreenState({ elements: [element] })
}

const click = (desiredState: DesiredState) => ({ type: 'click', ref: 'e1', desiredState })
const tap = (desiredState: DesiredState) => ({ type: 'tap', ref: 'e1', desiredState })

const ALL_WORDS: DesiredState[] = [
  'checked',
  'unchecked',
  'selected',
  'unselected',
  'expanded',
  'collapsed',
  'pressed',
  'unpressed',
]

describe('a web click with a desired state', () => {
  it.each([
    ['checked', 'checkbox', { checked: true }, 'checked', 'checked'],
    ['unchecked', 'checkbox', { checked: false }, 'unchecked', 'checked'],
    ['selected', 'radio', { checked: true }, 'checked', 'checked'],
    ['unselected', 'switch', { checked: false }, 'unchecked', 'checked'],
    ['selected', 'tab', { selected: true }, 'selected', 'selected'],
    ['unselected', 'option', { selected: false }, 'unselected', 'selected'],
    ['expanded', 'button', { expanded: true }, 'expanded', 'expanded'],
    ['collapsed', 'button', { expanded: false }, 'collapsed', 'expanded'],
    ['pressed', 'button', { pressed: true }, 'pressed', 'pressed'],
    ['unpressed', 'button', { pressed: false }, 'unpressed', 'pressed'],
  ] as const)(
    'is skipped for %s on a %s that reads %o',
    (word, role, state, currentState, property) => {
      expect(desiredStateSatisfied(click(word), screenOf(role, state))).toEqual({
        currentState,
        property,
      })
    },
  )

  it.each([
    ['checked', 'checkbox', { checked: false }],
    ['unchecked', 'checkbox', { checked: true }],
    ['selected', 'tab', { selected: false }],
    ['unselected', 'tab', { selected: true }],
    ['expanded', 'button', { expanded: false }],
    ['collapsed', 'button', { expanded: true }],
    ['pressed', 'button', { pressed: false }],
    ['unpressed', 'button', { pressed: true }],
  ] as const)('is sent for %s on a %s that reads the other state %o', (word, role, state) => {
    expect(desiredStateSatisfied(click(word), screenOf(role, state))).toBeUndefined()
  })

  it.each(ALL_WORDS)('is always clicked for %s when the flag it reads is absent', (word) => {
    for (const role of ['checkbox', 'tab', 'button']) {
      expect(desiredStateSatisfied(click(word), screenOf(role))).toBeUndefined()
    }
  })

  it('is sent on a mixed checkbox and a mixed button, whatever the word', () => {
    const mixedBox = screenOf('checkbox', { checkedMixed: true })
    const mixedButton = screenOf('button', { pressedMixed: true })
    for (const word of ALL_WORDS) {
      expect(desiredStateSatisfied(click(word), mixedBox)).toBeUndefined()
      expect(desiredStateSatisfied(click(word), mixedButton)).toBeUndefined()
    }
  })

  it('is sent when the word does not fit the element', () => {
    expect(
      desiredStateSatisfied(click('expanded'), screenOf('checkbox', { checked: true })),
    ).toBeUndefined()
    expect(
      desiredStateSatisfied(click('checked'), screenOf('tab', { selected: true })),
    ).toBeUndefined()
  })
})

describe('a mobile tap with a desired state', () => {
  it('skips on checked of a toggle element for its four words', () => {
    const ticked = screenOf('checkbox', { checked: true })
    const unticked = screenOf('switch', { checked: false })
    const checkedHit = { currentState: 'checked', property: 'checked' }
    const uncheckedHit = { currentState: 'unchecked', property: 'checked' }

    expect(desiredStateSatisfied(tap('checked'), ticked)).toEqual(checkedHit)
    expect(desiredStateSatisfied(tap('selected'), ticked)).toEqual(checkedHit)
    expect(desiredStateSatisfied(tap('unchecked'), unticked)).toEqual(uncheckedHit)
    expect(desiredStateSatisfied(tap('unselected'), unticked)).toEqual(uncheckedHit)
  })

  it('skips on nothing else: a selected tab is tapped', () => {
    expect(desiredStateSatisfied(tap('selected'), screenOf('tab', { selected: true }))).toBe(
      undefined,
    )
    expect(desiredStateSatisfied(tap('unselected'), screenOf('tab', { selected: false }))).toBe(
      undefined,
    )
    expect(desiredStateSatisfied(tap('expanded'), screenOf('button', { expanded: true }))).toBe(
      undefined,
    )
  })
})

describe('a web select', () => {
  const chosen = (...options: { label: string; value: string }[]) =>
    screenOf('combobox', {}, { value: options[0]?.label, selectedOptions: options })
  const select = (value: string) => ({ type: 'select', ref: 'e1', value })

  it("skips on its one chosen option's label and on its value attribute", () => {
    const screen = chosen({ label: 'United States', value: 'us' })
    const hit = { currentState: 'United States', property: 'value' }

    expect(desiredStateSatisfied(select('United States'), screen)).toEqual(hit)
    expect(desiredStateSatisfied(select('us'), screen)).toEqual(hit)
    expect(desiredStateSatisfied(select('Canada'), screen)).toBeUndefined()
  })

  it('is sent when two options are chosen, none is, or the list is absent', () => {
    const two = chosen({ label: 'Red', value: 'r' }, { label: 'Blue', value: 'b' })
    const none = screenOf('listbox', {}, { selectedOptions: [] })
    const noList = screenOf('combobox', {}, { value: 'Red' })

    expect(desiredStateSatisfied(select('Red'), two)).toBeUndefined()
    expect(desiredStateSatisfied(select('Red'), none)).toBeUndefined()
    expect(desiredStateSatisfied(select('Red'), noList)).toBeUndefined()
  })
})

describe('a mobile picker', () => {
  it.each(['nativeSelect', 'pickerSelect'])('%s skips on an equal value', (type) => {
    const screen = screenOf('combobox', {}, { value: 'Option A' })

    expect(desiredStateSatisfied({ type, ref: 'e1', value: 'Option A' }, screen)).toEqual({
      currentState: 'Option A',
      property: 'value',
    })
    expect(desiredStateSatisfied({ type, ref: 'e1', value: 'Option B' }, screen)).toBeUndefined()
  })
})

describe('a value compared on a masked screen', () => {
  const redactor = new SecretRedactor(new SecretStore({ TOKEN: 's3cret' }))
  const masked = (screen: ScreenState) => maskObservedValues(screen, redactor)
  const picker = (value: string) => ({ type: 'pickerSelect', ref: 'e1', value })
  const select = (value: string) => ({ type: 'select', ref: 'e1', value })
  const pickerAt = (value: string) => screenOf('combobox', {}, { value })
  const selectAt = (label: string, value: string) =>
    screenOf('combobox', {}, { value: label, selectedOptions: [{ label, value }] })

  it('skips a picker whose value holds a declared secret when the action asks for it', () => {
    expect(desiredStateSatisfied(picker('s3cret'), masked(pickerAt('s3cret')), redactor)).toEqual({
      currentState: '[secret:TOKEN]',
      property: 'value',
    })
  })

  it("skips a select whose chosen option's label or value attribute holds a secret", () => {
    const byLabel = masked(selectAt('s3cret', 'opt-1'))
    const byValue = masked(selectAt('Token', 's3cret'))

    expect(desiredStateSatisfied(select('s3cret'), byLabel, redactor)).toEqual({
      currentState: '[secret:TOKEN]',
      property: 'value',
    })
    expect(desiredStateSatisfied(select('opt-1'), byLabel, redactor)).toEqual({
      currentState: '[secret:TOKEN]',
      property: 'value',
    })
    expect(desiredStateSatisfied(select('s3cret'), byValue, redactor)).toEqual({
      currentState: 'Token',
      property: 'value',
    })
  })

  it('sends an action that asks for another value', () => {
    expect(desiredStateSatisfied(picker('other'), masked(pickerAt('s3cret')), redactor))
      .toBeUndefined()
    expect(desiredStateSatisfied(select('other'), masked(selectAt('s3cret', 'opt-1')), redactor))
      .toBeUndefined()
  })

  it('sends an action whose value is a secret template', () => {
    const template = '{{secret:TOKEN}}'

    expect(desiredStateSatisfied(picker(template), masked(pickerAt('s3cret')), redactor))
      .toBeUndefined()
    expect(desiredStateSatisfied(select(template), masked(selectAt('s3cret', 'opt-1')), redactor))
      .toBeUndefined()
    expect(desiredStateSatisfied(picker(template), pickerAt('s3cret'), redactor)).toBeUndefined()
  })

  it('never skips an action whose value holds a secret marker', () => {
    const marker = '[secret:TOKEN]'

    expect(desiredStateSatisfied(picker(marker), masked(pickerAt('s3cret')), redactor))
      .toBeUndefined()
    expect(desiredStateSatisfied(select(marker), masked(selectAt('s3cret', 'opt-1')), redactor))
      .toBeUndefined()
  })

  it('compares as before with no redactor, and with one over a screen never masked', () => {
    const hit = { currentState: 's3cret', property: 'value' }

    expect(desiredStateSatisfied(picker('s3cret'), pickerAt('s3cret'))).toEqual(hit)
    expect(desiredStateSatisfied(picker('s3cret'), pickerAt('s3cret'), redactor)).toEqual(hit)
    expect(desiredStateSatisfied(select('s3cret'), selectAt('s3cret', 'opt-1'), redactor))
      .toEqual(hit)
    expect(desiredStateSatisfied(select('opt-1'), selectAt('s3cret', 'opt-1'), redactor))
      .toEqual(hit)
    expect(desiredStateSatisfied(picker('other'), pickerAt('s3cret'), redactor)).toBeUndefined()
    expect(desiredStateSatisfied(picker('s3cret'), masked(pickerAt('s3cret')))).toBeUndefined()
  })
})

describe("the planner's tools", () => {
  const toolSchema = (id: string) => {
    const definition = ACTION_DEFINITIONS.find((tool) => tool.id === id)
    if (!definition) throw new Error(`no tool ${id}`)
    return definition.schema
  }

  it.each(ALL_WORDS)('a click accepts %s', (desiredState) => {
    expect(toolSchema('web_click').safeParse({ ref: 'e1', desiredState }).success).toBe(true)
  })

  it('a tap takes the four toggle words only', () => {
    const tapTool = toolSchema('mobile_tap')
    for (const word of ['checked', 'unchecked', 'selected', 'unselected']) {
      expect(tapTool.safeParse({ ref: 'e1', desiredState: word }).success).toBe(true)
    }
    for (const word of ['expanded', 'collapsed', 'pressed', 'unpressed']) {
      expect(tapTool.safeParse({ ref: 'e1', desiredState: word }).success).toBe(false)
    }
  })
})
