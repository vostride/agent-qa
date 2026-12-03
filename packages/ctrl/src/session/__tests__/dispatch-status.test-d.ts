import { expectTypeOf, test } from 'vitest'

import type { OperationEvidence } from '@vostride/agent-qa-schema'

import type {
  CtrlDecider,
  CtrlDispatchResult,
  CtrlObservation,
  CtrlRefusalReason,
  CtrlStaleBindingReason,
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

test('a refused result that carries no stale binding has none of the stale-binding reasons', () => {
  const readReason = (result: CtrlDispatchResult) => {
    if (result.status === 'refused' && !('staleBinding' in result)) {
      expectTypeOf(result.reason)
        .toEqualTypeOf<Exclude<CtrlRefusalReason, CtrlStaleBindingReason>>()
      expectTypeOf<Extract<typeof result.reason, CtrlStaleBindingReason>>().toBeNever()
    }
  }
  void readReason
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
