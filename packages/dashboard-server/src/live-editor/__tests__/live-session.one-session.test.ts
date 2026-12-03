import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LoopPorts, Planner, Verifier } from '@vostride/agent-qa-runner'

const doubles = vi.hoisted(() => ({
  plan: vi.fn<Planner['plan']>(),
  verify: vi.fn<Verifier['verify']>(),
  portsSeen: [] as LoopPorts[],
}))

vi.mock('@vostride/agent-qa-web', async () => {
  const { makeScreenState } = await vi.importActual<typeof import('@vostride/agent-qa-runner')>(
    '@vostride/agent-qa-runner',
  )
  return {
    WebPlatformAdapter: vi.fn().mockImplementation(function () {
      return {
        platform: 'web',
        setup: vi.fn().mockResolvedValue(undefined),
        cleanup: vi.fn().mockResolvedValue(undefined),
        execute: vi.fn().mockResolvedValue({ success: true }),
        observe: vi.fn(async () => makeScreenState()),
      }
    }),
  }
})

vi.mock('@vostride/agent-qa-runner', async (importOriginal) => {
  const real = await importOriginal<typeof import('@vostride/agent-qa-runner')>()
  return {
    ...real,
    executeStep: (...args: Parameters<typeof real.executeStep>) => {
      doubles.portsSeen.push(args[1])
      return real.executeStep(...args)
    },
    LLMPlanner: vi.fn().mockImplementation(function () {
      return { plan: doubles.plan }
    }),
    LLMVerifier: vi.fn().mockImplementation(function () {
      return { verify: doubles.verify }
    }),
  }
})

import { asRef } from '@vostride/agent-qa-schema'
import { DEFAULT_LOOP_SETTLE_POLICY, scriptedVerification } from '@vostride/agent-qa-runner'
import { WebPlatformAdapter } from '@vostride/agent-qa-web'
import { LiveSession } from '../live-session.js'
import type { LiveSessionConfig } from '../types.js'

function sessionConfig(): LiveSessionConfig {
  return {
    platform: 'web',
    llmConfig: {
      provider: 'anthropic-compatible',
      model: 'claude-sonnet-4-20250514',
      baseURL: 'https://anthropic-proxy.example/messages',
      modelVision: false,
    },
    headless: true,
    plannerLimits: { maxActions: 10, maxPlanningTurns: 1 },
  }
}

const opened: LiveSession[] = []

beforeEach(() => {
  doubles.portsSeen.length = 0
  vi.mocked(WebPlatformAdapter).mockClear()
  doubles.plan.mockReset()
  doubles.verify.mockReset()
  doubles.plan.mockImplementation(async () => ({
    plan: {
      reasoning: 'Clicking Save finishes the step',
      action: { type: 'click', ref: asRef('e2') },
      confidence: 1,
      stepComplete: true,
    },
  }))
  doubles.verify.mockImplementation(async (step, _before, after, action) => ({
    verification: scriptedVerification({
      step,
      after,
      action,
      pass: true,
      reasoning: 'The draft is saved',
    }),
  }))
})

afterEach(async () => {
  for (const live of opened.splice(0)) await live.cleanup()
})

async function openSession(id: string): Promise<LiveSession> {
  const live = new LiveSession(id)
  opened.push(live)
  await live.initialize(sessionConfig())
  return live
}

describe('a live session runs its steps through one session', () => {
  it('two steps run in one live session reach the loop with the same session object', async () => {
    const live = await openSession('one-session')

    expect((await live.executeStepCommand('Save the draft')).status).toBe('passed')
    expect((await live.executeStepCommand('Save the draft again')).status).toBe('passed')

    expect(doubles.portsSeen).toHaveLength(2)
    expect(doubles.portsSeen[0]!.session).toBeDefined()
    expect(doubles.portsSeen[1]!.session).toBe(doubles.portsSeen[0]!.session)
  })

  it('each of those steps passes a settle policy equal to the default one', async () => {
    const live = await openSession('settle-policy')

    await live.executeStepCommand('Save the draft')
    await live.executeStepCommand('Save the draft again')

    expect(doubles.portsSeen.map((ports) => ports.settlePolicy)).toEqual([
      DEFAULT_LOOP_SETTLE_POLICY,
      DEFAULT_LOOP_SETTLE_POLICY,
    ])
  })

  it('a second live session, on its own adapter, has a different session', async () => {
    const first = await openSession('first-live-session')
    const second = await openSession('second-live-session')

    await first.executeStepCommand('Save the draft')
    await second.executeStepCommand('Save the draft')

    const adapters = vi.mocked(WebPlatformAdapter).mock.results.map((result) => result.value)
    expect(adapters).toHaveLength(2)
    expect(adapters[0]).not.toBe(adapters[1])
    expect(adapters[0]!.execute).toHaveBeenCalled()
    expect(adapters[1]!.execute).toHaveBeenCalled()
    expect(doubles.portsSeen).toHaveLength(2)
    expect(doubles.portsSeen[0]!.session).toBeDefined()
    expect(doubles.portsSeen[1]!.session).toBeDefined()
    expect(doubles.portsSeen[1]!.session).not.toBe(doubles.portsSeen[0]!.session)
  })
})
