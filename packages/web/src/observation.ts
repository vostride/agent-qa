// The one place agent-qa takes an aria snapshot of a page: a second taker would replace
// Playwright's ref map and unbind the refs an observation handed out.

import type { Page } from 'playwright-core'
import { hideAgentQaElements, restoreAgentQaElements } from './page/overlays.js'

export interface SnapshotOptions {
  boxes?: boolean
  // The first attempt's bound; absent means Playwright's default and no retry.
  timeoutMs?: number
  // The bound of the one retry after a TimeoutError on the first attempt.
  retryTimeoutMs?: number
}

/** The page's ai-mode JSON snapshot with agent-qa's overlays hidden, always restoring them. */
export async function takeSnapshot(page: Page, options: SnapshotOptions = {}): Promise<unknown> {
  const { boxes, timeoutMs, retryTimeoutMs } = options
  const snapshot = (timeout: number | undefined): Promise<unknown> =>
    page.ariaSnapshotJSON({
      mode: 'ai',
      ...(boxes !== undefined ? { boxes } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    })
  await page.evaluate(hideAgentQaElements)
  try {
    if (timeoutMs === undefined) return await snapshot(undefined)
    return await snapshot(timeoutMs).catch((error: unknown) => {
      if (!(error instanceof Error && error.name === 'TimeoutError')) throw error
      return snapshot(retryTimeoutMs)
    })
  } finally {
    await page.evaluate(restoreAgentQaElements)
  }
}
