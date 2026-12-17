import type {
  BindingOutcome,
  BlockedTargetReason,
  ImageComparison,
  ObservedNode,
  OperationEvidence,
  ScreenState,
  ScreenStateMetadataBase,
  WorkingMemoryEntry,
} from '@vostride/agent-qa-schema'

import type { ActionResult } from '../action-result.js'
import type { ObservedFrameFacts, WindowMeasurements } from '../adapter/platform.js'
import type { AssertValueResult } from '../compound/assert-value.js'
import type { UniqueValueGenerator } from '../compound/dispatch-mint.js'
import type { BindingProposal } from '../grounding/binding-proposal.js'
import type { NameAsShown } from '../grounding/matcher.js'
import type { StatedTargets } from '../grounding/stated-target.js'
import type { CtrlLoaded, CtrlNotLoaded } from '../reads/coverage.js'
import type { SecretRedactorPort, SecretResolver } from '../secrets.js'
import type { StorageStatePort } from '../storage-state/port.js'

// `refused`: nothing was sent. `failed`: input was attempted and went wrong. `outcome-unknown`:
// input may have reached the app and the result is not known. Never `passed`.
export type CtrlStatus = 'dispatched' | 'no-op' | 'refused' | 'failed' | 'outcome-unknown'

export type CtrlDecider = 'caller' | 'agent-qa-loop'

export type CtrlVerification = 'none' | 'verifier'

// The stored binding outcomes that mean a ref went stale between observation and dispatch.
export type CtrlStaleRefCause = Exclude<BindingOutcome, 'ref-unresolved'>

export type CtrlStaleBindingReason = 'stale-ref' | 'ref-unresolved'

export type CtrlRefusalReason =
  | CtrlStaleBindingReason
  | 'literal-secret-marker'
  | 'unresolved-secret'
  | 'upload-path-unresolved'
  | 'storage-state-unavailable'
  | 'storage-state-not-found'
  | 'fill-refused'
  | 'target-blocked'
  | 'shell-unavailable'
  | 'verb-not-on-platform'
  | 'unknown-verb'
  | 'loop-only-verb'
  | 'target-mismatch'
  | 'descriptor-invalid'
  | 'descriptor-ambiguous'
  | 'descriptor-unresolved'
  | 'coordinates-out-of-bounds'
  | 'coordinate-observation-missing'
  | 'coordinate-observation-stale'
  | 'coordinate-transform-missing'
  | 'cancelled-before-input'

interface CtrlDispatchFacts {
  decidedBy: CtrlDecider
  verification: CtrlVerification
  result: ActionResult
  error?: string
  // Typed and masked; `result` holds no raw download or clipboard key.
  operationEvidence?: OperationEvidence
}

export interface CtrlStaleBinding {
  observation: CtrlObservation
  proposal: BindingProposal
}

export type CtrlDispatchResult =
  | (CtrlDispatchFacts & { status: Exclude<CtrlStatus, 'refused'> })
  | (CtrlDispatchFacts & {
      status: 'refused'
      reason: Exclude<CtrlRefusalReason, CtrlStaleBindingReason | 'target-blocked'>
    })
  | (CtrlDispatchFacts & {
      status: 'refused'
      reason: 'target-blocked'
      cause: BlockedTargetReason
    })
  | (CtrlDispatchFacts & {
      status: 'refused'
      reason: 'stale-ref'
      cause: CtrlStaleRefCause
      staleBinding: CtrlStaleBinding
    })
  | (CtrlDispatchFacts & {
      status: 'refused'
      reason: 'ref-unresolved'
      staleBinding: CtrlStaleBinding
    })

export type CtrlStaleBindingResult = Extract<CtrlDispatchResult, { staleBinding: CtrlStaleBinding }>

export interface CtrlObserveOptions {
  // Absent, the adapter is observed once.
  settle?: { maxPolls: number; intervalMs: number }
  // Taken after the last observe, when the adapter can.
  screenshot?: boolean
  // performance.now() basis; absent or 0 means no deadline.
  deadline?: number
  signal?: AbortSignal
  // Absent, values are returned as read.
  secretRedactor?: SecretRedactorPort
}

export interface CtrlObservation {
  id: string
  state: ScreenState
  hash: string
  capturedAt: number
  refMode: 'stable' | 'per-observation'
  viewport: { width: number; height: number }
  reader?: string
  frames?: readonly ObservedFrameFacts[]
  measured?: WindowMeasurements
  loaded: CtrlLoaded
  notLoaded?: readonly CtrlNotLoaded[]
  settled: boolean
  unchanged: boolean
  sameAs?: string
  screenshot?: Buffer
  imageCapturedAt?: number
  transform?: CtrlInputTransform
  imageComparison?: ImageComparison
  // The whole snapshot tree of `state`, when the adapter keeps one.
  fullTree?: readonly ObservedNode[]
}

// How a point read off an observation maps to the device's input units.
export interface CtrlInputTransform {
  coordSpace: ScreenStateMetadataBase['coordSpace']
  scaleX: number
  scaleY: number
  offsetX: number
  offsetY: number
}

export interface CtrlAssertRecorder {
  recordAssertOutcome(outcome: AssertValueResult): void
}

export interface CtrlWorkingMemorySink {
  capture(entries: readonly WorkingMemoryEntry[], ctx?: { test?: number; step?: number }): void
}

export interface CtrlActionMeter {
  tryDebitAction(): boolean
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
  uniqueValueGenerator?: UniqueValueGenerator
  // actionIndex is the sub-action's index in its step.
  workingMemory?: { sink: CtrlWorkingMemorySink; actionIndex: number }
  // Absent, a storage-state action is refused.
  storageState?: StorageStatePort
  // The settled screen the gate, the stated-target check and the row decision run on and the desired
  // state is judged on; absent, the first three run on the session's latest observation and the
  // desired state is not judged.
  screen?: ScreenState
  // Absent, a name is compared as stated and decoded only.
  nameAsShown?: NameAsShown
  // Absent, only a target the action still carries is judged.
  statedTargets?: StatedTargets
  // Absent, nothing is debited.
  meter?: CtrlActionMeter
  // The observation the action was planned on; absent, a coordinate action is refused.
  observationId?: string
  // Absent, a coordinate action is refused.
  transform?: CtrlInputTransform
  // How to observe after a binding block or a ref miss; absent, the screen is observed once with no
  // screenshot.
  staleBindingObserve?: { settle?: { maxPolls: number; intervalMs: number }; screenshot?: boolean }
}
