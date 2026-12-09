// A scroll's container is found through the session's entry for its ref, by the native ref the
// session stored. A ref with no entry, a container in a child frame, and one no longer on the page
// scroll nothing; the swipe reads `unknown`.

import type { Page } from 'playwright-core'
import type { Ref } from '@vostride/agent-qa-schema'
import { coerceBounds } from './coerce.js'
import { locatorOf } from './element-resolver.js'
import { scrollContainer } from './page/scroll-container.js'
import type { RefEntry } from './types.js'

export type EntryOf = (ref: string) => RefEntry | undefined

export interface ScrollResult {
  bounds: { x: number; y: number; width: number; height: number } | null
  scrolledContainer: 'element' | 'ancestor' | 'documentElement' | 'notFound'
  scrolled: boolean
  /** The scrolled container's offset on the swiped axis before and after, and its largest offset. */
  offsets?: { before: number; after: number; max: number }
}

const NOT_FOUND: ScrollResult = { bounds: null, scrolledContainer: 'notFound', scrolled: false }

// Bounds the evaluate's own wait if the element detaches between count() and evaluate().
const EVALUATE_TIMEOUT_MS = 1_000

const CONTAINERS = ['element', 'ancestor', 'documentElement'] as const

function containerOf(value: unknown): (typeof CONTAINERS)[number] | undefined {
  return CONTAINERS.find((container) => container === value)
}

function offsetOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

// The page's answer narrowed field by field; one that does not narrow is read as not found.
function scrollResultOf(raw: unknown): ScrollResult {
  if (!raw || typeof raw !== 'object') return NOT_FOUND
  const scrolledContainer = containerOf(Reflect.get(raw, 'scrolledContainer'))
  const bounds = coerceBounds(Reflect.get(raw, 'bounds')) ?? null
  const scrolled: unknown = Reflect.get(raw, 'scrolled')
  if (!scrolledContainer || typeof scrolled !== 'boolean') return NOT_FOUND
  const rawOffsets: unknown = Reflect.get(raw, 'offsets')
  if (rawOffsets === undefined) return { bounds, scrolledContainer, scrolled }
  if (!rawOffsets || typeof rawOffsets !== 'object') return NOT_FOUND
  const before = offsetOf(Reflect.get(rawOffsets, 'before'))
  const after = offsetOf(Reflect.get(rawOffsets, 'after'))
  const max = offsetOf(Reflect.get(rawOffsets, 'max'))
  if (before === undefined || after === undefined || max === undefined) return NOT_FOUND
  return { bounds, scrolledContainer, scrolled, offsets: { before, after, max } }
}

export async function scrollWithRef(
  page: Page,
  entryOf: EntryOf,
  ref: Ref,
  deltaX: number,
  deltaY: number,
  scrollAxis: 'horizontal' | 'vertical',
): Promise<ScrollResult> {
  const entry = entryOf(ref)
  if (entry === undefined || entry.frame !== '') return NOT_FOUND
  try {
    const locator = locatorOf(page, entry)
    if ((await locator.count()) === 0) return NOT_FOUND
    const raw: unknown = await locator.evaluate(
      scrollContainer,
      [deltaX, deltaY, scrollAxis] as [number, number, string],
      { timeout: EVALUATE_TIMEOUT_MS },
    )
    return scrollResultOf(raw)
  } catch {
    return NOT_FOUND
  }
}
