import { describe, expect, it } from 'vitest'
import { actionWireSchema } from '../action/wire-schema'

const TOGGLE_WORDS = ['checked', 'unchecked', 'selected', 'unselected'] as const
const WEB_ONLY_WORDS = ['expanded', 'collapsed', 'pressed', 'unpressed'] as const

describe('the desired state a stored action carries', () => {
  it.each([...TOGGLE_WORDS, ...WEB_ONLY_WORDS])('a click accepts %s', (desiredState) => {
    expect(actionWireSchema.safeParse({ type: 'click', ref: 'e1', desiredState }).success).toBe(
      true,
    )
  })

  it.each(TOGGLE_WORDS)('a tap accepts %s', (desiredState) => {
    expect(actionWireSchema.safeParse({ type: 'tap', ref: 'e1', desiredState }).success).toBe(true)
  })

  it.each(WEB_ONLY_WORDS)('a tap refuses %s', (desiredState) => {
    expect(actionWireSchema.safeParse({ type: 'tap', ref: 'e1', desiredState }).success).toBe(
      false,
    )
  })
})
