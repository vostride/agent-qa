import { describe, expect, it } from 'vitest'
import { makeScreenState } from '@vostride/agent-qa-runner'
import type { MemberRunConfig, PlatformAdapter } from '@vostride/agent-qa-runner'

import { bindAdapter } from '../ctrl-session.js'
import type { CtrlBoundAdapter } from '../ctrl-session.js'
import { buildMemberRunConfig } from '../run-composition.js'

function memberConfig(bound: CtrlBoundAdapter, testIndex: number) {
  return buildMemberRunConfig({
    bound,
    planner: { plan: async () => { throw new Error('No model call permitted') } },
    verifier: { verify: async () => { throw new Error('No model call permitted') } },
    plannerModel: {} as MemberRunConfig['plannerModel'],
    verifierModel: {} as MemberRunConfig['verifierModel'],
    sink: {} as MemberRunConfig['sink'],
    testIndex,
    abortSignal: new AbortController().signal,
    filePath: `member-${testIndex}.yaml`,
  })
}

function suite() {
  const adapter: PlatformAdapter = {
    platform: 'web', setup: async () => {}, cleanup: async () => {},
    observe: async () => makeScreenState(),
    execute: async () => ({ success: true }),
  }
  const bound = bindAdapter(adapter)
  return {
    session: bound.session,
    first: memberConfig(bound, 0),
    second: memberConfig(bound, 1),
  }
}

describe("a suite's members share one session", () => {
  it('two member configs built from one session hold the identical session object', () => {
    const { session, first, second } = suite()
    expect(first.bound.session).toBe(session)
    expect(second.bound.session).toBe(session)
  })

  it("an observation through the second member's session continues the first's ids", async () => {
    const { first, second } = suite()
    const one = await first.bound.session.observe()
    const two = await second.bound.session.observe()
    expect(one.id).toBe('o1')
    expect(two.id).toBe('o2')
  })
})
