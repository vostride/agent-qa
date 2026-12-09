// A bijection between keys and refs with one counter: a key keeps its ref, a new key takes the
// next number, and no number is issued twice. What a key means is its caller's.

import { asRef, type Ref } from '@vostride/agent-qa-schema'

export interface RefTable {
  issue(key: string): Ref
  keyOf(ref: string): string | undefined
}

export function createRefTable(): RefTable {
  const refs = new Map<string, Ref>()
  const keys = new Map<string, string>()
  let issued = 0
  return {
    issue(key) {
      const known = refs.get(key)
      if (known !== undefined) return known
      const ref = asRef(`e${++issued}`)
      refs.set(key, ref)
      keys.set(ref, key)
      return ref
    },
    keyOf: ref => keys.get(ref),
  }
}
