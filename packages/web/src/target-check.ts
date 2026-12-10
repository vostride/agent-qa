// The check of a confirmed ref's live state, after the binding check and before any input: one
// read through the ref, in the target's own frame, with no snapshot, no wait and no retry. What
// it reads is narrowed here and decided for the verb's kind.

import type { Page } from 'playwright-core'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import type { BlockedTargetMeta, BlockedTargetReason } from '@vostride/agent-qa-schema'
import { invalidFrame } from './binding.js'
import { coerceBoolean, coerceBounds, coerceString, finiteNumber } from './coerce.js'
import { readTargetState } from './page/target-state.js'
import type { RefEntry } from './types.js'

export type TargetKind = 'pointer' | 'hover' | 'entry' | 'select' | 'focus'

type Box = { x: number; y: number; width: number; height: number }

type Blocker = NonNullable<BlockedTargetMeta['blocker']>

// `scrolled` says whether the check scrolled to reach the target; `point` is where a pointer
// action would press, in the target's own frame.
export type TargetCheck =
  | { outcome: 'clear'; box?: Box; point?: { x: number; y: number }; scrolled: boolean }
  | { outcome: 'blocked'; reason: BlockedTargetReason; blocker?: Blocker; scrolled: boolean }
  | { outcome: 'frame-detached' | 'binding-lost' }

const HITS = ['target', 'inside', 'label', 'other', 'none'] as const

function hitOf(value: unknown): (typeof HITS)[number] | undefined {
  return HITS.find((hit) => hit === value)
}

// What the read answered at the point: a hit on the target's own label, on another element or
// on nothing covers it.
const COVERING: ReadonlySet<string> = new Set(['label', 'other', 'none'])

const COVER_TESTED: ReadonlySet<TargetKind> = new Set(['pointer', 'hover'])

const NAME_LIMIT = 200

function pointOf(value: unknown): { x: number; y: number } | undefined {
  if (!value || typeof value !== 'object') return undefined
  const x = finiteNumber(Reflect.get(value, 'x'))
  const y = finiteNumber(Reflect.get(value, 'y'))
  return x === undefined || y === undefined ? undefined : { x, y }
}

function blockerOf(value: unknown): Blocker | undefined {
  if (!value || typeof value !== 'object') return undefined
  const role = coerceString(Reflect.get(value, 'role'))
  const name = coerceString(Reflect.get(value, 'name'))?.slice(0, NAME_LIMIT)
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

// Hidden, then inert, then disabled, then covered for a pointer kind: the first that holds is
// the reason. A fact that does not narrow blocks nothing, and a box that does not narrow is not
// given. A read that throws is `binding-lost`, or `frame-detached` for an invalid frame behind a
// child-frame ref.
export async function checkTarget(
  page: Page,
  entry: RefEntry,
  kind: TargetKind,
  timeout: number,
  offset?: { x: number; y: number },
): Promise<TargetCheck> {
  let raw: unknown
  try {
    raw = await page.getByRef(entry.nativeRef).evaluate(
      readTargetState,
      { role: entry.role, kind, ...(offset !== undefined ? { offset } : {}) },
      { timeout },
    )
  } catch (error) {
    return entry.frame !== '' && invalidFrame(error)
      ? { outcome: 'frame-detached' }
      : { outcome: 'binding-lost' }
  }
  if (!raw || typeof raw !== 'object') return { outcome: 'clear', scrolled: false }
  const scrolled = coerceBoolean(Reflect.get(raw, 'scrolled')) === true
  if (coerceBoolean(Reflect.get(raw, 'visible')) === false) {
    return { outcome: 'blocked', reason: 'hidden', scrolled }
  }
  if (coerceBoolean(Reflect.get(raw, 'inert')) === true) {
    return { outcome: 'blocked', reason: 'inert', scrolled }
  }
  const disabled = coerceBoolean(Reflect.get(raw, 'disabled'))
  if (disabled === true && REFUSED_WHEN_DISABLED.has(kind)) {
    return { outcome: 'blocked', reason: 'disabled', scrolled }
  }
  const hit = hitOf(Reflect.get(raw, 'hit'))
  if (COVER_TESTED.has(kind) && hit !== undefined && COVERING.has(hit)) {
    const blocker = blockerOf(Reflect.get(raw, 'blocker'))
    return {
      outcome: 'blocked',
      reason: 'covered',
      ...(blocker !== undefined ? { blocker } : {}),
      scrolled,
    }
  }
  const box = coerceBounds(Reflect.get(raw, 'box'))
  const point = pointOf(Reflect.get(raw, 'point'))
  return {
    outcome: 'clear',
    ...(box !== undefined ? { box } : {}),
    ...(point !== undefined ? { point } : {}),
    scrolled,
  }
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
