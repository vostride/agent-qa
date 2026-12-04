import { z } from 'zod'
import { DurationString } from './primitives.js'

// Refusals for removed config keys. This scan is a zod pipe PRE-stage in front of the strict root
// schema — a superRefine chained after a strict object never runs when strict rejects a value
// (verified on zod 4.6.7), so these messages must fire first. The scan only ADDS issues; the strict stage-B
// parse remains the acceptance authority. Every issue carries params.retired. Keys removed in v2
// also carry params.hardCut, so the CLI closes the error with the hard-cut steps; any other removed
// key closes with the ordinary key fix.
const RETIRED_MEMORY_KEY_MESSAGES: Record<string, string> = {
  dir: 'services.memory.dir was removed in v2 — use knowledge.dir (default agent-qa-knowledge)',
  enabled: 'services.memory.enabled was removed in v2 — memory is always on; delete this key (no disable switch)',
  provider: 'services.memory.provider was removed in v2 — internalized — delete this key',
  minTrust: 'services.memory.minTrust was removed in v2 — internalized — delete this key',
  maxInjections: 'services.memory.maxInjections was removed in v2 — internalized — delete this key',
  curatorEnabled: 'services.memory.curatorEnabled was removed in v2 — internalized — delete this key',
  curatorLockTimeout: 'services.memory.curatorLockTimeout was removed in v2 — internalized — delete this key',
  trustConfirmDelta: 'services.memory.trustConfirmDelta was removed in v2 — internalized — delete this key',
  trustContradictDelta: 'services.memory.trustContradictDelta was removed in v2 — internalized — delete this key',
  ablationEnabled: 'services.memory.ablationEnabled was removed — no ablation exists',
  circuitBreakerEnabled: 'services.memory.circuitBreakerEnabled was removed — no circuit breaker exists',
  circuitBreakerWindowSize: 'services.memory.circuitBreakerWindowSize was removed — no circuit breaker exists',
  circuitBreakerBaselineSize: 'services.memory.circuitBreakerBaselineSize was removed — no circuit breaker exists',
  circuitBreakerThreshold: 'services.memory.circuitBreakerThreshold was removed — no circuit breaker exists',
}

const RETIRED_EVAL_KEY_MESSAGES: Record<string, string> = {
  gate1: 'eval.gate1 was removed: memory is no longer screened by replay before promotion. Delete this block.',
  gate2: 'eval.gate2 was removed: completed runs no longer replay served memory. Delete this block.',
  adversarial: 'eval.adversarial was removed: runs no longer stage adversarial probes. Delete this block.',
  seeding: 'eval.seeding was removed: runs no longer seed an eval corpus. Delete this block.',
  judge: 'eval.judge was removed: pass --judge <name> to agent-qa eval replay. Delete this key.',
  judges: 'eval.judges was removed: repeat --judge <name> on agent-qa eval replay. Delete this key.',
  judgeAllowSameFamily:
    'eval.judgeAllowSameFamily was removed: pass --judge-allow-same-family to agent-qa eval replay. Delete this key.',
  k: 'eval.k was removed: pass --k <n> to agent-qa eval replay. Delete this key.',
  seed: 'eval.seed was removed: pass --seed <n> to agent-qa eval replay. Delete this key.',
}

const RETIRED_STEP_KEY_MESSAGES: Record<string, string> = {
  retries:
    'steps[].retries was removed: a test retries as a whole; set use.retries. Delete this line.',
  screenshot:
    'steps[].screenshot was removed: screenshots are set per run; pass --screenshot-mode every-step to agent-qa run. Delete this line.',
}

// A value is echoed only when it has the shape its new key accepts; otherwise the form is named.
const RETIRED_META_KEY_MESSAGES: Record<string, (value: unknown) => string> = {
  timeout: (value) =>
    typeof value === 'string' && DurationString.safeParse(value).success
      ? `meta.timeout was removed: write use.timeout.test: ${value}. Delete this line.`
      : 'meta.timeout was removed: write use.timeout.test with a duration such as 5m. Delete this line.',
  retries: (value) =>
    Number.isSafeInteger(value) && (value as number) >= 0
      ? `meta.retries was removed: write use.retries: ${value as number}. Delete this line.`
      : 'meta.retries was removed: write use.retries with a whole number, 0 or more. Delete this line.',
  record: (value) =>
    value === true
      ? 'meta.record was removed: write use.video: always. Delete this line.'
      : value === false
        ? 'meta.record was removed: write use.video: never. Delete this line.'
        : 'meta.record was removed: write use.video: always, on-failure or never. Delete this line.',
}

const RETIRED_META_BLOCK_MESSAGE =
  "meta was removed: a test's run settings are under use (use.timeout.test, use.retries, use.video). Delete this block."

const RETIRED_EVAL_BLOCK_MESSAGE =
  'eval was removed: agent-qa eval replay takes its settings as flags. Delete this block.'

const RETIRED_ALLOW_PRODUCTION_MESSAGE =
  'allowProduction was removed: production targets run like any other target. Delete this line.'

const RETIRED_REGISTRY_PROVIDERS_MESSAGE =
  'registry.providers was removed: list remote browsers and Appium servers under registry.remotes, with credentials as {{secret:NAME}} references to workspace.secretsFile. Delete this block.'

const RETIRED_PLUGINS_AUTH_MESSAGE =
  'plugins.auth was removed: plugins is now a list of entries, each with a name and a package. For subscription sign-in, add name: subscription with package: @vostride/agent-qa-subscription-auth. Delete this block.'

const RETIRED_PLUGINS_PROVIDERS_MESSAGE =
  'plugins.providers was removed: plugins is now a list of entries, each with a name and a package. Model-provider plugins load only from @vostride/agent-qa-* packages. Delete this block.'

const RETIRED_DEVICE_MATCH_MESSAGE =
  'registry.devices.<name>.match was removed: describe the device with model and os (id pins one unit), move appPackage, appActivity and bundleId to the target, and put other Appium settings in capabilities. Delete this block.'

const RETIRED_DEVICE_TRANSPORT_MESSAGE =
  "registry.devices.<name>.transport was removed: to use an Appium server agent-qa doesn't start, list it under registry.remotes with protocol: appium and set the device's remote to its name. Delete this line."

const RETIRED_APP_BROWSERSTACK_MESSAGE =
  "registry.targets.<name>.app.browserstack was removed: set app.ref to the app a remote device installs, an https URL or the server's own reference; app.path stays the file for devices here. Delete this line."

export const LOCAL_FILE_NAME = 'agent-qa.local.yaml'

export const RETIRED_LOCAL_FILE_MESSAGE =
  'agent-qa.local.yaml is no longer read: describe each device under registry.devices with model and os (id pins one unit), and set app.path on the target. Delete the file.'

const RETIRED_CACHE_TTL_MESSAGE =
  'services.cache.ttl was removed: cached plans do not expire by age. Delete this line.'

const RETIRED_MCP_KEY_MESSAGES: Record<string, string> = {
  host: 'services.mcp.host was removed: agent-qa mcp always listens on 127.0.0.1. Delete this line.',
  path: 'services.mcp.path was removed: the MCP server answers on any path. Delete this line.',
  transport:
    'services.mcp.transport was removed: agent-qa mcp uses stdio, or HTTP with --http. Delete this line.',
}

const RETIRED_RECORDING_NEVER_MESSAGE =
  'services.recording was removed: write use.video: never. Delete this block.'

const RETIRED_RECORDING_ON_FAILURE_MESSAGE =
  'services.recording was removed: write use.video: on-failure. Delete this block.'

const RETIRED_RECORDING_DEFAULT_MESSAGE =
  'services.recording was removed: video is recorded by default. Delete this block.'

const RETIRED_RUN_AFTER_NAVIGATION_MESSAGE =
  'services.accessibility.runAfter: navigation was removed: it never ran a check. Use test-end, or delete the line for every-step.'

const RETIRED_KNOWLEDGE_KEY_MESSAGES: Record<string, string> = {
  contextBudgetTokens:
    "knowledge.contextBudgetTokens was removed: agent-qa sizes each run's knowledge itself. Delete this line.",
  commitArtifacts:
    'knowledge.commitArtifacts was removed: knowledge bundles never commit images. Delete this line.',
}

// The old refilling planner key is cut with no alias, migration or fallback. The same message
// fires for the project config and for test and suite `use` overrides.
export const RETIRED_MAX_SUB_ACTIONS_MESSAGE =
  'use.planner.maxSubActions was removed in v2 — it was a refilling iteration count; set use.planner.maxActions (default 30) and use.planner.maxPlanningTurns (default 30)'

const RETIRED_PLANNER_KEY = 'maxSubActions'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasRetiredPlannerKey(use: unknown): boolean {
  return isPlainObject(use) && isPlainObject(use.planner) && Object.hasOwn(use.planner, RETIRED_PLANNER_KEY)
}

export const retiredKeyScan = z.any().superRefine((value, ctx) => {
  if (!isPlainObject(value)) return

  if (isPlainObject(value.services) && value.services.memory !== undefined) {
    ctx.addIssue({
      code: 'custom',
      params: { retired: true, hardCut: true },
      path: ['services', 'memory'],
      message: 'services.memory was removed in v2 — the memory config surface collapsed into the top-level knowledge block',
    })
    const memory = value.services.memory
    if (isPlainObject(memory)) {
      for (const key of Object.keys(memory)) {
        const message = RETIRED_MEMORY_KEY_MESSAGES[key]
        if (message) {
          ctx.addIssue({
            code: 'custom',
            params: { retired: true, hardCut: true },
            path: ['services', 'memory', key],
            message,
          })
        }
      }
    }
  }

  if (isPlainObject(value.workspace) && value.workspace.agentRules !== undefined) {
    ctx.addIssue({
      code: 'custom',
      params: { retired: true, hardCut: true },
      path: ['workspace', 'agentRules'],
      message: 'workspace.agentRules was removed in v2 — rules dissolve into agent-qa-knowledge/policies/<scope>.md files',
    })
  }

  if (Object.hasOwn(value, 'eval')) {
    let named = 0
    if (isPlainObject(value.eval)) {
      for (const key of Object.keys(value.eval)) {
        if (Object.hasOwn(RETIRED_EVAL_KEY_MESSAGES, key)) {
          named++
          ctx.addIssue({
            code: 'custom',
            params: { retired: true },
            path: ['eval', key],
            message: RETIRED_EVAL_KEY_MESSAGES[key],
          })
        }
      }
    }
    if (named === 0) {
      ctx.addIssue({
        code: 'custom',
        params: { retired: true },
        path: ['eval'],
        message: RETIRED_EVAL_BLOCK_MESSAGE,
      })
    }
  }

  if (Object.hasOwn(value, 'allowProduction')) {
    ctx.addIssue({
      code: 'custom',
      params: { retired: true },
      path: ['allowProduction'],
      message: RETIRED_ALLOW_PRODUCTION_MESSAGE,
    })
  }

  if (isPlainObject(value.registry) && Object.hasOwn(value.registry, 'providers')) {
    ctx.addIssue({
      code: 'custom',
      params: { retired: true },
      path: ['registry', 'providers'],
      message: RETIRED_REGISTRY_PROVIDERS_MESSAGE,
    })
  }

  if (isPlainObject(value.plugins)) {
    if (Object.hasOwn(value.plugins, 'auth')) {
      ctx.addIssue({
        code: 'custom',
        params: { retired: true },
        path: ['plugins', 'auth'],
        message: RETIRED_PLUGINS_AUTH_MESSAGE,
      })
    }
    if (Object.hasOwn(value.plugins, 'providers')) {
      ctx.addIssue({
        code: 'custom',
        params: { retired: true },
        path: ['plugins', 'providers'],
        message: RETIRED_PLUGINS_PROVIDERS_MESSAGE,
      })
    }
  }

  if (isPlainObject(value.registry) && isPlainObject(value.registry.devices)) {
    for (const [name, device] of Object.entries(value.registry.devices)) {
      if (isPlainObject(device) && Object.hasOwn(device, 'match')) {
        ctx.addIssue({
          code: 'custom',
          params: { retired: true },
          path: ['registry', 'devices', name, 'match'],
          message: RETIRED_DEVICE_MATCH_MESSAGE,
        })
      }
      if (isPlainObject(device) && Object.hasOwn(device, 'transport')) {
        ctx.addIssue({
          code: 'custom',
          params: { retired: true },
          path: ['registry', 'devices', name, 'transport'],
          message: RETIRED_DEVICE_TRANSPORT_MESSAGE,
        })
      }
    }
  }

  if (isPlainObject(value.registry) && isPlainObject(value.registry.targets)) {
    for (const [name, target] of Object.entries(value.registry.targets)) {
      if (isPlainObject(target) && isPlainObject(target.app) && Object.hasOwn(target.app, 'browserstack')) {
        ctx.addIssue({
          code: 'custom',
          params: { retired: true },
          path: ['registry', 'targets', name, 'app', 'browserstack'],
          message: RETIRED_APP_BROWSERSTACK_MESSAGE,
        })
      }
    }
  }

  if (
    isPlainObject(value.services) &&
    isPlainObject(value.services.cache) &&
    Object.hasOwn(value.services.cache, 'ttl')
  ) {
    ctx.addIssue({
      code: 'custom',
      params: { retired: true },
      path: ['services', 'cache', 'ttl'],
      message: RETIRED_CACHE_TTL_MESSAGE,
    })
  }

  if (isPlainObject(value.services) && isPlainObject(value.services.mcp)) {
    for (const key of Object.keys(value.services.mcp)) {
      if (Object.hasOwn(RETIRED_MCP_KEY_MESSAGES, key)) {
        ctx.addIssue({
          code: 'custom',
          params: { retired: true },
          path: ['services', 'mcp', key],
          message: RETIRED_MCP_KEY_MESSAGES[key],
        })
      }
    }
  }

  if (isPlainObject(value.services) && Object.hasOwn(value.services, 'recording')) {
    const recording = value.services.recording
    // With recording off nothing was kept, whatever keepFailuresOnly said.
    const off = isPlainObject(recording) && recording.enabled === false
    const failuresOnly = isPlainObject(recording) && recording.keepFailuresOnly === true
    ctx.addIssue({
      code: 'custom',
      params: { retired: true },
      path: ['services', 'recording'],
      message: off
        ? RETIRED_RECORDING_NEVER_MESSAGE
        : failuresOnly
          ? RETIRED_RECORDING_ON_FAILURE_MESSAGE
          : RETIRED_RECORDING_DEFAULT_MESSAGE,
    })
  }

  if (
    isPlainObject(value.services) &&
    isPlainObject(value.services.accessibility) &&
    value.services.accessibility.runAfter === 'navigation'
  ) {
    ctx.addIssue({
      code: 'custom',
      params: { retired: true },
      path: ['services', 'accessibility', 'runAfter'],
      message: RETIRED_RUN_AFTER_NAVIGATION_MESSAGE,
    })
  }

  if (isPlainObject(value.knowledge)) {
    for (const key of Object.keys(value.knowledge)) {
      if (Object.hasOwn(RETIRED_KNOWLEDGE_KEY_MESSAGES, key)) {
        ctx.addIssue({
          code: 'custom',
          params: { retired: true },
          path: ['knowledge', key],
          message: RETIRED_KNOWLEDGE_KEY_MESSAGES[key],
        })
      }
    }
  }

  if (hasRetiredPlannerKey(value.use)) {
    ctx.addIssue({
      code: 'custom',
      params: { retired: true, hardCut: true },
      path: ['use', 'planner', RETIRED_PLANNER_KEY],
      message: RETIRED_MAX_SUB_ACTIONS_MESSAGE,
    })
  }
})

// The pre-stage for a test or suite `use` override, for the same strict-parse reason as above.
export const retiredUseKeyScan = z.any().superRefine((value, ctx) => {
  if (hasRetiredPlannerKey(value)) {
    ctx.addIssue({
      code: 'custom',
      params: { retired: true, hardCut: true },
      path: ['planner', RETIRED_PLANNER_KEY],
      message: RETIRED_MAX_SUB_ACTIONS_MESSAGE,
    })
  }
})

// Pre-stage for a test step: the strict step union would otherwise report a generic error.
export const retiredStepKeyScan = z.any().superRefine((value, ctx) => {
  if (!isPlainObject(value)) return
  for (const [key, message] of Object.entries(RETIRED_STEP_KEY_MESSAGES)) {
    if (!Object.hasOwn(value, key)) continue
    ctx.addIssue({
      code: 'custom',
      params: { retired: true },
      path: [key],
      message,
    })
  }
})

// Pre-stage for a test's root, for the same strict-parse reason as above.
export const retiredTestKeyScan = z.any().superRefine((value, ctx) => {
  if (!isPlainObject(value) || !Object.hasOwn(value, 'meta')) return
  const meta = value.meta
  let named = 0
  if (isPlainObject(meta)) {
    for (const key of Object.keys(meta)) {
      if (!Object.hasOwn(RETIRED_META_KEY_MESSAGES, key)) continue
      named++
      ctx.addIssue({
        code: 'custom',
        params: { retired: true },
        path: ['meta', key],
        message: RETIRED_META_KEY_MESSAGES[key](meta[key]),
      })
    }
  }
  if (named === 0) {
    ctx.addIssue({
      code: 'custom',
      params: { retired: true },
      path: ['meta'],
      message: RETIRED_META_BLOCK_MESSAGE,
    })
  }
})
