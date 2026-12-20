// Names are opaque match keys; two or more survivors stay ambiguous, never a pick.
// Only when every rung misses a raw name as stated do we try its decoded spelling.
// If both miss, we try them in the same order against names as the caller showed them.
// An empty key can match only an exact name as stated, never a substring or a decoded spelling.

import { normalizeAccessibleName } from '@vostride/agent-qa-schema'
import type { ElementInfo, Ref } from '@vostride/agent-qa-schema'
import { oneLineName } from '../screen-builder.js'
import { decodedStatedName } from './stated-name.js'
import { structureOf, type ElementStructure } from './structure.js'

export type NameAsShown = (name: string) => string

// A pre-normalized `nameNormalized` passes untouched, so a legitimate trailing digit survives.
export interface DescriptorInput {
  role?: string
  name?: string
  nameNormalized?: string
  // Reserved: any present value rejects the descriptor as `near-unsupported`.
  near?: unknown
}

// The only place element hierarchy enters matching.
export interface PriorContext {
  target: ElementInfo
  elements: readonly ElementInfo[]
}

/**
 * The single matcher input object: the descriptor, the fresh observation elements, and
 * an optional prior context for hierarchy disambiguation.
 */
export interface DescriptorMatchInput {
  descriptor: DescriptorInput
  elements: readonly ElementInfo[]
  prior?: PriorContext
  nameAsShown?: NameAsShown
}

/**
 * The matcher's discriminated result. `ambiguous` carries the refs of the survivors that have one
 * (never a pick) and `count`, the number of elements that matched, refs or not; `rejected`
 * carries the structured pre-rung rejection reason.
 */
export type MatchResult =
  | { kind: 'resolved'; ref: Ref }
  | { kind: 'no-match' }
  | { kind: 'ambiguous'; candidates: Ref[]; count: number }
  | { kind: 'rejected'; reason: 'name-missing' | 'near-unsupported' }

/** A structural ancestor-chain link: role + nameNormalized, ref-free. */
type ChainLink = string

function ancestorChain(start: ElementInfo, structure: ElementStructure): ChainLink[] {
  return structure
    .ancestorsOf(start)
    .map((ancestor) => `${ancestor.role}\0${ancestor.nameNormalized}`)
}

function chainsEqual(a: ChainLink[], b: ChainLink[]): boolean {
  if (a.length !== b.length) return false
  return a.every((link, index) => link === b[index])
}

/**
 * Resolve a descriptor against a fresh observation via the ratified precedence ladder.
 * See the module header for the full contract.
 */
export function matchDescriptor(input: DescriptorMatchInput): MatchResult {
  const { descriptor, elements, prior } = input

  // Pre-rung rejections — before any rung runs.
  const nameNormalized = resolveNameKey(descriptor)
  if (nameNormalized === undefined) return { kind: 'rejected', reason: 'name-missing' }
  if (descriptor.near !== undefined) return { kind: 'rejected', reason: 'near-unsupported' }

  const survivors = rungForStatedName(descriptor, nameNormalized, elements, input.nameAsShown)
  if (survivors.length === 0) return { kind: 'no-match' }

  // No position selects; a sole survivor with no ref is no match.
  if (survivors.length === 1) return resolvedOrNoMatch(survivors[0])

  // Two or more survivors: try hierarchy disambiguation, else stay ambiguous.
  if (prior !== undefined) {
    const priorChain = ancestorChain(prior.target, structureOf(prior.elements))
    const structure = structureOf(elements)
    const disambiguated = survivors.filter((candidate) =>
      chainsEqual(ancestorChain(candidate, structure), priorChain),
    )
    if (disambiguated.length === 1) return resolvedOrNoMatch(disambiguated[0])
  }

  // A survivor with no ref still counts toward the ambiguity; only present refs are candidates.
  const candidates: Ref[] = []
  for (const element of survivors) {
    if (element.ref !== undefined) candidates.push(element.ref)
  }
  return { kind: 'ambiguous', candidates, count: survivors.length }
}

function resolvedOrNoMatch(element: ElementInfo): MatchResult {
  return element.ref === undefined ? { kind: 'no-match' } : { kind: 'resolved', ref: element.ref }
}

// A pre-normalized `nameNormalized` passes untouched; a raw `name` is normalized once.
export function resolveNameKey(descriptor: DescriptorInput): string | undefined {
  if (descriptor.nameNormalized !== undefined) return descriptor.nameNormalized
  if (descriptor.name !== undefined) return normalizeAccessibleName(descriptor.name)
  return undefined
}

export function rungForStatedName(
  descriptor: DescriptorInput,
  nameNormalized: string,
  elements: readonly ElementInfo[],
  nameAsShown?: NameAsShown,
): ElementInfo[] {
  const { role, name } = descriptor
  const stated = firstNonEmptyRung(role, nameNormalized, elements)
  if (stated.length > 0 || name === undefined || descriptor.nameNormalized !== undefined) {
    return stated
  }
  const decoded = decodedStatedName(name, normalizeAccessibleName)
  const decodedKey = decoded === undefined ? undefined : normalizeAccessibleName(decoded)
  const decodedMatches = decodedKey ? firstNonEmptyRung(role, decodedKey, elements) : stated
  if (decodedMatches.length > 0 || nameAsShown === undefined) return decodedMatches

  const shownKeys = elements.map((element) =>
    normalizeAccessibleName(nameAsShown(oneLineName(element.name))),
  )
  const shown = firstNonEmptyRung(role, nameNormalized, elements, shownKeys)
  if (shown.length > 0 || !decodedKey) return shown
  return firstNonEmptyRung(role, decodedKey, elements, shownKeys)
}

function firstNonEmptyRung(
  role: string | undefined,
  nameNormalized: string,
  elements: readonly ElementInfo[],
  shownKeys?: readonly string[],
): ElementInfo[] {
  const keyOf = (element: ElementInfo, index: number) =>
    shownKeys?.[index] ?? element.nameNormalized

  // Rung 1: role + nameNormalized exact.
  const rung1 = elements.filter(
    (element, index) => element.role === role && keyOf(element, index) === nameNormalized,
  )
  if (rung1.length > 0) return rung1

  // Rung 2: nameNormalized exact (role ignored).
  const rung2 = elements.filter((element, index) => keyOf(element, index) === nameNormalized)
  if (rung2.length > 0) return rung2

  // Rung 3: normalized-substring.
  if (nameNormalized === '') return []
  return elements.filter((element, index) => keyOf(element, index).includes(nameNormalized))
}
