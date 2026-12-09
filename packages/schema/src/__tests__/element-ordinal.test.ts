import { describe, expect, it } from 'vitest'

import { asRef } from '../primitives/ref'
import { elementOrdinal } from '../screen/element-ordinal'
import type { ElementInfo, NoRefReason } from '../screen/element-info'

function element(ref: string, role: string, nameNormalized: string): ElementInfo {
  return {
    ref: asRef(ref),
    role,
    name: nameNormalized,
    nameNormalized,
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
  }
}

function elementWithNoRef(noRef: NoRefReason, role: string, nameNormalized: string): ElementInfo {
  return {
    noRef,
    role,
    name: nameNormalized,
    nameNormalized,
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
  }
}

describe('elementOrdinal', () => {
  it('counts only earlier elements with the same role and normalized name', () => {
    const first = element('e1', 'button', 'retry')
    const otherRole = element('e2', 'link', 'retry')
    const otherName = element('e3', 'button', 'cancel')
    const second = element('e4', 'button', 'retry')
    const elements = [first, otherRole, otherName, second]

    expect(elementOrdinal(first, elements)).toBe(0)
    expect(elementOrdinal(second, elements)).toBe(1)
  })

  it('the second of two same-named elements that both have no ref has ordinal 1', () => {
    const elements = [
      elementWithNoRef('zero-size', 'button', 'retry'),
      elementWithNoRef('zero-size', 'button', 'retry'),
    ]

    expect(elementOrdinal(elements[0], elements)).toBe(0)
    expect(elementOrdinal(elements[1], elements)).toBe(1)
  })

  it('an element that has no ref among same-named elements with refs has the ordinal of its place', () => {
    const middle = elementWithNoRef('no-pointer-input', 'button', 'retry')
    const elements = [element('e1', 'button', 'retry'), middle, element('e3', 'button', 'retry')]

    expect(elementOrdinal(middle, elements)).toBe(1)
    expect(elementOrdinal(elements[2], elements)).toBe(2)
  })
})
