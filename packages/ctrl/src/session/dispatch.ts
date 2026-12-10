import {
  readBindingOutcomeMeta,
  readBlockedTargetMeta,
  readCutShortMeta,
} from '@vostride/agent-qa-schema'
import type {
  Action,
  AssertValueOp,
  BindingOutcome,
  BindingOutcomeMeta,
  BlockedTargetReason,
  OperationEvidence,
  RecordingAnnotationWitness,
} from '@vostride/agent-qa-schema'

import { settleOnAbort } from '../abort.js'
import type { ActionResult } from '../action-result.js'
import type { ExecuteOptions, PlatformAdapter } from '../adapter/platform.js'
import { compareAssertValue, type AssertValueResult } from '../compound/assert-value.js'
import { defaultUniqueValueGenerator, mintUniqueValue } from '../compound/dispatch-mint.js'
import { desiredStateSatisfied } from '../compound/idempotency.js'
import {
  readFillRefusalMeta,
  readShellActionMeta,
  readUniqueValueMeta,
} from '../compound/metadata.js'
import {
  literalSecretMarkerRefusal,
  redactSecretValue,
  resolveSecretTemplatesInValue,
} from '../secrets.js'
import type { StatedTargets } from '../grounding/stated-target.js'
import { APP_TEXT_CAP, BLOCKER_ROLE_CAP } from './app-text.js'
import { coordinateRefusal } from './coordinates.js'
import { groundBeforeDispatch, type StatedRowWords } from './grounding.js'
import type { IssueObservation } from './observe.js'
import { takeOperationEvidence } from './operation-evidence.js'
import { observeStaleBinding, staleBindingBlock } from './stale-binding.js'
import type {
  CtrlDispatchContext,
  CtrlObservation,
  CtrlRefusalReason,
  CtrlStaleBinding,
  CtrlStaleBindingReason,
  CtrlStaleRefCause,
  CtrlStatus,
} from './status.js'
import { VERB_ROUTES, type CtrlVerbRoute } from './verb-routes.js'

interface CtrlVerdictFacts {
  result: ActionResult
  error?: string
  operationEvidence?: OperationEvidence
}

type PlainRefusalReason = Exclude<CtrlRefusalReason, CtrlStaleBindingReason | 'target-blocked'>

export type CtrlDispatchVerdict =
  | (CtrlVerdictFacts & { status: Exclude<CtrlStatus, 'refused'> })
  | (CtrlVerdictFacts & { status: 'refused'; reason: PlainRefusalReason })
  | (CtrlVerdictFacts & { status: 'refused'; reason: 'target-blocked'; cause: BlockedTargetReason })
  | (CtrlVerdictFacts & {
      status: 'refused'
      reason: 'stale-ref'
      cause: CtrlStaleRefCause
      staleBinding: CtrlStaleBinding
    })
  | (CtrlVerdictFacts & {
      status: 'refused'
      reason: 'ref-unresolved'
      staleBinding: CtrlStaleBinding
    })

export type CtrlStaleBindingVerdict = Extract<
  CtrlDispatchVerdict,
  { staleBinding: CtrlStaleBinding }
>

// Never returned: `dispatch` turns an adapter's binding refusal, and a ref the gate cannot find,
// into the stale-binding arm. `bindingRef` and `rowText` are already masked.
type AdapterBindingRefusal = CtrlVerdictFacts & {
  status: 'refused'
  outcome: BindingOutcome
  bindingRef: string
  rowText?: BindingOutcomeMeta['rowText']
}

const ROW_TEXT_CAP = 200

// How long a send waits for the adapter's own answer once the run is cut short.
const ABORT_SETTLE_BOUND_MS = 2_000

const notSentSentence = (verb: string): string =>
  `cancelled-before-input: the ${verb} was not sent, because the run was cut short first`

const stillInFlightSentence = (verb: string): string =>
  `outcome-unknown: the ${verb} was still in flight when the run was cut short; `
  + 'whether it took effect is not known'

export type RoutedVerdict =
  | Exclude<CtrlDispatchVerdict, CtrlStaleBindingVerdict>
  | AdapterBindingRefusal

// The catch flattens every cause into one failed result, so the stage reached decides the status.
type SendStage = 'resolving' | 'variable-sink' | 'upload-paths' | 'send'

interface Sent {
  verdict: RoutedVerdict
  read?: unknown
}

async function send(
  adapter: PlatformAdapter,
  action: Action,
  context: CtrlDispatchContext,
  statedRowWords?: StatedRowWords,
): Promise<Sent> {
  // A literal `[secret:NAME]` would type the placeholder text itself.
  const refusal = literalSecretMarkerRefusal(action)
  if (refusal !== undefined) {
    const result: ActionResult = { success: false, error: refusal }
    return {
      verdict: { status: 'refused', reason: 'literal-secret-marker', result, error: refusal },
    }
  }
  let stage: SendStage = 'resolving'
  let result: ActionResult
  let executed: ActionResult | undefined
  try {
    // Templates resolve inside the try, so a MissingSecretError never reaches the adapter.
    const actionForExecution = resolveSecretTemplatesInValue(action, context.secretStore)

    if (actionForExecution.type === 'setVariable') {
      // setVariable runs through the callback, not the adapter.
      stage = 'variable-sink'
      const sv = actionForExecution as Extract<Action, { type: 'setVariable' }>
      context.onSetVariable?.(sv.name, sv.value)
      result = { success: true }
    } else {
      let actionToExecute = actionForExecution
      if (actionForExecution.type === 'fileUpload' && context.resolveUploadPath) {
        // Path resolution is injected; the core never touches paths.
        stage = 'upload-paths'
        const resolveUpload = context.resolveUploadPath
        actionToExecute = {
          ...actionForExecution,
          files: actionForExecution.files.map(f => resolveUpload(f)),
        }
      }
      stage = 'send'
      if (context.signal?.aborted) {
        const error = notSentSentence(action.type)
        return {
          verdict: {
            status: 'refused',
            reason: 'cancelled-before-input',
            result: { success: false, error },
            error,
          },
        }
      }
      let finishAnnotation: (() => RecordingAnnotationWitness | undefined) | undefined
      try {
        finishAnnotation = adapter.recording?.beginAnnotation?.()
      } catch {
        // Optional evidence must not prevent execution.
      }
      // The adapter's post-action wait ends at the step deadline or abort.
      const deadline = context.deadline
      const executeOptions: ExecuteOptions = {
        ...(deadline
          ? { remainingStepMs: Math.max(0, Math.floor(deadline - performance.now())) }
          : {}),
        ...(context.signal ? { abortSignal: context.signal } : {}),
        ...(statedRowWords ? { statedRowWords } : {}),
      }
      const settled = await settleOnAbort(
        adapter.execute(actionToExecute, executeOptions),
        context.signal,
        ABORT_SETTLE_BOUND_MS,
      )
      if (!settled.settled) {
        const error = stillInFlightSentence(action.type)
        return { verdict: { status: 'outcome-unknown', result: { success: false, error }, error } }
      }
      executed = settled.value
      let recordingAnnotation: RecordingAnnotationWitness | undefined
      try {
        recordingAnnotation = finishAnnotation?.()
      } catch {
        // Withhold an unproven interval.
      }
      result = redactSecretValue(
        { ...executed, ...(recordingAnnotation ? { recordingAnnotation } : {}) },
        context.secretRedactor,
      )
    }
  } catch (err) {
    // An abort never lands here: a rejection after one is read as outcome-unknown above.
    const message = err instanceof Error ? err.message : String(err)
    const error = redactSecretValue(message, context.secretRedactor)
    const failed: ActionResult = { success: false, error }
    if (stage === 'resolving') {
      return { verdict: { status: 'refused', reason: 'unresolved-secret', result: failed, error } }
    }
    if (stage === 'upload-paths') {
      return {
        verdict: { status: 'refused', reason: 'upload-path-unresolved', result: failed, error },
      }
    }
    return { verdict: { status: 'failed', result: failed, error } }
  }
  const read = executed?.data
  if (result.success) return { verdict: { status: 'dispatched', result }, read }
  const error = result.error ?? 'Action failed'
  // An adapter's binding block says it stopped before any input, whatever its outcome.
  const binding = readBindingOutcomeMeta(executed)
  if (binding !== undefined) {
    const rowOf = (text: string) =>
      redactSecretValue(text, context.secretRedactor).slice(0, ROW_TEXT_CAP)
    const bindingRef = redactSecretValue(binding.ref, context.secretRedactor)
    const { outcome } = binding
    const observed = binding.rowText?.observed
    const current = binding.rowText?.current
    const rowText = binding.rowText !== undefined
      ? {
          ...(observed !== undefined ? { observed: rowOf(observed) } : {}),
          ...(current !== undefined ? { current: rowOf(current) } : {}),
        }
      : undefined
    return {
      verdict: {
        status: 'refused',
        outcome,
        result,
        error,
        bindingRef,
        ...(rowText !== undefined ? { rowText } : {}),
      },
      read,
    }
  }
  // The target could not take the action: no fresh observation and no proposal.
  const blocked = readBlockedTargetMeta(executed)
  if (blocked !== undefined) {
    const cause = blocked.reason
    const cut = withBlockerCut(result)
    return {
      verdict: { status: 'refused', reason: 'target-blocked', cause, result: cut, error },
      read,
    }
  }
  // Unknown only where the adapter says input may have been sent; its own bound with no input is a
  // failed action, and an abort or a spent budget with none sent nothing.
  const cutShort = readCutShortMeta(executed)
  if (cutShort !== undefined) {
    if (cutShort.input !== 'none') {
      return { verdict: { status: 'outcome-unknown', result, error }, read }
    }
    if (cutShort.by === 'timeout') return { verdict: { status: 'failed', result, error }, read }
    return { verdict: { status: 'refused', reason: 'cancelled-before-input', result, error }, read }
  }
  if (readFillRefusalMeta(executed) !== undefined) {
    return { verdict: { status: 'refused', reason: 'fill-refused', result, error }, read }
  }
  if (readShellActionMeta(executed)?.outcome === 'unavailable') {
    return { verdict: { status: 'refused', reason: 'shell-unavailable', result, error }, read }
  }
  return { verdict: { status: 'failed', result, error }, read }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// The result was masked whole before this cut, so a declared secret across it leaves nothing.
function withBlockerCut(result: ActionResult): ActionResult {
  const block = result.metadata?.['blockedTarget']
  if (!isRecord(block) || !isRecord(block['blocker'])) return result
  const { name, role } = block['blocker']
  const blocker = {
    ...block['blocker'],
    ...(typeof name === 'string' ? { name: name.slice(0, APP_TEXT_CAP) } : {}),
    ...(typeof role === 'string' ? { role: role.slice(0, BLOCKER_ROLE_CAP) } : {}),
  }
  return { ...result, metadata: { ...result.metadata, blockedTarget: { ...block, blocker } } }
}

// A verb the catalog lacks, as an action read back from a store can name, is debited once and
// refused as `unknown-verb` before anything is grounded, observed or sent. For every other verb,
// before its one debit a dispatch runs the gate, the stated-target check and the row decision, on
// the screen handed in or else the session's latest observation, so their refusals are not debited;
// with neither, nothing is grounded and the adapter's own check still runs. The coordinate rule
// runs on the grounded action, screen or none, before the debit too. The stated targets it
// judged are the ones its stale-binding arm proposes by. The debit's return value is not read.
export async function dispatch(
  adapter: PlatformAdapter,
  action: Action,
  context: CtrlDispatchContext,
  issue: IssueObservation,
  latest: () => CtrlObservation | undefined,
): Promise<CtrlDispatchVerdict> {
  let routed: RoutedVerdict
  let grounded = action
  let statedTargets = context.statedTargets
  if (!Object.hasOwn(VERB_ROUTES, action.type)) {
    context.meter?.tryDebitAction()
    const verb = redactSecretValue(String(action.type), context.secretRedactor)
    routed = refuse('unknown-verb', notAVerb(verb))
  } else {
    const screen = context.screen ?? latest()?.state
    const grounding = screen !== undefined
      ? groundBeforeDispatch(action, context, screen)
      : undefined
    if (grounding?.kind === 'refused') {
      routed = grounding.verdict
    } else {
      if (grounding !== undefined) {
        grounded = grounding.action
        statedTargets = grounding.statedTargets
      }
      const coordinates = coordinateRefusal(grounded, context, latest()?.id)
      if (coordinates !== undefined) {
        routed = refuse(coordinates.reason, coordinates.sentence)
      } else {
        context.meter?.tryDebitAction()
        routed = await route(adapter, grounded, context, grounding?.statedRowWords)
      }
    }
  }
  const verdict = await withStaleBinding(adapter, grounded, context, routed, issue, statedTargets)
  const mask = (value: string) => redactSecretValue(value, context.secretRedactor)
  const taken = takeOperationEvidence(verdict.result, mask, mask(action.type))
  return {
    ...verdict,
    result: taken.result,
    ...(taken.evidence !== undefined ? { operationEvidence: taken.evidence } : {}),
  }
}

// Nothing is sent again; a fresh observe that rejects, an abort included, rejects the dispatch.
async function withStaleBinding(
  adapter: PlatformAdapter,
  action: Action,
  context: CtrlDispatchContext,
  routed: RoutedVerdict,
  issue: IssueObservation,
  statedTargets: StatedTargets | undefined,
): Promise<CtrlDispatchVerdict> {
  if (!('bindingRef' in routed)) return routed
  const { bindingRef, outcome, rowText, ...refused } = routed
  const staleBinding = await observeStaleBinding(adapter, action, context, issue, statedTargets)
  const binding = staleBindingBlock(outcome, bindingRef, staleBinding.proposal, rowText)
  const result = { ...refused.result, metadata: { ...refused.result.metadata, binding } }
  if (outcome === 'ref-unresolved') {
    return { ...refused, reason: 'ref-unresolved', result, staleBinding }
  }
  return { ...refused, reason: 'stale-ref', cause: outcome, result, staleBinding }
}

const OPEN_APP_ON_WEB =
  "openApp is not executable on web — use navigate(url) with the target app's web address instead."

const loopOnlyVerb = (verb: Action['type']): string =>
  `${verb} is not dispatched by the control core: the run loop answers it. Nothing was sent.`

const notAVerb = (verb: string): string =>
  `${verb} is not a verb of the action catalog. Nothing was sent.`

type CoreVerb = {
  [K in keyof typeof VERB_ROUTES]: (typeof VERB_ROUTES)[K] extends 'core' ? K : never
}[keyof typeof VERB_ROUTES]

type CoreHandler = (
  adapter: PlatformAdapter,
  action: Action,
  context: CtrlDispatchContext,
  statedRowWords?: StatedRowWords,
) => Promise<RoutedVerdict>

const CORE_HANDLERS: Record<CoreVerb, CoreHandler> = {
  assertValue: dispatchAssertValue,
  uniqueValue: (_adapter, action, context) => dispatchUniqueValue(action, context),
  storageState: dispatchStorageState,
  // The variable sink answers it inside send.
  setVariable: async (adapter, action, context) => (await send(adapter, action, context)).verdict,
}

function refuse(reason: PlainRefusalReason, sentence: string): RoutedVerdict {
  return { status: 'refused', reason, result: { success: false, error: sentence }, error: sentence }
}

async function route(
  adapter: PlatformAdapter,
  action: Action,
  context: CtrlDispatchContext,
  statedRowWords: StatedRowWords | undefined,
): Promise<RoutedVerdict> {
  const verbRoute: CtrlVerbRoute = VERB_ROUTES[action.type]
  switch (verbRoute) {
    case 'loop-only':
      return refuse('loop-only-verb', loopOnlyVerb(action.type))
    case 'core':
      return await CORE_HANDLERS[action.type as CoreVerb](
        adapter,
        action,
        context,
        statedRowWords,
      )
    case 'adapter':
      if (action.type === 'openApp' && adapter.platform === 'web') {
        return refuse('verb-not-on-platform', OPEN_APP_ON_WEB)
      }
      return await dispatchAction(adapter, action, context, statedRowWords)
  }
}

// Judged on the settled screen handed in, never a live probe; no screen means no judgement.
// A value the skip read is written masked.
async function dispatchAction(
  adapter: PlatformAdapter,
  action: Action,
  context: CtrlDispatchContext,
  statedRowWords: StatedRowWords | undefined,
): Promise<RoutedVerdict> {
  const noop = context.screen !== undefined
    ? desiredStateSatisfied(action, context.screen, context.secretRedactor)
    : undefined
  if (noop !== undefined) {
    const currentState = noop.property === 'value'
      ? redactSecretValue(noop.currentState, context.secretRedactor)
      : noop.currentState
    return {
      status: 'no-op',
      result: {
        success: false,
        metadata: { idempotentNoop: { ...noop, currentState, inputSent: false } },
      },
    }
  }
  return (await send(adapter, action, context, statedRowWords)).verdict
}

// The adapter reads once and the core compares; judged on the raw read, recorded masked.
async function dispatchAssertValue(
  adapter: PlatformAdapter,
  action: Action,
  context: CtrlDispatchContext,
  statedRowWords?: StatedRowWords,
): Promise<RoutedVerdict> {
  const sent = await send(adapter, action, context, statedRowWords)
  if (!sent.verdict.result.success) return sent.verdict
  const mask = (value: string) => redactSecretValue(value, context.secretRedactor)
  const av = action as { source?: unknown; expr?: unknown; op?: unknown }
  const source = typeof av.source === 'string'
    ? av.source
    : (av.expr !== undefined ? 'expr' : 'unknown')
  const plannedExpected = (action as { expected?: unknown }).expected
  const expected = typeof plannedExpected === 'string'
    ? resolveSecretTemplatesInValue(plannedExpected, context.secretStore)
    : undefined
  const judged = assertValueReadText(source, sent.read)
  const outcome = compareAssertValue({
    source, op: av.op as AssertValueOp, expected, actual: judged.actual,
    ...(judged.entries !== undefined ? { entries: judged.entries } : {}),
  })
  const maskedRead = redactSecretValue(sent.read, context.secretRedactor)
  const maskedActual = assertValueReadText(source, maskedRead).actual
  const recordedActual = typeof maskedActual === 'string' ? mask(maskedActual) : maskedActual
  const recordedOutcome: AssertValueResult = {
    source: mask(outcome.source),
    op: mask(outcome.op) as AssertValueOp,
    passed: outcome.passed,
    ...(outcome.expected !== undefined ? { expected: mask(outcome.expected) } : {}),
    ...(recordedActual !== undefined ? { actual: recordedActual } : {}),
  }
  context.recorder?.recordAssertOutcome(recordedOutcome)
  const metadata = { assertValueOutcome: recordedOutcome }
  if (recordedOutcome.passed) {
    return { status: 'dispatched', result: { success: true, metadata } }
  }
  const failMsg =
    `assertValue on source "${recordedOutcome.source}" (${recordedOutcome.op}) did not hold — `
    + 're-observe or declare the step failed via stepFailed.'
  return { status: 'failed', result: { success: false, error: failMsg, metadata }, error: failMsg }
}

// Cache replay re-enters this branch and mints a fresh value, because it must be unique.
async function dispatchUniqueValue(
  action: Action,
  context: CtrlDispatchContext,
): Promise<RoutedVerdict> {
  const prefix = String((action as { prefix?: unknown }).prefix ?? '')
  const generator = context.uniqueValueGenerator ?? defaultUniqueValueGenerator
  const minted = mintUniqueValue({ prefix }, generator)
  const uv = readUniqueValueMeta(minted)
  if (uv && context.workingMemory) {
    const { sink, actionIndex } = context.workingMemory
    sink.capture(
      [{
        key: redactSecretValue(prefix, context.secretRedactor),
        value: redactSecretValue(uv.value, context.secretRedactor),
        kind: 'extracted-value',
        provenance: 'toolResult',
        stepIndex: actionIndex,
      }],
      { step: actionIndex },
    )
  }
  return { status: 'dispatched', result: minted }
}

const STORAGE_STATE_UNAVAILABLE =
  'storageState persistence unavailable: no storage-state store is bound to this run.'

// The blob goes on the executed action only; a result carries the name and the fingerprint.
async function dispatchStorageState(
  adapter: PlatformAdapter,
  action: Action,
  context: CtrlDispatchContext,
): Promise<RoutedVerdict> {
  const planned = action as { op?: unknown; name?: unknown }
  const name = String(planned.name ?? '')
  const mask = (value: string) => redactSecretValue(value, context.secretRedactor)
  const unavailable: RoutedVerdict = {
    status: 'refused',
    reason: 'storage-state-unavailable',
    result: { success: false, error: STORAGE_STATE_UNAVAILABLE },
    error: STORAGE_STATE_UNAVAILABLE,
  }
  if (!context.storageState) return unavailable
  if (planned.op === 'save') {
    const read = (await send(adapter, action, context)).verdict
    if (!read.result.success) return read
    const ref = await context.storageState.save(name, read.result.data)
    const storageState = { name: mask(ref.name), fingerprint: mask(ref.fingerprint) }
    return { status: 'dispatched', result: { success: true, metadata: { storageState } } }
  }
  const blob = await context.storageState.load(name)
  if (blob === undefined) {
    const missing =
      `storageState "${mask(name)}" not found under the run's .agent-qa/storage-states directory.`
    return {
      status: 'refused',
      reason: 'storage-state-not-found',
      result: { success: false, error: missing },
      error: missing,
    }
  }
  const executed = {
    ...(action as unknown as Record<string, unknown>),
    state: blob,
  } as unknown as Action
  const read = (await send(adapter, executed, context)).verdict
  const result: ActionResult = read.result.success
    ? { success: true, metadata: { storageState: { name: mask(name) } } }
    : { success: false, ...(read.result.error !== undefined ? { error: read.result.error } : {}) }
  return { ...read, result }
}

// Object reads stringify as JSON so `contains` can match; a network read is judged per entry.
function assertValueReadText(
  source: string,
  value: unknown,
): { actual?: string | null; entries?: string[] } {
  const entries = source === 'network' && Array.isArray(value)
    ? value.map((entry) => JSON.stringify(entry))
    : undefined
  const actual = value === undefined || entries?.length === 0
    ? undefined
    : value === null ? null
      : typeof value === 'object' ? JSON.stringify(value) : String(value)
  return {
    ...(actual !== undefined ? { actual } : {}),
    ...(entries !== undefined ? { entries } : {}),
  }
}
