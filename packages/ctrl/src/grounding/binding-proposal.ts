// Equal role, equal tidied exact name and equal tidied whole-row text; it never picks.

import type { Action, ElementInfo, Ref } from '@vostride/agent-qa-schema'
import { rowTextOf } from './row-text.js'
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
  const resolved: { prior: Ref; fresh: Ref }[] = []
  let rowsCompared = true
  for (const { lane, prior } of lanes) {
    const priorRow = rowTextOf(prior, planned)
    if (priorRow === undefined) rowsCompared = false
    const survivors = fresh.filter(
      (element) =>
        element.role === prior.role
        && tidyName(element.name) === tidyName(prior.name)
        && sameRow(rowTextOf(element, fresh), priorRow),
    )
    if (survivors.length === 0) return { kind: 'none', why: 'absent' }
    if (survivors.length > 1) return { kind: 'none', why: 'not-unique' }
    const match = survivors[0].ref
    if (resolved.some((earlier) => earlier.fresh === match && earlier.prior !== prior.ref)) {
      return { kind: 'none', why: 'not-unique' }
    }
    resolved.push({ prior: prior.ref, fresh: match })
    refs[lane] = match
  }
  return { kind: 'proposed', refs, rowsCompared }
}
