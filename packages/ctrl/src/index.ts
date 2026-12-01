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
export { buildScreenState, renderScreenTree, stampCaptureMode } from './screen-builder.js'
export type {
  InterimNode,
  BuildScreenStateInput,
  BuildScreenStateResult,
  RefBinding,
  CaptureStamp,
} from './screen-builder.js'
export {
  groundActionPlan,
  judgeStatedTarget,
  renderTargetMismatch,
  ROW_CONTAINER_ROLES,
  rowContains,
  rowTextOf,
  wordTokens,
  strictMatch,
  tidyName,
} from './grounding/index.js'
export type {
  StatedTarget,
  StatedTargetLane,
  StatedTargets,
  TargetIdentity,
  StrictMatchResult,
} from './grounding/index.js'
export { requiresElementRef } from './grounding/gate.js'
