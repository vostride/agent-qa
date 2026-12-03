import { describe, expect, it } from 'vitest'
import { makeScreenState, runSessionWorkflow } from '@vostride/agent-qa-ctrl/testing'
import type { SessionWorkflowCase } from '@vostride/agent-qa-ctrl/testing'
import type { MemberRunConfig, PlatformAdapter } from '@vostride/agent-qa-runner'
import { asRunId, type Action } from '@vostride/agent-qa-schema'

import { createCtrlSession } from '../ctrl-session.js'
import { buildMemberRunConfig } from '../run-composition.js'

const signedInUrl = 'https://app.example.test/#signed-in'

// Every trap records and throws, so any read, probe or write of the object is a model use.
function throwingModelObject<T>(name: string, touched: string[]): T {
  const refuse = (what: string): never => {
    touched.push(`${name}: ${what}`)
    throw new Error(`No model use permitted: ${name} ${what}`)
  }
  return new Proxy({}, {
    get: (_target, key) => refuse(`read ${String(key)}`),
    has: (_target, key) => refuse(`probe ${String(key)}`),
    set: (_target, key) => refuse(`write ${String(key)}`),
    ownKeys: () => refuse('list keys'),
    getOwnPropertyDescriptor: (_target, key) => refuse(`describe ${String(key)}`),
    defineProperty: (_target, key) => refuse(`define ${String(key)}`),
    deleteProperty: (_target, key) => refuse(`delete ${String(key)}`),
  }) as T
}

function oneButtonScreen(url: string) {
  const base = makeScreenState()
  const button = base.elements.find(e => e.name === 'Log in')!
  return makeScreenState({
    tree: `[Viewport: 390x844] [1 elements]\n- button "Log in" [ref=${button.ref}]`,
    elements: [button],
    refMap: { [button.ref]: base.refMap[button.ref] },
    url,
  })
}

function recordingAdapter() {
  const calls: string[] = []
  let url = 'https://app.example.test/'
  const adapter: PlatformAdapter = {
    platform: 'web', setup: async () => {}, cleanup: async () => {},
    observe: async () => {
      calls.push('observe')
      return oneButtonScreen(url)
    },
    execute: async action => {
      calls.push(`execute ${action.type}`)
      if (action.type === 'assertValue') return { success: true, data: url }
      url = signedInUrl
      return { success: true }
    },
  }
  return { adapter, calls }
}

function composedRun() {
  const touched: string[] = []
  const created: unknown[] = []
  const { adapter, calls } = recordingAdapter()
  const config = buildMemberRunConfig({
    adapter,
    session: createCtrlSession(adapter),
    planner: throwingModelObject<NonNullable<MemberRunConfig['planner']>>('planner', touched),
    verifier: throwingModelObject<NonNullable<MemberRunConfig['verifier']>>('verifier', touched),
    plannerModel: throwingModelObject<MemberRunConfig['plannerModel']>('plannerModel', touched),
    verifierModel: throwingModelObject<MemberRunConfig['verifierModel']>('verifierModel', touched),
    stepModelScope: {
      runId: asRunId('workflow-with-no-model'),
      create: key => {
        created.push(key)
        throw new Error('No step model scope permitted')
      },
    },
    sink: {} as MemberRunConfig['sink'],
    testIndex: 0,
    abortSignal: new AbortController().signal,
    filePath: 'workflow-with-no-model.yaml',
  })
  return { config, touched, created, calls }
}

const signIn: SessionWorkflowCase = {
  act: observation => {
    const button = observation.state.elements.find(e => e.name === 'Log in')
    if (button === undefined) throw new Error('the observation holds no Log in button')
    return { type: 'click', ref: button.ref } as Action
  },
  check: () =>
    ({ type: 'assertValue', source: 'url', op: 'equals', expected: signedInUrl }) as Action,
}

async function runOnComposedSession(run: ReturnType<typeof composedRun>): Promise<void> {
  const session = run.config.session
  if (session === undefined) throw new Error('the composed member config carries no session')
  await runSessionWorkflow(session, signIn)
}

describe('a session composed for a run needs no model', () => {
  it('completes the shared workflow on the session the member config carries', async () => {
    const run = composedRun()

    await expect(runOnComposedSession(run)).resolves.toBeUndefined()
  })

  it('touches no model object: no step scope is created and no model member is used', async () => {
    const run = composedRun()

    await runOnComposedSession(run)

    expect(run.created).toStrictEqual([])
    expect(run.touched).toStrictEqual([])
  })

  it('sends the adapter one action, then one assertValue read, between two observes', async () => {
    const run = composedRun()

    await runOnComposedSession(run)

    expect(run.calls).toStrictEqual([
      'observe',
      'execute click',
      'observe',
      'execute assertValue',
    ])
  })
})
