// Equal role and equal tidied exact name; the row is the one the stated row words name when they
// name exactly one row of the planned screen, else the equal tidied whole-row text. It never picks.

import type { Action, ElementInfo, Ref } from '@vostride/agent-qa-schema'
import { rowContains, rowTextOf, statedRowWordsFor } from './row-text.js'
import type { StatedTargets } from './stated-target.js'
import { tidyName } from './strict-match.js'

export const BINDING_LANES = ['ref', 'fromRef', 'toRef'] as const

export type BindingLane = (typeof BINDING_LANES)[number]

export type BindingProposal =
  // `rowsCompared` is false when a planned element is in no known row, so its match rests on
  // role and exact name alone.
  | { kind: 'proposed'; refs: Partial<Record<BindingLane, Ref>>; rowsCompared: boolean }
  | { kind: 'none'; why: 'absent' | 'not-unique' }
  | { kind: 'unknown' }

function tidyRow(text: string | undefined): string | undefined {
  return text?.replace(/\s+/g, ' ').trim()
}

// Two unknown rows are the same row.
export function sameRow(a: string | undefined, b: string | undefined): boolean {
  return tidyRow(a) === tidyRow(b)
}

export function proposeBinding(
  action: Action,
  planned: readonly ElementInfo[] | undefined,
  fresh: readonly ElementInfo[],
  statedTargets?: StatedTargets,
): BindingProposal {
  const lanes: { lane: BindingLane; prior: ElementInfo }[] = []
  for (const lane of BINDING_LANES) {
    const ref: unknown = Reflect.get(action, lane)
    if (typeof ref !== 'string') continue
    const prior = planned?.find((element) => element.ref === ref)
    if (prior === undefined) return { kind: 'unknown' }
    lanes.push({ lane, prior })
  }
  if (lanes.length === 0 || planned === undefined) return { kind: 'unknown' }

  const refs: Partial<Record<BindingLane, Ref>> = {}
  const resolved: { prior: ElementInfo; fresh: Ref }[] = []
  let rowsCompared = true
  for (const { lane, prior } of lanes) {
    const priorRow = rowTextOf(prior, planned)
    if (priorRow === undefined) rowsCompared = false
    const words = statedRowWordsFor(prior, planned, statedTargets?.[lane]?.row)
    const survivors = fresh.filter((element) => {
      if (element.role !== prior.role || tidyName(element.name) !== tidyName(prior.name)) {
        return false
      }
      const row = rowTextOf(element, fresh)
      if (words === undefined) return sameRow(row, priorRow)
      return row !== undefined && rowContains(row, words)
    })
    if (survivors.length > 1) return { kind: 'none', why: 'not-unique' }
    const match = survivors[0]?.ref
    if (match === undefined) return { kind: 'none', why: 'absent' }
    if (resolved.some((earlier) => earlier.fresh === match && earlier.prior !== prior)) {
      return { kind: 'none', why: 'not-unique' }
    }
    resolved.push({ prior, fresh: match })
    refs[lane] = match
  }
  return { kind: 'proposed', refs, rowsCompared }
}
