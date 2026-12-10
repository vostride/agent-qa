// What cut the action short, and what is known of whether its input reached the page.
export interface CutShortMeta {
  by: 'abort' | 'timeout' | 'step-budget'
  input: 'none' | 'sent' | 'unknown'
}

export const CUT_SHORT_KEYS = ['by', 'input'] as const

const BY: ReadonlySet<unknown> = new Set(['abort', 'timeout', 'step-budget'])
const INPUT: ReadonlySet<unknown> = new Set(['none', 'sent', 'unknown'])

// Narrows field by field; a hand-edited or partial block reads as undefined.
export function readCutShortMeta(
  result?: { metadata?: Record<string, unknown> },
): CutShortMeta | undefined {
  const raw = result?.metadata?.['cutShort']
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const { by, input } = raw as Record<string, unknown>
  if (!BY.has(by) || !INPUT.has(input)) return undefined
  return { by: by as CutShortMeta['by'], input: input as CutShortMeta['input'] }
}
