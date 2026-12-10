import { expectTypeOf, test } from 'vitest'

import type {
  BindingOutcome,
  BlockedTargetReason,
  OperationEvidence,
} from '@vostride/agent-qa-schema'

import type {
  CtrlDecider,
  CtrlDispatchResult,
  CtrlObservation,
  CtrlRefusalReason,
  CtrlStaleBinding,
  CtrlStaleBindingReason,
  CtrlStaleRefCause,
  CtrlStatus,
  CtrlVerification,
} from '../status.js'

test('passed is not a status', () => {
  expectTypeOf<'passed'>().not.toExtend<CtrlStatus>()
})

test('a result narrowed to refused has a refusal reason', () => {
  const readReason = (result: CtrlDispatchResult) => {
    if (result.status === 'refused') {
      expectTypeOf(result.reason).toEqualTypeOf<CtrlRefusalReason>()
    }
  }
  void readReason
})

test('a result that carries a stale binding has its reason and a fresh observation', () => {
  const readStaleBinding = (result: CtrlDispatchResult) => {
    if ('staleBinding' in result) {
      expectTypeOf(result.reason).toEqualTypeOf<CtrlStaleBindingReason>()
      expectTypeOf(result.staleBinding.observation).toEqualTypeOf<CtrlObservation>()
    }
  }
  void readStaleBinding
})

test('a stale-ref result names one of the four stale outcomes as its cause', () => {
  type StaleRef = Extract<CtrlDispatchResult, { reason: 'stale-ref' }>
  expectTypeOf<StaleRef['cause']>().toEqualTypeOf<CtrlStaleRefCause>()
  expectTypeOf<StaleRef['staleBinding']>().toEqualTypeOf<CtrlStaleBinding>()
  expectTypeOf<CtrlStaleRefCause>().toEqualTypeOf<Exclude<BindingOutcome, 'ref-unresolved'>>()
})

test('a ref-unresolved result carries a stale binding and no cause', () => {
  type Unresolved = Extract<CtrlDispatchResult, { reason: 'ref-unresolved' }>
  expectTypeOf<Unresolved['staleBinding']>().toEqualTypeOf<CtrlStaleBinding>()
  expectTypeOf<Unresolved>().not.toHaveProperty('cause')
})

test('a refused result that carries no stale binding has none of the stale-binding reasons', () => {
  const readReason = (result: CtrlDispatchResult) => {
    if (result.status === 'refused' && !('staleBinding' in result)) {
      expectTypeOf(result.reason)
        .toEqualTypeOf<Exclude<CtrlRefusalReason, CtrlStaleBindingReason>>()
      expectTypeOf<Extract<typeof result.reason, CtrlStaleBindingReason>>().toBeNever()
      expectTypeOf<Extract<typeof result.reason, BindingOutcome>>().toBeNever()
    }
  }
  void readReason
})

test('a plain refusal other than a blocked target has neither a cause nor a stale binding', () => {
  type Plain = Exclude<
    Extract<CtrlDispatchResult, { status: 'refused' }>,
    { staleBinding: CtrlStaleBinding } | { reason: 'target-blocked' }
  >
  expectTypeOf<Plain>().not.toHaveProperty('cause')
  expectTypeOf<Plain>().not.toHaveProperty('staleBinding')
  expectTypeOf<Extract<Plain['reason'], 'target-blocked'>>().toBeNever()
})

test('a target-blocked result names the blocked reason as its cause, with no stale binding', () => {
  type Blocked = Extract<CtrlDispatchResult, { reason: 'target-blocked' }>
  expectTypeOf<Blocked['status']>().toEqualTypeOf<'refused'>()
  expectTypeOf<Blocked['cause']>().toEqualTypeOf<BlockedTargetReason>()
  expectTypeOf<Blocked>().not.toHaveProperty('staleBinding')
})

test('a refusal of the gate or of the stated-target check is a plain refusal', () => {
  type Grounding =
    | 'target-mismatch'
    | 'descriptor-invalid'
    | 'descriptor-ambiguous'
    | 'descriptor-unresolved'
    | 'coordinates-out-of-bounds'
  type Plain = Exclude<
    Extract<CtrlDispatchResult, { status: 'refused' }>,
    { staleBinding: CtrlStaleBinding } | { reason: 'target-blocked' }
  >
  expectTypeOf<Grounding>().toExtend<CtrlRefusalReason>()
  expectTypeOf<Grounding>().toExtend<Plain['reason']>()
})

test('a refusal of the coordinate rule is a plain refusal', () => {
  type Coordinates =
    | 'coordinate-observation-missing'
    | 'coordinate-observation-stale'
    | 'coordinate-transform-missing'
  type Plain = Exclude<
    Extract<CtrlDispatchResult, { status: 'refused' }>,
    { staleBinding: CtrlStaleBinding } | { reason: 'target-blocked' }
  >
  expectTypeOf<Coordinates>().toExtend<CtrlRefusalReason>()
  expectTypeOf<Coordinates>().toExtend<Plain['reason']>()
})

test('a send cut short before any input is a plain refusal', () => {
  type Plain = Exclude<
    Extract<CtrlDispatchResult, { status: 'refused' }>,
    { staleBinding: CtrlStaleBinding } | { reason: 'target-blocked' }
  >
  expectTypeOf<'cancelled-before-input'>().toExtend<CtrlRefusalReason>()
  expectTypeOf<'cancelled-before-input'>().toExtend<Plain['reason']>()
})

test('a result with any other status has no reason', () => {
  const readReason = (result: CtrlDispatchResult) => {
    if (result.status !== 'refused') {
      expectTypeOf(result).not.toHaveProperty('reason')
    }
  }
  void readReason
  expectTypeOf<Exclude<CtrlDispatchResult, { status: 'refused' }>>().not.toHaveProperty('reason')
})

test('both arms of a result accept operation evidence', () => {
  expectTypeOf<Extract<CtrlDispatchResult, { status: 'refused' }>>()
    .toHaveProperty('operationEvidence')
    .toEqualTypeOf<OperationEvidence | undefined>()
  expectTypeOf<Exclude<CtrlDispatchResult, { status: 'refused' }>>()
    .toHaveProperty('operationEvidence')
    .toEqualTypeOf<OperationEvidence | undefined>()
})

test('a result names its decider and its verification', () => {
  expectTypeOf<CtrlDispatchResult['decidedBy']>().toEqualTypeOf<CtrlDecider>()
  expectTypeOf<CtrlDispatchResult['verification']>().toEqualTypeOf<CtrlVerification>()
})
