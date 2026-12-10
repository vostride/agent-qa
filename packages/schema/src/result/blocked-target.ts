export type BlockedTargetReason =
  | 'hidden'
  | 'disabled'
  | 'read-only'
  | 'inert'
  | 'outside-modal'
  | 'covered'

// The element under `ref` could not take the action, so nothing was sent. `blocker` is what covers
// it, or the open dialog it is outside.
export interface BlockedTargetMeta {
  reason: BlockedTargetReason
  ref: string
  inputSent: false
  blocker?: { role?: string; name?: string; ownLabel?: true }
}

export const BLOCKED_TARGET_KEYS = ['reason', 'ref', 'inputSent', 'blocker'] as const

const REASONS: ReadonlySet<unknown> = new Set([
  'hidden',
  'disabled',
  'read-only',
  'inert',
  'outside-modal',
  'covered',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readBlocker(raw: unknown): BlockedTargetMeta['blocker'] | undefined {
  if (!isRecord(raw)) return undefined
  const { role, name, ownLabel } = raw
  if (role === undefined && name === undefined && ownLabel === undefined) return undefined
  if (role !== undefined && typeof role !== 'string') return undefined
  if (name !== undefined && typeof name !== 'string') return undefined
  if (ownLabel !== undefined && ownLabel !== true) return undefined
  return {
    ...(role !== undefined ? { role } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(ownLabel !== undefined ? { ownLabel } : {}),
  }
}

// Whether the check scrolled the page to reach the target, on a success or a refusal alike.
export function readTargetScrolled(result?: { metadata?: Record<string, unknown> }): boolean {
  return result?.metadata?.['targetScrolled'] === true
}

// Narrows field by field; a hand-edited or partial block reads as undefined.
export function readBlockedTargetMeta(
  result?: { metadata?: Record<string, unknown> },
): BlockedTargetMeta | undefined {
  const raw = result?.metadata?.['blockedTarget']
  if (!isRecord(raw)) return undefined
  const { reason, ref, inputSent, blocker } = raw
  if (!REASONS.has(reason) || typeof ref !== 'string' || inputSent !== false) return undefined
  const narrowed = blocker === undefined ? undefined : readBlocker(blocker)
  if (blocker !== undefined && narrowed === undefined) return undefined
  return {
    reason: reason as BlockedTargetReason,
    ref,
    inputSent,
    ...(narrowed !== undefined ? { blocker: narrowed } : {}),
  }
}
