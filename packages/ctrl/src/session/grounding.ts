import type { Action, ElementInfo, ScreenState, TargetRefusalMeta } from '@vostride/agent-qa-schema'

import type { ExecuteOptions } from '../adapter/platform.js'
import { BINDING_LANES } from '../grounding/binding-proposal.js'
import { groundActionPlan } from '../grounding/gate.js'
import type { NameAsShown } from '../grounding/matcher.js'
import { statedRowWordsFor } from '../grounding/row-text.js'
import {
  judgeStatedTarget,
  renderTargetMismatch,
  type StatedTarget,
  type StatedTargetLane,
  type StatedTargets,
  type TargetIdentity,
  type TargetMismatchReason,
} from '../grounding/stated-target.js'
import { redactSecretValue } from '../secrets.js'
import type { GroundingErrorCode } from '../tools/errors.js'
import { APP_TEXT_CAP } from './app-text.js'
import type { RoutedVerdict } from './dispatch.js'
import { firstRef } from './stale-binding.js'
import type { CtrlDispatchContext, CtrlRefusalReason } from './status.js'

export type StatedRowWords = NonNullable<ExecuteOptions['statedRowWords']>

export type Grounding =
  | {
      kind: 'grounded'
      action: Action
      statedTargets?: StatedTargets
      statedRowWords?: StatedRowWords
    }
  | { kind: 'refused'; verdict: RoutedVerdict }

type GateRefusalReason = Extract<
  CtrlRefusalReason,
  | 'descriptor-invalid'
  | 'descriptor-ambiguous'
  | 'descriptor-unresolved'
  | 'coordinates-out-of-bounds'
>

// A ref the gate cannot find takes the stale-binding arm instead.
const GATE_REFUSAL_REASONS: Record<
  Exclude<GroundingErrorCode, 'ref_not_in_snapshot'>,
  GateRefusalReason
> = {
  schema_invalid: 'descriptor-invalid',
  descriptor_invalid: 'descriptor-invalid',
  descriptor_ambiguous: 'descriptor-ambiguous',
  descriptor_unresolved: 'descriptor-unresolved',
  coords_out_of_bounds: 'coordinates-out-of-bounds',
}

// Pure over the screen it is handed: nothing reaches the adapter and nothing is debited here.
export function groundBeforeDispatch(
  action: Action,
  context: CtrlDispatchContext,
  screen: ScreenState,
): Grounding {
  const mask = (value: string) => redactSecretValue(value, context.secretRedactor)
  const gate = groundActionPlan({
    toolName: action.type,
    action: action as unknown as Record<string, unknown>,
    screenState: screen,
    options: { nameAsShown: context.nameAsShown },
  })
  if (!gate.ok) {
    const error = mask(gate.error.message)
    const result = { success: false, error }
    const { code } = gate.error
    if (code === 'ref_not_in_snapshot') {
      const missed = gate.error.ref ?? firstRef(action) ?? ''
      const verdict: RoutedVerdict = {
        status: 'refused',
        outcome: 'ref-unresolved',
        result,
        error,
        bindingRef: mask(missed),
      }
      return { kind: 'refused', verdict }
    }
    const reason = GATE_REFUSAL_REASONS[code]
    return { kind: 'refused', verdict: { status: 'refused', reason, result, error } }
  }
  const grounded = gate.action as unknown as Action
  const statedTargets = context.statedTargets ?? gate.statedTargets
  if (statedTargets !== undefined) {
    const refusal = judgeStatedTargets(
      statedTargets,
      grounded,
      screen.elements,
      mask,
      screen.platform !== 'web',
      context.nameAsShown,
    )
    if (refusal !== undefined) {
      const { message, block } = refusal
      return {
        kind: 'refused',
        verdict: {
          status: 'refused',
          reason: 'target-mismatch',
          result: { success: false, error: message, metadata: { targetRefusal: block } },
          error: message,
        },
      }
    }
  }
  const statedRowWords = statedTargets
    ? statedRowWordsOf(statedTargets, grounded, screen.elements)
    : undefined
  return {
    kind: 'grounded',
    action: grounded,
    ...(statedTargets ? { statedTargets } : {}),
    ...(statedRowWords ? { statedRowWords } : {}),
  }
}

// Only the lanes whose words name exactly one row of the screen, and that row their element's own.
function statedRowWordsOf(
  statedTargets: StatedTargets,
  action: Action,
  elements: readonly ElementInfo[],
): StatedRowWords | undefined {
  const words: StatedRowWords = {}
  for (const lane of BINDING_LANES) {
    const ref: unknown = Reflect.get(action, lane)
    if (typeof ref !== 'string') continue
    const element = elements.find((candidate) => candidate.ref === ref)
    if (element === undefined) continue
    const used = statedRowWordsFor(element, elements, statedTargets[lane]?.row)
    if (used !== undefined) words[lane] = used
  }
  return Object.keys(words).length > 0 ? words : undefined
}

type TargetRefusal = { message: string; block: TargetRefusalMeta }

// The first lane whose stated target clearly contradicts its ref's element; identities scrubbed.
// On web a field's value is not read as its name: the tree prints the value apart from the name,
// and a stated name that shares a word only with what a field holds does not say which field.
function judgeStatedTargets(
  statedTargets: StatedTargets,
  action: Action,
  elements: readonly ElementInfo[],
  scrub: (value: string) => string,
  readValue: boolean,
  nameAsShown?: NameAsShown,
): TargetRefusal | undefined {
  for (const lane of BINDING_LANES) {
    const stated = statedTargets[lane]
    const ref = (action as unknown as Record<string, unknown>)[lane]
    if (stated === undefined || typeof ref !== 'string') continue
    const element = elements.find((candidate) => candidate.ref === ref)
    if (element === undefined) continue
    const refusal = judgeLane(lane, ref, stated, element, elements, scrub, readValue, nameAsShown)
    if (refusal !== undefined) return refusal
  }
  return undefined
}

function judgeLane(
  lane: StatedTargetLane,
  ref: string,
  stated: StatedTarget,
  element: ElementInfo,
  elements: readonly ElementInfo[],
  scrub: (value: string) => string,
  readValue: boolean,
  nameAsShown?: NameAsShown,
): TargetRefusal | undefined {
  const judgement = judgeStatedTarget(stated, element, elements, { readValue, nameAsShown })
  if (judgement.verdict === 'agrees') return undefined
  const statedIdentity: TargetIdentity = {
    ...(stated.role !== undefined ? { role: scrub(stated.role) } : {}),
    name: scrub(stated.name),
    ...(stated.row !== undefined ? { row: scrub(stated.row) } : {}),
  }
  const observedIdentity: TargetIdentity = {
    role: scrub(element.role),
    name: scrub(element.name),
    ...(judgement.observedRow !== undefined
      ? { row: scrub(judgement.observedRow).slice(0, APP_TEXT_CAP) }
      : {}),
  }
  const reasons: TargetMismatchReason[] = [...judgement.reasons]
  const block: TargetRefusalMeta = {
    kind: 'target-mismatch',
    lane,
    path: 'live',
    stated: statedIdentity,
    observed: observedIdentity,
    reasons,
    rowStated: judgement.rowStated,
    inputSent: false,
  }
  const message = renderTargetMismatch(
    { lane, ref, stated: statedIdentity, observed: observedIdentity, reasons },
    scrub,
  )
  return { message: scrub(message), block }
}
