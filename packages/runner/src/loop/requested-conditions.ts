// The phrase check is English-only; an admission in another language is not caught.

import type {
  CitationSource,
  ConditionCitation,
  ConditionEnding,
  ConditionGuard,
  ConditionRecord,
  ConditionVerdict,
  ConditionVerdictsEvidence,
  ElementInfo,
  OpenDialogAccount,
  Platform,
} from '@vostride/agent-qa-schema'
import { quotedName } from '@vostride/agent-qa-ctrl'
import {
  applyDialogGuard,
  applyFileGuard,
  applyLimitGuard,
  applyNarrowedGuard,
  applyPersistenceGuard,
  applyVisualGuard,
  openDialogsOn,
  type CheckedCitation,
  type SavedFile,
} from './condition-guards.js'
import { recordedText } from './recorded-text.js'
import { SOURCE_PART_MARK, type SourcePart } from './source-parts.js'
import type { VerifierStepRecord } from './step-record.js'
import type { ConditionJudgment, VerificationResult } from './types.js'

type TextSource = Exclude<CitationSource, 'screenshot'>

export type CitationSources = Record<TextSource, readonly SourcePart[]> & {
  // Only a quote already found in the read source can belong to one of these reads.
  unshownReads?: readonly SourcePart[]
}

export interface JudgeConditionsInput {
  stepText: string
  output: VerificationResult
  sources: CitationSources
  mask: (value: string) => string
  imageAttached: boolean
  ending: ConditionEnding
  /** The planner's completion reasoning, read only by the runner (never sent to the verifier). */
  plannerReasoning?: string
  /** What the runner's own checks read. Absent: nothing to read. */
  guards?: ConditionGuardFacts
}

export interface ConditionGuardFacts {
  finalElements: readonly ElementInfo[]
  platform: Platform
  record?: Pick<VerifierStepRecord, 'actions' | 'reads'>
  imageAttached: boolean
  // This step's completed downloads, then carried ones, most recent first.
  files?: readonly SavedFile[]
}

export interface CitedCondition {
  verdict: ConditionVerdict
  citations: readonly CheckedCitation[]
}

export interface ConditionJudgeResult {
  evidence: ConditionVerdictsEvidence
  pass: boolean
  reason: string
  cited: readonly CitedCondition[]
}

const QUOTE_MAX = 300
const REASON_MAX = 200
const RECORDED_CITATIONS_MAX = 10
const MIN_QUOTE_CHARACTERS = 3
const TEXT_SOURCES: readonly TextSource[] = [
  'start-screen',
  'final-screen',
  'action',
  'read',
  'carried',
]

const GUARD_REASONS: Partial<Record<ConditionGuard, string>> = {
  'not-covered': 'the verifier judged no condition of the step',
  'citation-missing': 'no cited evidence was found in what the verifier was given',
  'quote-not-in-step': "the quote is not the step's own words",
}
const UNCOVERED_REASON = 'No condition covers these words of the step'

/** Step words that never need a condition of their own. */
export const STOP_WORDS: ReadonlySet<string> = new Set(
  (
    'a an the and or then to of on in at by for from with into onto as is are be been it its ' +
    'this that there which please verify check confirm ensure make sure see'
  ).split(' '),
)

/** Verbs whose quote makes "nothing happened" and its kin an admission. */
export const EFFECT_VERBS: readonly string[] = (
  'submit save send pay delete export download create add place apply confirm upload copy ' +
  'remove update buy publish post archive order book change set rename enable disable toggle turn'
).split(' ')

const IRREGULAR_STEMS: Readonly<Record<string, string>> = {
  sent: 'send',
  paid: 'pay',
  bought: 'buy',
  made: 'make',
  done: 'do',
  put: 'put',
  set: 'set',
  kept: 'keep',
}

const PLACEHOLDER_TOKEN = String.raw`\[secret:\w+\]|\{\{secret:\w+\}\}`
const TOKEN_PATTERN = new RegExp(`${PLACEHOLDER_TOKEN}|[\\p{L}\\p{N}]+`, 'gu')
const NEGATED_PARTICIPLE =
  /\b(?:has|have|had|is|are|was|were)\s*(?:not|n['’]t)\s+(?:yet\s+)?(?:been\s+)?([a-z]+)\b|\bnot\s+yet\s+(?:been\s+)?([a-z]+)\b|\b(?:did|does)\s*(?:not|n['’]t)\s+([a-z]+)\b|\bnever\s+([a-z]+)\b|\bfailed\s+to\s+([a-z]+)\b/gi
const NOTHING_HAPPENED = /\bnothing\s+(?:happened|changed)\b|\bno\s+effect\b|\bdid\s+nothing\b/i

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function bound(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

function citable(quote: string): boolean {
  return quote.replace(/\s/g, '').length >= MIN_QUOTE_CHARACTERS
}

interface TextForms {
  folded: string
  foldedMasked: string
  maskedFolded: string
}

type Haystack = readonly { forms: TextForms; read?: number }[]
type Haystacks = Record<keyof CitationSources, Haystack>

function formsOf(text: string, mask: (value: string) => string): TextForms {
  const folded = collapse(text)
  return { folded, foldedMasked: collapse(mask(folded)), maskedFolded: collapse(mask(text)) }
}

function partHolds(part: TextForms, quote: TextForms): boolean {
  return (
    part.folded.includes(quote.folded) ||
    part.foldedMasked.includes(quote.foldedMasked) ||
    (citable(quote.maskedFolded) && part.maskedFolded.includes(quote.maskedFolded))
  )
}

function checkCitation(
  citation: { source: CitationSource; quote: string },
  haystacks: Haystacks,
  mask: (value: string) => string,
  imageAttached: boolean,
): { recorded: ConditionCitation; reads: readonly number[] } {
  const text = citation.quote ?? ''
  const quote = formsOf(text, mask)
  const recorded: ConditionCitation = {
    source: citation.source,
    quote: bound(recordedText(text, mask), QUOTE_MAX),
    found: false,
  }
  if (
    quote.folded.includes(SOURCE_PART_MARK) ||
    !citable(quote.folded) ||
    !citable(quote.foldedMasked)
  ) {
    return { recorded, reads: [] }
  }
  if (citation.source === 'screenshot' && imageAttached) {
    return { recorded: { ...recorded, found: 'unchecked' }, reads: [] }
  }
  const order =
    citation.source === 'screenshot'
      ? TEXT_SOURCES
      : [citation.source, ...TEXT_SOURCES.filter((source) => source !== citation.source)]
  const holds = (part: Haystack[number]) => partHolds(part.forms, quote)
  for (const source of order) {
    if (source !== 'read') {
      if (haystacks[source].some(holds)) {
        return { recorded: { ...recorded, source, found: true }, reads: [] }
      }
      continue
    }
    const matches = haystacks.read.filter(holds)
    if (matches.length === 0) continue
    for (const part of haystacks.unshownReads) {
      if (holds(part)) matches.push(part)
    }
    const reads = new Set<number>()
    for (const { read } of matches) {
      if (read !== undefined) reads.add(read)
    }
    return {
      recorded: { ...recorded, source, found: true },
      reads: [...reads].sort((a, b) => a - b),
    }
  }
  return { recorded, reads: [] }
}

function guarded(
  quote: string,
  guard: ConditionGuard,
  reason: string,
  citations: ConditionCitation[] = [],
): ConditionRecord {
  return { quote, verdict: 'unverified', guard, reason: bound(reason, REASON_MAX), citations }
}

/** A word as it appeared and as it is compared. */
export interface StepToken {
  text: string
  key: string
}

/**
 * Runs of Unicode letters or digits after NFKC, compared lowercased; a secret placeholder
 * (`[secret:name]`, `{{secret:name}}`) is one token.
 */
export function tokenize(value: string): StepToken[] {
  const tokens: StepToken[] = []
  for (const match of value.normalize('NFKC').matchAll(TOKEN_PATTERN)) {
    tokens.push({ text: match[0], key: match[0].toLowerCase() })
  }
  return tokens
}

export interface ConditionCoverage {
  /** Per quote: whether its words occur, in order and adjacent, in the step. */
  inStep: boolean[]
  /** The step words outside STOP_WORDS that no in-step quote covers, in step order. */
  uncovered: StepToken[]
}

/** Every occurrence of every in-step quote covers its span of step words. */
export function coverConditions(
  stepTokens: readonly StepToken[],
  quotes: readonly (readonly StepToken[])[],
): ConditionCoverage {
  const covered = new Array<boolean>(stepTokens.length).fill(false)
  const inStep = quotes.map((quote) => {
    if (quote.length === 0) return stepTokens.length === 0
    let found = false
    for (let start = 0; start + quote.length <= stepTokens.length; start++) {
      if (quote.every((token, i) => stepTokens[start + i]?.key === token.key)) {
        found = true
        for (let i = 0; i < quote.length; i++) covered[start + i] = true
      }
    }
    return found
  })
  const uncovered = stepTokens.filter((token, i) => !covered[i] && !STOP_WORDS.has(token.key))
  return { inStep, uncovered }
}

/** A crude English stem: submitted, submit; saved, save; copied, copy; sent, send. */
export function stemWord(word: string): string {
  let stem = word.toLowerCase()
  stem = IRREGULAR_STEMS[stem] ?? stem
  if (stem.endsWith('ied') && stem.length > 4) {
    stem = `${stem.slice(0, -3)}y`
  } else {
    for (const suffix of ['ing', 'ed', 'es', 's']) {
      if (stem.endsWith(suffix) && stem.length - suffix.length >= 2) {
        stem = stem.slice(0, -suffix.length)
        break
      }
    }
  }
  if (/([b-df-hj-np-tv-z])\1$/.test(stem)) stem = stem.slice(0, -1)
  if (stem.endsWith('e') && stem.length > 2) stem = stem.slice(0, -1)
  return stem
}

function negatedStems(text: string): { phrase: string; stem: string }[] {
  const found: { phrase: string; stem: string }[] = []
  for (const match of text.matchAll(NEGATED_PARTICIPLE)) {
    const word = match.slice(1).find((group) => group !== undefined)
    if (word !== undefined) found.push({ phrase: match[0], stem: stemWord(word) })
  }
  return found
}

const EFFECT_STEMS = new Set(EFFECT_VERBS.map(stemWord))

/**
 * The phrase in `reasoning` that admits the quote's action did not happen, or undefined. English
 * only; see the module header for the patterns and their limits.
 */
export function admitsNotDone(reasoning: string, quote: string): string | undefined {
  const quoteStems = new Set(
    tokenize(quote)
      .map((token) => token.key)
      .filter((key) => !STOP_WORDS.has(key) || EFFECT_STEMS.has(stemWord(key)))
      .map(stemWord),
  )
  for (const negated of negatedStems(quote)) quoteStems.delete(negated.stem)
  for (const negated of negatedStems(reasoning)) {
    if (quoteStems.has(negated.stem)) return collapse(negated.phrase)
  }
  const nothing = NOTHING_HAPPENED.exec(reasoning)
  if (nothing !== null && [...quoteStems].some((stem) => EFFECT_STEMS.has(stem))) {
    return collapse(nothing[0])
  }
  return undefined
}

interface JudgeContext {
  input: JudgeConditionsInput
  haystacks: Haystacks
  plannerReasoning: string
  guards: ConditionGuardFacts
}

function judgeOne(
  judgment: ConditionJudgment,
  recordedQuote: string,
  inStep: boolean,
  context: JudgeContext,
): { record: ConditionRecord; cited: CheckedCitation[] } {
  const { input, haystacks } = context
  const quote = bound(recordedQuote, QUOTE_MAX)
  const reason = bound(recordedText(judgment.reasoning ?? '', input.mask), REASON_MAX)
  const citations: ConditionCitation[] = []
  const cited: CheckedCitation[] = []
  for (const citation of Array.isArray(judgment.citations) ? judgment.citations : []) {
    const { recorded, reads } = checkCitation(citation, haystacks, input.mask, input.imageAttached)
    if (citations.length < RECORDED_CITATIONS_MAX) citations.push(recorded)
    cited.push({ source: recorded.source, found: recorded.found, reads })
  }
  const needs =
    judgment.needs !== undefined && judgment.needs !== 'none' ? { needs: judgment.needs } : {}
  const changed = (verdict: ConditionVerdict, guard: ConditionGuard, why: string) => ({
    record: {
      quote,
      verdict,
      ...(judgment.verdict !== verdict ? { judged: judgment.verdict } : {}),
      guard,
      ...needs,
      reason: bound(why, REASON_MAX),
      citations,
    },
    cited,
  })
  if (!inStep) {
    return changed('unverified', 'quote-not-in-step', GUARD_REASONS['quote-not-in-step']!)
  }
  if (judgment.verdict !== 'met') {
    return { record: { quote, verdict: judgment.verdict, ...needs, reason, citations }, cited }
  }
  if (!cited.some((citation) => citation.found !== false)) {
    return changed('unverified', 'citation-missing', GUARD_REASONS['citation-missing']!)
  }
  // Masking again after the fold could hide the admission or the action it names.
  const maskedQuote = collapse(input.mask(judgment.quote ?? ''))
  const reasoning = collapse(input.mask(judgment.reasoning ?? ''))
  for (const source of [reasoning, context.plannerReasoning]) {
    const phrase = source === '' ? undefined : admitsNotDone(source, maskedQuote)
    if (phrase !== undefined) {
      const why = recordedText(`The reasoning says "${phrase}"`, input.mask)
      return changed('not-met', 'admits-not-done', why)
    }
  }
  const met: ConditionRecord = { quote, verdict: 'met', ...needs, reason, citations }
  const { finalElements, record, imageAttached, files } = context.guards
  let guardedRecord = applyLimitGuard(met, judgment, finalElements, input.mask)
  guardedRecord = applyNarrowedGuard(guardedRecord, cited, record, input.mask)
  guardedRecord = applyPersistenceGuard(guardedRecord, judgment, cited, record, input.mask)
  guardedRecord = applyVisualGuard(
    guardedRecord,
    judgment,
    cited,
    record,
    imageAttached,
    input.mask,
  )
  return { record: applyFileGuard(guardedRecord, judgment, files, input.mask), cited }
}

/**
 * Judge the verifier's output: a verifier error or an empty list is one unverified condition; a
 * quote that is not the step's own words is unverified; step words no quote covers become one
 * unverified condition; a met condition needs a citation the runner finds (or a screenshot
 * citation when an image was attached) and reasoning that does not admit the action did not
 * happen; the runner's own checks (condition-guards.ts) then only lower a met verdict. The step
 * passes only when there is a condition, every verdict is met and every open dialog is unrelated
 * or the state the step asked to open or see (requested).
 */
export function judgeConditions(input: JudgeConditionsInput): ConditionJudgeResult {
  const maskedStep = recordedText(input.stepText, input.mask)
  const stepQuote = bound(maskedStep, QUOTE_MAX)
  const output = input.output
  const conditions: ConditionRecord[] = []
  const cited: CitedCondition[] = []
  function addCondition(record: ConditionRecord, citations: readonly CheckedCitation[] = []) {
    conditions.push(record)
    cited.push({ verdict: record.verdict, citations })
  }
  if (output.verifierError !== undefined) {
    const reason = recordedText(
      `the verifier could not judge the step: ${output.verifierError}`,
      input.mask,
    )
    addCondition(guarded(stepQuote, 'verifier-error', reason))
  } else {
    const prepare = (parts: readonly SourcePart[]) =>
      parts.map(({ text, read }) => ({ forms: formsOf(text, input.mask), read }))
    const shown = Object.fromEntries<Haystack>(
      TEXT_SOURCES.map((source) => [source, prepare(input.sources[source])]),
    ) as Record<TextSource, Haystack>
    const haystacks = { ...shown, unshownReads: prepare(input.sources.unshownReads ?? []) }
    const judgments = Array.isArray(output.conditions) ? output.conditions : []
    const quotes = judgments.map((judgment) => recordedText(judgment.quote ?? '', input.mask))
    const coverage = coverConditions(tokenize(maskedStep), quotes.map(tokenize))
    const plannerReasoning = collapse(input.mask(input.plannerReasoning ?? ''))
    const context: JudgeContext = { input, haystacks, plannerReasoning, guards: guardFacts(input) }
    for (const [i, judgment] of judgments.entries()) {
      const result = judgeOne(judgment, quotes[i], coverage.inStep[i] ?? false, context)
      addCondition(result.record, result.cited)
    }
    if (conditions.length === 0) {
      addCondition(guarded(stepQuote, 'not-covered', GUARD_REASONS['not-covered']!))
    } else if (coverage.uncovered.length > 0) {
      const words = coverage.uncovered.map((token) => token.text).join(' ')
      const quote = bound(recordedText(words, input.mask), QUOTE_MAX)
      addCondition(guarded(quote, 'not-covered', UNCOVERED_REASON))
    }
  }
  const facts = guardFacts(input)
  const openDialogs = applyDialogGuard(
    openDialogsOn(facts.finalElements, facts.platform),
    Array.isArray(output.dialogs) ? output.dialogs : [],
    input.mask,
  )
  const evidence: ConditionVerdictsEvidence = {
    ending: input.ending,
    conditions,
    ...(openDialogs.length > 0 ? { openDialogs } : {}),
  }
  const pass =
    conditions.length > 0 &&
    conditions.every((condition) => condition.verdict === 'met') &&
    openDialogs.every((dialog) => dialog.account === 'unrelated' || dialog.account === 'requested')
  const reason = pass ? '' : input.mask(formatUnprovenReason(conditions, openDialogs))
  return { evidence, pass, reason, cited }
}

function guardFacts(input: JudgeConditionsInput): ConditionGuardFacts {
  return (
    input.guards ?? { finalElements: [], platform: 'web', imageAttached: input.imageAttached }
  )
}

function entry(quote: string, reason: string): string {
  return reason.length > 0 ? `"${quote}" (${reason})` : `"${quote}"`
}

/**
 * The reason a non-passing step reads with: `Not met: …; Unverified: …; Inconclusive: …`,
 * each group in condition order and omitted when empty. The records arrive masked and bounded.
 */
export function formatUnprovenReason(
  conditions: readonly ConditionRecord[],
  openDialogs?: readonly OpenDialogAccount[],
): string {
  const notMet = conditions
    .filter((c) => c.verdict === 'not-met')
    .map((c) => entry(c.quote, c.reason))
  const unverified = conditions
    .filter((c) => c.verdict === 'unverified')
    .map((c) => entry(c.quote, c.reason))
  for (const dialog of openDialogs ?? []) {
    const named = dialog.name.length > 0
      ? `open dialog ${quotedName(dialog.name)}`
      : 'an unnamed open dialog'
    if (dialog.account === 'bears-on-condition') notMet.push(`${named} bears on a condition`)
    if (dialog.account === 'unaccounted') unverified.push(`${named} was not accounted for`)
  }
  const inconclusive = conditions
    .filter((c) => c.verdict === 'inconclusive')
    .map((c) => entry(c.quote, c.reason))
  const groups: string[] = []
  if (notMet.length > 0) groups.push(`Not met: ${notMet.join(', ')}`)
  if (unverified.length > 0) groups.push(`Unverified: ${unverified.join(', ')}`)
  if (inconclusive.length > 0) groups.push(`Inconclusive: ${inconclusive.join(', ')}`)
  return groups.join('; ')
}
