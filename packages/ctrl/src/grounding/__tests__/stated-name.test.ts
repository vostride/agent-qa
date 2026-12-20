import { describe, expect, it } from 'vitest'

import { normalizeAccessibleName } from '@vostride/agent-qa-schema'

import { decodedStatedName } from '../stated-name.js'

describe('decodedStatedName', () => {
  it('reads a quote and a fake ref inside a name as the tree prints it', () => {
    const name = 'Pay" [ref=e9] [disabled]'
    expect(decodedStatedName(JSON.stringify(name).slice(1, -1), normalizeAccessibleName)).toBe(name)
  })

  it('reads a path as the tree prints it without decoding its backslashes twice', () => {
    expect(decodedStatedName('C:\\\\temp\\\\new', normalizeAccessibleName)).toBe('C:\\temp\\new')
  })

  it('reads a tab and a Unicode escape as the tree prints them', () => {
    expect(decodedStatedName('Save\\tnow', normalizeAccessibleName)).toBe('Save\tnow')
    expect(decodedStatedName('A\\u0085B', normalizeAccessibleName)).toBe('A\u0085B')
  })

  it('leaves plain text and invalid JSON string bodies alone', () => {
    for (const stated of [
      'Plain',
      'Say "hi"',
      'bad \\x escape',
      'tab\there',
      '50% off \\ sale',
      'Say "hi"\\t',
      'tab\there\\t',
    ]) {
      expect(decodedStatedName(stated, normalizeAccessibleName)).toBeUndefined()
    }
  })

  it.each([
    ['a tab', '\\t'],
    ['a number in parentheses', '(\\t5)'],
    ['a number in square brackets', '[\\t5]'],
  ])('skips %s when its decoded accessible name key is empty', (_, stated) => {
    expect(decodedStatedName(stated, normalizeAccessibleName)).toBeUndefined()
  })

  it('keeps a tab before a digit that survives name normalization', () => {
    const stated = '\\t5'
    expect(decodedStatedName(stated, normalizeAccessibleName)).toBe('\t5')
  })

  it('keeps a bracketed number but skips a lone tab whose folded key is empty', () => {
    const fold = (name: string) => name.replace(/\s+/g, ' ').trim().toLowerCase()
    const bracketed = '(\\t5)'
    const tab = '\\t'
    expect(decodedStatedName(bracketed, fold)).toBe('(\t5)')
    expect(decodedStatedName(tab, fold)).toBeUndefined()
  })
})
