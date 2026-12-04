// One pure producer of scaffold content for `init` and `config.project.scaffold`.

import { DEFAULT_PLANNER_LIMITS, SUBSCRIPTION_AUTH_ENTRY_NAME } from '@vostride/agent-qa-schema'
import { parseDocument, stringify } from 'yaml'

import {
  AGENT_QA_INIT_GITIGNORE_BLOCK,
  composeManagedBlock,
  type ManagedBlockContent,
} from './managed-block.js'
import {
  PLAYGROUND_ANDROID_ACTIVITY,
  PLAYGROUND_APP_ID,
  PLAYGROUND_APP_PATHS,
} from './playground-app-pin.js'

export const SUPPORTED_INIT_PLATFORMS = ['web', 'android', 'ios'] as const
export type Platform = (typeof SUPPORTED_INIT_PLATFORMS)[number]
export type PlatformCapability = 'web' | 'mobile'
export type MobileRuntime = 'android' | 'ios'
export type InitPlatformSelection = {
  capabilities: PlatformCapability[]
  mobileRuntimes: MobileRuntime[]
}
export type InitPlatformInput = Platform | InitPlatformSelection
export type InitLLMConfig = {
  name: string
  provider: string
  model: string
  baseURL?: string
}

export const SUBSCRIPTION_AUTH_PACKAGE = '@vostride/agent-qa-subscription-auth'
const DEFAULT_SCREENSHOT_SIZE = '256k'
const DEFAULT_EFFECTIVE_RESOLUTION = 768

export function parseInitPlatform(value: string): Platform {
  if ((SUPPORTED_INIT_PLATFORMS as readonly string[]).includes(value)) {
    return value as Platform
  }
  throw new Error(`Unsupported init platform "${value}"`)
}

function normalizePlatformSelection(platform: InitPlatformInput): InitPlatformSelection {
  if (typeof platform !== 'string') {
    return {
      capabilities: [...new Set(platform.capabilities)],
      mobileRuntimes: [...new Set(platform.mobileRuntimes)],
    }
  }

  const selectedPlatform = parseInitPlatform(platform)
  switch (selectedPlatform) {
    case 'web':
      return { capabilities: ['web'], mobileRuntimes: [] }
    case 'android':
      return { capabilities: ['mobile'], mobileRuntimes: ['android'] }
    case 'ios':
      return { capabilities: ['mobile'], mobileRuntimes: ['ios'] }
    default: {
      const exhaustivePlatform: never = selectedPlatform
      throw new Error(`Unsupported init platform "${String(exhaustivePlatform)}"`)
    }
  }
}

const PLATFORM_LIST_REFUSAL = '--platform takes web, android and ios, separated by commas.'
const RETIRED_PLATFORM = /^web\+(android|ios)$/u

// `--platform` names each platform, in any order: `web,android` is the web and Android scaffold.
export function parseInitPlatformList(
  value: string,
): { platform: InitPlatformInput } | { refusal: string } {
  const retired = RETIRED_PLATFORM.exec(value)
  if (retired !== null) {
    return { refusal: `--platform ${value} is now --platform web,${retired[1]}.` }
  }
  const names = value.split(',').map((name) => name.trim())
  if (!names.every((name) => (SUPPORTED_INIT_PLATFORMS as readonly string[]).includes(name))) {
    return { refusal: PLATFORM_LIST_REFUSAL }
  }
  const chosen = new Set(names as Platform[])
  if (chosen.size === 1) return { platform: [...chosen][0]! }
  const mobileRuntimes = (['android', 'ios'] as const).filter((name) => chosen.has(name))
  const capabilities: PlatformCapability[] = [
    ...(chosen.has('web') ? (['web'] as const) : []),
    ...(mobileRuntimes.length > 0 ? (['mobile'] as const) : []),
  ]
  return { platform: { capabilities, mobileRuntimes } }
}

export function hasWeb(platform: InitPlatformInput): boolean {
  return normalizePlatformSelection(platform).capabilities.includes('web')
}

function hasMobile(platform: InitPlatformInput): boolean {
  return normalizePlatformSelection(platform).capabilities.includes('mobile')
}

// Android before iOS, whatever order the selection holds.
export function mobileRuntimesOf(platform: InitPlatformInput): MobileRuntime[] {
  const { mobileRuntimes } = normalizePlatformSelection(platform)
  return (['android', 'ios'] as const).filter((runtime) => mobileRuntimes.includes(runtime))
}

export const PLAYGROUND_TARGETS = {
  android: 'playground-android',
  ios: 'playground-ios',
} as const

export interface ScaffoldDevice {
  // The key under registry.devices.
  readonly name: string
  readonly profile: {
    readonly platform: MobileRuntime
    readonly model: string
    readonly os?: string
    readonly id?: string
  }
}
export type ScaffoldDevices = Partial<Record<MobileRuntime, ScaffoldDevice>>

// `targets` is an override: init passes example targets, the scaffold one derived target.
export function buildTargets(
  platform: InitPlatformInput,
  override?: Record<string, unknown>,
  devices?: ScaffoldDevices,
): Record<string, unknown> {
  if (override !== undefined) return override
  const selection = normalizePlatformSelection(platform)
  const targets: Record<string, unknown> = {}

  if (selection.capabilities.includes('web')) {
    targets.komazon = { platform: 'web', url: 'https://playground.vostride.dev/shop/' }
    targets['komazon-cart-total-bug'] = {
      platform: 'web',
      url: 'https://playground.vostride.dev/shop/?bug=cart-total',
    }
  }
  if (selection.mobileRuntimes.includes('android')) {
    targets[PLAYGROUND_TARGETS.android] = {
      platform: 'android',
      appPackage: PLAYGROUND_APP_ID,
      appActivity: PLAYGROUND_ANDROID_ACTIVITY,
      ...(devices?.android === undefined ? {} : { device: devices.android.name }),
      app: { path: PLAYGROUND_APP_PATHS.android },
    }
  }
  if (selection.mobileRuntimes.includes('ios')) {
    targets[PLAYGROUND_TARGETS.ios] = {
      platform: 'ios',
      bundleId: PLAYGROUND_APP_ID,
      ...(devices?.ios === undefined ? {} : { device: devices.ios.name }),
      app: { path: PLAYGROUND_APP_PATHS.ios },
    }
  }

  return targets
}

function buildDevices(
  platform: InitPlatformInput,
  devices: ScaffoldDevices | undefined,
): Record<string, unknown> {
  const { mobileRuntimes } = normalizePlatformSelection(platform)
  const written: Record<string, unknown> = {}
  for (const runtime of ['android', 'ios'] as const) {
    const device = devices?.[runtime]
    if (device === undefined || !mobileRuntimes.includes(runtime)) continue
    // Copied key by key, so a profile reads platform, model, os, id and carries nothing else.
    const { profile } = device
    written[device.name] = {
      platform: profile.platform,
      model: profile.model,
      ...(profile.os === undefined ? {} : { os: profile.os }),
      ...(profile.id === undefined ? {} : { id: profile.id }),
    }
  }
  return written
}

// `llmEntries` arrives resolved, because provider needs are facts about this machine.
export interface ScaffoldConfigFacts {
  readonly llmEntries: readonly Record<string, unknown>[]
  /** `use.llm`. Defaults to the first entry's name; schema validation refuses one naming no entry. */
  readonly selectedLlm?: string
  readonly usesSubscriptionAuth: boolean
  /** `services.cache.dir`. A host default, so a host supplies it. */
  readonly cacheDir: string
  /** `services.authState.dir`. Same. */
  readonly authStatesDir: string
  /**
   * `registry.targets`, when the caller has its own.
   *
   * `init` scaffolds its example targets, Komazon on the web and the Playground app on mobile, so
   * a fresh project has something to run; `config.project.scaffold` derives exactly ONE from the
   * utterance's domain and must not carry init's example targets into a repository nobody asked
   * to have them in.
   */
  readonly targets?: Record<string, unknown>
  // The device init found for each mobile runtime. A runtime with none gets its target with no
  // `device`.
  readonly devices?: ScaffoldDevices
}

export function buildScaffoldConfig(
  platform: InitPlatformInput,
  facts: ScaffoldConfigFacts,
): Record<string, unknown> {
  const devices = buildDevices(platform, facts.devices)
  const config: Record<string, unknown> = {
    workspace: {
      testMatch: ['tests/**/*.yaml'],
      suiteMatch: ['suites/**/*.suite.yaml'],
      hooksFile: 'hooks.yaml',
      envFile: '.env',
      secretsFile: '.env.secrets.local',
    },
    services: {
      dashboard: { port: 3470, artifactsDir: '.agent-qa/artifacts' },
      cache: { dir: facts.cacheDir },
      authState: { dir: facts.authStatesDir },
      vision: { screenshotSize: DEFAULT_SCREENSHOT_SIZE, effectiveResolution: DEFAULT_EFFECTIVE_RESOLUTION },
      ...(hasWeb(platform)
        ? {
            accessibility: {
              enabled: true,
              standard: 'wcag2aa',
              runAfter: 'test-end',
              failOnViolation: false,
            },
          }
        : {}),
      logging: { level: 'warn' },
    },
    registry: {
      ...(Object.keys(devices).length === 0 ? {} : { devices }),
      // The model half is written only when there is a model; with none, neither key is written.
      ...(facts.llmEntries.length === 0 ? {} : { llms: [...facts.llmEntries] }),
      targets: buildTargets(platform, facts.targets, facts.devices),
    },
    ...(facts.usesSubscriptionAuth
      ? {
          plugins: [{ name: SUBSCRIPTION_AUTH_ENTRY_NAME, package: SUBSCRIPTION_AUTH_PACKAGE }],
        }
      : {}),
    use: {
      ...(hasWeb(platform) ? { browser: { name: 'chromium', headless: true, viewport: { width: 1280, height: 720 } } } : {}),
      ...(hasMobile(platform) ? { mobile: { appState: 'preserve' } } : {}),
      timeout: { step: '20m', test: '90m', navigation: '2m' },
      planner: {
        maxActions: DEFAULT_PLANNER_LIMITS.maxActions,
        maxPlanningTurns: DEFAULT_PLANNER_LIMITS.maxPlanningTurns,
        previousStepCount: 5,
      },
      logCapture: { console: true, network: true },
      parallel: false,
      retries: 0,
      video: 'always',
      ...(facts.llmEntries.length === 0
        ? {}
        : { llm: facts.selectedLlm ?? (facts.llmEntries[0]?.name as string | undefined) ?? 'default' }),
    },
  }

  return config
}

export function addYamlComments(yamlStr: string): string {
  let result = '# The project settings agent-qa reads for every command run in this folder.\n'
  result += '# Docs: https://vostride.com/docs/agent-qa/\n\n'

  const lines = yamlStr.split('\n')
  for (const line of lines) {
    if (line.startsWith('workspace:')) {
      result += '# File discovery and project settings\n'
    } else if (line.startsWith('services:')) {
      result += '\n# Infrastructure services (dashboard, cache, auth state, logging)\n'
    } else if (line.startsWith('registry:')) {
      result += '\n# Committed knowledge root (optional block; these defaults apply when absent)\n'
      result += '# knowledge:\n'
      result += '#   dir: agent-qa-knowledge\n'
      result += '\n# Named resource definitions (LLM configs, app targets)\n'
    } else if (line.startsWith('plugins:')) {
      result += '\n# Plugins agent-qa loads, each a named entry\n'
    } else if (line.startsWith('use:')) {
      result += '\n# Execution settings (cascades: global -> suite -> test -> CLI flags)\n'
    } else if (line === '  accessibility:') {
      result +=
        "  # Accessibility checks run once at the end of each test; results show in the dashboard's run detail.\n"
    } else if (line === '  planner:') {
      result += '  # Per-step limits: maxActions (actions) and maxPlanningTurns (planner calls); a step that needs more stops with the limit reason\n'
    } else if (line === '  authState:' && !yamlStr.includes('\n  accessibility:\n')) {
      result += '  # Optional accessibility service example:\n'
      result += '  # accessibility:\n'
      result += '  #   enabled: false\n'
      result += '  #   standard: wcag2aa\n'
    }
    result += line + '\n'

    if (line === '  secretsFile: .env.secrets.local') {
      result += '  # Its values are shown as [secret:<name>] and never restored; nothing else is masked.\n'
      result += '  # Optional: ignore archived or generated tests.\n'
      result += '  # testPathIgnore:\n'
      result += '  #   - tests/archive/**/*.yaml\n'
    } else if (line === '    artifactsDir: .agent-qa/artifacts') {
      result += '    # Optional: persist dashboard state to a custom SQLite path.\n'
      result += '    # dbPath: .agent-qa/dashboard.sqlite\n'
    } else if (line === 'registry:' && !yamlStr.includes('\n  devices:\n')) {
      result += '  # Optional: devices, described by what people call them. agent-qa finds them on this machine.\n'
      result += '  # devices:\n'
      result += '  #   android-emulator-pixel-8-15:\n'
      result += '  #     platform: android\n'
      result += '  #     model: Pixel 8\n'
      result += '  #     os: "15"\n'
    } else if (line === '  targets:') {
      result += '    # Optional: add more web or mobile targets here.\n'
      result += '    # my-mobile:\n'
      result += '    #   platform: android\n'
      result += '    #   appPackage: com.example.app\n'
      result += '    #   appActivity: .MainActivity\n'
      result += '    #   app:\n'
      result += '    #     path: app-bundles/example.apk\n'
      result +=
        '    #   device: android-emulator-pixel-8-15 # its tests run here unless a suite or test sets use.device\n'
    }
  }

  return result
}

/** The config yaml as a file's bytes-to-be: serialize, then re-attach the house comments. */
export function renderScaffoldConfigYaml(config: Record<string, unknown>): string {
  return addYamlComments(stringify(config))
}

// The proposal writes no hook script, so its hooks file names none.
export function buildHooksFile(_platform: InitPlatformInput): string {
  return 'hooks: []\n'
}

// The managed `.gitignore` block: the hash-comment variant of the shared writer.

// The runtime and auth-states folders are core's defaults, spelled literally because this module
// does not name core.
export function buildGitignoreEntries(): string[] {
  return [
    '.agent-qa/',
    '.agent-qa/auth-states/',
    // Spelled literally because the init suite mocks init-filesystem.js; a test pins both equal.
    'tests/.agent-qa-drafts/',
    'node_modules/',
    '.env',
    '.env.secrets.local',
    // The namespace `writeDurableTemporary` publishes through. The temporary is a sibling of
    // its destination carrying that destination's content — for the secrets file, live
    // credential bytes at 0600 — and it outlives any cleanup that cannot run. Spelled
    // literally rather than imported because init-filesystem.js is mocked wholesale by the
    // init suite; `DURABLE_TEMPORARY_GITIGNORE_RULE` is the other copy, and the two are
    // pinned together by the runtime-versus-defaults agreement test.
    '.*.agent-qa-init-*.tmp',
  ]
}

export function managedGitignoreContent(entries: readonly string[]): ManagedBlockContent {
  return {
    descriptor: AGENT_QA_INIT_GITIGNORE_BLOCK,
    body: [
      '# Runtime, credential, dependency, and local-only paths managed by agent-qa init.',
      ...entries,
    ],
    target: 'target .gitignore',
  }
}

/**
 * The upsert, as CONTENT: what a `.gitignore` holding `existing` should hold afterwards.
 *
 * THE WHOLE UPSERT AND NOT MERELY THE BLOCK, which is what makes the scaffold proposal's diff
 * compose with a `.gitignore` a project already has. `upsertManagedGitignoreBlock` performs this
 * same composition and then writes it; the scaffold path performs it and then proposes it.
 */
export function composeManagedGitignore(
  existing: string,
  entries: readonly string[],
): string {
  return composeManagedBlock(existing, managedGitignoreContent(entries))
}

// The from-zero scaffold file set.

export const SCAFFOLD_CONFIG_FILE = 'agent-qa.config.yaml'
export const SCAFFOLD_HOOKS_FILE = 'hooks.yaml'
export const SCAFFOLD_GITIGNORE_FILE = '.gitignore'

export interface ScaffoldContentInput {
  // `services.cache.dir`, a host default the caller supplies.
  readonly cacheDir: string
  /** `services.authState.dir` — same. */
  readonly authStatesDir: string
  /** The derived target name, e.g. `booking-com`. Deterministic host code produces it. */
  readonly targetName: string
  /** The derived base URL, e.g. `https://booking.com`. Same producer, same rule. */
  readonly baseUrl: string
  /** The managed block's rules, supplied by the caller — see this file's header. */
  readonly gitignoreEntries: readonly string[]
  // Already-resolved model entries; absent or empty, the from-zero config has no model half.
  readonly llmEntries?: readonly Record<string, unknown>[]
  /** `use.llm` for the from-zero config; defaults to the first entry's name. */
  readonly selectedLlm?: string
  /** What the project's `.gitignore` holds right now, or absent when it has none. */
  readonly existingGitignore?: string
  // Merge mode: absent is the from-zero road; present, exactly one target entry is inserted.
  readonly existingConfig?: ScaffoldMergeTarget
}

/** Where the merge writes, and where its siblings belong beside a configuration that exists. */
export interface ScaffoldMergeTarget {
  /** The config member's own path — never assumed to be `agent-qa.config.yaml`. */
  readonly path: string
  readonly text: string
  /** Where a hooks file belongs — the name `workspace.hooksFile` declares. */
  readonly hooksPath: string
  /** True when that file already exists, in which case NO hooks content is rendered at all. */
  readonly hooksPresent: boolean
}

// One `setIn` on the parsed document, because a parse and stringify round trip destroys comments.
export function mergeScaffoldTargetEntry(input: {
  readonly existingText: string
  readonly targetName: string
  readonly baseUrl: string
}): string {
  const document = parseDocument(input.existingText)
  document.setIn(
    ['registry', 'targets', input.targetName],
    { platform: 'web', url: input.baseUrl },
  )
  return document.toString()
}

export interface ScaffoldContentFile {
  /** Workspace-relative. */
  readonly path: string
  readonly text: string
}

// Exactly the files `enumerateConfigFileSet` names; any other path is refused by the apply.
export function buildScaffoldFileSet(input: ScaffoldContentInput): readonly ScaffoldContentFile[] {
  const gitignore: ScaffoldContentFile = {
    path: SCAFFOLD_GITIGNORE_FILE,
    text: composeManagedGitignore(input.existingGitignore ?? '', input.gitignoreEntries),
  }

  if (input.existingConfig !== undefined) {
    const merge = input.existingConfig
    return [
      {
        path: merge.path,
        text: mergeScaffoldTargetEntry({
          existingText: merge.text,
          targetName: input.targetName,
          baseUrl: input.baseUrl,
        }),
      },
      // A HOOKS FILE A PERSON WROTE IS NOT A MEMBER OF THIS ANSWER. The template is content for a
      // project that has none; composing it over theirs would be the wholesale overwrite the
      // target-registry narrowing just stopped this op making, one file over.
      ...(merge.hooksPresent ? [] : [{ path: merge.hooksPath, text: buildHooksFile('web') }]),
      gitignore,
    ]
  }

  const config = buildScaffoldConfig('web', {
    llmEntries: input.llmEntries ?? [],
    ...(input.selectedLlm === undefined ? {} : { selectedLlm: input.selectedLlm }),
    usesSubscriptionAuth: false,
    cacheDir: input.cacheDir,
    authStatesDir: input.authStatesDir,
    targets: { [input.targetName]: { platform: 'web', url: input.baseUrl } },
  })

  return [
    { path: SCAFFOLD_CONFIG_FILE, text: renderScaffoldConfigYaml(config) },
    { path: SCAFFOLD_HOOKS_FILE, text: buildHooksFile('web') },
    gitignore,
  ]
}
