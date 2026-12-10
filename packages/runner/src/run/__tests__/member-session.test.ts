import { describe, expect, it, vi } from 'vitest'
import type { LanguageModel } from 'ai'
import { asRef, type ScreenState } from '@vostride/agent-qa-schema'
import { bindAdapter, type CtrlBoundAdapter, type CtrlSession } from '@vostride/agent-qa-ctrl'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { scriptedVerification } from '../../testing/condition-verdicts.js'
import { executeStep } from '../../loop/index.js'
import type { LoopPorts } from '../../loop/ports.js'
import type { Planner, Verifier } from '../../loop/types.js'
import { runMemberTest } from '../member-runner.js'
import type { MemberRunConfig } from '../member-runner.js'

const fakeModel = {} as unknown as LanguageModel

const member = {
  testId: 't_draft',
  name: 'Draft',
  filePath: '/tests/draft.yaml',
  steps: ['Open the draft', 'Save the draft'],
}

const refFor: Record<string, string> = { 'Open the draft': 'e2', 'Save the draft': 'e3' }

function clickOn(ref: string): Action {
  return { type: 'click', ref: asRef(ref) }
}

// The screen holds both steps' targets, so the core finds each ref it is handed.
function draftScreen(): ScreenState {
  const base = makeScreenState()
  const logIn = base.elements.find((element) => element.name === 'Log in')!
  const save = { ...logIn, ref: asRef('e3'), name: 'Save', nameNormalized: 'save', labels: {} }
  const refs = Object.fromEntries([[save.ref, base.refMap[asRef('e2')]]])
  return { ...base, elements: [...base.elements, save], refMap: { ...base.refMap, ...refs } }
}

interface Traced {
  bound: CtrlBoundAdapter
  session: CtrlSession
  executed: { action: Action; insideDispatch: boolean }[]
  dispatched: { step: number; action: Action }[]
  observed: { step: number; id: string }[]
  startStep(index: number): void
}

// Wraps the bound session's calls in place and records which step made each call through it.
function tracedSession(): Traced {
  let step = -1
  let dispatching = false
  const executed: Traced['executed'] = []
  const dispatched: Traced['dispatched'] = []
  const observed: Traced['observed'] = []
  const adapter: PlatformAdapter = {
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      return draftScreen()
    },
    async execute(action): Promise<ActionResult> {
      executed.push({ action, insideDispatch: dispatching })
      return { success: true }
    },
  }
  const bound = bindAdapter(adapter)
  const session = bound.session
  const inner = { dispatch: session.dispatch, observe: session.observe }
  session.dispatch = async (action, context) => {
    dispatched.push({ step, action })
    dispatching = true
    try {
      return await inner.dispatch(action, context)
    } finally {
      dispatching = false
    }
  }
  session.observe = async (options) => {
    const observation = await inner.observe(options)
    observed.push({ step, id: observation.id })
    return observation
  }
  return {
    bound,
    session,
    executed,
    dispatched,
    observed,
    startStep: (index) => {
      step = index
    },
  }
}

function planner(): Planner {
  return {
    async plan(stepInstruction) {
      return {
        plan: {
          reasoning: 'Clicking finishes the step',
          action: { type: 'click', ref: asRef(refFor[stepInstruction]) },
          confidence: 1,
          stepComplete: true,
        },
      }
    },
  }
}

function verifier(): Verifier {
  return {
    async verify(step, _before, after, action) {
      return {
        verification: scriptedVerification({ step, after, action, pass: true, reasoning: 'Done' }),
      }
    },
  }
}

function memberConfig(traced: Traced, overrides: Partial<MemberRunConfig> = {}): MemberRunConfig {
  return {
    bound: traced.bound,
    planner: planner(),
    verifier: verifier(),
    plannerModel: fakeModel,
    verifierModel: fakeModel,
    testIndex: 0,
    abortSignal: new AbortController().signal,
    plannerConfig: { maxActions: 10, maxPlanningTurns: 1, previousStepCount: 5 },
    sink: {
      stepStarted: ({ stepIndex }) => traced.startStep(stepIndex),
      loopEmitFor: () => ({ stepFinalized: vi.fn(), subActionRecorded: vi.fn() }),
      hookStarted: vi.fn(),
      hookFinished: vi.fn(),
      testRetryScheduled: vi.fn(),
    },
    ...overrides,
  }
}

describe('a member runs its steps through the session its config carries', () => {
  it('each step observes and dispatches through it; the adapter executes only inside', async () => {
    const traced = tracedSession()

    const result = await runMemberTest(member, memberConfig(traced))

    expect(result.status).toBe('passed')
    expect(traced.dispatched).toEqual([
      { step: 0, action: clickOn('e2') },
      { step: 1, action: clickOn('e3') },
    ])
    expect(traced.executed).toEqual([
      { action: clickOn('e2'), insideDispatch: true },
      { action: clickOn('e3'), insideDispatch: true },
    ])
    expect([...new Set(traced.observed.map((entry) => entry.step))]).toEqual([0, 1])
  })

  it('two steps of one member are handed the same session, so its ids run on', async () => {
    const traced = tracedSession()
    const sessions: (CtrlSession | undefined)[] = []
    const recordingExecuteStep = async (
      instruction: string,
      ports: LoopPorts,
      context: Parameters<typeof executeStep>[2],
    ) => {
      sessions.push(ports.session)
      return executeStep(instruction, ports, context)
    }

    const result = await runMemberTest(
      member,
      memberConfig(traced, { executeStep: recordingExecuteStep }),
    )

    expect(result.status).toBe('passed')
    expect(sessions).toHaveLength(2)
    expect(sessions[0]).toBe(traced.session)
    expect(sessions[1]).toBe(traced.session)
    const ids = traced.observed.map((entry) => entry.id)
    expect(ids).toEqual(ids.map((_, index) => `o${index + 1}`))
    expect(traced.observed.some((entry) => entry.step === 1)).toBe(true)
  })
})
