import type { OwnershipContract } from '@vostride/agent-qa-arch'

export const AGENT_QA_RUNNER_PACKAGE_NAME = '@vostride/agent-qa-runner'
export const AGENT_QA_RUNNER_PACKAGE_DIR = 'packages/runner'
export const AGENT_QA_RUNNER_PACKAGE_CLASSES = ['providerNeutral', 'storageNeutral'] as const
export const AGENT_QA_RUNNER_ALLOWED_RESPONSIBILITIES = [
  'temporary named re-exports of names that moved to the ctrl package',
  'run-artifact, reporter-event, and trace type contracts for the runner execution boundary',
  'read-only L2 knowledge-hint reader contract with no mutation surface',
  'the step-execution loop state machine (observe → plan → execute → verify → self-heal), which observes and dispatches through a ctrl session it is handed, and its neutral loop ports (session, settle policy, cache, screenshot compressor, secret)',
  'the planned-actions-as-tools registry and planning-turn orchestration over an injected LanguageModel handle via the neutral orchestration SDK',
  'evidence recording (SubActionEvidence/StepEvidence, §A8) produced by construction as the loop runs',
] as const
export const AGENT_QA_RUNNER_FORBIDDEN_RESPONSIBILITIES = [
  'filesystem, database, or process access',
  'provider resolution or provider-SDK (@ai-sdk/*) ownership — the loop orchestrates an injected LanguageModel handle via the neutral `ai` SDK, but never resolves or binds providers; model remains the sole modelOwner',
  'local runtime persistence',
  'concrete platform-adapter or store implementations',
  'a platform-adapter port named or held by the step loop, which reaches an adapter only through its session',
] as const
export const AGENT_QA_RUNNER_EXTERNAL_DEPENDENCIES = ['ai', 'zod'] as const
export const AGENT_QA_RUNNER_INTERNAL_DEPENDENCIES = [
  '@vostride/agent-qa-ctrl',
  '@vostride/agent-qa-safety',
  '@vostride/agent-qa-schema',
] as const

export const AGENT_QA_RUNNER_OWNERSHIP_CONTRACT = {
  packageName: AGENT_QA_RUNNER_PACKAGE_NAME,
  packageDir: AGENT_QA_RUNNER_PACKAGE_DIR,
  packageClasses: AGENT_QA_RUNNER_PACKAGE_CLASSES,
  allowedResponsibilities: AGENT_QA_RUNNER_ALLOWED_RESPONSIBILITIES,
  forbiddenResponsibilities: AGENT_QA_RUNNER_FORBIDDEN_RESPONSIBILITIES,
  externalDependencies: AGENT_QA_RUNNER_EXTERNAL_DEPENDENCIES,
  internalDependencies: AGENT_QA_RUNNER_INTERNAL_DEPENDENCIES,
} as const satisfies OwnershipContract
