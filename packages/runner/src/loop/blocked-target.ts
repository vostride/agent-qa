import { APP_TEXT_CAP, BLOCKER_ROLE_CAP, quotedName } from '@vostride/agent-qa-ctrl'
import { wrapAppObservedData } from '@vostride/agent-qa-safety'
import type { BlockedTargetMeta, BlockedTargetReason } from '@vostride/agent-qa-schema'
import { displayedName } from './displayed-name.js'

export interface BlockedTargetBlockInput {
  subActionNumber: number
  // Already redacted by the core.
  ref: string
  reason: BlockedTargetReason
  blocker?: BlockedTargetMeta['blocker']
  // Whether the check scrolled to reach the target.
  scrolled?: boolean
  mask: (value: string) => string
}

function whyBlocked(reason: BlockedTargetReason, ownLabel: boolean): string {
  switch (reason) {
    case 'hidden':
      return 'That element is hidden.'
    case 'disabled':
      return 'That element is disabled.'
    case 'read-only':
      return 'That field is read-only.'
    case 'inert':
      return 'That element is in a part of the page that takes no input (inert).'
    case 'outside-modal':
      return 'That element is outside the modal dialog that is open.'
    case 'covered':
      return ownLabel
        ? "The element's own label covers the point the action would press."
        : 'Another element covers the point the action would press.'
  }
}

function blockerHeading(reason: BlockedTargetReason): string | undefined {
  if (reason === 'covered') return 'What covers it:'
  if (reason === 'outside-modal') return 'The open dialog:'
  return undefined
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function blockerLine(
  blocker: NonNullable<BlockedTargetMeta['blocker']>,
  mask: (value: string) => string,
): string | undefined {
  const role = blocker.role !== undefined
    ? mask(oneLine(mask(blocker.role))).slice(0, BLOCKER_ROLE_CAP)
    : ''
  const name = blocker.name !== undefined
    ? quotedName(mask(oneLine(displayedName(blocker.name, mask))).slice(0, APP_TEXT_CAP))
    : ''
  const line = [role, name].filter((part) => part.length > 0).join(' ')
  return line.length > 0 ? line : undefined
}

// Never under the failure heading: it states the reason and that nothing was sent, and no more.
export function renderBlockedTargetBlock(input: BlockedTargetBlockInput): string {
  const { subActionNumber, ref, reason, blocker, scrolled, mask } = input
  const why = whyBlocked(reason, blocker?.ownLabel === true)
  const lines = [
    'THE TARGET COULD NOT TAKE THE ACTION. Nothing was sent.',
    `Sub-action ${subActionNumber} named ref ${ref}. ${why}`,
  ]
  const heading = blockerHeading(reason)
  const line = blocker !== undefined ? blockerLine(blocker, mask) : undefined
  if (heading !== undefined && line !== undefined) {
    lines.push(heading)
    lines.push(wrapAppObservedData(mask(line)))
  }
  if (scrolled === true) lines.push('The page was scrolled to bring the element into view.')
  return lines.join('\n')
}

export interface OutcomeUnknownBlockInput {
  subActionNumber: number
}

// Never under the failure heading: the input may have landed, so it gives the reason and no advice.
export function renderOutcomeUnknownBlock(input: OutcomeUnknownBlockInput): string {
  return [
    'THE OUTCOME OF THE LAST ACTION IS NOT KNOWN.',
    `Sub-action ${input.subActionNumber} ran out of time after input may have reached the page. `
      + 'Whether it took effect is not known.',
  ].join('\n')
}
