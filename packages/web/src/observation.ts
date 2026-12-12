// The one place agent-qa takes an aria snapshot of a page: a second taker would replace
// Playwright's ref map and unbind the refs an observation handed out.

import type { Page } from 'playwright-core'
import { finiteNumber, numberOr } from './coerce.js'
import { readFrames } from './enrichment.js'
import type { FramesRead } from './enrichment.js'
import { generationCandidate } from './generation-candidate.js'
import { hideAgentQaElements, restoreAgentQaElements } from './page/overlays.js'
import { readWindowScroll } from './page/scroll-capture.js'
import { listFrameNodes, readSnapshotTree } from './tree-reader.js'

export interface SnapshotOptions {
  boxes?: boolean
  // The first attempt's bound; absent means Playwright's default and no retry.
  timeoutMs?: number
  // The bound of the one retry after a TimeoutError on the first attempt.
  retryTimeoutMs?: number
}

interface Snapshot {
  snapshot: unknown
  // The main frame's generation as the hide evaluate gave it before the snapshot and as the
  // restore evaluate gave it after; undefined for a value that is no finite number.
  before: number | undefined
  after: number | undefined
}

// The page's ai-mode JSON snapshot with agent-qa's overlays hidden, always restoring them, and the
// main frame's generation read by the hide before it and by the restore after it. It is rooted at
// the document element, so an element mounted outside the body is in it; Playwright roots each
// child frame at its body.
export async function takeSnapshot(page: Page, options: SnapshotOptions = {}): Promise<Snapshot> {
  const { boxes, timeoutMs, retryTimeoutMs } = options
  const take = (timeout: number | undefined): Promise<unknown> =>
    page.locator(':root').ariaSnapshotJSON({
      mode: 'ai',
      ...(boxes !== undefined ? { boxes } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    })
  const before = finiteNumber(await page.evaluate(hideAgentQaElements, generationCandidate()))
  let snapshot: unknown
  let after: unknown
  try {
    snapshot = timeoutMs === undefined
      ? await take(undefined)
      : await take(timeoutMs).catch((error: unknown) => {
        if (!(error instanceof Error && error.name === 'TimeoutError')) throw error
        return take(retryTimeoutMs)
      })
  } finally {
    after = await page.evaluate(restoreAgentQaElements, generationCandidate())
  }
  return { snapshot, before, after: finiteNumber(after) }
}

// The observation's tree: the snapshot with boxes, one page read per frame and the reader, with the
// read's count per frame beside it and each frame's generation keyed on its frame key. The main
// frame's is there only when its reads before and after the snapshot agree, and a child frame's
// only when its page read gave one: a frame that changed document during the observe, or whose
// read failed, has none. Each frame's read is handed the frame's names and text strings and
// answers each that held the value of one of its inputs of type password with the string without
// it. The read makes one more call, a lookup by its own ref, for each kept node with a native ref
// and no box that it left without an element: one that has nothing located inside it, and one the
// walk could not place through a located descendant. A page read that fails leaves its nodes
// unread and its strings as the snapshot gave them; only the snapshot throws.
// The shown reading takes the facts and the cleaned strings. The same snapshot is read a second
// time with neither, which makes no page call: those nodes, `comparedNodes`, are what a re-capture
// computes, and only the session's entry keeps them, for the binding check. Neither decides a
// node's place, so node `i` of one reading is node `i` of the other.
export async function observeTree(
  page: Page,
  options: Pick<SnapshotOptions, 'timeoutMs' | 'retryTimeoutMs'> = {},
): Promise<ReturnType<typeof readSnapshotTree> & {
  comparedNodes: ReturnType<typeof readSnapshotTree>['nodes']
  frames: FramesRead['frames']
  generations: Map<string, number>
}> {
  const { snapshot, before, after } = await takeSnapshot(page, { ...options, boxes: true })
  const frames = listFrameNodes(snapshot)
  const read = await readFrames(page, frames, { timeoutMs: options.timeoutMs })
  const generations = new Map<string, number>()
  if (before !== undefined && before === after) generations.set('', before)
  frames.forEach((frame, i) => {
    const generation = read.frames[i].generation
    if (i > 0 && generation !== undefined) generations.set(frame.key, generation)
  })
  return {
    ...readSnapshotTree(snapshot, read.facts, read.cleaned),
    comparedNodes: readSnapshotTree(snapshot).nodes,
    frames: read.frames,
    generations,
  }
}

// The re-capture before dispatch: the tree alone, with no boxes and no page read, and the main
// frame's generation read after its snapshot. The session's entry holds the reading the
// observation made the same way from its own snapshot, so the two sides the binding check compares
// are one function on two snapshots.
export async function recaptureTree(
  page: Page,
  options: Pick<SnapshotOptions, 'timeoutMs' | 'retryTimeoutMs'> = {},
): Promise<ReturnType<typeof readSnapshotTree> & { generation?: number }> {
  const { timeoutMs, retryTimeoutMs } = options
  const { snapshot, after } = await takeSnapshot(page, { timeoutMs, retryTimeoutMs })
  return { ...readSnapshotTree(snapshot), ...(after !== undefined ? { generation: after } : {}) }
}

export async function captureWebScroll(page: Page): Promise<{
  viewport: { width: number; height: number }
  scroll: { offsetX: number; offsetY: number; contentWidth: number; contentHeight: number }
}> {
  const fallbackViewport = page.viewportSize() ?? { width: 0, height: 0 }
  try {
    const raw: unknown = await page.evaluate(readWindowScroll)
    if (raw && typeof raw === 'object') {
      return {
        viewport: {
          width: numberOr(Reflect.get(raw, 'width'), fallbackViewport.width),
          height: numberOr(Reflect.get(raw, 'height'), fallbackViewport.height),
        },
        scroll: {
          offsetX: numberOr(Reflect.get(raw, 'offsetX'), 0),
          offsetY: numberOr(Reflect.get(raw, 'offsetY'), 0),
          contentWidth: numberOr(Reflect.get(raw, 'contentWidth'), 0),
          contentHeight: numberOr(Reflect.get(raw, 'contentHeight'), 0),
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
