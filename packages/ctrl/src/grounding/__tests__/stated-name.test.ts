import { describe, expect, it } from 'vitest'

import { decodedStatedName } from '../stated-name.js'

describe('decodedStatedName', () => {
  it('reads a quote and a fake ref inside a name as the tree prints it', () => {
    const name = 'Pay" [ref=e9] [disabled]'
    expect(decodedStatedName(JSON.stringify(name).slice(1, -1))).toBe(name)
  })

  it('reads a path as the tree prints it without decoding its backslashes twice', () => {
    expect(decodedStatedName('C:\\\\temp\\\\new')).toBe('C:\\temp\\new')
  })

  it('reads a tab and a Unicode escape as the tree prints them', () => {
    expect(decodedStatedName('Save\\tnow')).toBe('Save\tnow')
    expect(decodedStatedName('A\\u0085B')).toBe('A\u0085B')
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
      expect(decodedStatedName(stated)).toBeUndefined()
    }
  })
})
