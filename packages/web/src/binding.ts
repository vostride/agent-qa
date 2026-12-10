// The check before dispatch reads the session's entry for a ref and confirms, after one re-capture
// through the one snapshot owner, that the ref still names the element it was issued for: its
// page, its attempt, its frame and its frame's document, then its role, name and row. A
// default-mode or sub-locator snapshot taken anywhere else would replace Playwright's ref map and
// unbind every ref. Given the verb's kind, it then reads the target's live state once through the
// ref; for a target inside an iframe that one read also gives the frame's generation.

import type { Page } from 'playwright-core'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import {
  buildScreenState,
  rowContains,
  rowTextOf,
  sameRow,
  wordTokens,
} from '@vostride/agent-qa-ctrl'
import type { BindingOutcome, BindingOutcomeMeta } from '@vostride/agent-qa-schema'
import { finiteNumber } from './coerce.js'
import { lookupTimeoutMs } from './enrichment.js'
import { generationCandidate } from './generation-candidate.js'
import { recaptureTree } from './observation.js'
import { readGeneration } from './page/generation.js'
import { readTargetState } from './page/target-state.js'
import type { SnapshotOptions } from './observation.js'
import type { SessionRefs } from './session-refs.js'
import { PAGE_TEXT_BOUND, targetStateOf } from './target-check.js'
import type { TargetKind, TargetState } from './target-check.js'
import type { RefEntry } from './types.js'

type RowText = BindingOutcomeMeta['rowText']

export type BindingCheck =
  | { outcome: 'ok'; entry: RefEntry; target?: TargetState }
  | { outcome: BindingOutcome; rowText?: RowText }

// The action lanes that name an observed element; each is re-checked before dispatch.
const BINDING_LANES = ['ref', 'fromRef', 'toRef'] as const

export type BindingLane = (typeof BINDING_LANES)[number]

const INVALID_FRAME = /invalid frame/i

const WHAT_CHANGED: Record<BindingOutcome, string> = {
  'stale-observation': 'the page holds a new document since the observation',
  'frame-detached': 'the frame that held the observed element is gone',
  'binding-lost': 'the observed element is no longer on the page',
  'binding-changed': 'the observed element now has a different role, name or row',
  'ref-unresolved': 'this session issued no such ref',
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
    return finiteNumber(
      await page.getByRef(nativeRef).evaluate(readGeneration, generationCandidate(), { timeout }),
    )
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

// The target's live state read through its ref, with what a throw means: in a child frame an invalid
// frame is a detached one, and any other throw, or any throw in the main frame, is an element gone.
async function readThrough(
  page: Page,
  entry: RefEntry,
  args: Parameters<typeof readTargetState>[1],
  timeout: number,
): Promise<{ raw: unknown } | { outcome: 'frame-detached' | 'binding-lost' }> {
  try {
    return { raw: await page.getByRef(entry.nativeRef).evaluate(readTargetState, args, { timeout }) }
  } catch (error) {
    return entry.frame !== '' && invalidFrame(error)
      ? { outcome: 'frame-detached' }
      : { outcome: 'binding-lost' }
  }
}

/**
 * Whether `ref` still names the element the session issued it for. The page, the attempt and a
 * frame key local to its snapshot are answered from the entry, with no page call. The frame's
 * generation is read after the re-capture, never before it, so a document that arrives before the
 * snapshot is caught and one that arrives after it has no snapshot to bind the ref in. A document
 * not known, now or at observation, is a new one. A re-capture that rejects confirms nothing and is
 * refused while the page is open, and rethrown once the page itself says it is closed; no error's
 * text decides. With `compare`, the role and tidied exact name must be the observed ones. Handed
 * `rowWords` with a word in them, the row must still hold them, and an unknown row is a change;
 * otherwise its text must be the observed one (two unknown rows are the same row). A changed row
 * answers with its text as observed and as it is now.
 *
 * Given `kind`, the `ok` answer carries the target's live state, read once through the ref after
 * every comparison. For a target in the main frame the generation comes from the re-capture and the
 * read follows the comparison. For a target inside an iframe the one read gives the generation too:
 * the comparison of role, name and row is made from the re-capture first and its answer handed in,
 * so the read returns before it scrolls anything when the generation is not the entry's or the
 * comparison failed, and the outcomes keep their order: a detached frame, an element gone, a new
 * document, a changed binding.
 */
export async function checkRef(
  page: Page,
  refs: SessionRefs,
  ref: string,
  options: {
    compare: boolean
    snapshot?: SnapshotOptions
    kind?: TargetKind
    offset?: { x: number; y: number }
    rowWords?: string
  },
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

  let recaptured: Awaited<ReturnType<typeof recaptureTree>>
  try {
    recaptured = await recaptureTree(page, options.snapshot)
  } catch (error) {
    if (page.isClosed()) throw error
    return { outcome: 'stale-observation' }
  }
  const { nodes, nativeRefs, frameKeys, generation } = recaptured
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

  let changed = false
  let rowText: RowText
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
    changed = current === undefined
      || current.role !== entry.role
      || tidy(current.name) !== tidy(entry.name)
    if (!changed && current !== undefined) {
      const row = rowTextOf(current, state.elements)
      // Stated words with no word in them are no words, as the core reads them.
      const rowWords = wordTokens(options.rowWords).length > 0 ? options.rowWords : undefined
      const held = rowWords !== undefined
        ? row !== undefined && rowContains(row, rowWords)
        : sameRow(row, entry.rowText)
      if (!held) {
        changed = true
        if (entry.rowText !== undefined || row !== undefined) {
          rowText = {
            ...(entry.rowText !== undefined ? { observed: entry.rowText } : {}),
            ...(row !== undefined ? { current: row } : {}),
          }
        }
      }
    }
  }
  const { kind, offset } = options
  const args = {
    role: entry.role,
    textBound: PAGE_TEXT_BOUND,
    ...(kind !== undefined ? { kind } : {}),
    ...(offset !== undefined ? { offset } : {}),
  }

  let now: number | undefined | 'frame-detached' | 'binding-lost' = generation
  let read: { raw: unknown } | undefined
  if (entry.frame !== '' && kind !== undefined) {
    const known = entry.generation
    const answer = await readThrough(page, entry, {
      ...args,
      generation: {
        ...(known !== undefined ? { expected: known } : {}),
        candidate: generationCandidate(),
        refused: known === undefined || changed,
      },
    }, timeout)
    if ('outcome' in answer) return answer
    read = answer
    const { raw } = answer
    now = finiteNumber(raw && typeof raw === 'object' ? Reflect.get(raw, 'generation') : undefined)
  } else if (entry.frame !== '') {
    now = await generationThrough(page, entry.nativeRef, timeout)
  }
  if (now === 'frame-detached' || now === 'binding-lost') return { outcome: now }
  if (entry.generation === undefined || now === undefined || now !== entry.generation) {
    return { outcome: 'stale-observation' }
  }
  if (changed) return { outcome: 'binding-changed', ...(rowText !== undefined ? { rowText } : {}) }
  if (kind === undefined) return { outcome: 'ok', entry }

  if (read === undefined) {
    const answer = await readThrough(page, entry, args, timeout)
    if ('outcome' in answer) return answer
    read = answer
  }
  return { outcome: 'ok', entry, target: targetStateOf(read.raw) }
}

/** The refs an action names in its ref, fromRef and toRef lanes, in that order, with their lane. */
export function laneRefs(action: object): Array<{ lane: BindingLane; ref: string }> {
  const refs: Array<{ lane: BindingLane; ref: string }> = []
  for (const lane of BINDING_LANES) {
    const ref: unknown = Reflect.get(action, lane)
    if (typeof ref === 'string') refs.push({ lane, ref })
  }
  return refs
}

/** The typed result of a refused dispatch: nothing reached the page. */
export function bindingRefusal(
  outcome: BindingOutcome,
  ref: string,
  rowText?: RowText,
): ActionResult {
  return {
    success: false,
    error: `${outcome}: ref ${ref} — ${WHAT_CHANGED[outcome]}; nothing was sent`,
    metadata: {
      binding: { outcome, ref, inputSent: false, ...(rowText !== undefined ? { rowText } : {}) },
    },
  }
}
