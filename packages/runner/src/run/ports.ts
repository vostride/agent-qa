// Type-only and storage-neutral; the one exported value bounds the post-verdict port.

import type {
  PostProcessingDisposition,
  RunEventEnvelope,
  RunId,
  RunStatus,
  ScopeKey,
  ExecutionContext,
  CompletedRunHandoff,
  HookStartedPayload,
  HookFinishedPayload,
  DeclaredModelProfile,
  ModelIdentity,
  QuarantineAppliedEntry,
  PlannerLimitsRecord,
  TestRetryScheduledPayload,
  RunArtifactStageInput,
  RunArtifactFinalizeInput,
  RemoteProgressPayload,
} from '@vostride/agent-qa-schema'
import type { EarlierAttempt, TestResult } from '../result.js'
import type { EvidenceArtifactStorePort, LoopEventEmitPort, SecretRedactorPort } from '../loop/ports.js'
import type { HookDefinition, HookResult } from '../hooks/types.js'
import type { LiveStreamCapability, RuntimeAuthStateConfig } from '@vostride/agent-qa-ctrl/adapter'
import type { RunTimerPort } from '@vostride/agent-qa-ctrl/adapter'
import type { ConfigDigests } from './config-digests.js'

export type {
  StepModelAttempt,
  StepModelBinding,
  StepModelCallEvent,
  StepModelCallReport,
  StepModelConsumers,
  StepModelObservation,
  StepModelRoleFacts,
  StepModelScope,
  StepModelScopeFactory,
  StepModelScopeKey,
  StepModelScopeOptions,
  StepModelSnapshot,
} from './step-model-ports.js'
export type { ConfigDigests } from './config-digests.js'

// One GET at the CLI root; every probe failure arrives as a value and never aborts the run.
export interface BaselineProbeResult {
  status?: number
  elapsedMs: number
  error?: string
}

// Both legs are sync and fire-and-forget; an append throw degrades the bus to memory-only.
export interface EventLogPort {
  append(envelope: RunEventEnvelope): void
  read(fromSeq: number): RunEventEnvelope[]
}

// Secret values also filter hook output variables; sandbox redaction stays inside the impl.
export interface HookExecuteOptions {
  env: Record<string, string>
  secretEnv: Record<string, string>
  secretRedactor?: SecretRedactorPort
  authState?: RuntimeAuthStateConfig
}

// A per-hook timeout resolves a failed result, never a throw; fail-fast skips rely on it.
export interface HookExecutorPort {
  execute(hook: HookDefinition, opts: HookExecuteOptions): Promise<HookResult>
}

// Sync persist of the one handoff at run end; a failure warns and never gates the verdict.
export interface HandoffStorePort {
  save(handoff: CompletedRunHandoff): void
}

// Markers come from the assembled RunConfig, never ambient state; absent stays absent.
export interface PostVerdictStepInput {
  readonly runId: RunId
  readonly verdict: RunStatus
  readonly gateRun?: true
  readonly excludedFromOutcomes?: true
}

// When the consult cannot decide, `detached` plus a named `runWarning` carries the cause.
export interface PostVerdictOutcome {
  readonly disposition: PostProcessingDisposition
  readonly warning?: { readonly code: string; readonly message: string }
}

// The host owns the lease; a throw, overrun or absent port yields `detached` and a named warning.
export interface PostVerdictPort {
  run(input: PostVerdictStepInput): Promise<PostVerdictOutcome>
}

// A busy enqueue can stall, and without this bound `runFinished` and `done` slide behind it.
export const POST_VERDICT_STEP_BUDGET_MS = 5_000

// Sync and fire-and-forget; a staged artifact survives a crash because finalize merges later.
export interface RunArtifactStorePort {
  stage(document: RunArtifactStageInput): void
  finalize(patch: RunArtifactFinalizeInput): void
}

export type { RunTimerPort } from '@vostride/agent-qa-ctrl/adapter'

// A failed member skips the rest of its `failFastGroup`; the shell derives the index itself.
export interface RunMemberDescriptor {
  testId: string
  testIndex?: number
  name: string
  failFastGroup?: string
  // Checkout-independent identity, because the committed quarantine ledger matches it with `===`.
  filePath: string
  // Optional parity fields for reporters; absent values are omitted from the payload.
  suiteId?: string
  suiteName?: string
  suiteIndex?: number
  suiteTotal?: number
  totalSteps?: number
  // The raw authored step texts, the same `memberStepText` announces; the shell masks them.
  stepTexts?: readonly string[]
  // Per member, because members may name different targets; absent means no probe applies.
  baselineProbe?: BaselineProbeResult
  // Members sharing a lane share a resource, so the pool runs them one at a time in index order.
  exclusiveLane?: string
}

// The shell binds `runId`, `testIndex` and masking; `loopEmitFor` curries `stepIndex`.
export interface MemberEventSink {
  stepStarted(input: { stepIndex: number; stepText: string }): void
  loopEmitFor(stepIndex: number): LoopEventEmitPort
  // Each leg goes through its projection and the sink mask, never a raw `bus.publish`.
  hookStarted(input: HookStartedPayload): void
  hookFinished(input: HookFinishedPayload): void
  testRetryScheduled(input: TestRetryScheduledPayload): void
}

/** Immutable member-start decision context used when the shell must synthesize step evidence. */
export interface MemberEvidenceContext {
  modelProfile?: DeclaredModelProfile
  verifierIdentity?: ModelIdentity
  toolSchemaDigest?: string
}

/** The per-member execution context threaded into the injected {@link MemberTestExecutor}. */
export interface MemberTestRunContext {
  /** Canonical shell identity. Legacy executors without a shell cannot certify scoped usage. */
  runId?: RunId
  abortSignal: AbortSignal
  testIndex: number
  events: MemberEventSink
  setEvidenceContext(context: MemberEvidenceContext): void
  // The shell's one store, threaded onto `LoopPorts.evidenceArtifacts`; absent, nothing persists.
  evidenceArtifacts?: EvidenceArtifactStorePort
  // `undefined` withdraws the producer; `fallback` takes over when the primary fails to start.
  registerLiveStream?(
    capability: LiveStreamCapability | undefined,
    fallback?: LiveStreamCapability,
  ): void
  // Set only for a member whose own latest run in this unit failed; every other member gets none.
  rerun?: MemberRerun
  // Records a masked `runWarning` on the run and changes no result; absent on a host with no shell.
  warn?(code: string, message: string): void
  // An attempt this member's own loop ended; the shell holds it whatever settles the member.
  keepEarlierAttempt?(entry: EarlierAttempt): void
}

// The attempt a member runs again in, and where its own latest run failed.
export interface MemberRerun {
  attempt: number
  previousFailureSummary?: string
}

// The CLI wraps core's `runTest` here, because core depends on runner and never the reverse.
export type MemberTestExecutor = (
  member: RunMemberDescriptor,
  ctx: MemberTestRunContext,
) => Promise<TestResult>

// The host's plugin progress, bound to a run's bus once it opens; the returned function detaches.
export interface RemoteProgressRelay {
  attach(publish: (payload: RemoteProgressPayload) => void): () => void
}

// A fail-fast group's retry count, and the host's restart of the group before its next attempt.
export interface GroupAttemptsPort {
  retriesFor(group: string): number
  restart(group: string): Promise<void>
}

// All optional: an absent leg means no persistence, memory-only telemetry or the default clock.
export interface RunPorts {
  handoffStore?: HandoffStorePort
  eventLog?: EventLogPort
  // Staged after `runStarted`, finalized before `runFinished`; absent, no artifact.json is written.
  runArtifactStore?: RunArtifactStorePort
  /**
   * The clock the post-verdict step's bound and the frame hub's bounds run on. It is NOT routed
   * into the bus heartbeat: the clocks stay apart so a fake timer drives those bounds
   * deterministically.
   */
  timer?: RunTimerPort
  // Constructed at the CLI root; the shell hands the same instance to every member.
  evidenceArtifacts?: EvidenceArtifactStorePort
  // A viewer's fault lands here, never on the bus; absent, it is reported nowhere.
  onSubscriberFault?: (code: string, message: string) => void
  // Awaited between artifact finalize and `runFinished`; absent means `detached` with no warning.
  postVerdict?: PostVerdictPort
  // Attached after `runStarted` and detached before `verdict`, so it never meets a closed bus.
  remoteProgress?: RemoteProgressRelay
}

// `startRun` never touches fs or providers, so nothing fs- or provider-shaped belongs here.
export interface RunConfig {
  runId: RunId
  scope: ScopeKey
  executionContext: ExecutionContext
  configDigests: ConfigDigests
  buildOrdinal: number
  // Only literal true excludes; absence is an ordinary counted run and stays absent in JSON.
  excludedFromOutcomes?: true
  // A gate run still folds into curation candidates, but the post-verdict step enqueues nothing.
  gateRun?: true
  members: readonly RunMemberDescriptor[]
  executor: MemberTestExecutor
  // Every bus event is masked with this redactor and nothing else; absent, events go as written.
  secretRedactor?: SecretRedactorPort
  ports?: RunPorts
  // Staged into `artifact.json` after `runStarted`; absent stages a schema-version-only document.
  runArtifact?: RunArtifactStageInput
  // Plain data resolved once at run start, matched on `(filePath, name)`, never `testId`.
  quarantined?: readonly QuarantineAppliedEntry[]
  // Copied verbatim onto the handoff; absent stays absent.
  plannerLimits?: PlannerLimitsRecord
  // Config-resolved, never request-supplied, so no caller can raise concurrency; below 1 means 1.
  workers?: number
  // A failed group runs again from its first member while retries are left; absent, it never does.
  groupAttempts?: GroupAttemptsPort
}
