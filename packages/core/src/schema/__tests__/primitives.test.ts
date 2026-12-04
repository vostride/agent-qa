import { describe, expect, it } from 'vitest'
import { DurationString, TimeoutConfigSchema } from '../primitives.js'

describe('DurationString', () => {
  it('refuses an empty string with the duration message', () => {
    const result = DurationString.safeParse('')

    expect(result.success).toBe(false)
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'Invalid duration format (e.g., "30s", "5m", "1h")',
    ])
  })
})

describe('TimeoutConfigSchema', () => {
  it('parses the scaffold timeout defaults', () => {
    expect(TimeoutConfigSchema.parse({
      step: '20m',
      test: '90m',
      navigation: '2m',
    })).toEqual({
      step: 1200000,
      test: 5400000,
      navigation: 120000,
    })
  })

  it('does not impose an upper bound on duration values', () => {
    const config = {
      step: '999h',
      test: '999h',
      navigation: '999h',
    }

    expect(() => TimeoutConfigSchema.parse(config)).not.toThrow()
    expect(TimeoutConfigSchema.parse(config).step).toBe(999 * 60 * 60 * 1000)
  })
})
