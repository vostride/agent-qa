import { describe, expect, expectTypeOf, it } from 'vitest'

import { CUT_SHORT_KEYS, readCutShortMeta } from '../index'
import type { CutShortMeta } from '../index'

const withBlock = (block: unknown) => ({ success: false, metadata: { cutShort: block } })

describe('the cut-short block reader', () => {
  it('the cut-short block type has exactly the keys CUT_SHORT_KEYS lists', () => {
    expectTypeOf<keyof CutShortMeta>().toEqualTypeOf<(typeof CUT_SHORT_KEYS)[number]>()
  })

  it('reads a block back whole for every value of by and of input', () => {
    for (const by of ['abort', 'timeout', 'step-budget']) {
      for (const input of ['none', 'sent', 'unknown']) {
        const block = { by, input }
        expect(readCutShortMeta(withBlock(block))).toStrictEqual(block)
      }
    }
  })

  it('returns undefined for a by outside its list', () => {
    expect(readCutShortMeta(withBlock({ by: 'cancel', input: 'none' }))).toBeUndefined()
    expect(readCutShortMeta(withBlock({ by: 3, input: 'none' }))).toBeUndefined()
  })

  it('returns undefined for an input outside its list', () => {
    expect(readCutShortMeta(withBlock({ by: 'abort', input: 'partial' }))).toBeUndefined()
    expect(readCutShortMeta(withBlock({ by: 'abort', input: false }))).toBeUndefined()
  })

  it('returns undefined for a block with one of its fields missing', () => {
    expect(readCutShortMeta(withBlock({ by: 'timeout' }))).toBeUndefined()
    expect(readCutShortMeta(withBlock({ input: 'none' }))).toBeUndefined()
  })

  it('returns undefined for a block that is not an object', () => {
    expect(readCutShortMeta(withBlock('abort'))).toBeUndefined()
    expect(readCutShortMeta(withBlock(['abort', 'none']))).toBeUndefined()
    expect(readCutShortMeta(withBlock(null))).toBeUndefined()
  })

  it('returns undefined for a result with no metadata or no block', () => {
    expect(readCutShortMeta({ metadata: {} })).toBeUndefined()
    expect(readCutShortMeta({})).toBeUndefined()
    expect(readCutShortMeta(undefined)).toBeUndefined()
  })

  it('reads a block with a field the type does not name back as its two fields', () => {
    const block = { by: 'step-budget', input: 'unknown', reason: 'Timeout 30000ms exceeded' }
    expect(readCutShortMeta(withBlock(block))).toStrictEqual({
      by: 'step-budget',
      input: 'unknown',
    })
  })
})
