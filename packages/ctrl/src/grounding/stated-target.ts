// A refusal needs a clear contradiction and never picks a substitute; names are opaque data.

import { normalizeAccessibleName, type ElementInfo } from '@vostride/agent-qa-schema'
import { oneLineName, webJson } from '../screen-builder.js'
import { containsRedactedSecretMarker } from '../secrets.js'
import type { NameAsShown } from './matcher.js'
import { listWordTokens, rowContains, rowTextOf, wordTokens } from './row-text.js'
import { decodedStatedName } from './stated-name.js'
import { tidyName } from './strict-match.js'

/** The element the planner meant beside its ref; `row` names a repeated label's row. */
export interface StatedTarget {
  role?: string
  name: string
  row?: string
}

/** The element lanes an action can carry a stated target on. */
export type StatedTargetLane = 'ref' | 'fromRef' | 'toRef'

/** The stated target per element lane, kept by the gate for the pre-dispatch check. */
export type StatedTargets = Partial<Record<StatedTargetLane, StatedTarget>>

export type RoleKind = 'press' | 'entry' | 'toggle' | 'choice' | 'range'

export const ROLE_KIND: Readonly<Record<string, RoleKind>> = {
  button: 'press',
  link: 'press',
  menuitem: 'press',
  tab: 'press',
  textbox: 'entry',
  searchbox: 'entry',
  spinbutton: 'entry',
  checkbox: 'toggle',
  switch: 'toggle',
  radio: 'toggle',
  menuitemcheckbox: 'toggle',
  menuitemradio: 'toggle',
  combobox: 'choice',
  listbox: 'choice',
  option: 'choice',
  slider: 'range',
}

export type TargetMismatchReason = 'role-kind' | 'name-no-shared-word' | 'name-number' | 'row'

export type StatedTargetJudgement =
  | { verdict: 'agrees'; rowStated: boolean; rowKnown: boolean; observedRow?: string }
  | {
      verdict: 'contradicts'
      reasons: TargetMismatchReason[]
      rowStated: boolean
      observedRow?: string
    }

const NUMBER_TOKEN = /^\p{N}+$/u

type Reading = (text: string | undefined) => string[]

const READINGS: readonly Reading[] = [wordTokens, listWordTokens]

function numbersDiffer(stated: string, observed: string): boolean {
  return READINGS.every((read) => {
    const statedNumbers = read(stated).filter((word) => NUMBER_TOKEN.test(word))
    const observedNumbers = read(observed).filter((word) => NUMBER_TOKEN.test(word))
    if (statedNumbers.length === 0 || observedNumbers.length === 0) return false
    return statedNumbers.some((number) => !observedNumbers.includes(number))
  })
}

function observedWords(element: ElementInfo, read: Reading, readValue: boolean): Set<string> {
  const { testId: _testId, ...labels } = element.labels
  const sources = [element.name, readValue ? element.value : undefined, ...Object.values(labels)]
  const words = new Set<string>()
  for (const source of sources) {
    if (typeof source !== 'string') continue
    for (const word of read(source)) words.add(word)
  }
  return words
}

function sharesWord(statedName: string, element: ElementInfo, readValue: boolean): boolean {
  return READINGS.some((read) => {
    const observed = observedWords(element, read, readValue)
    return read(statedName).some((word) => observed.has(word))
  })
}

function matchesWholeName(
  stated: string,
  decoded: string | undefined,
  observed: string,
  nameAsShown?: NameAsShown,
): boolean {
  if (!nameAsShown) return false
  const shown = tidyName(nameAsShown(oneLineName(observed))).toLowerCase()
  // A key must exist, but comparing keys alone would discard a trailing number.
  if (!normalizeAccessibleName(shown)) return false
  return tidyName(stated).toLowerCase() === shown
    || (decoded !== undefined && tidyName(decoded).toLowerCase() === shown)
}

// `elements` is the observation the element belongs to; its row is read from there. A masked
// value's words are not known, so it proves no name mismatch.
export function judgeStatedTarget(
  stated: StatedTarget,
  element: ElementInfo,
  elements: readonly ElementInfo[],
  options: { readValue?: boolean; nameAsShown?: NameAsShown } = {},
): StatedTargetJudgement {
  const reasons: TargetMismatchReason[] = []
  const readValue = options.readValue ?? true
  const valueMasked = readValue && containsRedactedSecretMarker(element.value)

  const statedKind = stated.role !== undefined ? ROLE_KIND[stated.role] : undefined
  const observedKind = ROLE_KIND[element.role]
  if (statedKind !== undefined && observedKind !== undefined && statedKind !== observedKind) {
    reasons.push('role-kind')
  }

  const hasObservedWords = observedWords(element, wordTokens, readValue).size > 0
  function nameReasons(name: string): TargetMismatchReason[] {
    if (!hasObservedWords || wordTokens(name).length === 0) return []
    const mismatches: TargetMismatchReason[] = []
    if (!valueMasked && !sharesWord(name, element, readValue)) {
      mismatches.push('name-no-shared-word')
    }
    if (numbersDiffer(name, element.name)) mismatches.push('name-number')
    return mismatches
  }

  const asStated = nameReasons(stated.name)
  if (asStated.length > 0) {
    const spelling = decodedStatedName(stated.name, normalizeAccessibleName)
    const decoded = spelling !== undefined && wordTokens(spelling).length > 0 ? spelling : undefined
    if (
      (decoded === undefined || nameReasons(decoded).length > 0)
      && !matchesWholeName(stated.name, decoded, element.name, options.nameAsShown)
    ) {
      reasons.push(...asStated)
    }
  }

  const statedRow =
    typeof stated.row === 'string' && stated.row.trim().length > 0 ? stated.row : undefined
  const rowStated = statedRow !== undefined
  const observedRow = rowTextOf(element, elements)
  const rowKnown = observedRow !== undefined
  if (statedRow !== undefined && observedRow !== undefined && !rowContains(observedRow, statedRow)) {
    reasons.push('row')
  }

  const row = observedRow !== undefined ? { observedRow } : {}
  return reasons.length > 0
    ? { verdict: 'contradicts', reasons, rowStated, ...row }
    : { verdict: 'agrees', rowStated, rowKnown, ...row }
}

/** One identity as the refusal message renders it. */
export interface TargetIdentity {
  role?: string
  name: string
  row?: string
}

export interface TargetMismatchInput {
  lane: StatedTargetLane
  ref: string
  stated: TargetIdentity
  observed: TargetIdentity
  reasons: readonly TargetMismatchReason[]
}

const MESSAGE_TEXT_CAP = 80

type AfterCollapse = (text: string) => string

function quoted(text: string, afterCollapse?: AfterCollapse): string {
  const collapsed = text.replace(/\s*[\r\n]+\s*/g, ' ')
  const oneLine = afterCollapse ? afterCollapse(collapsed) : collapsed
  const capped =
    oneLine.length > MESSAGE_TEXT_CAP ? `${oneLine.slice(0, MESSAGE_TEXT_CAP)}…` : oneLine
  return webJson(capped)
}

function renderIdentity(identity: TargetIdentity, afterCollapse?: AfterCollapse): string {
  const role = identity.role !== undefined && identity.role.length > 0 ? identity.role : 'element'
  const row = identity.row ? ` in row ${quoted(identity.row, afterCollapse)}` : ''
  return `${role} ${quoted(identity.name, afterCollapse)}${row}`
}

/**
 * The self-correcting refusal line the planner reads (§7.1 form). Names are quoted, collapsed to
 * one line and capped, so app text cannot break the message's shape.
 */
export function renderTargetMismatch(
  input: TargetMismatchInput,
  afterCollapse?: AfterCollapse,
): string {
  const observed = renderIdentity(input.observed, afterCollapse)
  const stated = renderIdentity(input.stated, afterCollapse)
  return (
    `target-mismatch: ${input.lane} ${input.ref} is ${observed}, `
    + `but the stated target is ${stated} (${input.reasons.join(', ')}). `
    + 'No input was sent. Re-observe the screen and use the ref of the element you mean, '
    + 'or state the element this ref really is.'
  )
}
