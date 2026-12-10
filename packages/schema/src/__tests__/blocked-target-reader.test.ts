import { describe, expect, expectTypeOf, it } from 'vitest'

import { BLOCKED_TARGET_KEYS, readBlockedTargetMeta, readTargetScrolled } from '../index'
import type { BlockedTargetMeta } from '../index'

const withBlock = (block: unknown) => ({ success: false, metadata: { blockedTarget: block } })

describe('the blocked target block reader', () => {
  it('the blocked target block type has exactly the keys BLOCKED_TARGET_KEYS lists', () => {
    expectTypeOf<keyof BlockedTargetMeta>().toEqualTypeOf<(typeof BLOCKED_TARGET_KEYS)[number]>()
  })

  it('reads a block without a blocker back whole', () => {
    const block = { reason: 'disabled', ref: 'e7', inputSent: false }
    expect(readBlockedTargetMeta(withBlock(block))).toStrictEqual(block)
  })

  it('reads a block back for every reason', () => {
    for (const reason of ['hidden', 'disabled', 'read-only', 'inert', 'outside-modal', 'covered']) {
      const block = { reason, ref: 'e3', inputSent: false }
      expect(readBlockedTargetMeta(withBlock(block))).toStrictEqual(block)
    }
  })

  it('reads a covered block back whole with its blocker', () => {
    const block = {
      reason: 'covered',
      ref: 'e7',
      inputSent: false,
      blocker: { role: 'dialog', name: 'Cookie preferences' },
    }
    expect(readBlockedTargetMeta(withBlock(block))).toStrictEqual(block)
  })

  it("reads a blocker that is the target's own label back whole", () => {
    const block = {
      reason: 'covered',
      ref: 'e7',
      inputSent: false,
      blocker: { role: 'label', name: 'Accept terms', ownLabel: true },
    }
    expect(readBlockedTargetMeta(withBlock(block))).toStrictEqual(block)
  })

  it('reads a blocker that names only a role back whole', () => {
    const block = {
      reason: 'outside-modal',
      ref: 'e2',
      inputSent: false,
      blocker: { role: 'dialog' },
    }
    expect(readBlockedTargetMeta(withBlock(block))).toStrictEqual(block)
  })

  it('returns undefined for a missing block', () => {
    expect(readBlockedTargetMeta({ metadata: {} })).toBeUndefined()
    expect(readBlockedTargetMeta({})).toBeUndefined()
    expect(readBlockedTargetMeta(undefined)).toBeUndefined()
  })

  it('returns undefined for a block that is not an object', () => {
    expect(readBlockedTargetMeta(withBlock('disabled'))).toBeUndefined()
    expect(readBlockedTargetMeta(withBlock(['disabled', 'e7', false]))).toBeUndefined()
  })

  it('returns undefined for an unknown reason', () => {
    const block = { reason: 'detached', ref: 'e7', inputSent: false }
    expect(readBlockedTargetMeta(withBlock(block))).toBeUndefined()
  })

  it('returns undefined for a block with no reason', () => {
    expect(readBlockedTargetMeta(withBlock({ ref: 'e7', inputSent: false }))).toBeUndefined()
  })

  it('returns undefined for a ref that is not a string', () => {
    expect(readBlockedTargetMeta(withBlock({ reason: 'disabled', ref: 7, inputSent: false })))
      .toBeUndefined()
    expect(readBlockedTargetMeta(withBlock({ reason: 'disabled', inputSent: false })))
      .toBeUndefined()
  })

  it('returns undefined for an inputSent that is not false', () => {
    expect(readBlockedTargetMeta(withBlock({ reason: 'disabled', ref: 'e7', inputSent: true })))
      .toBeUndefined()
    expect(readBlockedTargetMeta(withBlock({ reason: 'disabled', ref: 'e7', inputSent: 'false' })))
      .toBeUndefined()
    expect(readBlockedTargetMeta(withBlock({ reason: 'disabled', ref: 'e7' }))).toBeUndefined()
  })

  it('returns undefined for a blocker that is not an object', () => {
    const block = { reason: 'covered', ref: 'e7', inputSent: false, blocker: 'Cookie banner' }
    expect(readBlockedTargetMeta(withBlock(block))).toBeUndefined()
    expect(readBlockedTargetMeta(withBlock({ ...block, blocker: ['dialog'] }))).toBeUndefined()
    expect(readBlockedTargetMeta(withBlock({ ...block, blocker: null }))).toBeUndefined()
  })

  it('returns undefined for a blocker with none of role, name or ownLabel', () => {
    const block = { reason: 'covered', ref: 'e7', inputSent: false, blocker: {} }
    expect(readBlockedTargetMeta(withBlock(block))).toBeUndefined()
  })

  it('returns undefined for a blocker whose role or name is not a string', () => {
    const block = { reason: 'covered', ref: 'e7', inputSent: false }
    expect(readBlockedTargetMeta(withBlock({ ...block, blocker: { role: 3 } }))).toBeUndefined()
    expect(readBlockedTargetMeta(withBlock({ ...block, blocker: { name: { text: 'x' } } })))
      .toBeUndefined()
  })

  it('returns undefined for a blocker whose ownLabel is not true', () => {
    const block = { reason: 'covered', ref: 'e7', inputSent: false }
    const notTrue = { ...block, blocker: { role: 'label', ownLabel: false } }
    expect(readBlockedTargetMeta(withBlock(notTrue))).toBeUndefined()
  })
})

describe('the reader of whether the check scrolled', () => {
  it('reads true when the result says the check scrolled', () => {
    expect(readTargetScrolled({ metadata: { targetScrolled: true } })).toBe(true)
  })

  it('reads true on a refusal that carries a block beside it', () => {
    const block = { reason: 'covered', ref: 'e7', inputSent: false }
    expect(readTargetScrolled({ metadata: { blockedTarget: block, targetScrolled: true } }))
      .toBe(true)
  })

  it('reads false when the result says nothing of a scroll', () => {
    expect(readTargetScrolled({ metadata: {} })).toBe(false)
    expect(readTargetScrolled({})).toBe(false)
    expect(readTargetScrolled(undefined)).toBe(false)
  })

  it('reads false for a value that is not exactly true', () => {
    for (const value of [false, 'true', 1, {}, null]) {
      expect(readTargetScrolled({ metadata: { targetScrolled: value } })).toBe(false)
    }
  })
})
