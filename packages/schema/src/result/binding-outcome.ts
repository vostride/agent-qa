/** Why a bound element could not be acted on. */
export type BindingOutcome =
  | 'stale-observation'
  | 'frame-detached'
  | 'binding-lost'
  | 'binding-changed'
  | 'ref-unresolved'

// The element observed under `ref` differs from the one on the page, so nothing was sent.
export interface BindingOutcomeMeta {
  outcome: BindingOutcome
  ref: string
  inputSent: false
  // Why there is no proposal.
  heal?: 'absent' | 'not-unique'
  proposal?: Partial<Record<'ref' | 'fromRef' | 'toRef', string>>
  // The row as observed and as it is now, when the row is what differed.
  rowText?: { observed?: string; current?: string }
}

export const BINDING_OUTCOME_KEYS = [
  'outcome',
  'ref',
  'inputSent',
  'heal',
  'proposal',
  'rowText',
] as const

const OUTCOMES: ReadonlySet<unknown> = new Set([
  'stale-observation',
  'frame-detached',
  'binding-lost',
  'binding-changed',
  'ref-unresolved',
])
const HEALS: ReadonlySet<unknown> = new Set(['absent', 'not-unique'])
const PROPOSAL_LANES: ReadonlySet<string> = new Set(['ref', 'fromRef', 'toRef'])

function readProposal(raw: unknown): BindingOutcomeMeta['proposal'] | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const entries = Object.entries(raw)
  if (entries.length === 0) return undefined
  for (const [lane, ref] of entries) {
    if (!PROPOSAL_LANES.has(lane) || typeof ref !== 'string' || ref.length === 0) return undefined
  }
  return Object.fromEntries(entries) as NonNullable<BindingOutcomeMeta['proposal']>
}

const ROW_TEXT_KEYS: ReadonlySet<string> = new Set(['observed', 'current'])

function readRowText(raw: unknown): BindingOutcomeMeta['rowText'] | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const entries = Object.entries(raw)
  for (const [key, text] of entries) {
    if (!ROW_TEXT_KEYS.has(key) || typeof text !== 'string') return undefined
  }
  return Object.fromEntries(entries) as NonNullable<BindingOutcomeMeta['rowText']>
}

// Narrows field by field; a hand-edited or partial block reads as undefined.
export function readBindingOutcomeMeta(
  result?: { metadata?: Record<string, unknown> },
): BindingOutcomeMeta | undefined {
  const raw = result?.metadata?.['binding']
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const { outcome, ref, inputSent, heal, proposal, rowText } = raw as Record<string, unknown>
  if (!OUTCOMES.has(outcome) || typeof ref !== 'string' || inputSent !== false) return undefined
  if (heal !== undefined && !HEALS.has(heal)) return undefined
  const narrowed = proposal === undefined ? undefined : readProposal(proposal)
  if (proposal !== undefined && narrowed === undefined) return undefined
  if (narrowed !== undefined && heal !== undefined) return undefined
  const rows = rowText === undefined ? undefined : readRowText(rowText)
  if (rowText !== undefined && rows === undefined) return undefined
  return {
    outcome: outcome as BindingOutcome,
    ref,
    inputSent,
    ...(heal !== undefined ? { heal: heal as NonNullable<BindingOutcomeMeta['heal']> } : {}),
    ...(narrowed !== undefined ? { proposal: narrowed } : {}),
    ...(rows !== undefined ? { rowText: rows } : {}),
  }
}
