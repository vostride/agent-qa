// The member runner hands the real loop the verifier and the vision gate it was given.
import { describe, expect, it, vi } from 'vitest'
import type { LanguageModel } from 'ai'
import { asRef } from '@vostride/agent-qa-schema'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import { scriptedVerification } from '../../testing/condition-verdicts.js'
import type { ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { Planner, Verifier } from '../../loop/types.js'
import { createStepModelScope } from '../step-model-observations.js'
import type { StepModelScopeKey } from '../ports.js'
import { runMemberTest } from '../member-runner.js'
import type { MemberRunConfig } from '../member-runner.js'
import { withCtrlSession, type MemberConfigInput } from '../../loop/__tests__/loop-harness.js'

const fakeModel = {} as unknown as LanguageModel
const runId = 'door-run' as StepModelScopeKey['runId']

const member = {
  testId: 't_save',
  name: 'Save',
  filePath: '/tests/save.yaml',
  steps: ['Save the draft'],
}

function makeAdapter(withScreenshot = false): PlatformAdapter {
  const adapter: PlatformAdapter = {
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      return makeScreenState()
    },
    async execute(): Promise<ActionResult> {
      return { success: true }
    },
  }
  if (withScreenshot) adapter.screenshot = async () => Buffer.from('a screenshot')
  return adapter
}

function claimingPlanner(seenScreenshots: (Buffer | undefined)[] = []): Planner {
  return {
    async plan(_step, _screen, context) {
      seenScreenshots.push(context.screenshot)
      return {
        plan: {
          reasoning: 'Clicking Save finishes the step',
          action: { type: 'click', ref: asRef('e2') },
          confidence: 1,
          stepComplete: true,
        },
      }
    },
  }
}

function scriptedVerifier(pass: boolean) {
  const verify = vi.fn<Verifier['verify']>(async (step, _before, after, action) => ({
    verification: scriptedVerification({
      step,
      after,
      action,
      pass,
      reasoning: pass ? 'The draft is saved' : 'The draft is still unsaved',
    }),
  }))
  return { verify }
}

function makeConfig(overrides: Partial<MemberConfigInput>): MemberRunConfig {
  return withCtrlSession({
    adapter: makeAdapter(),
    planner: claimingPlanner(),
    plannerModel: fakeModel,
    verifierModel: fakeModel,
    testIndex: 0,
    abortSignal: new AbortController().signal,
    plannerConfig: { maxActions: 10, maxPlanningTurns: 1, previousStepCount: 5 },
    sink: {
      stepStarted: vi.fn(),
      loopEmitFor: () => ({ stepFinalized: vi.fn(), subActionRecorded: vi.fn() }),
      hookStarted: vi.fn(),
      hookFinished: vi.fn(),
      testRetryScheduled: vi.fn(),
    },
    ...overrides,
  })
}

describe('the member runner checks each step with the verifier it was given', () => {
  it('a step the planner calls complete fails when the verifier says it is not met', async () => {
    const verifier = scriptedVerifier(false)

    const result = await runMemberTest(member, makeConfig({ verifier }))

    expect(verifier.verify).toHaveBeenCalled()
    expect(result.steps.map((step) => step.status)).toEqual(['failed'])
    expect(result.status).toBe('failed')
  })

  it("a step model scope's verifier is the one consulted, not the config's", async () => {
    const configVerifier = scriptedVerifier(true)
    const scopeVerifier = scriptedVerifier(false)
    const planner = claimingPlanner()
    const create = (key: StepModelScopeKey) =>
      createStepModelScope({
        key,
        models: {
          planner: { model: fakeModel as Exclude<LanguageModel, string>, bind: () => fakeModel },
          verifier: { model: fakeModel as Exclude<LanguageModel, string>, bind: () => fakeModel },
        },
        mask: (text) => text,
        createConsumers: () => ({ planner, verifier: scopeVerifier }),
      })

    const result = await runMemberTest(
      member,
      makeConfig({ verifier: configVerifier, stepModelScope: { runId, create } }),
    )

    expect(scopeVerifier.verify).toHaveBeenCalled()
    expect(configVerifier.verify).not.toHaveBeenCalled()
    expect(result.steps.map((step) => step.status)).toEqual(['failed'])
    expect(result.status).toBe('failed')
  })
})

describe('the member runner gates the screenshot it hands the planner', () => {
  it('with vision off the planner is handed no screenshot', async () => {
    const seen: (Buffer | undefined)[] = []

    const result = await runMemberTest(
      member,
      makeConfig({
        adapter: makeAdapter(true),
        planner: claimingPlanner(seen),
        verifier: scriptedVerifier(true),
        visionGate: { attachImage: false, captureMode: 'textOnly', promptNote: '' },
      }),
    )

    expect(result.status).toBe('passed')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBeUndefined()
  })

  it('with vision on the planner is handed the screenshot', async () => {
    const seen: (Buffer | undefined)[] = []

    const result = await runMemberTest(
      member,
      makeConfig({
        adapter: makeAdapter(true),
        planner: claimingPlanner(seen),
        verifier: scriptedVerifier(true),
        visionGate: { attachImage: true, captureMode: 'full', promptNote: '' },
      }),
    )

    expect(result.status).toBe('passed')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toEqual(Buffer.from('a screenshot'))
  })
})
