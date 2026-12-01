// None or several survivors is a typed outcome the loop turns into a miss, never a pick.

import type { ElementInfo } from '@vostride/agent-qa-schema'
import { strictMatch } from '@vostride/agent-qa-ctrl'
import type { StrictMatchResult } from '@vostride/agent-qa-ctrl'
import type { GroundedLocator } from './value.js'

export interface GroundingStrategy {
  reground(locator: GroundedLocator, elements: readonly ElementInfo[]): StrictMatchResult
}

export const deterministicDescriptorMatcher: GroundingStrategy = {
  reground(locator, elements) {
    return strictMatch(locator, elements)
  },
}
