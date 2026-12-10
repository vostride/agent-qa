// The element a checked entry was issued for, and its box. A ref resolves only through the
// native ref the session stored for it.

import type { Page, Locator } from 'playwright-core'
import type { RefEntry } from './types.js'

export function locatorOf(page: Page, entry: RefEntry): Locator {
  return page.getByRef(entry.nativeRef)
}

// Best-effort: a box that cannot be read is none.
export async function boundingBoxOf(
  locator: Locator,
  options?: { timeout: number; signal?: AbortSignal },
): Promise<{ x: number; y: number; width: number; height: number } | null> {
  try {
    return await locator.boundingBox(options)
  } catch {
    return null
  }
}
