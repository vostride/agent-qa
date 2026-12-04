import { describe, it, expect } from 'vitest'
import { AgentQaConfigSchema } from '../config-schema.js'

const validWorkspace = {
  testMatch: ['tests/**/*.yaml'],
  suiteMatch: ['suites/**/*.suite.yaml'],
  hooksFile: 'hooks.yaml',
  envFile: '.env',
  secretsFile: '.env.secrets.local',
}

const validBase = {
  workspace: validWorkspace,
  use: { mobile: { appState: 'preserve' } },
}

function issueAt(config: unknown, path: string) {
  const result = AgentQaConfigSchema.safeParse(config)
  if (result.success) return undefined
  return result.error.issues.find(i => i.path.join('.') === path)
}

function issueMessageAt(config: unknown, path: string): string | undefined {
  return issueAt(config, path)?.message
}

function paramsAt(config: unknown, path: string): unknown {
  const issue = issueAt(config, path)
  return issue && 'params' in issue ? issue.params : undefined
}

const HARD_CUT_PARAMS = { retired: true, hardCut: true }

// Every retired key fails with a targeted one-line error naming what to do, not a bare zod
// unrecognized-key error. Keys removed in v2 also ask the CLI for the hard-cut steps.
describe('retired-key pre-scan — services.memory per-key dispositions', () => {
  const cases: [key: string, value: unknown, substring: string][] = [
    ['dir', 'agent-qa-memory', 'knowledge.dir'],
    ['enabled', true, 'no disable switch'],
    ['provider', 'local', 'internalized — delete this key'],
    ['minTrust', 0.3, 'internalized — delete this key'],
    ['maxInjections', 3, 'internalized — delete this key'],
    ['curatorEnabled', true, 'internalized — delete this key'],
    ['curatorLockTimeout', 120_000, 'internalized — delete this key'],
    ['trustConfirmDelta', 0.05, 'internalized — delete this key'],
    ['trustContradictDelta', 0.10, 'internalized — delete this key'],
    ['ablationEnabled', true, 'no ablation exists'],
    ['circuitBreakerEnabled', true, 'no circuit breaker exists'],
    ['circuitBreakerWindowSize', 10, 'no circuit breaker exists'],
    ['circuitBreakerBaselineSize', 5, 'no circuit breaker exists'],
    ['circuitBreakerThreshold', 0.5, 'no circuit breaker exists'],
  ]

  it.each(cases)('services.memory.%s fails with its disposition', (key, value, substring) => {
    const config = { ...validBase, services: { memory: { [key]: value } } }
    const message = issueMessageAt(config, `services.memory.${key}`)
    expect(message).toBeDefined()
    expect(message).toContain(substring)
    expect(paramsAt(config, `services.memory.${key}`)).toEqual(HARD_CUT_PARAMS)
  })
})

describe('retired-key pre-scan — workspace.agentRules', () => {
  it('workspace.agentRules fails with its policies-file destination', () => {
    const config = {
      ...validBase,
      workspace: { ...validWorkspace, agentRules: './agent-rules.md' },
    }
    const message = issueMessageAt(config, 'workspace.agentRules')
    expect(message).toBeDefined()
    expect(message).toContain('agent-qa-knowledge/policies/')
    expect(paramsAt(config, 'workspace.agentRules')).toEqual(HARD_CUT_PARAMS)
  })
})

describe('retired-key pre-scan — block-level services.memory issue', () => {
  it('fires when any services.memory object is present', () => {
    const config = { ...validBase, services: { memory: {} } }
    const message = issueMessageAt(config, 'services.memory')
    expect(message).toBeDefined()
    expect(message).toContain('knowledge')
    expect(paramsAt(config, 'services.memory')).toEqual(HARD_CUT_PARAMS)
  })
})

describe('retired-key pre-scan — removed eval blocks', () => {
  const cases: [key: string, value: unknown, message: string][] = [
    ['gate1', {}, 'eval.gate1 was removed: memory is no longer screened by replay before promotion. Delete this block.'],
    ['gate2', {}, 'eval.gate2 was removed: completed runs no longer replay served memory. Delete this block.'],
    ['adversarial', {}, 'eval.adversarial was removed: runs no longer stage adversarial probes. Delete this block.'],
    ['seeding', {}, 'eval.seeding was removed: runs no longer seed an eval corpus. Delete this block.'],
    ['judge', 'gpt-judge', 'eval.judge was removed: pass --judge <name> to agent-qa eval replay. Delete this key.'],
    ['judges', ['a', 'b'], 'eval.judges was removed: repeat --judge <name> on agent-qa eval replay. Delete this key.'],
    ['judgeAllowSameFamily', true,
      'eval.judgeAllowSameFamily was removed: pass --judge-allow-same-family to agent-qa eval replay. Delete this key.'],
    ['k', 3, 'eval.k was removed: pass --k <n> to agent-qa eval replay. Delete this key.'],
    ['seed', 7, 'eval.seed was removed: pass --seed <n> to agent-qa eval replay. Delete this key.'],
  ]

  it.each(cases)('eval.%s is refused with its removal message and asks for no hard cut', (key, value, message) => {
    const config = { ...validBase, eval: { [key]: value } }
    expect(issueMessageAt(config, `eval.${key}`)).toBe(message)
    const result = AgentQaConfigSchema.safeParse(config)
    const issue = result.error?.issues.find(i => i.path.join('.') === `eval.${key}` && i.message === message)
    expect(issue && 'params' in issue ? issue.params : undefined).toEqual({ retired: true })
    expect(issueAt(config, 'eval')).toBeUndefined()
  })

  it('a bare or unknown-keyed eval block is refused with the block message', () => {
    for (const block of [{}, { other: 1 }, 'x']) {
      const config = { ...validBase, eval: block }
      const result = AgentQaConfigSchema.safeParse(config)
      expect(result.success).toBe(false)
      const atEval = result.error?.issues.filter(i => i.path[0] === 'eval') ?? []
      expect(atEval).toHaveLength(1)
      expect(atEval[0]?.path).toEqual(['eval'])
      expect(atEval[0]?.message).toBe(
        'eval was removed: agent-qa eval replay takes its settings as flags. Delete this block.',
      )
      expect(atEval[0] && 'params' in atEval[0] ? atEval[0].params : undefined).toEqual({ retired: true })
    }
  })

  it('a block holding known keys gets each key message and no block line', () => {
    const config = { ...validBase, eval: { judge: 'gpt-judge', k: 3, other: 1 } }
    const result = AgentQaConfigSchema.safeParse(config)
    const atEval = result.error?.issues.filter(i => i.path[0] === 'eval') ?? []
    expect(atEval.map(i => i.path.join('.'))).toEqual(['eval.judge', 'eval.k'])
    expect(issueAt(config, 'eval')).toBeUndefined()
  })
})

describe('retired-key pre-scan: removed production keys', () => {
  it('allowProduction is refused with its removal message whatever its value', () => {
    for (const allowProduction of [true, false, null]) {
      const config = { ...validBase, allowProduction }
      expect(issueMessageAt(config, 'allowProduction'), String(allowProduction)).toBe(
        'allowProduction was removed: production targets run like any other target. Delete this line.',
      )
      expect(paramsAt(config, 'allowProduction'), String(allowProduction)).toEqual({ retired: true })
      const result = AgentQaConfigSchema.safeParse(config)
      expect(result.error?.issues.filter(i => i.code === 'unrecognized_keys')).toEqual([])
    }
  })
})

const PLUGINS_AUTH_MESSAGE =
  'plugins.auth was removed: plugins is now a list of entries, each with a name and a package. For subscription sign-in, add name: subscription with package: @vostride/agent-qa-subscription-auth. Delete this block.'
const PLUGINS_PROVIDERS_MESSAGE =
  'plugins.providers was removed: plugins is now a list of entries, each with a name and a package. Model-provider plugins load only from @vostride/agent-qa-* packages. Delete this block.'

describe('retired-key pre-scan: per-kind plugin keys', () => {
  it('plugins.auth and plugins.providers are refused with their removal messages', () => {
    const config = {
      ...validBase,
      plugins: {
        auth: [{ package: '@vostride/agent-qa-subscription-auth' }],
        providers: [{ package: '@vostride/agent-qa-acme-provider' }],
      },
    }
    expect(issueMessageAt(config, 'plugins.auth')).toBe(PLUGINS_AUTH_MESSAGE)
    expect(paramsAt(config, 'plugins.auth')).toEqual({ retired: true })
    expect(issueMessageAt(config, 'plugins.providers')).toBe(PLUGINS_PROVIDERS_MESSAGE)
    expect(paramsAt(config, 'plugins.providers')).toEqual({ retired: true })
  })

  it('a 0.2 config declaring subscription auth under plugins.auth is refused, not read', () => {
    const config = {
      ...validBase,
      registry: {
        llms: [{ name: 'claude', provider: 'anthropic-subscription', model: 'claude-sonnet' }],
      },
      use: { ...validBase.use, llm: 'claude' },
      plugins: { auth: [{ package: '@vostride/agent-qa-subscription-auth' }] },
    }
    const result = AgentQaConfigSchema.safeParse(config)
    expect(result.success).toBe(false)
    expect(issueMessageAt(config, 'plugins.auth')).toBe(PLUGINS_AUTH_MESSAGE)
    expect(issueAt(config, 'plugins.providers')).toBeUndefined()
  })
})

describe('retired-key pre-scan: removed BrowserStack keys', () => {
  it('registry.providers is refused with its removal message, an empty block included', () => {
    for (const providers of [null, {}, { browserstack: { username: 'u', accessKey: 'k' } }]) {
      const config = { ...validBase, registry: { providers } }
      const label = JSON.stringify(providers)
      expect(issueMessageAt(config, 'registry.providers'), label).toBe(
        'registry.providers was removed: list remote browsers and Appium servers under registry.remotes, with credentials as {{secret:NAME}} references to workspace.secretsFile. Delete this block.',
      )
      expect(paramsAt(config, 'registry.providers'), label).toEqual({ retired: true })
      const result = AgentQaConfigSchema.safeParse(config)
      expect(result.error?.issues.filter(i => i.code === 'unrecognized_keys'), label).toEqual([])
    }
  })

  it("a device's transport is refused with its removal message, local included", () => {
    const message =
      "registry.devices.<name>.transport was removed: to use an Appium server agent-qa doesn't start, list it under registry.remotes with protocol: appium and set the device's remote to its name. Delete this line."
    const configs = [
      { devices: { 'android-emu': { platform: 'android', transport: 'local' } }, names: ['android-emu'] },
      { devices: { iphone: { platform: 'ios', transport: 'browserstack' } }, names: ['iphone'] },
      {
        devices: {
          pixel: { platform: 'android', transport: 'local', model: 'Pixel 7' },
          sim: { platform: 'ios', transport: 'local' },
        },
        names: ['pixel', 'sim'],
      },
    ]
    for (const { devices, names } of configs) {
      const config = { ...validBase, registry: { devices } }
      for (const name of names) {
        const path = `registry.devices.${name}.transport`
        expect(issueMessageAt(config, path), path).toBe(message)
        expect(paramsAt(config, path), path).toEqual({ retired: true })
      }
    }
  })

  it("a device's match is refused with what replaces it, whatever the block holds", () => {
    const message =
      'registry.devices.<name>.match was removed: describe the device with model and os (id pins one unit), move appPackage, appActivity and bundleId to the target, and put other Appium settings in capabilities. Delete this block.'
    const devices = {
      pixel: { platform: 'android', match: { avd: 'Pixel_7', appPackage: 'org.wikipedia.alpha' } },
      iphone: { platform: 'ios', model: 'iPhone 16', match: {} },
      sim: { platform: 'ios', match: { udid: 'sim-udid', noReset: true } },
    }
    const config = { ...validBase, registry: { devices } }
    for (const name of Object.keys(devices)) {
      const path = `registry.devices.${name}.match`
      expect(issueMessageAt(config, path), path).toBe(message)
      expect(paramsAt(config, path), path).toEqual({ retired: true })
    }
    const result = AgentQaConfigSchema.safeParse(config)
    expect(result.error?.issues.filter(i => i.code === 'unrecognized_keys')).toEqual([])
  })

  it("a target's app.browserstack is refused with its removal message", () => {
    const config = {
      ...validBase,
      registry: {
        targets: {
          'release-android': {
            platform: 'android',
            appPackage: 'org.wikipedia.alpha',
            app: { path: 'apps/wikipedia.apk', browserstack: 'bs://uploaded-app' },
          },
        },
      },
    }
    const path = 'registry.targets.release-android.app.browserstack'
    expect(issueMessageAt(config, path)).toBe(
      "registry.targets.<name>.app.browserstack was removed: set app.ref to the app a remote device installs, an https URL or the server's own reference; app.path stays the file for devices here. Delete this line.",
    )
    expect(paramsAt(config, path)).toEqual({ retired: true })
  })
})

describe('retired-key pre-scan: removed cache keys', () => {
  it('services.cache.ttl is refused with its removal message', () => {
    const config = { ...validBase, services: { cache: { dir: '.agent-qa/cache', ttl: '7d' } } }
    expect(issueMessageAt(config, 'services.cache.ttl')).toBe(
      'services.cache.ttl was removed: cached plans do not expire by age. Delete this line.',
    )
    expect(paramsAt(config, 'services.cache.ttl')).toEqual({ retired: true })
    const result = AgentQaConfigSchema.safeParse(config)
    expect(result.error?.issues.filter(i => i.code === 'unrecognized_keys')).toEqual([])
  })
})

describe('retired-key pre-scan: removed MCP keys', () => {
  const cases: [key: string, value: string, message: string][] = [
    ['host', '127.0.0.1', 'services.mcp.host was removed: agent-qa mcp always listens on 127.0.0.1. Delete this line.'],
    ['path', '/mcp', 'services.mcp.path was removed: the MCP server answers on any path. Delete this line.'],
    [
      'transport',
      'http',
      'services.mcp.transport was removed: agent-qa mcp uses stdio, or HTTP with --http. Delete this line.',
    ],
  ]

  it.each(cases)('services.mcp.%s is refused with its removal message', (key, value, message) => {
    const config = { ...validBase, services: { mcp: { enabled: true, port: 3471, [key]: value } } }
    expect(issueMessageAt(config, `services.mcp.${key}`)).toBe(message)
    expect(paramsAt(config, `services.mcp.${key}`)).toEqual({ retired: true })
    const result = AgentQaConfigSchema.safeParse(config)
    expect(result.error?.issues.filter(i => i.code === 'unrecognized_keys')).toEqual([])
  })
})

describe('retired-key pre-scan: removed accessibility values', () => {
  it('accessibility runAfter navigation is refused with its removal message', () => {
    const config = { ...validBase, services: { accessibility: { enabled: true, runAfter: 'navigation' } } }
    const result = AgentQaConfigSchema.safeParse(config)
    expect(result.success).toBe(false)
    expect(result.error?.issues).toHaveLength(1)
    expect(issueMessageAt(config, 'services.accessibility.runAfter')).toBe(
      'services.accessibility.runAfter: navigation was removed: it never ran a check. Use test-end, or delete the line for every-step.',
    )
    expect(paramsAt(config, 'services.accessibility.runAfter')).toEqual({ retired: true })
  })

  it('accessibility runAfter test-end and every-step still parse', () => {
    for (const runAfter of ['test-end', 'every-step']) {
      const config = { ...validBase, services: { accessibility: { enabled: true, runAfter } } }
      expect(AgentQaConfigSchema.safeParse(config).success, runAfter).toBe(true)
    }
  })
})

describe('retired-key pre-scan: removed recording block', () => {
  const NEVER = 'services.recording was removed: write use.video: never. Delete this block.'
  const ON_FAILURE =
    'services.recording was removed: write use.video: on-failure. Delete this block.'
  const BY_DEFAULT =
    'services.recording was removed: video is recorded by default. Delete this block.'
  const RETIRED = { retired: true }

  function recordingIssues(recording: unknown) {
    const result = AgentQaConfigSchema.safeParse({ ...validBase, services: { recording } })
    expect(result.success).toBe(false)
    return result.error?.issues ?? []
  }

  function refusalOf(recording: unknown) {
    const config = { ...validBase, services: { recording } }
    return {
      message: issueMessageAt(config, 'services.recording'),
      params: paramsAt(config, 'services.recording'),
    }
  }

  it('a block that turned recording off says to write use.video: never', () => {
    const issues = recordingIssues({ enabled: false })
    expect(issues).toHaveLength(1)
    expect(issues[0]?.path).toEqual(['services', 'recording'])
    expect(issues[0]?.message).toBe(NEVER)
    expect(issues[0] && 'params' in issues[0] ? issues[0].params : undefined).toEqual(RETIRED)
  })

  it('a block that kept failures only says to write use.video: on-failure', () => {
    const blocks = [{ keepFailuresOnly: true }, { enabled: true, keepFailuresOnly: true }]
    for (const recording of blocks) {
      expect(refusalOf(recording), JSON.stringify(recording)).toEqual({
        message: ON_FAILURE,
        params: RETIRED,
      })
    }
  })

  it('recording off beside failures only says never, because nothing was recorded', () => {
    expect(refusalOf({ enabled: false, keepFailuresOnly: true })).toEqual({
      message: NEVER,
      params: RETIRED,
    })
  })

  it('a block that kept the default, or holds no block, says video is recorded by default', () => {
    for (const recording of [{ enabled: true }, {}, true, 'on', null]) {
      expect(refusalOf(recording), JSON.stringify(recording)).toEqual({
        message: BY_DEFAULT,
        params: RETIRED,
      })
    }
  })

  it('a refused recording block reports no unrecognized key and asks for no hard cut', () => {
    for (const recording of [{ enabled: false }, { keepFailuresOnly: true }, {}]) {
      const issues = recordingIssues(recording)
      expect(issues.filter(i => i.code === 'unrecognized_keys')).toEqual([])
      expect(issues.filter(i => i.message.includes('Unrecognized key'))).toEqual([])
      expect(issues.map(i => ('params' in i ? i.params : undefined))).toEqual([RETIRED])
    }
  })
})

describe('retired-key pre-scan: removed knowledge keys', () => {
  it('knowledge.contextBudgetTokens is refused with its removal message', () => {
    const config = { ...validBase, knowledge: { contextBudgetTokens: 4096 } }
    expect(issueMessageAt(config, 'knowledge.contextBudgetTokens')).toBe(
      "knowledge.contextBudgetTokens was removed: agent-qa sizes each run's knowledge itself. Delete this line.",
    )
    expect(paramsAt(config, 'knowledge.contextBudgetTokens')).toEqual({ retired: true })
    const result = AgentQaConfigSchema.safeParse(config)
    expect(result.error?.issues.filter(i => i.code === 'unrecognized_keys')).toEqual([])
  })

  it('knowledge.commitArtifacts is refused with its removal message whatever its value', () => {
    for (const commitArtifacts of ['none', 'thumbnails']) {
      const config = { ...validBase, knowledge: { commitArtifacts } }
      expect(issueMessageAt(config, 'knowledge.commitArtifacts'), commitArtifacts).toBe(
        'knowledge.commitArtifacts was removed: knowledge bundles never commit images. Delete this line.',
      )
      expect(paramsAt(config, 'knowledge.commitArtifacts'), commitArtifacts).toEqual({ retired: true })
      const result = AgentQaConfigSchema.safeParse(config)
      expect(result.error?.issues.filter(i => i.code === 'unrecognized_keys'), commitArtifacts).toEqual([])
    }
  })
})

describe('strict backstop — arbitrary unknown keys', () => {
  it('still rejects an arbitrary unknown top-level key via strict parsing', () => {
    const result = AgentQaConfigSchema.safeParse({ ...validBase, totallyUnknownKey: 1 })
    expect(result.success).toBe(false)
  })
})

describe('valid configs still parse through the pipe', () => {
  it('parses a valid config with a knowledge block', () => {
    const result = AgentQaConfigSchema.safeParse({
      ...validBase,
      knowledge: { dir: 'docs/knowledge' },
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.knowledge.dir).toBe('docs/knowledge')
    }
  })

  it('parses a valid config WITHOUT workspace.agentRules (previously required)', () => {
    const result = AgentQaConfigSchema.safeParse(validBase)
    expect(result.success).toBe(true)
  })
})
