import type { OwnershipContract } from '@vostride/agent-qa-arch'

export const AGENT_QA_CTRL_PACKAGE_NAME = '@vostride/agent-qa-ctrl'
export const AGENT_QA_CTRL_PACKAGE_DIR = 'packages/ctrl'
export const AGENT_QA_CTRL_PACKAGE_CLASSES = ['storageNeutral', 'modelFree'] as const
export const AGENT_QA_CTRL_ALLOWED_RESPONSIBILITIES = [
  'the remote heartbeat that platform adapters run against a remote session',
  'key conversion for platform adapters',
  'the platform-adapter port with its config and capability types, remote leases and the snapshot live stream',
  'the tool registry, the bare action schemas and the grounding error',
  'the storage-state port that a save and a restore of storage state go through',
  'deterministic grounding: the matcher, the gate, row text, strict match and the stated-target check',
  'pure screen-state construction: the shared builder that assembles adapter observe output into schema screen contracts',
  'the screen conformance cases and screen fixtures offered to tests',
  'pure compound helpers: action metadata readers, fill re-read, desired state, scroll loops, app-name resolution, value mints, value assertions and saved-file comparison',
  'settling the screen and the abort and timeout helpers of a step or a test',
  'secret templates, their resolution and the redaction of declared secrets',
] as const
export const AGENT_QA_CTRL_FORBIDDEN_RESPONSIBILITIES = [
  'naming a model package or calling a model provider',
  'filesystem, database, or process access',
  'concrete platform-adapter implementations',
] as const
export const AGENT_QA_CTRL_EXTERNAL_DEPENDENCIES = ['zod'] as const
export const AGENT_QA_CTRL_INTERNAL_DEPENDENCIES = ['@vostride/agent-qa-schema'] as const

export const AGENT_QA_CTRL_OWNERSHIP_CONTRACT = {
  packageName: AGENT_QA_CTRL_PACKAGE_NAME,
  packageDir: AGENT_QA_CTRL_PACKAGE_DIR,
  packageClasses: AGENT_QA_CTRL_PACKAGE_CLASSES,
  allowedResponsibilities: AGENT_QA_CTRL_ALLOWED_RESPONSIBILITIES,
  forbiddenResponsibilities: AGENT_QA_CTRL_FORBIDDEN_RESPONSIBILITIES,
  externalDependencies: AGENT_QA_CTRL_EXTERNAL_DEPENDENCIES,
  internalDependencies: AGENT_QA_CTRL_INTERNAL_DEPENDENCIES,
} as const satisfies OwnershipContract
