// The browser session's refs: one table for the session, so an element keeps its ref while its
// document lives, and a new element takes a number never issued before.

import type { Page } from 'playwright-core'
import { createRefTable, rowTextOf, type InterimNode } from '@vostride/agent-qa-ctrl'
import type { ElementInfo, Ref } from '@vostride/agent-qa-schema'
import type { RefEntry } from './types.js'

interface ObservedRefs {
  page: Page
  nativeRefs: readonly (string | undefined)[]
  frameKeys: readonly string[]
  generations: ReadonlyMap<string, number>
}

export interface SessionRefs {
  // A node with no native ref or no frame key gets no ref and takes no number.
  issue(observed: ObservedRefs): readonly (Ref | undefined)[]
  // Stores or refreshes the entry of each ref the last `issue` gave, once the state is built.
  // `nodes` and `elements` are the reading made without the page's facts, which give the entry's
  // name and row; `shownElements` are the state's own, which give its shown row. All three are
  // index-aligned with what that `issue` was handed.
  remember(
    nodes: readonly InterimNode[],
    elements: readonly ElementInfo[],
    shownElements: readonly ElementInfo[],
  ): void
  entryOf(ref: string): RefEntry | undefined
  pageNumberOf(page: Page): number
  latestObservationOf(page: Page): number | undefined
  readonly attempt: number
  // Starts a new attempt: every ref issued before it is of an earlier attempt from now on.
  retire(): void
}

interface Issued {
  page: number
  attempt: number
  observation: number
  keys: readonly (string | undefined)[]
  nativeRefs: readonly (string | undefined)[]
  frameKeys: readonly string[]
  generations: ReadonlyMap<string, number>
}

// The one key function. No part holds a space: a native ref is an aria ref such as `e12`, a
// frame key is native refs joined by `/` or a `~` place, and the rest are numbers or marked
// serials. A frame key local to its snapshot, and a frame with no known generation, take the
// observation's serial, so no later observation composes the same key.
function keyOf(
  page: number,
  attempt: number,
  frame: string,
  generation: number | undefined,
  observation: number,
  nativeRef: string,
): string {
  const framePart = frame.startsWith('~') ? `${frame}@${observation}` : frame
  const generationPart = generation === undefined ? `?${observation}` : String(generation)
  return [page, attempt, framePart, generationPart, nativeRef].join(' ')
}

export function createSessionRefs(): SessionRefs {
  const table = createRefTable()
  const pages = new WeakMap<Page, number>()
  const latest = new WeakMap<Page, number>()
  const entries = new Map<string, RefEntry>()
  let pageCount = 0
  let observations = 0
  let attempt = 0
  let last: Issued | undefined

  const pageNumberOf = (page: Page): number => {
    let number = pages.get(page)
    if (number === undefined) {
      number = ++pageCount
      pages.set(page, number)
    }
    return number
  }

  return {
    issue({ page, nativeRefs, frameKeys, generations }) {
      const observation = ++observations
      const pageNumber = pageNumberOf(page)
      latest.set(page, observation)
      const keys = nativeRefs.map((nativeRef, i) => {
        const frame: string | undefined = frameKeys[i]
        if (nativeRef === undefined || frame === undefined) return undefined
        return keyOf(pageNumber, attempt, frame, generations.get(frame), observation, nativeRef)
      })
      last = { page: pageNumber, attempt, observation, keys, nativeRefs, frameKeys, generations }
      return keys.map((key) => (key === undefined ? undefined : table.issue(key)))
    },

    remember(nodes, elements, shownElements) {
      const issued = last
      if (issued === undefined) return
      // Rows are built from names and texts over one structure, so where every name and text
      // agrees the shown row is the compared row, and each is computed once.
      const agree = elements.length === shownElements.length
        && elements.every((element, i) =>
          element.name === shownElements[i]?.name && element.text === shownElements[i]?.text)
      issued.keys.forEach((key, i) => {
        const nativeRef = issued.nativeRefs[i]
        const frame: string | undefined = issued.frameKeys[i]
        const node = nodes[i]
        const element = elements[i]
        const shown = shownElements[i]
        if (key === undefined || nativeRef === undefined || frame === undefined) return
        if (!node || !element || !shown) return
        const generation = issued.generations.get(frame)
        const entry: RefEntry = {
          page: issued.page,
          attempt: issued.attempt,
          frame,
          ...(generation !== undefined ? { generation } : {}),
          observation: issued.observation,
          nativeRef,
          role: node.role,
          name: node.name ?? '',
        }
        const rowText = rowTextOf(element, elements)
        if (rowText !== undefined) entry.rowText = rowText
        const shownRowText = agree ? rowText : rowTextOf(shown, shownElements)
        if (shownRowText !== undefined) entry.shownRowText = shownRowText
        entries.set(key, entry)
      })
    },

    entryOf(ref) {
      const key = table.keyOf(ref)
      return key === undefined ? undefined : entries.get(key)
    },

    pageNumberOf,

    latestObservationOf: (page) => latest.get(page),

    get attempt() {
      return attempt
    },

    retire() {
      attempt += 1
    },
  }
}
