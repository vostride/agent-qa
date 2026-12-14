import type { OwnershipContract } from '@vostride/agent-qa-arch'

export const AGENT_QA_CTRL_PACKAGE_NAME = '@vostride/agent-qa-ctrl'
export const AGENT_QA_CTRL_PACKAGE_DIR = 'packages/ctrl'
export const AGENT_QA_CTRL_PACKAGE_CLASSES = ['storageNeutral', 'modelFree'] as const
export const AGENT_QA_CTRL_ALLOWED_RESPONSIBILITIES = [
  'the remote heartbeat that platform adapters run against a remote session',
  'key conversion for platform adapters',
  'the platform-adapter port with its action, result, config and capability types, the console, network and accessibility entry types, remote leases, the remote session registry and refusal memory, and the snapshot live stream',
  'the tool registry, the bare action schemas and the grounding error',
  'the storage-state port that a save and a restore of storage state go through',
  'deterministic grounding: the matcher, the gate, row text, strict match and the stated-target check',
  'pure screen-state construction: the shared builder that assembles adapter observe output into schema screen contracts',
  'the session ref table: it issues a ref for a key its adapter composes and never issues a number twice',
  'the screen conformance cases and screen fixtures offered to tests',
  'pure compound helpers: action metadata readers, fill re-read, desired state, scroll loops, app-name resolution, value mints, value assertions and saved-file comparison',
  'settling the screen and the abort and timeout helpers of a step or a test',
  'secret templates, their resolution and the redaction of declared secrets',
  'the control session over one platform adapter, which observes with settle and dispatches one action for a caller that hands in its state, and returns a status, a decider and a verification with every result and an id with every observation',
  'retaining every observation the session returns until its caller says a step is over, then only the latest, and dropping them all when its caller says a fresh attempt began',
  'the envelope each observation carries and marking it unchanged only when nothing its tree prints differs from the previous observation the session returned',
  'saying what a read of a retained observation searched and what was loaded, as typed coverage, from what the adapter read and what the page declares',
  'pure reads of a retained observation, a bounded view with off-screen runs collapsed and a read of a subtree or a run, which make no adapter call and save a full frame only through a function their caller hands in',
  "finding elements and text in a retained observation by the matcher's ladder, by role or by plain text, and saying absent only over a scope that was searched and loaded",
  'shots on request of a retained observation, viewport, full page or element, bounded in pixels, with the transform and a comparison of the image with the tree',
  'the gate and the stated-target check before every dispatch that has a screen to ground on',
  "the coordinate rule: a coordinate action needs the session's latest observation id and a transform",
  'stated row words handed to the adapter for a lane they name one row for',
  'settling an in-flight action on an abort within a named bound',
] as const
export const AGENT_QA_CTRL_FORBIDDEN_RESPONSIBILITIES = [
  'naming a model package (ai, @ai-sdk/*, @vostride/agent-qa-model) or calling a model provider',
  'filesystem, database, or node:* access, and process access beyond reading the host platform for key conversion',
  'concrete platform-adapter implementations',
  'any dependency on the runner, in sources, tests or devDependencies',
  'deciding what to do next or judging a step',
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
