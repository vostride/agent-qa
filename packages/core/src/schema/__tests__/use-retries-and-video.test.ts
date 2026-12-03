import { describe, expect, it } from 'vitest'
import { generateSuiteId, generateTestId } from '@vostride/agent-qa-ids'
import { UseOverrideSchema, UseSchema } from '../use-schema.js'
import { AgentQaConfigSchema } from '../config-schema.js'
import { TestDefinitionSchema } from '../test-schema.js'
import { SuiteDefinitionSchema } from '../suite-schema.js'

const RETRIES_MESSAGE = 'use.retries must be a whole number, 0 or more'

describe('use.retries in a test or suite use block', () => {
  it.each([0, 2])('accepts %i and keeps the number', (retries) => {
    expect(UseOverrideSchema.parse({ retries }).retries).toBe(retries)
  })

  it.each([1.5, -1])('refuses %d with one plain sentence', (retries) => {
    const parsed = UseOverrideSchema.safeParse({ retries })
    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([RETRIES_MESSAGE])
  })

  it('refuses a count written as a string', () => {
    expect(UseOverrideSchema.safeParse({ retries: '2' }).success).toBe(false)
  })

  it('adds no count when none is written', () => {
    expect(Object.hasOwn(UseOverrideSchema.parse({}), 'retries')).toBe(false)
  })

  it('parses in a test definition and in a suite definition', () => {
    const test = TestDefinitionSchema.parse({
      'test-id': generateTestId(),
      name: 'Checkout',
      target: 'shop',
      use: { retries: 1 },
      steps: ['Open the cart'],
    })
    expect(test.use?.retries).toBe(1)

    const suite = SuiteDefinitionSchema.parse({
      'suite-id': generateSuiteId(),
      name: 'Shop',
      target: 'shop',
      tests: [{ test: 'checkout.yaml', id: generateTestId() }],
      use: { retries: 1 },
    })
    expect(suite.use?.retries).toBe(1)
  })
})

describe('use.retries in the project config', () => {
  const validBase = {
    workspace: {
      testMatch: ['tests/**/*.yaml'],
      suiteMatch: ['suites/**/*.suite.yaml'],
      hooksFile: 'hooks.yaml',
      envFile: '.env',
      secretsFile: '.env.secrets.local',
    },
    use: { mobile: { appState: 'preserve' } },
  }

  function projectWithRetries(retries: unknown) {
    return { ...validBase, use: { ...validBase.use, retries } }
  }

  it.each([0, 2])('accepts %i in the project use block and keeps the number', (retries) => {
    expect(UseSchema.parse({ retries }).retries).toBe(retries)
    expect(AgentQaConfigSchema.parse(projectWithRetries(retries)).use?.retries).toBe(retries)
  })

  it('adds no count to the project use block when none is written', () => {
    expect(Object.hasOwn(UseSchema.parse({}), 'retries')).toBe(false)
  })

  it.each([1.5, -1])('refuses %d at use.retries with one plain sentence', (retries) => {
    const parsed = AgentQaConfigSchema.safeParse(projectWithRetries(retries))
    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues.map((issue) => [issue.path.join('.'), issue.message])).toEqual([
      ['use.retries', RETRIES_MESSAGE],
    ])
  })
})
