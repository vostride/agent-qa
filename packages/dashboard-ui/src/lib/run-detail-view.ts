// Absent is not zero: no sum here defaults to zero, so an unmeasured run never reads as free.

import type {
  MemberTestOutcome,
  RunDetailArtifactRef,
  RunDetailEarlierMember,
  RunDetailMember,
  RunDetailProjection,
  RunDetailStep,
  RunDetailSubAction,
  RunDetailUnit,
  RunModelSummary,
  RunTokenTotals,
} from '@vostride/agent-qa-schema'

import { t } from '@/i18n'
import { textTable } from '@/i18n/text-table'

import { formatConjunctionList, formatNumber, formatTokens } from './format'
import { hasStepId, parseRunDetailStepKey, runDetailStepKey, type Selection } from './selection'
import { formatDuration } from './utils'

// ---------------------------------- copy ----------------------------------

// The run page and the live step list draw this one catalog sentence, so they cannot disagree.
export const DID_NOT_RUN_LABEL = () => t('runDetail.member.didNotRun')

/** What the token line says when the run carries no measurement at all. */
export const TOKENS_NOT_MEASURED_LABEL = () => t('runDetail.usage.tokensNotMeasured')

/** The usage card's heading over a run that spoke to more than one model identity. */
export const MODELS_HEADING = () => t('runDetail.usage.modelsHeading')

// The line is a focusable `span`, not a button, so its name says that focusing it opens details.
export const TOKEN_USAGE_TRIGGER_LABEL = () => t('runDetail.usage.triggerLabel')

// Missing bytes differ from masked values and failed reads, as each sends a reader somewhere else.
export const EVIDENCE_INCOMPLETE_LABEL = () => t('runDetail.evidence.incomplete')

// Distinct from an empty projection, so a server fault never looks like a quiet test.
export const RUN_DETAIL_UNAVAILABLE_LABEL = () => t('runDetail.unavailable')

/** The screen-context affordance when the post-state matched the pre-state. */
export const SCREEN_STATE_UNCHANGED_LABEL = () => t('runDetail.screenState.unchanged')

/** The screen-context affordance when a distinct post-state is recorded. */
export const SCREEN_STATE_CHANGED_LABEL = () => t('runDetail.screenState.changed')

// -------------------------------- grouping --------------------------------

/** One step with the sub-actions recorded under it, both already in the producer's order. */
export interface RunDetailStepGroup {
  readonly step: RunDetailStep
  readonly subActions: readonly RunDetailSubAction[]
}

/** One member of the run and everything the projection recorded beneath it. */
export interface RunDetailGroup {
  readonly member: RunDetailMember
  readonly steps: readonly RunDetailStepGroup[]
}

function attemptKey(testIndex: number, attempt: number): string {
  return `${String(testIndex)} ${String(attempt)}`
}

// A unit's handle to the zero-based attempt picked for it; a unit not in it shows its last.
export type AttemptSelection = ReadonlyMap<number, number>

function groupMember(
  member: RunDetailMember,
  steps: readonly RunDetailStep[],
  subActions: readonly RunDetailSubAction[],
): RunDetailGroup {
  const subActionsByStep = new Map<number, RunDetailSubAction[]>()
  for (const sub of subActions) {
    const bucket = subActionsByStep.get(sub.stepIndex)
    if (bucket === undefined) subActionsByStep.set(sub.stepIndex, [sub])
    else bucket.push(sub)
  }
  return {
    member,
    steps: [...steps]
      .sort((a, b) => a.stepIndex - b.stepIndex)
      .map((step) => ({
        step,
        subActions: [...(subActionsByStep.get(step.stepIndex) ?? [])].sort(
          (a, b) => a.subActionIndex - b.subActionIndex,
        ),
      })),
  }
}

function bucketBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const buckets = new Map<string, T[]>()
  for (const row of rows) {
    const k = key(row)
    const bucket = buckets.get(k)
    if (bucket === undefined) buckets.set(k, [row])
    else bucket.push(row)
  }
  return buckets
}

// The top level holds the attempt `attempt` names, or attempt 0 when it is absent.
function memberLastAttempt(member: Pick<RunDetailMember, 'attempt'>): number {
  return member.attempt ?? 0
}

function unitLastAttempt(unit: RunDetailUnit): number | undefined {
  let last: number | undefined
  for (const entry of unit.attempts) {
    if (last === undefined || entry.attempt > last) last = entry.attempt
  }
  return last
}

// Identity from the top level, result from the attempt's own row; marks belong to the last attempt.
function earlierMember(
  member: RunDetailMember,
  attempt: number,
  row: RunDetailEarlierMember | undefined,
): RunDetailMember {
  const picked: RunDetailMember = {
    testIndex: member.testIndex,
    attempts: member.attempts,
    attempt,
  }
  if (member.testId !== undefined) picked.testId = member.testId
  if (member.name !== undefined) picked.name = member.name
  if (member.filePath !== undefined) picked.filePath = member.filePath
  if (member.suiteId !== undefined) picked.suiteId = member.suiteId
  if (member.suiteName !== undefined) picked.suiteName = member.suiteName
  if (member.suiteIndex !== undefined) picked.suiteIndex = member.suiteIndex
  if (member.totalSteps !== undefined) picked.totalSteps = member.totalSteps
  if (row?.outcome !== undefined) picked.outcome = row.outcome
  if (row?.durationMs !== undefined) picked.durationMs = row.durationMs
  if (row?.failureSummary !== undefined) picked.failureSummary = row.failureSummary
  if (row?.recording !== undefined) picked.recording = row.recording
  if (row?.infrastructure !== undefined) picked.infrastructure = row.infrastructure
  return picked
}

// Only an attempt below the unit's last changes anything, so no selection groups as before.
function pickedAttempts(
  projection: RunDetailProjection,
  selection: AttemptSelection | undefined,
): Map<number, number> {
  const picked = new Map<number, number>()
  if (selection === undefined || selection.size === 0) return picked
  for (const unit of projection.units ?? []) {
    const attempt = selection.get(unit.handle)
    if (attempt === undefined || attempt === unitLastAttempt(unit)) continue
    if (!unit.attempts.some((entry) => entry.attempt === attempt)) continue
    for (const testIndex of unit.testIndexes) picked.set(testIndex, attempt)
  }
  return picked
}

// One group per member, even one with no steps, so a suite never looks like it ran fewer tests.
export function groupRunDetail(
  projection: RunDetailProjection,
  selection?: AttemptSelection,
): RunDetailGroup[] {
  const stepsByMember = bucketBy(projection.steps, (step) => String(step.testIndex))
  const subActionsByMember = bucketBy(projection.subActions, (sub) => String(sub.testIndex))
  const picked = pickedAttempts(projection, selection)
  const earlier = projection.earlierAttempts
  const earlierMembers = new Map(
    (earlier?.members ?? []).map((row) => [attemptKey(row.testIndex, row.attempt), row]),
  )
  const earlierSteps = bucketBy(earlier?.steps ?? [], (row) =>
    attemptKey(row.testIndex, row.attempt),
  )
  const earlierSubActions = bucketBy(earlier?.subActions ?? [], (row) =>
    attemptKey(row.testIndex, row.attempt),
  )

  return [...projection.members]
    .sort((a, b) => a.testIndex - b.testIndex)
    .map((member) => {
      const attempt = picked.get(member.testIndex)
      if (attempt === undefined || attempt === memberLastAttempt(member)) {
        const key = String(member.testIndex)
        return groupMember(member, stepsByMember.get(key) ?? [], subActionsByMember.get(key) ?? [])
      }
      const key = attemptKey(member.testIndex, attempt)
      return groupMember(
        earlierMember(member, attempt, earlierMembers.get(key)),
        earlierSteps.get(key) ?? [],
        earlierSubActions.get(key) ?? [],
      )
    })
}

// ------------------------------- attempts ---------------------------------

// `running` is the live page's word only.
export type AttemptOutcome = MemberTestOutcome | 'running'

const ATTEMPT_OUTCOME_ORDER = [
  'cancelled',
  'failed',
  'timeout',
  'healed',
  'passed',
  'skipped',
] as const satisfies readonly MemberTestOutcome[]

// The order is the design contract's; no member with an outcome and no live run gives no word.
export function attemptOutcome(
  outcomes: readonly (MemberTestOutcome | undefined)[],
  live: boolean,
): AttemptOutcome | undefined {
  if (live && outcomes.some((outcome) => outcome === undefined)) return 'running'
  return ATTEMPT_OUTCOME_ORDER.find((word) => outcomes.includes(word))
}

export interface RunDetailAttemptView {
  // Zero-based; a label adds one.
  readonly attempt: number
  readonly outcome?: AttemptOutcome
  readonly durationMs?: number
  readonly tokens: RunTokenTotals
}

export interface RunDetailUnitView {
  readonly handle: number
  readonly name?: string
  readonly testIndexes: readonly number[]
  readonly attempts: readonly RunDetailAttemptView[]
  readonly lastAttempt: number
}

// One view per retried unit the wire lists; durations and token subtotals are the wire's own.
export function runDetailUnits(projection: RunDetailProjection): RunDetailUnitView[] {
  const members = new Map(projection.members.map((member) => [member.testIndex, member]))
  const earlierOutcomes = new Map(
    (projection.earlierAttempts?.members ?? []).map((row) => [
      attemptKey(row.testIndex, row.attempt),
      row.outcome,
    ]),
  )
  const outcomeIn = (testIndex: number, attempt: number): MemberTestOutcome | undefined => {
    const member = members.get(testIndex)
    if (member !== undefined && memberLastAttempt(member) === attempt) return member.outcome
    return earlierOutcomes.get(attemptKey(testIndex, attempt))
  }

  const views: RunDetailUnitView[] = []
  for (const unit of projection.units ?? []) {
    const lastAttempt = unitLastAttempt(unit)
    if (lastAttempt === undefined) continue
    const attempts = [...unit.attempts]
      .sort((a, b) => a.attempt - b.attempt)
      .map((entry): RunDetailAttemptView => {
        const outcome = attemptOutcome(
          unit.testIndexes.map((testIndex) => outcomeIn(testIndex, entry.attempt)),
          false,
        )
        return {
          attempt: entry.attempt,
          ...(outcome === undefined ? {} : { outcome }),
          ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
          tokens: entry.tokens,
        }
      })
    views.push({
      handle: unit.handle,
      ...(unit.name === undefined ? {} : { name: unit.name }),
      testIndexes: unit.testIndexes,
      attempts,
      lastAttempt,
    })
  }
  return views
}

// --------------------------------- flaky ----------------------------------

// A flaky member's failed attempts, zero-based; empty on a run that kept no earlier attempt.
export interface MemberFlakiness {
  readonly failedAttempts: readonly number[]
}

type FlakinessMember = Pick<RunDetailMember, 'testIndex' | 'outcome' | 'attempts'>
type FlakinessRow = Pick<RunDetailEarlierMember, 'testIndex' | 'attempt' | 'outcome'>

// Flaky: a pass or a heal after a failed attempt. A run recorded before attempts were kept has
// none of its earlier rows, so `attempts` alone says it was retried and no attempt is named.
export function memberFlakiness(
  member: FlakinessMember,
  earlier: readonly FlakinessRow[] = [],
): MemberFlakiness | undefined {
  if (member.outcome !== 'passed' && member.outcome !== 'healed') return undefined
  const kept = earlier.filter((row) => row.testIndex === member.testIndex)
  if (kept.length === 0) return member.attempts > 1 ? { failedAttempts: [] } : undefined
  const failedAttempts = kept
    .filter((row) => row.outcome === 'failed' || row.outcome === 'timeout')
    .map((row) => row.attempt)
    .sort((a, b) => a - b)
  return failedAttempts.length === 0 ? undefined : { failedAttempts }
}

export function flakyMembers(
  projection: Pick<RunDetailProjection, 'members' | 'earlierAttempts'>,
): Map<number, MemberFlakiness> {
  const earlier = projection.earlierAttempts?.members ?? []
  const flaky = new Map<number, MemberFlakiness>()
  for (const member of projection.members) {
    const flakiness = memberFlakiness(member, earlier)
    if (flakiness !== undefined) flaky.set(member.testIndex, flakiness)
  }
  return flaky
}

function flakySentence({ failedAttempts }: MemberFlakiness): string {
  if (failedAttempts.length === 0) return t('runDetail.member.passedAfterRetry')
  return t('runDetail.member.failedInAttempt', {
    count: failedAttempts.length,
    attempts: formatConjunctionList(failedAttempts.map((attempt) => formatNumber(attempt + 1))),
  })
}

// The sentences behind a test row's outcome badge. It speaks only of the outcome the badge reads:
// a flaky fact on a failure and a cause on a pass are not drawn. A healed badge adds its own.
export function memberOutcomeHint(
  outcome: string | undefined,
  { flakiness, cause }: { flakiness?: MemberFlakiness; cause?: string },
): string[] {
  if ((outcome === 'passed' || outcome === 'healed') && flakiness !== undefined) {
    return [flakySentence(flakiness)]
  }
  if ((outcome === 'failed' || outcome === 'timeout') && cause !== undefined) {
    return [infrastructureCauseSentence(cause)]
  }
  return []
}

export interface RunHeaderOutcome {
  readonly flaky: boolean
  readonly infrastructure: boolean
  readonly hint: readonly string[]
}

const PLAIN_HEADER: RunHeaderOutcome = { flaky: false, infrastructure: false, hint: [] }

// The run's result, read from every kept attempt, so it does not follow the selected attempt.
// The infrastructure icon needs every test that failed in its last attempt to carry a cause.
export function runHeaderOutcome(
  status: string,
  projection: Pick<RunDetailProjection, 'members' | 'earlierAttempts'>,
): RunHeaderOutcome {
  const one = projection.members.length === 1
  if (status === 'passed' || status === 'healed') {
    const flaky = [...flakyMembers(projection).values()]
    if (flaky.length === 0) return PLAIN_HEADER
    const hint = one
      ? flaky.map(flakySentence)
      : [t('runDetail.navbar.flakyHint', { count: flaky.length })]
    return { flaky: true, infrastructure: false, hint }
  }
  if (status === 'failed' || status === 'timeout') {
    const ended = projection.members.filter(
      (member) => member.outcome === 'failed' || member.outcome === 'timeout',
    )
    const causes = ended.flatMap((member) => member.infrastructure?.cause ?? [])
    if (ended.length === 0 || causes.length < ended.length) return PLAIN_HEADER
    const hint = one
      ? causes.map(infrastructureCauseSentence)
      : [t('runDetail.navbar.infrastructureHint', { count: ended.length })]
    return { flaky: false, infrastructure: true, hint }
  }
  return PLAIN_HEADER
}

// --------------------------- the attempt address --------------------------

export const ATTEMPT_PARAM = 'attempt'

type AttemptUnit = Pick<RunDetailUnitView, 'handle' | 'attempts' | 'lastAttempt'>

// A unit with one kept attempt draws no switcher, so the address never names it.
function retriedUnits(units: readonly AttemptUnit[]): AttemptUnit[] {
  return units.filter((unit) => unit.attempts.length > 1)
}

function isKeptAttempt(unit: AttemptUnit, attempt: number): boolean {
  return unit.attempts.some((entry) => entry.attempt === attempt)
}

// The address holds the number a person reads, so it is one above the data's attempt.
function keptAttemptFromNumber(unit: AttemptUnit, digits: string): number | undefined {
  const number = Number(digits)
  if (!Number.isSafeInteger(number) || number < 1) return undefined
  return isKeptAttempt(unit, number - 1) ? number - 1 : undefined
}

const BARE_ATTEMPT_VALUE = /^\d+$/
const UNIT_ATTEMPT_VALUE = /^(\d+):(\d+)$/

// Never throws and never guesses. A value that names no kept attempt leaves its unit on the last
// attempt, which is also what a value naming the last attempt does. A bare number is read only
// when the run has exactly one retried unit, and `<handle>:<number>` only when it has several. The
// first value naming a kept attempt of a unit decides it.
export function parseAttemptSelection(
  values: readonly string[],
  units: readonly AttemptUnit[],
): AttemptSelection {
  const selection = new Map<number, number>()
  const retried = retriedUnits(units)
  const decided = new Set<number>()
  const decide = (unit: AttemptUnit, digits: string) => {
    if (decided.has(unit.handle)) return
    const attempt = keptAttemptFromNumber(unit, digits)
    if (attempt === undefined) return
    decided.add(unit.handle)
    if (attempt !== unit.lastAttempt) selection.set(unit.handle, attempt)
  }

  const only = retried.length === 1 ? retried[0] : undefined
  for (const value of values) {
    if (only !== undefined) {
      if (BARE_ATTEMPT_VALUE.test(value)) decide(only, value)
      continue
    }
    const match = UNIT_ATTEMPT_VALUE.exec(value)
    if (match === null) continue
    const unit = retried.find((candidate) => candidate.handle === Number(match[1]))
    if (unit !== undefined) decide(unit, match[2] ?? '')
  }
  return selection
}

// Only the `attempt` key changes; a unit on its last attempt writes nothing.
export function writeAttemptSelection(
  params: URLSearchParams,
  units: readonly AttemptUnit[],
  selection: AttemptSelection,
): URLSearchParams {
  const next = new URLSearchParams(params)
  next.delete(ATTEMPT_PARAM)
  const retried = retriedUnits(units)
  for (const unit of retried) {
    const attempt = selection.get(unit.handle)
    if (attempt === undefined || attempt === unit.lastAttempt || !isKeptAttempt(unit, attempt)) {
      continue
    }
    const number = String(attempt + 1)
    next.append(ATTEMPT_PARAM, retried.length === 1 ? number : `${String(unit.handle)}:${number}`)
  }
  return next
}

function selectionTestIndex(previous: Selection): number | undefined {
  if (hasStepId(previous)) return parseRunDetailStepKey(previous.stepId)?.testIndex
  if (previous.type === 'test' || previous.type === 'test-hook') return previous.testIndex
  return undefined
}

// The design contract's order: same test and step, the test's first step, the first step shown.
export function selectionAfterPick(
  groups: readonly RunDetailGroup[],
  previous: Selection | null | undefined,
): Selection | null {
  const asStep = (group: RunDetailGroup, index: number): Selection | null => {
    const picked = group.steps[index]?.step
    if (picked === undefined) return null
    return { type: 'step', stepId: runDetailStepKey(picked.testIndex, picked.stepIndex) }
  }

  if (previous !== null && previous !== undefined) {
    const testIndex = selectionTestIndex(previous)
    const group = groups.find((candidate) => candidate.member.testIndex === testIndex)
    if (group !== undefined) {
      const key = hasStepId(previous) ? parseRunDetailStepKey(previous.stepId) : null
      const same = group.steps.findIndex((entry) => entry.step.stepIndex === key?.stepIndex)
      const kept = same === -1 ? null : asStep(group, same)
      if (kept !== null) return kept
      const first = asStep(group, 0)
      if (first !== null) return first
    }
  }

  for (const group of groups) {
    const first = asStep(group, 0)
    if (first !== null) return first
  }
  return null
}

// --------------------------------- filter ---------------------------------

/** The default: every member, no narrowing. */
export const MEMBER_FILTER_ALL = 'all'

/** What the member filter can be — the default word, or one member's handle. */
export type MemberFilter = typeof MEMBER_FILTER_ALL | number

/** Narrow the grouped tree to one member, or hand it back whole. */
export function filterGroups(
  groups: readonly RunDetailGroup[],
  filter: MemberFilter,
): RunDetailGroup[] {
  if (filter === MEMBER_FILTER_ALL) return [...groups]
  return groups.filter((group) => group.member.testIndex === filter)
}

/**
 * Read the `member=<testIndex>` query param.
 *
 * IT NEVER THROWS AND IT NEVER GUESSES. A URL is attacker-adjacent and hand-editable; anything that
 * is not a non-negative integer answers {@link MEMBER_FILTER_ALL}, which lands the viewer on the
 * ordinary whole-run view. The failure mode of a wrong answer here is a page showing MORE than the
 * link asked for, never less.
 */
export function parseMemberFilter(raw: string | null | undefined): MemberFilter {
  if (raw === null || raw === undefined || raw === '') return MEMBER_FILTER_ALL
  if (!/^\d+$/.test(raw)) return MEMBER_FILTER_ALL
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) ? parsed : MEMBER_FILTER_ALL
}

// ------------------------------ member copy -------------------------------

// The producer's `failureSummary` renders beside this note and is never folded into it.
export function memberNote(
  _member: RunDetailMember,
  group: Pick<RunDetailGroup, 'steps'>,
): string | undefined {
  return group.steps.length === 0 ? DID_NOT_RUN_LABEL() : undefined
}

// With no recorded name the member is named by its position, never by an invented title.
export function memberDisplayName(member: Pick<RunDetailMember, 'testIndex' | 'name'>): string {
  return member.name ?? t('runDetail.member.fallbackName', { number: String(member.testIndex + 1) })
}

// `testIndex` is the handle, shown without `+ 1` so a copied number addresses the right member.
export function memberHandleLabel(testIndex: number): string {
  return `#${String(testIndex)}`
}

// -------------------------- infrastructure outcome --------------------------

const INFRASTRUCTURE_CAUSES = textTable({
  'remote-refused': () => t('runDetail.infrastructure.cause.remoteRefused'),
  'session-unavailable': () => t('runDetail.infrastructure.cause.sessionUnavailable'),
  'session-disconnected': () => t('runDetail.infrastructure.cause.sessionDisconnected'),
})

// A cause a later version records reads as the stored code in the fallback sentence.
export function infrastructureCauseSentence(cause: string): string {
  return Object.hasOwn(INFRASTRUCTURE_CAUSES, cause)
    ? INFRASTRUCTURE_CAUSES[cause as keyof typeof INFRASTRUCTURE_CAUSES]
    : t('runDetail.infrastructure.cause.other', { cause })
}

// -------------------------- token line and usage --------------------------

// Absent sums read as not measured; a measured zero reads `0 in · 0 out`.
export function tokenPairLine(tokens: RunTokenTotals): string {
  const { measuredSteps, promptTokens, completionTokens } = tokens
  if (measuredSteps === 0 || promptTokens === undefined || completionTokens === undefined) {
    return TOKENS_NOT_MEASURED_LABEL()
  }
  return t('runDetail.usage.tokenPair', {
    prompt: formatTokens(promptTokens),
    completion: formatTokens(completionTokens),
  })
}

// One attempt's time and tokens beside its switcher; an attempt with no duration has no line.
export function attemptSummaryLine(
  attempt: Pick<RunDetailAttemptView, 'durationMs' | 'tokens'>,
): string | undefined {
  if (attempt.durationMs === undefined) return undefined
  return t('runDetail.attempts.summary', {
    duration: formatDuration(attempt.durationMs),
    tokens: tokenPairLine(attempt.tokens),
  })
}

// States the total and the pair, because the header's pair is what a reader checks here.
export function usageTotalsLine(tokens: RunTokenTotals): string {
  const { measuredSteps, promptTokens, completionTokens, totalTokens } = tokens
  if (
    measuredSteps === 0 ||
    totalTokens === undefined ||
    promptTokens === undefined ||
    completionTokens === undefined
  ) {
    return TOKENS_NOT_MEASURED_LABEL()
  }
  return t('runDetail.usage.totals', {
    total: formatNumber(totalTokens),
    prompt: formatNumber(promptTokens),
    completion: formatNumber(completionTokens),
  })
}

// What the run's result alone cost; an unmeasured sum has no line, never the not-measured label.
export function usageWithoutEarlierLine(tokens: RunTokenTotals): string | undefined {
  const { measuredSteps, promptTokens, completionTokens, totalTokens } = tokens
  if (
    measuredSteps === 0 ||
    totalTokens === undefined ||
    promptTokens === undefined ||
    completionTokens === undefined
  ) {
    return undefined
  }
  return t('runDetail.usage.withoutEarlierAttempts', {
    total: formatNumber(totalTokens),
    prompt: formatNumber(promptTokens),
    completion: formatNumber(completionTokens),
  })
}

// A fully measured run renders nothing, so every card line is a reported fact.
export function usageCoverageLine(tokens: RunTokenTotals): string | undefined {
  const { measuredSteps, unmeasuredSteps } = tokens
  // With nothing measured there is no total to undercount; the totals line has said so.
  if (unmeasuredSteps === 0 || measuredSteps === 0) return undefined
  const allSteps = measuredSteps + unmeasuredSteps
  return t('runDetail.usage.coverage', { measured: String(measuredSteps), count: allSteps })
}

// Only provider `cachedInputTokens`, over `cachedInputMeasuredTokens` if it covers fewer steps.
export function cachedInputLine(tokens: RunTokenTotals): string | undefined {
  const { measuredSteps, cachedInputTokens, cachedMeasuredSteps, cachedInputMeasuredTokens } = tokens
  if (cachedInputTokens === undefined) return undefined
  const cached = formatNumber(cachedInputTokens)
  if (
    cachedMeasuredSteps === undefined ||
    cachedMeasuredSteps >= measuredSteps ||
    cachedInputMeasuredTokens === undefined
  ) {
    return t('runDetail.usage.cachedInput', { cached })
  }
  return t('runDetail.usage.cachedInputPartial', {
    cached,
    measuredTokens: formatNumber(cachedInputMeasuredTokens),
    cachedSteps: String(cachedMeasuredSteps),
    count: measuredSteps,
  })
}

/** One line of the usage card's model section; the card renders every line as a plain text node. */
export interface UsageLine {
  readonly kind: 'model' | 'models' | 'responded' | 'heading'
  readonly text: string
}

/** One identity, as the card names it — the parenthesis only when a provider was recorded. */
function identityText(entry: { provider?: string; modelId: string }): string {
  return entry.provider === undefined ? entry.modelId : `${entry.modelId} (${entry.provider})`
}

// Only the durable summary names models; the row's legacy fields describe the host, not the run.
export function usageModelLines(models: RunModelSummary | undefined): readonly UsageLine[] {
  if (models === undefined) return []
  const { declared, responding } = models
  if (declared === undefined && responding === undefined) return []

  const declaredIds = new Set((declared ?? []).map((entry) => entry.modelId))
  const differing = (responding ?? []).filter((entry) => !declaredIds.has(entry.modelId))

  if (declared?.length === 1 && (responding === undefined || responding.length <= 1)) {
    return [
      { kind: 'model', text: t('runDetail.usage.model', { identity: identityText(declared[0]) }) },
      ...differing.map(
        (entry): UsageLine => ({
          kind: 'responded',
          text: t('runDetail.usage.respondedAs', { model: entry.modelId }),
          }),
      ),
    ]
  }

  return [
    { kind: 'heading', text: MODELS_HEADING() },
    ...(declared ?? []).map(
      (entry): UsageLine => ({
        kind: 'models',
        text: t('runDetail.usage.modelSteps', {
          identity: identityText(entry),
          count: entry.stepCount,
        }),
      }),
    ),
    ...differing.map(
      (entry): UsageLine => ({
        kind: 'responded',
        text: t('runDetail.usage.respondedSteps', { model: entry.modelId, count: entry.stepCount }),
      }),
    ),
  ]
}

// ----------------------------- screen context -----------------------------

/** How many characters of a screen-state hash a person can usefully compare by eye. */
const SCREEN_STATE_CHIP_LENGTH = 12

// The bus carries only `screenStateHash`, so a short chip of it is what a reader can compare.
export function screenStateChip(hash: string): string {
  return hash.slice(0, SCREEN_STATE_CHIP_LENGTH)
}

// Reads the hash pair: a missing or identical post-state is a screen that did not change.
export function screenStateChangeLabel(subAction: RunDetailSubAction): string {
  const after = subAction.screenStateHashAfter
  if (after === undefined || after === subAction.screenStateHash) {
    return SCREEN_STATE_UNCHANGED_LABEL()
  }
  return SCREEN_STATE_CHANGED_LABEL()
}

// ------------------------------- page chrome ------------------------------

// A single-member run has nothing to group or filter, so it draws no member chrome.
export function showMemberChrome(projection: Pick<RunDetailProjection, 'members'>): boolean {
  return projection.members.length > 1
}

// ------------------------- the decision screenshot -------------------------

// `artifactRefs` is an open list, so the overview selects by this prefix, never the first entry.
export const DECISION_SCREENSHOT_REF_PREFIX = 'decision-screenshot:'

// One shot per turn, the screen the planner decided on; returns the detail ref so `present` stays.
export function decisionScreenshotRef(
  subAction: Pick<RunDetailSubAction, 'artifactRefs'>,
): RunDetailArtifactRef | undefined {
  return subAction.artifactRefs?.find((ref) => ref.id.startsWith(DECISION_SCREENSHOT_REF_PREFIX))
}

// A step with no usage is one unmeasured step with no sums; a reported zero is a measured one.
export function stepTokenTotals(step: Pick<RunDetailStep, 'tokenUsage'>): RunTokenTotals {
  const usage = step.tokenUsage
  if (usage === undefined) return { measuredSteps: 0, unmeasuredSteps: 1 }
  return {
    measuredSteps: 1,
    unmeasuredSteps: 0,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
  }
}
