import { describe, expect, it } from 'vitest'

import { endsRetries, mayStartAnotherAttempt } from '../retry-rule.js'
import type { TestResult } from '../../result.js'
import type { MemberTestOutcome } from '@vostride/agent-qa-schema'

// ---- Fixtures ------------------------------------------------------------

function test(overrides: Partial<TestResult> = {}): TestResult {
  return {
    name: 'a member test',
    filePath: 'checkout.test.ts',
    status: 'failed',
    steps: [],
    duration: 1,
    ...overrides,
  }
}

function member(
  outcome: MemberTestOutcome,
  overrides: { quarantined?: boolean; result?: TestResult } = {},
) {
  return {
    outcome,
    quarantined: overrides.quarantined ?? false,
    ...(overrides.result !== undefined ? { result: overrides.result } : {}),
  }
}

function input(overrides: Partial<Parameters<typeof mayStartAnotherAttempt>[0]> = {}) {
  return {
    attempt: 0,
    maxRetries: 1,
    cancelled: false,
    members: [member('passed'), member('failed', { result: test() })],
    ...overrides,
  }
}

// ---- mayStartAnotherAttempt ----------------------------------------------

describe('mayStartAnotherAttempt — pure total function', () => {
  it('allows another attempt after a failed member while retries are left', () => {
    expect(mayStartAnotherAttempt(input())).toBe(true)
  })

  it('refuses once no retries are left', () => {
    expect(mayStartAnotherAttempt(input({ attempt: 1, maxRetries: 1 }))).toBe(false)
    expect(mayStartAnotherAttempt(input({ maxRetries: 0 }))).toBe(false)
  })

  it('refuses when the run was cancelled', () => {
    expect(mayStartAnotherAttempt(input({ cancelled: true }))).toBe(false)
  })

  it('refuses when a member ended cancelled', () => {
    const members = [member('cancelled'), member('failed', { result: test() })]
    expect(mayStartAnotherAttempt(input({ members }))).toBe(false)
  })

  it('refuses when every member passed', () => {
    const members = [member('passed'), member('healed'), member('skipped')]
    expect(mayStartAnotherAttempt(input({ members }))).toBe(false)
  })

  it('refuses when the only failed member is quarantined', () => {
    const members = [member('passed'), member('failed', { quarantined: true, result: test() })]
    expect(mayStartAnotherAttempt(input({ members }))).toBe(false)
  })

  it('refuses when a failed member was refused on its remote', () => {
    const members = [member('failed', { result: test({ remoteRefusal: true }) })]
    expect(mayStartAnotherAttempt(input({ members }))).toBe(false)
  })

  it('allows another attempt after a member timed out', () => {
    const members = [member('passed'), member('timeout', { result: test() })]
    expect(mayStartAnotherAttempt(input({ members }))).toBe(true)
  })

  it('refuses when a failed member\'s result is marked as one another attempt cannot change', () => {
    const members = [member('passed'), member('failed', { result: test({ noRetry: true }) })]
    expect(mayStartAnotherAttempt(input({ members }))).toBe(false)
  })

  it('refuses when a failed member could get no browser or session, with retries left', () => {
    const infrastructure = { cause: 'session-unavailable' as const, message: 'No browser.' }
    const members = [member('passed'), member('failed', { result: test({ infrastructure }) })]
    expect(mayStartAnotherAttempt(input({ maxRetries: 3, members }))).toBe(false)
  })
})

// ---- endsRetries ---------------------------------------------------------

describe('endsRetries', () => {
  it('is true for a result refused on its remote', () => {
    expect(endsRetries(test({ remoteRefusal: true }))).toBe(true)
  })

  it('is true for a result marked as one another attempt cannot change', () => {
    expect(endsRetries(test({ noRetry: true }))).toBe(true)
  })

  it('is false for a plain failure', () => {
    expect(endsRetries(test())).toBe(false)
  })

  it('is true for a result whose remote refused it', () => {
    const infrastructure = { cause: 'remote-refused' as const, message: 'Remote grid refused.' }
    expect(endsRetries(test({ infrastructure }))).toBe(true)
  })

  it('is true for a result that could get no browser or session', () => {
    const infrastructure = { cause: 'session-unavailable' as const, message: 'No browser.' }
    expect(endsRetries(test({ infrastructure }))).toBe(true)
  })

  it('is false for a result whose session disconnected', () => {
    const infrastructure = { cause: 'session-disconnected' as const, message: 'The browser closed.' }
    expect(endsRetries(test({ infrastructure }))).toBe(false)
  })
})
