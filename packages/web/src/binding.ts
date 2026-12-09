// The check before dispatch reads the session's entry for a ref and confirms, after one re-capture
// through the one snapshot owner, that the ref still names the element it was issued for: its
// page, its attempt, its frame and its frame's document. A default-mode or sub-locator snapshot
// taken anywhere else would replace Playwright's ref map and unbind every ref.

import type { JSHandle, Page } from 'playwright-core'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import { buildScreenState, rowTextOf, sameRow } from '@vostride/agent-qa-ctrl'
import type { BindingOutcome } from '@vostride/agent-qa-schema'
import { finiteNumber } from './coerce.js'
import { lookupTimeoutMs } from './enrichment.js'
import { recaptureTree } from './observation.js'
import { currentDocument, isCurrentDocument } from './page/document.js'
import { readGeneration } from './page/generation.js'
import type { SnapshotOptions } from './observation.js'
import type { SessionRefs } from './session-refs.js'
import type { RefEntry } from './types.js'

export type BindingCheck = { outcome: 'ok'; entry: RefEntry } | { outcome: BindingOutcome }

/** The document an observation was taken from, on the page it was taken from. */
export interface ObservationEpoch {
  page: Page
  document: JSHandle
}

// The action lanes that name an observed element; each is re-checked before dispatch.
const BINDING_LANES = ['ref', 'fromRef', 'toRef'] as const

const INVALID_FRAME = /invalid frame/i

const WHAT_CHANGED: Record<BindingOutcome, string> = {
  'stale-observation': 'the page holds a new document since the observation',
  'frame-detached': 'the frame that held the observed element is gone',
  'binding-lost': 'the observed element is no longer on the page',
  'binding-changed': 'the observed element now has a different role, name or row',
  'ref-unresolved': 'this session issued no such ref',
}

/** The page's current main-frame document; it is destroyed when the page loads a new one. */
export async function captureEpoch(page: Page): Promise<ObservationEpoch> {
  const document = await page.evaluateHandle(currentDocument)
  return { page, document }
}

export async function disposeEpoch(epoch: ObservationEpoch | undefined): Promise<void> {
  try {
    await epoch?.document.dispose()
  } catch {
    // The document is already gone with its context.
  }
}

/** Whether the page still holds the observed document. */
export async function checkDocument(
  page: Page,
  epoch: ObservationEpoch | undefined,
): Promise<{ outcome: 'ok' } | { outcome: 'stale-observation' }> {
  if (epoch === undefined || epoch.page !== page) return { outcome: 'stale-observation' }
  try {
    const same: unknown = await epoch.document.evaluate(isCurrentDocument)
    return same === true ? { outcome: 'ok' } : { outcome: 'stale-observation' }
  } catch {
    return { outcome: 'stale-observation' }
  }
}

function invalidFrame(error: unknown): boolean {
  return error instanceof Error && INVALID_FRAME.test(error.message)
}

// The generation of the frame a native ref is in, read through that ref: a number, `undefined`
// for a value that is no finite number, or the outcome a throw means.
async function generationThrough(
  page: Page,
  nativeRef: string,
  timeout: number,
): Promise<number | undefined | 'frame-detached' | 'binding-lost'> {
  try {
    return finiteNumber(await page.getByRef(nativeRef).evaluate(readGeneration, undefined, { timeout }))
  } catch (error) {
    return invalidFrame(error) ? 'frame-detached' : 'binding-lost'
  }
}

async function frameDetached(page: Page, entry: RefEntry): Promise<boolean> {
  if (entry.frame === '') return false
  try {
    await page.getByRef(entry.nativeRef).count()
    return false
  } catch (error) {
    return invalidFrame(error)
  }
}

function tidy(text: string | undefined): string | undefined {
  return text?.replace(/\s+/g, ' ').trim()
}

/**
 * Whether `ref` still names the element the session issued it for. The page, the attempt and a
 * frame key local to its snapshot are answered from the entry, with no page call. The frame's
 * generation is read after the re-capture, never before it, so a document that arrives before the
 * snapshot is caught and one that arrives after it has no snapshot to bind the ref in. A document
 * not known, now or at observation, is a new one. With `compare`, the role, tidied exact name and
 * row text must be the observed ones (two unknown rows are the same row).
 */
export async function checkRef(
  page: Page,
  refs: SessionRefs,
  ref: string,
  options: { compare: boolean; snapshot?: SnapshotOptions },
): Promise<BindingCheck> {
  const entry = refs.entryOf(ref)
  if (entry === undefined) return { outcome: 'ref-unresolved' }
  if (
    entry.page !== refs.pageNumberOf(page)
    || entry.attempt !== refs.attempt
    || (entry.frame.startsWith('~') && entry.observation !== refs.latestObservationOf(page))
  ) {
    return { outcome: 'stale-observation' }
  }

  const { nodes, nativeRefs, frameKeys, generation } = await recaptureTree(page, options.snapshot)
  const timeout = lookupTimeoutMs(options.snapshot?.timeoutMs)
  const index = nativeRefs.findIndex(
    (nativeRef, i) => nativeRef === entry.nativeRef && frameKeys[i] === entry.frame,
  )

  if (index < 0) {
    if (await frameDetached(page, entry)) return { outcome: 'frame-detached' }
    if (entry.generation === undefined) return { outcome: 'stale-observation' }
    let now: number | undefined | 'frame-detached' | 'binding-lost' = generation
    if (entry.frame !== '') {
      const sibling = nativeRefs.find((nativeRef, i) =>
        nativeRef !== undefined && frameKeys[i] === entry.frame)
      now = sibling === undefined ? undefined : await generationThrough(page, sibling, timeout)
    }
    if (now === 'frame-detached') return { outcome: 'frame-detached' }
    if (typeof now === 'number' && now !== entry.generation) return { outcome: 'stale-observation' }
    return { outcome: 'binding-lost' }
  }

  const now = entry.frame === ''
    ? generation
    : await generationThrough(page, entry.nativeRef, timeout)
  if (now === 'frame-detached' || now === 'binding-lost') return { outcome: now }
  if (entry.generation === undefined || now === undefined || now !== entry.generation) {
    return { outcome: 'stale-observation' }
  }

  if (options.compare) {
    const { state } = buildScreenState({
      platform: 'web',
      nodes,
      viewport: { width: 0, height: 0 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 0, contentHeight: 0 },
      coordSpace: 'viewport',
      timestamp: 0,
    })
    const current = state.elements[index]
    if (
      current === undefined
      || current.role !== entry.role
      || tidy(current.name) !== tidy(entry.name)
      || !sameRow(rowTextOf(current, state.elements), entry.rowText)
    ) {
      return { outcome: 'binding-changed' }
    }
  }
  return { outcome: 'ok', entry }
}

/** The refs an action names in its ref, fromRef and toRef lanes, in that order. */
export function laneRefs(action: object): string[] {
  const refs: string[] = []
  for (const lane of BINDING_LANES) {
    const ref: unknown = Reflect.get(action, lane)
    if (typeof ref === 'string') refs.push(ref)
  }
  return refs
}

/** The typed result of a refused dispatch: nothing reached the page. */
export function bindingRefusal(outcome: BindingOutcome, ref: string): ActionResult {
  return {
    success: false,
    error: `${outcome}: ref ${ref} — ${WHAT_CHANGED[outcome]}; nothing was sent`,
    metadata: { binding: { outcome, ref, inputSent: false } },
  }
}
