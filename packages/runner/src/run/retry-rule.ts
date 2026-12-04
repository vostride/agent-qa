// Pure and total, so both attempt loops ask one rule whether another attempt may start.

import type { MemberTestOutcome } from '@vostride/agent-qa-schema'
import type { TestResult } from '../result.js'

// The results another attempt cannot change: a refusal on the remote, no browser or session to be
// had, or one marked so. A dropped session follows the ordinary rule.
export function endsRetries(result: TestResult): boolean {
  const cause = result.infrastructure?.cause
  return (
    result.remoteRefusal === true ||
    result.noRetry === true ||
    cause === 'remote-refused' ||
    cause === 'session-unavailable'
  )
}

// A failure here is the one that poisons a fail-fast group, so a quarantined failure starts none.
export function mayStartAnotherAttempt(input: {
  attempt: number
  maxRetries: number
  cancelled: boolean
  members: readonly {
    result?: TestResult
    outcome: MemberTestOutcome
    quarantined: boolean
  }[]
}): boolean {
  if (input.cancelled || input.attempt >= input.maxRetries) return false
  if (input.members.some(({ outcome }) => outcome === 'cancelled')) return false
  const failed = input.members.filter(
    ({ outcome, quarantined }) => (outcome === 'failed' || outcome === 'timeout') && !quarantined,
  )
  if (failed.length === 0) return false
  return failed.every(({ result }) => result === undefined || !endsRetries(result))
}
