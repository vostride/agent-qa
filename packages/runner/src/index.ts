export type {
  KnowledgeHintReader,
  ServedCautions,
  ServedRunBrief,
} from './knowledge-hint-reader.js'
// Temporary re-exports of names that moved to the ctrl package; gone once nothing imports
// them through the runner.
export {
  assertNever,
  createRemoteHeartbeat,
  createRemoteRefusalMemory,
  createRemoteSessionRegistry,
  createSnapshotLiveStream,
  DEFAULT_REMOTE_CONNECT_TIMEOUT_MS,
  DEFAULT_REMOTE_UPLOAD_TIMEOUT_MS,
  imageSizeOf,
  isPluginRemote,
  LIVE_KEEPALIVE_QUIET_MS,
  LIVE_SNAPSHOT_INTERVAL_MS,
  liveStreamFor,
  MIN_PLUGIN_CONNECT_MS,
  PLUGIN_RELEASE_BOUND_MS,
  releasingOnce,
  REMOTE_HEARTBEAT_INTERVAL_MS,
  REMOTE_HEARTBEAT_TIMEOUT_MS,
  REMOTE_RELEASE_BOUND_MS,
  RemoteRefusalError,
} from '@vostride/agent-qa-ctrl/adapter'
export type {
  AccessibilityViolation,
  Action,
  ActionResult,
  ActionsFor,
  BrowserConfig,
  ConsoleLogEntry,
  DeviceConfig,
  ExecuteOptions,
  IOSDeviceType,
  LiveStreamCapability,
  LiveStreamRegistration,
  NetworkLogEntry,
  OperationCaptureSupport,
  PlatformAdapter,
  PlatformConfig,
  RecordingCapability,
  RecordingStart,
  RecordingStop,
  RemoteBrowserConfig,
  RemoteBrowserProtocol,
  RemoteDeviceConfig,
  RemoteFailureKind,
  RemoteHeartbeat,
  RemoteHeartbeatCounts,
  RemoteHeartbeatOptions,
  RemoteLease,
  RemoteLeaseAnswer,
  RemoteLeaseEnded,
  RemoteLeaseOutcome,
  RemoteLeaseRequest,
  RemoteLeaseSource,
  RemotePlaceEvidence,
  RemotePluginBrowserConfig,
  RemotePluginDeviceConfig,
  RemotePluginEvidence,
  RemotePluginOrigin,
  RemotePluginRef,
  RemoteProgress,
  RemoteProtocol,
  RemoteRefusalMemory,
  RemoteSessionRegistry,
  RemoteUnsupported,
  RuntimeAuthStateConfig,
  TimeoutConfig,
} from '@vostride/agent-qa-ctrl/adapter'
// Lets runner consumers build branded refs without a direct schema dependency.
export { asRef } from '@vostride/agent-qa-schema'
export type { Ref } from '@vostride/agent-qa-schema'

export { buildScreenState, renderScreenTree, stampCaptureMode } from '@vostride/agent-qa-ctrl'
export type {
  InterimNode,
  BuildScreenStateInput,
  BuildScreenStateResult,
  RefBinding,
  CaptureStamp,
} from '@vostride/agent-qa-ctrl'

export {
  judgeStatedTarget,
  ROW_CONTAINER_ROLES,
  rowContains,
  rowTextOf,
  wordTokens,
} from '@vostride/agent-qa-ctrl'
export type { StatedTarget, StatedTargets } from '@vostride/agent-qa-ctrl'

export {
  readFillRereadMeta,
  readScrollUntilVisibleMeta,
  readOpenAppMeta,
  readReportedValueMeta,
  readUniqueValueMeta,
  readAiJudgmentMeta,
  readAssertValueOutcomeMeta,
  readFillRefusalMeta,
  readFillVerdictMeta,
  readFillSubmitMeta,
  readShellActionMeta,
  readDownloadMeta,
  readClipboardMeta,
  SCROLL_OUTCOMES_WRITTEN,
  SCROLL_OUTCOMES_READ_ONLY,
  readIdempotentNoopMeta,
  CLIPBOARD_TEXT_LIMIT,
  CLIPBOARD_TRUNCATION_MARKER,
  compareFillReread,
  FILL_SEPARATORS,
  desiredStateSatisfied,
  swipeSignalFromOffsets,
  scrollerSetSwipeSignal,
  documentSwipeSignal,
  runUntilVisibleLoop,
  runDirectionScroll,
  runToEndScroll,
  MAX_TO_END_SWIPES,
  resolveAppName,
  DEFAULT_FUZZY_THRESHOLD,
  DEFAULT_FUZZY_MARGIN,
  DEFAULT_EDIT_DISTANCE_BOUND,
  DEFAULT_CANDIDATE_COUNT,
  mintReportedValue,
  mintUniqueValue,
  defaultUniqueValueGenerator,
  MINT_VERBS,
  compareAssertValue,
} from '@vostride/agent-qa-ctrl'
export type {
  FillRereadMeta,
  ScrollEndedBy,
  ScrollUntilVisibleMeta,
  OpenAppMeta,
  IdempotentNoopMeta,
  ReportedValueMeta,
  UniqueValueMeta,
  AiJudgmentMeta,
  AssertValueOutcomeMeta,
  FillRefusalMeta,
  FillSubmitMeta,
  ShellActionMeta,
  FillVerdictMeta,
  ClipboardWriteMeta,
  FillVerifyInput,
  FillVerifyResult,
  DesiredState,
  DesiredStateAction,
  Direction,
  SwipeSignal,
  TargetVisibility,
  ScrollPrimitives,
  UntilVisibleParams,
  ScrollLoopResult,
  ScrollOffsets,
  DocumentScrollOffsets,
  DirectionScrollParams,
  AppRegistryEntry,
  ScorerOptions,
  AppResolution,
  MintVerb,
  ReportValueInput,
  UniqueValueInput,
  UniqueValueGenerator,
  AssertValueInput,
  AssertValueResult,
} from '@vostride/agent-qa-ctrl'
export { compareSavedFile, FILE_DIFFERENCE_WINDOW } from '@vostride/agent-qa-ctrl'
export type { SavedFileComparison, SavedFileExpectation } from '@vostride/agent-qa-ctrl'

export { makeScreenState, makeInterimNodes } from '@vostride/agent-qa-ctrl/testing'
export type { InterimFixture, InterimFixtureKind } from '@vostride/agent-qa-ctrl/testing'
export {
  metVerification,
  notMetVerification,
  scriptedVerification,
  toVerificationResult,
} from './testing/condition-verdicts.js'
export type { ScriptedVerdict } from './testing/condition-verdicts.js'
export { screenConformanceCases } from '@vostride/agent-qa-ctrl/testing'
export type { ConformanceInput, ScreenConformanceCase } from '@vostride/agent-qa-ctrl/testing'

export type {
  StepStatus,
  TestStatus,
  StepAnnotation,
  TokenUsage,
  SubActionTrace,
  StepTrace,
  StepPhaseEvent,
  StepResult,
  TestResult,
} from './result.js'

export { executeStep } from './loop/index.js'
export { DEFAULT_LOOP_SETTLE_POLICY } from './loop/settle-policy.js'
export type { LoopSettlePolicy } from './loop/settle-policy.js'
// The CLI composition root builds one per run and threads it into `LoopPorts.workingMemory`.
export { WorkingMemoryStore } from './loop/working-memory/index.js'
export type { WorkingMemoryProvenanceContext } from './loop/working-memory/index.js'
export {
  createTimeoutAbortReason,
  getTimeoutAbortReason,
  withAbort,
} from '@vostride/agent-qa-ctrl'
export type { AgentAbortScope, AgentTimeoutAbortReason } from '@vostride/agent-qa-ctrl'
export type {
  ActionPlan,
  PlannerConfig,
  PlanningCallGate,
  PlanResult,
  VerificationResult,
  ConditionJudgment,
  DialogAccount,
  VerifyResult,
  StepContext,
  Planner,
  Verifier,
  AiJudgment,
  AiExtraction,
  AssertAiMode,
  ExtractField,
  Asserter,
  AssertionInput,
  AssertionResult,
  AssertionType,
  ExtractionMethod,
  ExtractorInput,
  CaptureResult,
  VariableExtractor,
  RerunFreshStart,
} from './loop/types.js'
// A class value, so the replay engine classifies planner failures by identity, not message.
export { LLMPlanner, PlanningLimitReachedError, PlanningTurnError } from './loop/planner.js'
export {
  executePlanningTurn,
  DEFAULT_NON_ACTION_TOOL_BUDGET,
} from './loop/planning-turn.js'
export type {
  NonActionToolHandler,
  NonActionToolMap,
  ToolExchange,
  PlanningTurnResult,
  PlanningTurnSuccess,
  PlanningTurnFailure,
  PlanningTurnFailureReason,
  ExecutePlanningTurnOptions,
} from './loop/planning-turn.js'
export { LLMVerifier, VerificationResultSchema, AiJudgmentResultSchema } from './loop/verifier.js'
export { AssertionEvaluator, LLMAssertionEvaluator, createAsserter } from './loop/asserter.js'
// The variables subsystem: store, interpolation and extractors.
export * from './variables/index.js'
export {
  buildSystemPrompt,
  buildContextTier,
  buildVolatileTier,
  renderBriefAsHypotheses,
  composeTurnMessages,
  buildVerifierStableTier,
  buildVerificationPrompt,
  buildAssertionPrompt,
  buildExtractionPrompt,
  formatAction,
  estimateTokens,
} from './loop/prompts.js'
export {
  StepRecordAccumulator,
  renderStepRecord,
  RECORD_ACTION_LINE_CAP,
  RECORD_LINE_CHAR_CAP,
  RECORD_LIST_CAP,
} from './loop/step-record.js'
export type {
  CarriedLine,
  RecordedAction,
  RecordedActionOutcome,
  RecordedRead,
  RecordedReadKind,
  RenderedStepRecord,
  VerifierStepRecord,
} from './loop/step-record.js'
export {
  CHARS_PER_TOKEN_ESTIMATE,
  OBSERVATION_LINE_PREFIX,
  assembleBriefTiers,
  estimateRenderedServingCost,
  renderBriefLine,
  renderCautionLine,
  renderCautionSummary,
  renderObservationLine,
  tierForEntry,
} from './knowledge-brief-render.js'
export type { RenderedCautionLine } from './knowledge-brief-render.js'
export {
  EvidenceRecorder,
  collapseAnnotation,
  makeEmptyServedBrief,
  foldCacheStatus,
  projectLegacyTrace,
} from './loop/evidence.js'
export type { RecordSubActionInput } from './loop/evidence.js'
export type {
  CompressedScreenshot,
  ScreenshotCompressor,
  SecretResolver,
  SecretRedactorPort,
  LoopScopedLogger,
  LoopLogger,
  LoopPorts,
  CarriedArtifacts,
  CarriedClipboard,
  CarriedDownload,
  EvidenceArtifactStorePort,
  PersistedRecording,
  WorkingMemoryPort,
  TokenAccounting,
  RunnerDegradeOptions,
  RunnerDegradeOutcome,
} from './loop/ports.js'

export type {
  ActionPlanCache,
  CacheablePlannedAction,
  CachedPlanValue,
  GroundedLocator,
  GroundingStrategy,
  CacheableClassification,
  ClassifyStepInput,
  BuildCacheableStepInputArgs,
  BuildCachedPlanValueInput,
} from './cache/index.js'

// Runner stays storage-neutral; runner-local FsStorageStateStore implements this port.
export type {
  StorageStatePort,
  StorageStateReference,
  StorageStateBlob,
} from '@vostride/agent-qa-ctrl'

// The in-memory event bus and the run-layer port contracts, declared interface-first.
export { createRunEventBus, ReplayIncompleteError } from './run/bus.js'
export type { RunEventBus, CreateRunEventBusOptions } from './run/bus.js'
// The per-run live-frame hub: lazy start, graced stop, bounded ack.
export {
  createLiveStreamHub,
  defaultLiveStreamTimer,
  LIVE_STREAM_ACK_BOUND_MS,
  LIVE_STREAM_STOP_GRACE_MS,
} from './run/live-stream-hub.js'
export type { LiveStreamHub, CreateLiveStreamHubOptions } from './run/live-stream-hub.js'
export type {
  BaselineProbeResult,
  ConfigDigests,
  EventLogPort,
  HandoffStorePort,
  RunTimerPort,
  RunMemberDescriptor,
  MemberEventSink,
  MemberEvidenceContext,
  MemberTestRunContext,
  MemberTestExecutor,
  RunConfig,
  RunPorts,
  HookExecutorPort,
  HookExecuteOptions,
  RunArtifactStorePort,
  // The post-verdict step the shell awaits between `verdict` and `runFinished`.
  PostVerdictPort,
  PostVerdictStepInput,
  PostVerdictOutcome,
  RemoteProgressRelay,
  GroupAttemptsPort,
} from './run/ports.js'
export { POST_VERDICT_STEP_BUDGET_MS } from './run/ports.js'
export { createStepModelScope, withStepModelCall } from './run/step-model-observations.js'
export type {
  StepModelCallReport, StepModelCallEvent, StepModelObservation, StepModelScopeKey,
  StepModelRoleFacts, StepModelAttempt, StepModelSnapshot, StepModelConsumers,
  StepModelScope, StepModelScopeFactory, StepModelBinding, StepModelScopeOptions,
} from './run/ports.js'
// The Docker implementation lives in runner-local behind the HookExecutorPort above.
export * from './hooks/index.js'
// The run shell, owner of the run lifecycle every surface attaches to.
export { startRun } from './run/shell.js'
export { createMemberEventSink } from './run/event-sink.js'
// The member runner and the pure inline-DSL parsing, tested against fakes.
export { runMemberTest, memberStepText } from './run/member-runner.js'
export type {
  MemberTest,
  MemberStepSpec,
  MemberRunConfig,
  AttemptStart,
  RunJsHandler,
  AppiumScriptHandler,
  AccessibilityCheckHandler,
  FailureScreenshotWriter,
} from './run/member-runner.js'
export {
  parseHookInline,
  stripHookInline,
  isCanonicalHookIdShape,
  parseRunJSInline,
  coerceRunJSResult,
  parseAppiumInline,
} from './run/inline-steps.js'
export type { InlineHookCall, RunJSMatch } from './run/inline-steps.js'
export { generateFailureSummary } from './run/failure-summary.js'
export {
  assemblePerTestOutcome,
  skippedPerTestOutcome,
  assembleHandoff,
} from './run/handoff-assembly.js'
// Pure verdict derivation, resolved from the barrel by the shell and the CLI.
export {
  deriveMemberOutcome,
  deriveAggregateVerdict,
  mapVerdictToExitCode,
  isTestTimeoutMessage,
} from './run/verdict.js'
export { mayStartAnotherAttempt } from './run/retry-rule.js'
// One spelling of the `unknown` verdict; a second would drift silently and still typecheck.
export { deterministicVerdict, UNKNOWN_SIGNAL_RATIONALE } from './run/root-cause.js'
// Downstream corpora build floor verdicts as the shell does, so no impossible pair slips in.
export { classifyRootCause } from './run/root-cause.js'
export type { DeterministicRootCauseClass, RootCauseInput } from './run/root-cause.js'
export type { LoopEventEmitPort } from './loop/ports.js'
export { createRecordLedger } from './loop/record-ledger.js'
export type { RecordAdmission, RecordLedger } from './loop/record-ledger.js'
// The CLI owns capability gating and binds these tool handlers into LLMPlanner.
export { createMemoryTools } from './loop/memory-tools.js'
export {
  buildCacheableStepInput,
  CACHE_ENV_DIGEST_SALT,
  classifyStep,
  toGroundedLocator,
  buildCachedPlanValue,
  deterministicDescriptorMatcher,
} from './cache/index.js'
export {
  SecretStore,
  SecretRedactor,
  RunSecretRedactor,
  pluginMaskName,
  SecretConfigError,
  MissingSecretError,
  findSecretTemplates,
  basicAuthMaskEntries,
  basicAuthorizationValue,
  interpolateSecretTemplates,
  resolveSecretTemplatesInValue,
  redactSecretValue,
  containsRedactedSecretMarker,
  literalSecretMarkerRefusal,
} from '@vostride/agent-qa-ctrl'
export type { MaskExtra, SecretTemplate, SecretFileMetadata } from '@vostride/agent-qa-ctrl'

// Re-exporting runs registerAllActions on defaultRegistry; nothing here shrinks the tool slice.
export {
  ToolRegistry,
  defaultRegistry,
  buildTools,
  toolCallToActionPlan,
} from './tools/index.js'
export type { ToolDefinition, ToolCategory } from './tools/index.js'
export { EXPOSURE } from '@vostride/agent-qa-ctrl'
export { normalizePointerActionForStep } from './tools/pointer-action-normalization.js'
export { convertKeysForPlatform, isMacPlatform } from '@vostride/agent-qa-ctrl'
