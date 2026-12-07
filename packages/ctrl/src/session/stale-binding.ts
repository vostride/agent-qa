import type { Action, BindingOutcomeMeta } from '@vostride/agent-qa-schema'

import type { PlatformAdapter } from '../adapter/platform.js'
import {
  BINDING_LANES,
  proposeBinding,
  type BindingProposal,
} from '../grounding/binding-proposal.js'
import { redactSecretValue } from '../secrets.js'
import type { CtrlStaleBindingVerdict } from './dispatch.js'
import { observe } from './observe.js'
import type { CtrlDispatchContext, CtrlStaleBinding, CtrlStaleBindingReason } from './status.js'

// The proposal is matched on the observation it is returned with, never on another.
export async function observeStaleBinding(
  adapter: PlatformAdapter,
  action: Action,
  context: CtrlDispatchContext,
  nextId: () => string,
): Promise<CtrlStaleBinding> {
  const asked = context.staleBindingObserve
  const observation = await observe(
    adapter,
    {
      settle: asked?.settle,
      screenshot: asked?.screenshot,
      deadline: context.deadline,
      signal: context.signal,
      secretRedactor: context.secretRedactor,
    },
    nextId,
  )
  const proposal = proposeBinding(action, context.screen?.elements, observation.state.elements)
  return { observation, proposal }
}

export function staleBindingBlock(
  outcome: CtrlStaleBindingReason,
  ref: string,
  proposal: BindingProposal,
): BindingOutcomeMeta {
  return {
    outcome,
    ref,
    inputSent: false,
    ...(proposal.kind === 'proposed' ? { proposal: { ...proposal.refs } } : {}),
    ...(proposal.kind === 'none' ? { heal: proposal.why } : {}),
  }
}

function firstRef(action: Action): string | undefined {
  for (const lane of BINDING_LANES) {
    const ref: unknown = Reflect.get(action, lane)
    if (typeof ref === 'string' && ref !== '') return ref
  }
  return undefined
}

// Nothing reaches the adapter's execute and nothing is debited. The block names the ref the
// caller says missed, or the action's first ref when it names none; with no ref there is no block.
export async function reportRefMiss(
  adapter: PlatformAdapter,
  action: Action,
  miss: { error: string; ref?: string },
  context: CtrlDispatchContext,
  nextId: () => string,
): Promise<CtrlStaleBindingVerdict> {
  const error = redactSecretValue(miss.error, context.secretRedactor)
  const staleBinding = await observeStaleBinding(adapter, action, context, nextId)
  const missed = miss.ref !== undefined && miss.ref !== '' ? miss.ref : firstRef(action)
  const metadata = missed !== undefined
    ? {
        binding: staleBindingBlock(
          'ref-unresolved',
          redactSecretValue(missed, context.secretRedactor),
          staleBinding.proposal,
        ),
      }
    : undefined
  return {
    status: 'refused',
    reason: 'ref-unresolved',
    result: { success: false, error, ...(metadata !== undefined ? { metadata } : {}) },
    error,
    staleBinding,
  }
}
