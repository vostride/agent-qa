import type { BindingOutcome } from '@vostride/agent-qa-schema'

import type { ActionResult } from '../action-result.js'
import type { AssertValueResult } from '../compound/assert-value.js'
import type { SecretRedactorPort, SecretResolver } from '../secrets.js'

// `refused`: nothing was sent. `failed`: input was attempted and went wrong. Never `passed`.
export type CtrlStatus = 'dispatched' | 'no-op' | 'refused' | 'failed' | 'outcome-unknown'

export type CtrlDecider = 'caller' | 'agent-qa-loop'

export type CtrlVerification = 'none' | 'verifier'

export type CtrlRefusalReason =
  | BindingOutcome
  | 'literal-secret-marker'
  | 'unresolved-secret'
  | 'upload-path-unresolved'
  | 'storage-state-unavailable'
  | 'storage-state-not-found'
  | 'fill-refused'
  | 'shell-unavailable'

interface CtrlDispatchFacts {
  decidedBy: CtrlDecider
  verification: CtrlVerification
  result: ActionResult
  error?: string
}

export type CtrlDispatchResult =
  | (CtrlDispatchFacts & { status: Exclude<CtrlStatus, 'refused'> })
  | (CtrlDispatchFacts & { status: 'refused'; reason: CtrlRefusalReason })

export interface CtrlAssertRecorder {
  recordAssertOutcome(outcome: AssertValueResult): void
}

export interface CtrlDispatchContext {
  decidedBy: CtrlDecider
  // performance.now() basis; absent or 0 means no deadline.
  deadline?: number
  signal?: AbortSignal
  secretStore?: SecretResolver
  secretRedactor?: SecretRedactorPort
  onSetVariable?: (name: string, value: string) => void
  resolveUploadPath?: (rawPath: string) => string
  recorder?: CtrlAssertRecorder
}
