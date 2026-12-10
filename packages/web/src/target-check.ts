// The check of a confirmed ref's live state, after the binding check and before any input: one
// read through the ref, in the target's own frame, with no snapshot, no wait and no retry. What
// it reads is narrowed here and decided for the verb's kind.

import type { Page } from 'playwright-core'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import type { BlockedTargetReason } from '@vostride/agent-qa-schema'
import { invalidFrame } from './binding.js'
import { coerceBoolean, coerceBounds } from './coerce.js'
import { readTargetState } from './page/target-state.js'
import type { RefEntry } from './types.js'

export type TargetKind = 'pointer' | 'hover' | 'entry' | 'select' | 'focus'

type Box = { x: number; y: number; width: number; height: number }

export type TargetCheck =
  | { outcome: 'clear'; box?: Box }
  | { outcome: 'blocked'; reason: BlockedTargetReason }
  | { outcome: 'frame-detached' | 'binding-lost' }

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

// Hidden, then inert, then disabled: the first that holds is the reason. A fact that does not
// narrow blocks nothing, and a box that does not narrow is not given. A read that throws is
// `binding-lost`, or `frame-detached` for an invalid frame behind a child-frame ref.
export async function checkTarget(
  page: Page,
  entry: RefEntry,
  kind: TargetKind,
  timeout: number,
): Promise<TargetCheck> {
  let raw: unknown
  try {
    raw = await page.getByRef(entry.nativeRef).evaluate(
      readTargetState,
      { role: entry.role },
      { timeout },
    )
  } catch (error) {
    return entry.frame !== '' && invalidFrame(error)
      ? { outcome: 'frame-detached' }
      : { outcome: 'binding-lost' }
  }
  if (!raw || typeof raw !== 'object') return { outcome: 'clear' }
  if (coerceBoolean(Reflect.get(raw, 'visible')) === false) {
    return { outcome: 'blocked', reason: 'hidden' }
  }
  if (coerceBoolean(Reflect.get(raw, 'inert')) === true) {
    return { outcome: 'blocked', reason: 'inert' }
  }
  const disabled = coerceBoolean(Reflect.get(raw, 'disabled'))
  if (disabled === true && REFUSED_WHEN_DISABLED.has(kind)) {
    return { outcome: 'blocked', reason: 'disabled' }
  }
  const box = coerceBounds(Reflect.get(raw, 'box'))
  return box === undefined ? { outcome: 'clear' } : { outcome: 'clear', box }
}

export function blockedRefusal(reason: BlockedTargetReason, ref: string): ActionResult {
  return {
    success: false,
    error: `target-${reason}: ref ${ref} — ${WHAT_BLOCKS[reason]}; nothing was sent`,
    metadata: { blockedTarget: { reason, ref, inputSent: false } },
  }
}
