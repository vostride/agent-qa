export { ToolRegistry, defaultRegistry } from '@vostride/agent-qa-ctrl'
export type { ToolDefinition, ToolCategory } from '@vostride/agent-qa-ctrl'
export { buildTools, toolCallToActionPlan } from './builder.js'

// Auto-register all built-in actions on the default registry at module load time
import { defaultRegistry } from '@vostride/agent-qa-ctrl'
import { registerAllActions } from '@vostride/agent-qa-ctrl'
registerAllActions(defaultRegistry)
