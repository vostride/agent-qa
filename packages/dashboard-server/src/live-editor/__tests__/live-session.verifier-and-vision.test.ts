// The live editor runs the real loop with the verifier it built and the vision gate it resolved.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Planner, Verifier } from '@vostride/agent-qa-runner'

const doubles = vi.hoisted(() => ({
  plan: vi.fn<Planner['plan']>(),
  verify: vi.fn<Verifier['verify']>(),
  screenshot: vi.fn(async () => Buffer.from('a screenshot')),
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
        screenshot: doubles.screenshot,
      }
    }),
  }
})

vi.mock('@vostride/agent-qa-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@vostride/agent-qa-runner')>()),
  LLMPlanner: vi.fn().mockImplementation(function () {
    return { plan: doubles.plan }
  }),
  LLMVerifier: vi.fn().mockImplementation(function () {
    return { verify: doubles.verify }
  }),
}))

import { asRef } from '@vostride/agent-qa-schema'
import { scriptedVerification } from '@vostride/agent-qa-runner'
import { LiveSession } from '../live-session.js'
import type { LiveSessionConfig } from '../types.js'

function sessionConfig(modelVision: boolean): LiveSessionConfig {
  return {
    platform: 'web',
    llmConfig: {
      provider: 'anthropic-compatible',
      model: 'claude-sonnet-4-20250514',
      baseURL: 'https://anthropic-proxy.example/messages',
      modelVision,
    },
    headless: true,
    plannerLimits: { maxActions: 10, maxPlanningTurns: 1 },
  }
}

function scriptVerdict(pass: boolean) {
  doubles.verify.mockImplementation(async (step, _before, after, action) => ({
    verification: scriptedVerification({
      step,
      after,
      action,
      pass,
      reasoning: pass ? 'The draft is saved' : 'The draft is still unsaved',
    }),
  }))
}

let session: LiveSession | undefined
let screenshotsSeen: (Buffer | undefined)[] = []

beforeEach(() => {
  screenshotsSeen = []
  doubles.plan.mockReset()
  doubles.verify.mockReset()
  doubles.plan.mockImplementation(async (_step, _screen, context) => {
    screenshotsSeen.push(context.screenshot)
    return {
      plan: {
        reasoning: 'Clicking Save finishes the step',
        action: { type: 'click', ref: asRef('e2') },
        confidence: 1,
        stepComplete: true,
      },
    }
  })
})

afterEach(async () => {
  await session?.cleanup()
  session = undefined
})

async function openSession(modelVision: boolean): Promise<LiveSession> {
  session = new LiveSession('door-session')
  await session.initialize(sessionConfig(modelVision))
  return session
}

describe('the live editor checks each step with its verifier and its vision gate', () => {
  it("a step the planner calls complete fails when the live editor's verifier says it is not met", async () => {
    scriptVerdict(false)
    const live = await openSession(true)

    const result = await live.executeStepCommand('Save the draft')

    expect(result.status).toBe('failed')
    expect(doubles.verify).toHaveBeenCalled()
  })

  it("with the model's vision off the planner is handed no screenshot", async () => {
    scriptVerdict(true)
    const live = await openSession(false)

    const result = await live.executeStepCommand('Save the draft')

    expect(result.status).toBe('passed')
    expect(screenshotsSeen).toHaveLength(1)
    expect(screenshotsSeen[0]).toBeUndefined()
  })

  it("with the model's vision on the planner is handed the screenshot", async () => {
    scriptVerdict(true)
    const live = await openSession(true)

    const result = await live.executeStepCommand('Save the draft')

    expect(result.status).toBe('passed')
    expect(screenshotsSeen).toHaveLength(1)
    expect(screenshotsSeen[0]).toEqual(Buffer.from('a screenshot'))
  })
})
