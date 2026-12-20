export { convertKeysForPlatform, isMacPlatform } from './tools/actions/key-conversion.js'
export { EXPOSURE, ToolRegistry, defaultRegistry } from './tools/registry.js'
export type { ToolCategory, ToolDefinition } from './tools/types.js'
export { GroundingError, groundingError } from './tools/errors.js'
export { registerAllActions, targetSchema } from './tools/actions/index.js'
export type {
  StorageStatePort,
  StorageStateReference,
  StorageStateBlob,
} from './storage-state/port.js'
export type { ActionResult } from './action-result.js'
export type { AccessibilityViolation, ConsoleLogEntry, NetworkLogEntry } from './log-entries.js'
export {
  buildScreenState,
  oneLineName,
  plainTreeStrings,
  quotedName,
  renderScreenTree,
  stampCaptureMode,
  webJson,
} from './screen-builder.js'
export type {
  InterimNode,
  BuildScreenStateInput,
  BuildScreenStateResult,
  RefBinding,
  CaptureStamp,
} from './screen-builder.js'
export { createRefTable } from './ref-table.js'
export type { RefTable } from './ref-table.js'
export {
  groundActionPlan,
  decodedStatedName,
  judgeStatedTarget,
  renderTargetMismatch,
  ROW_CONTAINER_ROLES,
  rowContains,
  rowTextOf,
  wordTokens,
  strictMatch,
  tidyName,
  BINDING_LANES,
  proposeBinding,
  sameRow,
} from './grounding/index.js'
export type {
  StatedTarget,
  StatedTargetLane,
  StatedTargets,
  TargetIdentity,
  StrictMatchResult,
  BindingLane,
  BindingProposal,
} from './grounding/index.js'
export { requiresElementRef } from './grounding/gate.js'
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
} from './compound/index.js'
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
} from './compound/index.js'
export { compareSavedFile, FILE_DIFFERENCE_WINDOW } from './compound/file-compare.js'
export type { SavedFileComparison, SavedFileExpectation } from './compound/file-compare.js'
export { settle } from './settle.js'
export type { SettleOptions, SettleResult } from './settle.js'
export {
  createTimeoutAbortReason,
  getTimeoutAbortReason,
  isTestTimeoutMessage,
  withAbort,
} from './abort.js'
export type { AgentAbortScope, AgentTimeoutAbortReason } from './abort.js'
export { APP_TEXT_CAP, BLOCKER_ROLE_CAP } from './session/app-text.js'
export { bindAdapter, createCtrlSession } from './session/session.js'
export type { CtrlBoundAdapter, CtrlSession } from './session/session.js'
export type {
  CtrlStatus,
  CtrlDecider,
  CtrlVerification,
  CtrlRefusalReason,
  CtrlDispatchResult,
  CtrlDispatchContext,
  CtrlAssertRecorder,
  CtrlWorkingMemorySink,
  CtrlActionMeter,
  CtrlInputTransform,
  CtrlObserveOptions,
  CtrlObservation,
  CtrlStaleBinding,
  CtrlStaleBindingReason,
  CtrlStaleBindingResult,
  CtrlStaleRefCause,
} from './session/status.js'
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
} from './secrets.js'
export { maskObservedValues, maskObservedTree } from './mask-observation.js'
export type {
  MaskExtra,
  SecretTemplate,
  SecretFileMetadata,
  SecretResolver,
  SecretRedactorPort,
} from './secrets.js'
