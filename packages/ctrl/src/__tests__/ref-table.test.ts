import { describe, expect, it } from 'vitest'

import { createRefTable } from '../ref-table.js'

describe('the session ref table', () => {
  it('gives one key the same ref on every ask', () => {
    const table = createRefTable()

    const first = table.issue('page 1 button Save')

    expect(table.issue('page 1 button Save')).toBe(first)
    expect(table.issue('page 1 button Save')).toBe(first)
  })

  it('gives each new key the next number, counting from e1', () => {
    const table = createRefTable()

    expect(table.issue('a')).toBe('e1')
    expect(table.issue('b')).toBe('e2')
    expect(table.issue('a')).toBe('e1')
    expect(table.issue('c')).toBe('e3')
  })

  it('gives back the key a ref was issued for', () => {
    const table = createRefTable()
    const save = table.issue('save')
    const cancel = table.issue('cancel')

    expect(table.keyOf(save)).toBe('save')
    expect(table.keyOf(cancel)).toBe('cancel')
  })

  it('gives no key for a ref it did not issue', () => {
    const table = createRefTable()
    table.issue('save')

    expect(table.keyOf('e2')).toBeUndefined()
    expect(table.keyOf('save')).toBeUndefined()
    expect(table.keyOf('')).toBeUndefined()
  })

  it('never issues a number twice, whatever order keys are asked in', () => {
    const table = createRefTable()
    const keys = ['k3', 'k1', 'k3', 'k7', 'k1', 'k2', 'k7', 'k9', 'k3', 'k4', 'k2', 'k8']

    const asked = keys.map(key => ({ key, ref: table.issue(key) }))

    const distinctKeys = new Set(keys)
    const distinctRefs = new Set(asked.map(({ ref }) => ref))
    expect(distinctRefs.size).toBe(distinctKeys.size)
    for (const { key, ref } of asked) expect(table.keyOf(ref)).toBe(key)
  })

  it('counts separately in two tables', () => {
    const one = createRefTable()
    const two = createRefTable()

    one.issue('a')
    one.issue('b')

    expect(two.issue('c')).toBe('e1')
    expect(one.issue('c')).toBe('e3')
    expect(two.keyOf('e2')).toBeUndefined()
  })
})
