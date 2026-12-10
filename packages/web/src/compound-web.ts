// Web execute() compound behaviors used by the web adapter (adapter.ts). The runner owns the pure
// verdict machine (compareFillReread) and loop discipline (runUntilVisibleLoop /
// runDirectionScroll / runToEndScroll over injected ScrollPrimitives); this module supplies the
// Playwright primitives and stitches them into ONE ActionResult per compound.

import type { Frame, JSHandle, Locator, Page } from 'playwright-core'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import {
  compareFillReread,
  runUntilVisibleLoop,
  runDirectionScroll,
  runToEndScroll,
  swipeSignalFromOffsets,
  scrollerSetSwipeSignal,
  type DocumentScrollOffsets,
  type ScrollPrimitives,
  type SwipeSignal,
  type Direction,
  type TargetVisibility,
} from '@vostride/agent-qa-ctrl'
import type { Fill, Scroll, Ref } from '@vostride/agent-qa-schema'
import { scrollWithRef, type EntryOf } from './scroll-helper.js'
import { abortedBy, ActionBudgetSpentError, spent, type ActionBudget } from './action-budget.js'
import { numberOr } from './coerce.js'
import { readValueOrText } from './page/field-value.js'
import { frameAnswers } from './page/liveness.js'
import { settleFrames } from './page/settle.js'
import {
  judgeCandidates,
  projectThroughFrame,
  readPointerChain,
  snapshotScrollers,
} from './page/visibility-probes.js'
import type { ProbeBox, ScrollAxis, ScrollerState } from './page/visibility-probes.js'

type BoundingBox = { x: number; y: number; width: number; height: number }

// `inputValue()` throws outside input, textarea and select; unreadable is `undefined`, never `''`.
// A spent budget is not swallowed: it ends the action.
export async function safeInputValue(
  locator: Locator,
  budget: ActionBudget,
): Promise<string | undefined> {
  try {
    return await locator.inputValue(budget.read() ?? spent(budget))
  } catch (error) {
    if (error instanceof ActionBudgetSpentError) throw error
  }
  const options = budget.read() ?? spent(budget)
  try {
    const value: unknown = await locator.evaluate(readValueOrText, undefined, options)
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

// The budget is asked before each call, and a call it has no time for is not made.
export async function runWebFillCompound(
  locator: Locator,
  boundingBox: BoundingBox | undefined,
  action: Pick<Fill, 'text' | 'clearMode' | 'submit'>,
  budget: ActionBudget,
): Promise<ActionResult> {
  const isAppend = action.clearMode === 'append'
  // The prior value is read before any typing, because append expects prior plus typed.
  const prior = isAppend ? (await safeInputValue(locator, budget)) ?? '' : ''
  // Secure detection is web-live: the ARIA snapshot carries no input type.
  const secure = (await locator.getAttribute('type', budget.read() ?? spent(budget))) === 'password'

  // Append focuses rather than clicks: a click would wait on a field its own label covers.
  if (isAppend) {
    await locator.focus(budget.next() ?? spent(budget))
    await locator.press('End', budget.next() ?? spent(budget))
    await locator.pressSequentially(action.text, budget.next() ?? spent(budget))
  } else {
    await locator.fill(action.text, budget.next() ?? spent(budget))
  }

  const expected = isAppend ? prior + action.text : action.text
  const actual = await safeInputValue(locator, budget)
  const box = boundingBox ? { boundingBox } : {}

  if (actual === undefined) {
    return { success: true, ...box, metadata: { fillVerdict: { verb: 'fill', verdict: 'unverified' } } }
  }

  const verdict = compareFillReread({ expected, actual, secure })
  if (verdict.ok && action.submit) {
    await locator.press('Enter', budget.next() ?? spent(budget))
  }
  const metadata = {
    ...(verdict.meta ? { fillReread: verdict.meta } : {}),
    fillVerdict: {
      verb: 'fill',
      verdict: verdict.verdict,
      ...(verdict.secure ? { secure: true } : {}),
    },
  }
  return verdict.ok
    ? { success: true, ...box, metadata }
    : { success: false, error: verdict.selfCorrectingError, ...box, metadata }
}

function deltaFor(direction: Direction, magnitude: number): { dx: number; dy: number; axis: 'horizontal' | 'vertical' } {
  switch (direction) {
    case 'down':
      return { dx: 0, dy: magnitude, axis: 'vertical' }
    case 'up':
      return { dx: 0, dy: -magnitude, axis: 'vertical' }
    case 'right':
      return { dx: magnitude, dy: 0, axis: 'horizontal' }
    case 'left':
      return { dx: -magnitude, dy: 0, axis: 'horizontal' }
  }
}

// rAF settle between gestures — reuses the pre-flip scroll settle discipline.
async function settle(page: Page): Promise<void> {
  await page.evaluate(settleFrames)
}

type PointerChain = { before: DocumentScrollOffsets[]; after: DocumentScrollOffsets[] }

// A field the page did not give as a number fails the swipe signal's own finite check.
function scrollOffsetsOf(value: unknown): DocumentScrollOffsets | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  return {
    x: numberOr(Reflect.get(value, 'x'), Number.NaN),
    y: numberOr(Reflect.get(value, 'y'), Number.NaN),
    maxX: numberOr(Reflect.get(value, 'maxX'), Number.NaN),
    maxY: numberOr(Reflect.get(value, 'maxY'), Number.NaN),
  }
}

function offsetsListOf(value: unknown): DocumentScrollOffsets[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list: DocumentScrollOffsets[] = []
  for (const item of value) {
    const offsets = scrollOffsetsOf(item)
    if (!offsets) return undefined
    list.push(offsets)
  }
  return list
}

// Playwright cannot read the pointer and a passive listener runs after scrolling.
async function wheelPointerChain(
  page: Page,
  dx: number,
  dy: number,
  axis: ScrollAxis,
): Promise<PointerChain | undefined> {
  let handle: JSHandle<ScrollerState> | undefined
  try {
    handle = await page.evaluateHandle(snapshotScrollers, axis)
  } catch {
    handle = undefined
  }
  await page.mouse.wheel(dx, dy)
  await settle(page)
  if (!handle) return undefined
  try {
    const chain: unknown = await handle.evaluate(readPointerChain)
    if (typeof chain !== 'object' || chain === null) return undefined
    const before = offsetsListOf(Reflect.get(chain, 'before'))
    const after = offsetsListOf(Reflect.get(chain, 'after'))
    if (!before || !after) return undefined
    return { before, after }
  } catch {
    return undefined
  } finally {
    await handle.dispose().catch(() => undefined)
  }
}

type Judged = { state: TargetVisibility; rect?: ProbeBox }

// The longest a child frame may take to answer its liveness check.
export const FRAME_PROBE_TIMEOUT_MS = 1_000

function candidatesIn(scope: Page | Frame, target: string): Locator {
  return scope
    .getByText(target)
    .or(scope.getByLabel(target))
    .or(scope.getByAltText(target))
    .or(scope.getByTitle(target))
}

function probeBoxOf(value: unknown): ProbeBox | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const left: unknown = Reflect.get(value, 'left')
  const top: unknown = Reflect.get(value, 'top')
  const right: unknown = Reflect.get(value, 'right')
  const bottom: unknown = Reflect.get(value, 'bottom')
  if (
    typeof left === 'number' && Number.isFinite(left) &&
    typeof top === 'number' && Number.isFinite(top) &&
    typeof right === 'number' && Number.isFinite(right) &&
    typeof bottom === 'number' && Number.isFinite(bottom)
  ) {
    return { left, top, right, bottom }
  }
  return undefined
}

async function judgeIn(scope: Page | Frame, target: string): Promise<Judged[]> {
  const judged: unknown = await candidatesIn(scope, target).evaluateAll(judgeCandidates)
  if (!Array.isArray(judged)) throw new Error('probe answered no list')
  return judged.map((candidate: unknown): Judged => {
    const state: unknown =
      typeof candidate === 'object' && candidate !== null ? Reflect.get(candidate, 'state') : undefined
    const rect =
      typeof candidate === 'object' && candidate !== null
        ? probeBoxOf(Reflect.get(candidate, 'rect'))
        : undefined
    if (state === 'visible' && rect) return { state, rect }
    return { state: state === 'hidden' ? 'hidden' : 'unknown' }
  })
}

function combine(states: readonly TargetVisibility[]): TargetVisibility {
  if (states.includes('visible')) return 'visible'
  if (states.includes('unknown')) return 'unknown'
  return 'hidden'
}

// A child frame's box, projected through each ancestor frame element up to the main frame.
async function projectToMainFrame(frame: Frame, box: ProbeBox): Promise<boolean> {
  let current = frame
  let projected = box
  for (let parent = current.parentFrame(); parent; parent = current.parentFrame()) {
    const handle = await current.frameElement()
    try {
      const next = probeBoxOf(await handle.evaluate(projectThroughFrame, projected))
      if (!next) return false
      projected = next
    } finally {
      await handle.dispose().catch(() => undefined)
    }
    current = parent
  }
  return true
}

// A candidate that is not visible inside its own frame may sit where the page search cannot move
// it, so it is unknown, never hidden; so is one the projection cannot follow to the main frame.
async function probeChildFrame(frame: Frame, target: string): Promise<TargetVisibility> {
  try {
    const states: TargetVisibility[] = []
    for (const candidate of await judgeIn(frame, target)) {
      if (candidate.state === 'visible' && candidate.rect && (await projectToMainFrame(frame, candidate.rect))) {
        return 'visible'
      }
      states.push('unknown')
    }
    return combine(states)
  } catch {
    return 'unknown'
  }
}

// Child-frame liveness checks still running after their bound, per search.
type PendingFrames = WeakMap<Frame, Promise<unknown>>

// Only the liveness check is bounded; a frame that answers is judged without a bound.
async function probeChildFrameBounded(frame: Frame, target: string, pending: PendingFrames): Promise<TargetVisibility> {
  if (frame.url() === '' || pending.has(frame)) return 'unknown'
  const liveness = frame.evaluate(frameAnswers)
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => { resolve('timeout') }, FRAME_PROBE_TIMEOUT_MS)
  })
  let answer: 'alive' | 'timeout'
  try {
    answer = await Promise.race([liveness.then(() => 'alive' as const), bound])
  } catch {
    return 'unknown'
  } finally {
    clearTimeout(timer)
  }
  if (answer === 'alive') return await probeChildFrame(frame, target)
  pending.set(frame, liveness)
  const release = (): void => {
    if (pending.get(frame) === liveness) pending.delete(frame)
  }
  liveness.then(release, release)
  return 'unknown'
}

// `evaluateAll` waits for a frame's context, which a hung frame never gets.
async function probeOnScreen(page: Page, target: string, pending: PendingFrames): Promise<TargetVisibility> {
  let states: TargetVisibility[]
  try {
    states = (await judgeIn(page, target)).map((candidate) => candidate.state)
  } catch {
    return 'unknown'
  }
  if (combine(states) === 'visible') return 'visible'
  try {
    const main = page.mainFrame()
    const children = page.frames().filter((frame) => frame !== main && !frame.isDetached())
    states.push(...(await Promise.all(children.map((frame) => probeChildFrameBounded(frame, target, pending)))))
  } catch {
    states.push('unknown')
  }
  return combine(states)
}

// Visibility is the DOM probe's answer: no snapshot is taken and no ref is issued, so the session's
// entries stay as the pre-compound observation left them.
export function buildScrollPrimitives(
  page: Page,
  entryOf: EntryOf,
  magnitude: number,
  budget?: ActionBudget,
): ScrollPrimitives {
  const pending: PendingFrames = new WeakMap()
  return {
    async swipeOnce(direction: Direction, ref?: Ref): Promise<SwipeSignal> {
      const { dx, dy, axis } = deltaFor(direction, magnitude)
      if (ref) {
        // A ref that does not resolve moves nothing and carries no offsets: the signal is unknown.
        const scrolled = await scrollWithRef(page, entryOf, ref, dx, dy, axis)
        if (scrolled.scrolledContainer !== 'notFound') await settle(page)
        return swipeSignalFromOffsets(direction, scrolled.offsets)
      }
      const chain = await wheelPointerChain(page, dx, dy, axis)
      return scrollerSetSwipeSignal(direction, chain?.before, chain?.after)
    },
    async nativeSearchScroll(target: string): Promise<boolean> {
      const options = budget === undefined ? undefined : budget.read() ?? spent(budget)
      try {
        await page.getByText(target).first().scrollIntoViewIfNeeded(options)
        return true
      } catch (error) {
        // The step's abort ends the scroll here, before any wheel.
        if (abortedBy(error, options?.signal)) throw error
        return false
      }
    },
    async probeTargetVisible(target: string): Promise<TargetVisibility> {
      return probeOnScreen(page, target, pending)
    },
  }
}

// The gesture itself succeeds; the outcome rides `metadata.scrollUntilVisible`.
export async function runWebScrollCompound(
  page: Page,
  entryOf: EntryOf,
  action: Scroll,
  budget?: ActionBudget,
): Promise<ActionResult> {
  const viewport = page.viewportSize() ?? { width: 1280, height: 720 }
  const horizontal = action.direction === 'left' || action.direction === 'right'

  if (action.mode === 'untilVisible') {
    const magnitude = horizontal ? viewport.width : viewport.height
    const primitives = buildScrollPrimitives(page, entryOf, magnitude, budget)
    const { meta } = await runUntilVisibleLoop(primitives, {
      target: action.text,
      direction: action.direction,
      maxSwipes: action.maxSwipes,
      retryOpposite: action.retryOpposite,
      ...(action.ref ? { ref: action.ref } : {}),
    })
    return { success: true, metadata: { scrollUntilVisible: meta } }
  }

  const factor = action.amount === 'halfPage' ? 0.5 : 1
  const magnitude = Math.round((horizontal ? viewport.width : viewport.height) * factor)
  const primitives = buildScrollPrimitives(page, entryOf, magnitude, budget)

  if (action.amount === 'toEnd') {
    const { meta } = await runToEndScroll(primitives, action.direction, action.ref)
    return { success: true, metadata: { scrollUntilVisible: meta } }
  }

  const { meta } = await runDirectionScroll(primitives, {
    direction: action.direction,
    ...(action.ref ? { ref: action.ref } : {}),
  })
  return { success: true, metadata: { scrollUntilVisible: meta } }
}

export function webOpenAppError(): ActionResult {
  return {
    success: false,
    error: 'openApp is not executable on web — use navigate(url) with the target app\'s web address instead.',
  }
}
