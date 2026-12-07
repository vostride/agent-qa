// The one place agent-qa takes an aria snapshot of a page: a second taker would replace
// Playwright's ref map and unbind the refs an observation handed out.

import type { Page } from 'playwright-core'
import { numberOr } from './coerce.js'
import { readFrames } from './enrichment.js'
import type { FramesRead } from './enrichment.js'
import { hideAgentQaElements, restoreAgentQaElements } from './page/overlays.js'
import { listFrameNodes, readSnapshotTree } from './tree-reader.js'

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

/**
 * The observation's tree: the snapshot with boxes, one page read per frame and the reader, with
 * the read's count per frame beside it. A page read that fails leaves its nodes unread; only the
 * snapshot throws.
 */
export async function observeTree(
  page: Page,
  options: Pick<SnapshotOptions, 'timeoutMs' | 'retryTimeoutMs'> = {},
): Promise<ReturnType<typeof readSnapshotTree> & { frames: FramesRead['frames'] }> {
  const snapshot = await takeSnapshot(page, { ...options, boxes: true })
  const read = await readFrames(page, listFrameNodes(snapshot), { timeoutMs: options.timeoutMs })
  return { ...readSnapshotTree(snapshot, read.facts), frames: read.frames }
}

/**
 * The re-capture before dispatch: the tree alone, with no boxes and no page read. Names, rows and
 * order are the observation's, since the reader never takes them from the page's facts.
 */
export async function recaptureTree(
  page: Page,
  options: Pick<SnapshotOptions, 'timeoutMs' | 'retryTimeoutMs'> = {},
): Promise<ReturnType<typeof readSnapshotTree>> {
  const { timeoutMs, retryTimeoutMs } = options
  return readSnapshotTree(await takeSnapshot(page, { timeoutMs, retryTimeoutMs }))
}

export async function captureWebScroll(page: Page): Promise<{
  viewport: { width: number; height: number }
  scroll: { offsetX: number; offsetY: number; contentWidth: number; contentHeight: number }
}> {
  const fallbackViewport = page.viewportSize() ?? { width: 0, height: 0 }
  try {
    const raw = await page.evaluate(() => {
      const w = globalThis as any
      const docEl = w.document.documentElement
      return {
        width: w.innerWidth,
        height: w.innerHeight,
        offsetX: w.scrollX,
        offsetY: w.scrollY,
        contentWidth: docEl.scrollWidth,
        contentHeight: docEl.scrollHeight,
      }
    })
    if (raw && typeof raw === 'object') {
      return {
        viewport: {
          width: numberOr(raw.width, fallbackViewport.width),
          height: numberOr(raw.height, fallbackViewport.height),
        },
        scroll: {
          offsetX: numberOr(raw.offsetX, 0),
          offsetY: numberOr(raw.offsetY, 0),
          contentWidth: numberOr(raw.contentWidth, 0),
          contentHeight: numberOr(raw.contentHeight, 0),
        },
      }
    }
  } catch {
    // Scroll capture is best-effort — never block observation.
  }
  return {
    viewport: fallbackViewport,
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 0, contentHeight: 0 },
  }
}
