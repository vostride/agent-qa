import {
  BINDING_LANES,
  webJson,
  type BindingLane,
  type BindingProposal,
  type CtrlStaleRefCause,
} from '@vostride/agent-qa-ctrl'
import { wrapAppObservedData } from '@vostride/agent-qa-safety'
import { canonicalJson, type Action, type Ref } from '@vostride/agent-qa-schema'
import { printedName } from './displayed-name.js'

const ROW_LIMIT = 200

type ProposedRefs = Partial<Record<BindingLane, Ref>>

const PLANNER_WORDS = ['elementDescription', 'target', 'fromTarget', 'toTarget'] as const

// The action's ref lanes are exactly the proposed lanes, each on its proposed ref.
export function usesProposedRefs(action: Action, refs: ProposedRefs): boolean {
  const carried = BINDING_LANES.filter((lane) => typeof Reflect.get(action, lane) === 'string')
  const proposed = BINDING_LANES.filter((lane) => refs[lane] !== undefined)
  return proposed.length > 0
    && carried.length === proposed.length
    && carried.every((lane) => Reflect.get(action, lane) === refs[lane])
}

function withoutRefsAndWords(action: Action): string {
  const rest: Record<string, unknown> = { ...action }
  for (const key of [...BINDING_LANES, ...PLANNER_WORDS]) delete rest[key]
  return canonicalJson(rest)
}

// Same verb and arguments on the proposed refs; compare the un-redacted actions.
export function isSameActionOnProposal(
  refused: Action,
  reissued: Action,
  refs: ProposedRefs,
): boolean {
  return usesProposedRefs(reissued, refs)
    && refused.type === reissued.type
    && withoutRefsAndWords(refused) === withoutRefsAndWords(reissued)
}

export interface StaleBindingLane {
  lane: BindingLane
  ref: string
  // The element under `ref` on the planned screen; absent when it was not there.
  element?: { role: string; name: string; row?: string }
}

export interface StaleBindingBlockInput {
  subActionNumber: number
  // Already redacted by the caller.
  action: Action
  lanes: readonly StaleBindingLane[]
  proposal: BindingProposal
  // Absent when the refusal names none: a ref miss, or a ref that was never issued.
  cause?: CtrlStaleRefCause
  mask: (value: string) => string
}

function whyRefused(cause: CtrlStaleRefCause | undefined, several: boolean): string {
  switch (cause) {
    case 'stale-observation':
      return 'The page loaded a new document after the screen was observed.'
    case 'frame-detached':
      return several
        ? 'The frame that held at least one of those elements is gone.'
        : 'The frame that held that element is gone.'
    case 'binding-lost':
      return several
        ? 'At least one of those elements is no longer on the page.'
        : 'That element is no longer on the page.'
    case 'binding-changed':
      return several
        ? 'At least one of those elements now has a different role, name or row.'
        : 'That element now has a different role, name or row.'
    case undefined:
      return several
        ? 'At least one of those elements was replaced or changed after the screen was observed.'
        : 'That element was replaced or changed after the screen was observed.'
  }
}

function noProposal(proposal: Exclude<BindingProposal, { kind: 'proposed' }>): string {
  if (proposal.kind === 'unknown') {
    return 'The element the action named could not be compared with the current screen.'
  }
  return proposal.why === 'absent'
    ? 'On the current screen no element has the same role, exact name and row.'
    : 'On the current screen more than one element has the same role, exact name and row, '
      + 'so none is proposed.'
}

function named(entries: readonly { lane: string; ref: string }[]): string {
  return entries.map(({ lane, ref }) => `${lane} ${ref}`).join(' and ')
}

function observedLine(
  lane: StaleBindingLane,
  mask: (value: string) => string,
): string | undefined {
  if (lane.element === undefined) return undefined
  const { role, name, row } = lane.element
  const inRow = row !== undefined ? `, in row ${webJson(mask(row).slice(0, ROW_LIMIT))}` : ''
  return `${lane.lane} ${lane.ref}: ${mask(role)} ${printedName(name, mask)}${inRow}`
}

// Never under the failure heading: the same action on a proposed ref is a valid choice.
export function renderStaleBindingBlock(input: StaleBindingBlockInput): string {
  const { subActionNumber, action, lanes, proposal, cause, mask } = input
  const several = lanes.length > 1
  const lines = [
    'THE TARGET CHANGED BEFORE THE ACTION WAS SENT. Nothing was sent.',
    `Sub-action ${subActionNumber} named ${named(lanes)}. ${whyRefused(cause, several)}`,
  ]
  const observed = lanes
    .map((lane) => observedLine(lane, mask))
    .filter((line): line is string => line !== undefined)
  if (observed.length > 0) {
    lines.push(several ? 'The elements as they were observed:' : 'The element as it was observed:')
    lines.push(wrapAppObservedData(mask(observed.join('\n'))))
  }
  lines.push(`Planned action: ${JSON.stringify(action)}`)

  const choices: string[] = []
  if (proposal.kind === 'proposed') {
    const proposed = Object.entries(proposal.refs).map(([lane, ref]) => ({ lane, ref }))
    if (proposed.length > 1) {
      const pairs = proposed.map(({ lane, ref }) => `${lane} → ${ref}`).join(', ')
      lines.push(
        proposal.rowsCompared
          ? 'On the current screen, by the same role, exact name and row, exactly one element '
            + `matches each: ${pairs}.`
          : 'On the current screen, by the same role and exact name, exactly one element '
            + `matches each: ${pairs}. At least one of them is in no row, so nothing else was `
            + 'compared for it: it may be a different element.',
      )
      choices.push(
        '- send the same action on those refs, if they are still the elements you mean '
          + '(nothing was sent, so this repeats no attempt);',
      )
    } else {
      const ref = named(proposed)
      lines.push(
        proposal.rowsCompared
          ? 'On the current screen exactly one element has the same role, exact name and row: '
            + `${ref}.`
          : `On the current screen exactly one element has the same role and exact name: ${ref}. `
            + 'Neither element is in a row, so nothing else was compared: it may be a different '
            + 'element.',
      )
      choices.push(
        `- send the same action on ${ref}, if it is still the element you mean `
          + '(nothing was sent, so this repeats no attempt);',
      )
    }
  } else {
    lines.push(noProposal(proposal))
  }
  lines.push('The current screen is below and may differ from the one the action was planned on.')
  lines.push('You may:')
  lines.push(...choices)
  lines.push('- choose another action for the current screen;')
  lines.push('- end the step as infeasible.')
  return lines.join('\n')
}
