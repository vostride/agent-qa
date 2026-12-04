import { describe, expect, it } from 'vitest'
import { TestDefinitionSchema } from '../test-schema.js'

const VALID_TEST_ID = 't_amber-birch-coral-delta-ember-falcon-garden-harbor-island-jungle'
const LEGACY_TEST_ID = 't_amber-birch-coral-delta-ember-falcon'
const VALID_HOOK_ID = 'h_amber-birch-coral-delta-ember-falcon-garden-harbor-island-jungle'
const LEGACY_HOOK_ID = 'h_amber-birch-coral-delta-ember-falcon'
const INVALID_AUTH_STATE_VALUES: unknown[] = [
  'Admin',
  'admin/user',
  '../admin',
  '.admin',
  'admin-',
  '',
  ['admin'],
  { name: 'Admin' },
  { name: '../admin' },
  { name: 'admin', mode: 'replace' },
  { name: 'admin', load: 'yes' },
  { load: false, capture: true },
]

function makeTestDefinition(overrides: Record<string, unknown> = {}) {
  return {
    'test-id': VALID_TEST_ID,
    name: 'Login flow',
    target: 'demo-target',
    steps: ['Open the login page'],
    ...overrides,
  }
}

describe('TestDefinitionSchema', () => {
  it('accepts a canonical 10-word test-id', () => {
    const result = TestDefinitionSchema.safeParse(makeTestDefinition())
    expect(result.success).toBe(true)
  })

  it('rejects a legacy 6-word test-id', () => {
    const result = TestDefinitionSchema.safeParse(makeTestDefinition({ 'test-id': LEGACY_TEST_ID }))
    expect(result.success).toBe(false)
  })

  it('rejects a test-id with the wrong prefix', () => {
    const result = TestDefinitionSchema.safeParse(
      makeTestDefinition({ 'test-id': 's_amber-birch-coral-delta-ember-falcon-garden-harbor-island-jungle' }),
    )
    expect(result.success).toBe(false)
  })

  it('accepts canonical hook ids in setup and teardown', () => {
    const result = TestDefinitionSchema.safeParse(
      makeTestDefinition({ setup: [VALID_HOOK_ID], teardown: [VALID_HOOK_ID] }),
    )
    expect(result.success).toBe(true)
  })

  it('accepts explicit mobile device and app-state override', () => {
    const result = TestDefinitionSchema.safeParse(makeTestDefinition({
      use: {
        device: 'android-emu',
        mobile: {
          appState: 'reset',
        },
      },
    }))

    expect(result.success).toBe(true)
    expect(result.data?.use?.device).toBe('android-emu')
    expect(result.data?.use?.mobile?.appState).toBe('reset')
  })

  it('accepts scoped cache disable in use block', () => {
    const result = TestDefinitionSchema.safeParse(makeTestDefinition({
      use: {
        cache: false,
      },
    }))

    expect(result.success).toBe(true)
    expect(result.data?.use?.cache).toBe(false)
  })

  it('accepts a root auth-state logical name in use block', () => {
    const result = TestDefinitionSchema.safeParse(makeTestDefinition({
      use: {
        authState: 'admin',
      },
    }))

    expect(result.success).toBe(true)
    expect(result.data?.use?.authState).toBe('admin')
  })

  it('accepts root auth-state object form in use block', () => {
    const result = TestDefinitionSchema.safeParse(makeTestDefinition({
      use: {
        authState: {
          name: 'admin',
          load: false,
          capture: true,
        },
      },
    }))

    expect(result.success).toBe(true)
    expect(result.data?.use?.authState).toEqual({
      name: 'admin',
      load: false,
      capture: true,
    })
  })

  it('rejects unsafe auth-state logical names in root use block', () => {
    for (const authState of INVALID_AUTH_STATE_VALUES) {
      const result = TestDefinitionSchema.safeParse(makeTestDefinition({
        use: {
          authState,
        },
      }))

      expect(result.success, JSON.stringify(authState)).toBe(false)
    }
  })

  it('rejects stale use.actionProofs', () => {
    const result = TestDefinitionSchema.safeParse(makeTestDefinition({
      use: {
        actionProofs: 'strict',
      },
    }))

    expect(result.success).toBe(false)
  })

  it('rejects legacy hook ids in setup and teardown', () => {
    const result = TestDefinitionSchema.safeParse(
      makeTestDefinition({ setup: [LEGACY_HOOK_ID], teardown: [LEGACY_HOOK_ID] }),
    )
    expect(result.success).toBe(false)
    expect(result.error?.issues.map((issue) => issue.message)).toContain('Hook ID must be h_ followed by 10 id-agent words')
  })
})

describe('removed step fields', () => {
  function issueAt(result: ReturnType<typeof TestDefinitionSchema.safeParse>, path: string) {
    return result.error?.issues.find((issue) => issue.path.join('.') === path)
  }

  it("refuses a step's retries with its path and the removal message", () => {
    const result = TestDefinitionSchema.safeParse(
      makeTestDefinition({ steps: ['Open', 'Search', { step: 'Pay', retries: 2 }] }),
    )

    expect(result.success).toBe(false)
    const issue = issueAt(result, 'steps.2.retries')
    expect(issue?.message).toBe(
      'steps[].retries was removed: a test retries as a whole; set use.retries. Delete this line.',
    )
    expect((issue as { params?: unknown } | undefined)?.params).toEqual({ retired: true })
  })

  it("refuses a step's screenshot with its path and the removal message", () => {
    const result = TestDefinitionSchema.safeParse(
      makeTestDefinition({ steps: ['Open', 'Search', { step: 'Pay', screenshot: true }] }),
    )

    expect(result.success).toBe(false)
    const issue = issueAt(result, 'steps.2.screenshot')
    expect(issue?.message).toBe(
      'steps[].screenshot was removed: screenshots are set per run; pass --screenshot-mode every-step to agent-qa run. Delete this line.',
    )
    expect((issue as { params?: unknown } | undefined)?.params).toEqual({ retired: true })
  })

  it("a step's timeout still parses", () => {
    const result = TestDefinitionSchema.safeParse(
      makeTestDefinition({ steps: [{ step: 'Pay', timeout: '15s' }] }),
    )

    expect(result.success).toBe(true)
    expect(result.data?.steps[0]).toEqual({ step: 'Pay', timeout: 15000 })
  })

  it("a step's empty timeout is refused", () => {
    const result = TestDefinitionSchema.safeParse(
      makeTestDefinition({ steps: [{ step: 'Pay', timeout: '' }] }),
    )

    expect(result.success).toBe(false)
  })
})

describe('removed meta block', () => {
  const TIMEOUT_FORM =
    'meta.timeout was removed: write use.timeout.test with a duration such as 5m. Delete this line.'
  const RETRIES_FORM =
    'meta.retries was removed: write use.retries with a whole number, 0 or more. Delete this line.'
  const RECORD_FORM =
    'meta.record was removed: write use.video: always, on-failure or never. Delete this line.'
  const BLOCK =
    "meta was removed: a test's run settings are under use (use.timeout.test, use.retries, use.video). Delete this block."

  function issuesOf(meta: unknown) {
    const result = TestDefinitionSchema.safeParse(makeTestDefinition({ meta }))
    expect(result.success).toBe(false)
    return (result.error?.issues ?? []).map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
      params: (issue as { params?: unknown }).params,
    }))
  }

  function refusal(path: string, message: string) {
    return [{ path, message, params: { retired: true } }]
  }

  it('a timeout that use.timeout.test accepts is named in the line to write', () => {
    expect(issuesOf({ timeout: '5m' })).toEqual(
      refusal('meta.timeout', 'meta.timeout was removed: write use.timeout.test: 5m. Delete this line.'),
    )
  })

  it('any other timeout gets the form to write and none of its value', () => {
    for (const timeout of ['soon', '', 5]) {
      expect(issuesOf({ timeout }), JSON.stringify(timeout)).toEqual(refusal('meta.timeout', TIMEOUT_FORM))
    }
  })

  it('a whole retry count of 0 or more is named in the line to write', () => {
    expect(issuesOf({ retries: 2 })).toEqual(
      refusal('meta.retries', 'meta.retries was removed: write use.retries: 2. Delete this line.'),
    )
  })

  it('a fractional, negative or quoted retry count gets the form to write and none of its value', () => {
    for (const retries of [1.5, -1, '2']) {
      expect(issuesOf({ retries }), JSON.stringify(retries)).toEqual(refusal('meta.retries', RETRIES_FORM))
    }
  })

  it('record true says to write use.video: always, and record false use.video: never', () => {
    expect(issuesOf({ record: true })).toEqual(
      refusal('meta.record', 'meta.record was removed: write use.video: always. Delete this line.'),
    )
    expect(issuesOf({ record: false })).toEqual(
      refusal('meta.record', 'meta.record was removed: write use.video: never. Delete this line.'),
    )
  })

  it('any other record value gets the three video values to choose from', () => {
    expect(issuesOf({ record: 'yes' })).toEqual(refusal('meta.record', RECORD_FORM))
  })

  it('a block with none of the three keys, or that is not a block, gets one sentence for the block', () => {
    for (const meta of [{}, { tags: ['smoke'] }, 'x']) {
      expect(issuesOf(meta), JSON.stringify(meta)).toEqual(refusal('meta', BLOCK))
    }
  })

  it('a block with two known keys gets one issue per key and none for the block or an unrecognized key', () => {
    const issues = issuesOf({ timeout: '1m', retries: 3, tags: ['smoke'] })

    expect(issues).toEqual([
      ...refusal('meta.timeout', 'meta.timeout was removed: write use.timeout.test: 1m. Delete this line.'),
      ...refusal('meta.retries', 'meta.retries was removed: write use.retries: 3. Delete this line.'),
    ])
    expect(issues.some((issue) => issue.message.includes('Unrecognized key'))).toBe(false)
  })

  it('a test with its retries and test timeout under use and no meta block parses', () => {
    const result = TestDefinitionSchema.safeParse(
      makeTestDefinition({ use: { retries: 2, timeout: { test: '5m' } } }),
    )

    expect(result.success).toBe(true)
    expect(result.data?.use?.retries).toBe(2)
    expect(result.data?.use?.timeout?.test).toBe(300000)
  })
})
