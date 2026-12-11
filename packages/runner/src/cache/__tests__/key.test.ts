import { describe, expect, it } from 'vitest'

import { buildScreenState } from '@vostride/agent-qa-ctrl'
import type { BuildScreenStateInput, InterimNode } from '@vostride/agent-qa-ctrl'
import { computeCacheKey, screenIdentityHash } from '@vostride/agent-qa-schema'
import type { RedactedEnvVar } from '@vostride/agent-qa-schema'

import { buildCacheableStepInput } from '../key.js'

function envVars(name = 'API_KEY'): RedactedEnvVar[] {
  return [{ name, present: true, kind: 'string', lengthBucket: 4 }]
}

interface Overrides {
  platform?: 'web' | 'android' | 'ios'
  suiteConfigDigest?: string
  testConfigDigest?: string
  stepText?: string
  stepIndex?: number
  testIndex?: number
  envVars?: RedactedEnvVar[]
  envSalt?: string
  screenIdentityHash?: string
  branch?: string
}

function keyOf(overrides: Overrides = {}): string {
  return computeCacheKey(
    buildCacheableStepInput({
      platform: overrides.platform ?? 'web',
      suiteConfigDigest: overrides.suiteConfigDigest ?? 'suite',
      testConfigDigest: overrides.testConfigDigest ?? 'test',
      stepText: overrides.stepText ?? 'click the log in button',
      stepIndex: overrides.stepIndex ?? 0,
      testIndex: overrides.testIndex ?? 0,
      envVars: overrides.envVars ?? envVars(),
      envSalt: overrides.envSalt ?? 'salt',
      screenIdentityHash: overrides.screenIdentityHash ?? 'screen-hash',
      // Intentionally supplied but never a key component.
      branch: overrides.branch ?? 'main',
    }),
  )
}

describe('buildCacheableStepInput → computeCacheKey determinism', () => {
  it('the same 8-tuple yields a stable key', () => {
    expect(keyOf()).toBe(keyOf())
  })

  it('perturbing any one of the 8 components changes the key', () => {
    const base = keyOf()
    expect(keyOf({ platform: 'android' })).not.toBe(base)
    expect(keyOf({ suiteConfigDigest: 'suite-2' })).not.toBe(base)
    expect(keyOf({ testConfigDigest: 'test-2' })).not.toBe(base)
    expect(keyOf({ stepText: 'click a different button' })).not.toBe(base)
    expect(keyOf({ stepIndex: 1 })).not.toBe(base)
    expect(keyOf({ testIndex: 1 })).not.toBe(base)
    expect(keyOf({ envVars: envVars('OTHER_KEY') })).not.toBe(base)
    expect(keyOf({ screenIdentityHash: 'screen-hash-2' })).not.toBe(base)
  })

  it('branch is never a key component — the same tuple under two branches yields the same key', () => {
    expect(keyOf({ branch: 'main' })).toBe(keyOf({ branch: 'feature/x' }))
  })
})

describe('a cache key on a web screen', () => {
  const nodes: InterimNode[] = [
    { role: 'textbox', name: 'Note', bounds: { x: 10, y: 10, width: 200, height: 30 } },
    { role: 'button', name: 'Save', bounds: { x: 10, y: 60, width: 80, height: 30 } },
  ]

  function stateOf(page: Pick<BuildScreenStateInput, 'textRuns' | 'tabs'>, value?: string) {
    return buildScreenState({
      platform: 'web',
      nodes: value === undefined ? nodes : [{ ...nodes[0], value }, nodes[1]],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
      url: 'https://x/notes',
      ...page,
    }).state
  }

  it('is the same with and without a text line, a printed value and a second tab', () => {
    const plain = stateOf({})
    const full = stateOf(
      {
        textRuns: [{ text: 'Saved a minute ago', before: 0 }],
        tabs: [
          { index: 0, title: 'Notes', url: 'https://x/notes', acting: true },
          { index: 1, title: 'Help', url: 'https://x/help', acting: false },
        ],
      },
      'first draft',
    )

    expect(full.tree).toContain('- text "Saved a minute ago"')
    expect(full.tree).toContain('value: "first draft"')
    expect(full.tree).toContain('Tabs:')
    expect(full.tree).not.toBe(plain.tree)
    expect(keyOf({ screenIdentityHash: screenIdentityHash(full) }))
      .toBe(keyOf({ screenIdentityHash: screenIdentityHash(plain) }))
  })
})
