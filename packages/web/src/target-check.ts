// The decision over a confirmed ref's live state, which the binding check read once through the
// ref, in the target's own frame, with no snapshot, no wait and no retry. What the read answered is
// narrowed here and decided for the verb's kind. A pointer target inside an iframe is then tested
// in each parent frame, which the read in its own frame cannot see.

import type { Page } from 'playwright-core'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import type { BlockedTargetMeta, BlockedTargetReason } from '@vostride/agent-qa-schema'
import { coerceBoolean, coerceBounds, coerceString, finiteNumber } from './coerce.js'
import { readFrameHit } from './page/target-state.js'
import type { RefEntry } from './types.js'

export type TargetKind = 'pointer' | 'hover' | 'entry' | 'select' | 'focus'

type Box = { x: number; y: number; width: number; height: number }

type Blocker = NonNullable<BlockedTargetMeta['blocker']>

// What the read answered, field by field; a field that does not narrow is left out. `box` is in the
// top frame's viewport, given only where the read placed its frame there; `point` is where a pointer
// action would press, in the target's own frame. `witness` says the read armed the input witness.
export type TargetState = {
  visible?: boolean
  inert?: boolean
  disabled?: boolean
  readOnly?: boolean
  outsideModal?: boolean
  scrolled: boolean
  hit?: (typeof HITS)[number]
  blocker?: Blocker
  box?: Box
  point?: { x: number; y: number }
  witness?: true
}

// `scrolled` says whether the check scrolled to reach the target.
export type TargetCheck =
  | { outcome: 'clear'; box?: Box; point?: { x: number; y: number }; scrolled: boolean }
  | { outcome: 'blocked'; reason: BlockedTargetReason; blocker?: Blocker; scrolled: boolean }

const HITS = ['target', 'inside', 'label', 'other', 'none'] as const

function hitOf(value: unknown): (typeof HITS)[number] | undefined {
  return HITS.find((hit) => hit === value)
}

// What the read answered at the point: a hit on the target's own label, on another element or
// on nothing covers it.
const COVERING: ReadonlySet<string> = new Set(['label', 'other', 'none'])

const COVER_TESTED: ReadonlySet<TargetKind> = new Set(['pointer', 'hover'])

const MODAL_TESTED: ReadonlySet<TargetKind> = new Set(['entry', 'select', 'focus'])

// The page returns no more of a cover's name or role than this; the core cuts what it stores after
// masking.
export const PAGE_TEXT_BOUND = 2_000

function pointOf(value: unknown): { x: number; y: number } | undefined {
  if (!value || typeof value !== 'object') return undefined
  const x = finiteNumber(Reflect.get(value, 'x'))
  const y = finiteNumber(Reflect.get(value, 'y'))
  return x === undefined || y === undefined ? undefined : { x, y }
}

function blockerOf(value: unknown): Blocker | undefined {
  if (!value || typeof value !== 'object') return undefined
  const role = coerceString(Reflect.get(value, 'role'))?.slice(0, PAGE_TEXT_BOUND)
  const name = coerceString(Reflect.get(value, 'name'))?.slice(0, PAGE_TEXT_BOUND)
  const ownLabel = Reflect.get(value, 'ownLabel') === true
  if (role === undefined && name === undefined && !ownLabel) return undefined
  return {
    ...(role !== undefined ? { role } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(ownLabel ? { ownLabel: true as const } : {}),
  }
}

const KINDS: Record<string, TargetKind> = {
  click: 'pointer',
  doubleClick: 'pointer',
  rightClick: 'pointer',
  hover: 'hover',
  fill: 'entry',
  clearText: 'entry',
  select: 'select',
  focus: 'focus',
  paste: 'focus',
}

// The kinds a disabled target refuses; a disabled control still takes a hover.
const REFUSED_WHEN_DISABLED: ReadonlySet<TargetKind> = new Set([
  'pointer',
  'entry',
  'select',
  'focus',
])

const WHAT_BLOCKS: Record<BlockedTargetReason, string> = {
  hidden: 'the element is not visible',
  disabled: 'the element is disabled',
  'read-only': 'the field is read-only',
  inert: 'the element is in inert content',
  'outside-modal': 'the element is outside the open modal dialog',
  covered: 'another element covers the point the action would press',
}

// A verb with no kind gets the binding check only.
export function targetKindOf(action: { type: string }): TargetKind | undefined {
  return Object.hasOwn(KINDS, action.type) ? KINDS[action.type] : undefined
}

// The read's answer narrowed. An answer that is no object narrows to nothing, which blocks nothing.
export function targetStateOf(raw: unknown): TargetState {
  if (!raw || typeof raw !== 'object') return { scrolled: false }
  const visible = coerceBoolean(Reflect.get(raw, 'visible'))
  const inert = coerceBoolean(Reflect.get(raw, 'inert'))
  const disabled = coerceBoolean(Reflect.get(raw, 'disabled'))
  const readOnly = coerceBoolean(Reflect.get(raw, 'readOnly'))
  const outsideModal = coerceBoolean(Reflect.get(raw, 'outsideModal'))
  const hit = hitOf(Reflect.get(raw, 'hit'))
  const blocker = blockerOf(Reflect.get(raw, 'blocker'))
  const own = coerceBounds(Reflect.get(raw, 'box'))
  const origin = pointOf(Reflect.get(raw, 'origin'))
  const point = pointOf(Reflect.get(raw, 'point'))
  return {
    ...(visible !== undefined ? { visible } : {}),
    ...(inert !== undefined ? { inert } : {}),
    ...(disabled !== undefined ? { disabled } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(outsideModal !== undefined ? { outsideModal } : {}),
    scrolled: coerceBoolean(Reflect.get(raw, 'scrolled')) === true,
    ...(hit !== undefined ? { hit } : {}),
    ...(blocker !== undefined ? { blocker } : {}),
    ...(own !== undefined && origin !== undefined
      ? { box: { ...own, x: own.x + origin.x, y: own.y + origin.y } }
      : {}),
    ...(point !== undefined ? { point } : {}),
    ...(Reflect.get(raw, 'witness') === true ? { witness: true as const } : {}),
  }
}

// Hidden, then inert, then disabled, then read-only for text entry, then outside the open modal
// dialog for text entry, select and focus, then covered for a pointer kind: the first that holds
// is the reason. A fact the read did not give blocks nothing.
export function checkTarget(state: TargetState, kind: TargetKind): TargetCheck {
  const { scrolled } = state
  if (state.visible === false) return { outcome: 'blocked', reason: 'hidden', scrolled }
  if (state.inert === true) return { outcome: 'blocked', reason: 'inert', scrolled }
  if (state.disabled === true && REFUSED_WHEN_DISABLED.has(kind)) {
    return { outcome: 'blocked', reason: 'disabled', scrolled }
  }
  if (kind === 'entry' && state.readOnly === true) {
    return { outcome: 'blocked', reason: 'read-only', scrolled }
  }
  if (MODAL_TESTED.has(kind) && state.outsideModal === true) {
    return {
      outcome: 'blocked',
      reason: 'outside-modal',
      ...(state.blocker !== undefined ? { blocker: state.blocker } : {}),
      scrolled,
    }
  }
  if (COVER_TESTED.has(kind) && state.hit !== undefined && COVERING.has(state.hit)) {
    return {
      outcome: 'blocked',
      reason: 'covered',
      ...(state.blocker !== undefined ? { blocker: state.blocker } : {}),
      scrolled,
    }
  }
  return {
    outcome: 'clear',
    ...(state.box !== undefined ? { box: state.box } : {}),
    ...(state.point !== undefined ? { point: state.point } : {}),
    scrolled,
  }
}

// For a pointer kind whose target passed in its own frame: each parent frame is asked whether the
// iframe that holds the frame below is what is at the point, from the innermost iframe out, each
// read handed the point the one before converted. A parent that answers with anything else covers
// the target. A read that throws or does not narrow refuses nothing and ends the walk, as does a
// frame key marked `~`, whose iframe has no native ref: Playwright's own check inside the action
// covers those.
export async function checkParentFrames(
  page: Page,
  entry: RefEntry,
  kind: TargetKind,
  check: TargetCheck,
  timeout: number,
): Promise<TargetCheck> {
  if (!COVER_TESTED.has(kind) || check.outcome !== 'clear' || check.point === undefined) {
    return check
  }
  if (entry.frame === '' || entry.frame.startsWith('~')) return check
  const frames = entry.frame.split('/')
  let point = check.point
  for (let index = frames.length - 1; index >= 0; index--) {
    let raw: unknown
    try {
      raw = await page
        .getByRef(frames[index])
        .evaluate(readFrameHit, { point, textBound: PAGE_TEXT_BOUND }, { timeout })
    } catch {
      return check
    }
    if (!raw || typeof raw !== 'object') return check
    const hit = coerceBoolean(Reflect.get(raw, 'hit'))
    const converted = pointOf(Reflect.get(raw, 'point'))
    if (hit === undefined || converted === undefined) return check
    if (!hit) {
      const blocker = blockerOf(Reflect.get(raw, 'blocker'))
      return {
        outcome: 'blocked',
        reason: 'covered',
        ...(blocker !== undefined ? { blocker } : {}),
        scrolled: check.scrolled,
      }
    }
    point = converted
  }
  return check
}

export function blockedRefusal(
  reason: BlockedTargetReason,
  ref: string,
  found: { blocker?: Blocker; scrolled?: boolean } = {},
): ActionResult {
  const { blocker, scrolled = false } = found
  const sent = scrolled
    ? 'nothing was sent, and the page was scrolled to reach it'
    : 'nothing was sent'
  return {
    success: false,
    error: `target-${reason}: ref ${ref} — ${WHAT_BLOCKS[reason]}; ${sent}`,
    metadata: {
      blockedTarget: {
        reason,
        ref,
        inputSent: false,
        ...(blocker !== undefined ? { blocker } : {}),
      },
      ...(scrolled ? { targetScrolled: true } : {}),
    },
  }
}

// A success says the check scrolled to reach its target only when it did.
export function scrolledMetadata(
  check: TargetCheck | undefined,
): { metadata?: { targetScrolled: true } } {
  return check?.outcome === 'clear' && check.scrolled ? { metadata: { targetScrolled: true } } : {}
}
