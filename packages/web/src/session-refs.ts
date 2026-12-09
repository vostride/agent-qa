// The browser session's refs: one table for the session, so an element keeps its ref across
// observations and a new element takes a number never issued before.

import type { Page } from 'playwright-core'
import { createRefTable } from '@vostride/agent-qa-ctrl'
import type { Ref } from '@vostride/agent-qa-schema'

export interface SessionRefs {
  issue(page: Page, nativeRefs: readonly (string | undefined)[]): Ref[]
}

// A native ref is an aria ref such as `e12` or `f3e12` and never holds a space.
function keyOf(...parts: readonly (string | number)[]): string {
  return parts.join(' ')
}

export function createSessionRefs(): SessionRefs {
  const table = createRefTable()
  const pages = new WeakMap<Page, number>()
  let pageCount = 0
  let observations = 0

  const numberOf = (page: Page): number => {
    let number = pages.get(page)
    if (number === undefined) {
      number = ++pageCount
      pages.set(page, number)
    }
    return number
  }

  return {
    issue(page, nativeRefs) {
      const pageNumber = numberOf(page)
      const observation = ++observations
      // A node with no native ref is keyed on this observation, so no later one reaches it.
      return nativeRefs.map((nativeRef, index) =>
        table.issue(
          nativeRef === undefined
            ? keyOf(pageNumber, 'observation', observation, index)
            : keyOf(pageNumber, 'native', nativeRef),
        ),
      )
    },
  }
}
