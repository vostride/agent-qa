import { describe, expect, it } from 'vitest'

import { asRef, type Action } from '@vostride/agent-qa-schema'

import type { ActionResult } from '../../action-result.js'
import { createCtrlSession, type CtrlSession } from '../../session/session.js'
import type { CtrlObservation } from '../../session/status.js'
import { makeFakeAdapter } from '../../session/__tests__/fake-adapter.js'
import { runSessionWorkflow, type SessionWorkflowCase } from '../workflow.js'

const reachedUrl = 'https://app.example.test/#done'

function clickOn(name: string, observation: CtrlObservation): Action {
  const element = observation.state.elements.find(e => e.name === name)
  if (element === undefined) throw new Error(`no element named ${name}`)
  return { type: 'click', ref: element.ref } as Action
}

function workflowExpecting(expected: string): SessionWorkflowCase {
  return {
    act: observation => clickOn('Log in', observation),
    check: () => ({ type: 'assertValue', source: 'url', op: 'equals', expected }) as Action,
  }
}

function sessionOver(...executeResults: ActionResult[]) {
  const fake = makeFakeAdapter({ executeResults })
  return { fake, session: createCtrlSession(fake.adapter) }
}

const actionDone: ActionResult = { success: true }
const urlRead: ActionResult = { success: true, data: reachedUrl }

describe('the observe, act and check workflow through a session', () => {
  it('resolves when the action succeeds and the read satisfies the check', async () => {
    const { session } = sessionOver(actionDone, urlRead)

    await expect(
      runSessionWorkflow(session, workflowExpecting(reachedUrl)),
    ).resolves.toBeUndefined()
  })

  it('observes, acts on that observation, observes again and checks on the second', async () => {
    const { fake, session } = sessionOver(actionDone, urlRead)
    const handed: string[] = []
    const workflow = workflowExpecting(reachedUrl)

    await runSessionWorkflow(session, {
      act: observation => {
        handed.push(`act:${observation.id}`)
        return workflow.act(observation)
      },
      check: observation => {
        handed.push(`check:${observation.id}`)
        return workflow.check(observation)
      },
    })

    expect(fake.calls).toStrictEqual(['observe', 'execute', 'observe', 'execute'])
    expect(fake.executed.map(call => call.action)).toStrictEqual([
      { type: 'click', ref: 'e2' },
      { type: 'assertValue', source: 'url', op: 'equals', expected: reachedUrl },
    ])
    expect(handed).toStrictEqual(['act:o1', 'check:o2'])
  })

  it('throws naming the status and the reason when the action is refused', async () => {
    const { fake, session } = sessionOver(actionDone, urlRead)

    await expect(
      runSessionWorkflow(session, {
        act: () => ({
          type: 'fill',
          ref: asRef('e1'),
          text: '[secret:PASSWORD]',
          clearMode: 'replace',
          submit: false,
        }),
        check: workflowExpecting(reachedUrl).check,
      }),
    ).rejects.toThrow('the action was not dispatched: refused (literal-secret-marker)')
    expect(fake.executed).toStrictEqual([])
  })

  it('throws naming the status and the error when the action fails', async () => {
    const { session } = sessionOver({ success: false, error: 'element detached' }, urlRead)

    await expect(runSessionWorkflow(session, workflowExpecting(reachedUrl))).rejects.toThrow(
      'the action was not dispatched: failed (element detached)',
    )
  })

  it('throws when the check returns no assertValue outcome', async () => {
    const { session } = sessionOver(actionDone, { success: false, error: 'url unreadable' })

    await expect(runSessionWorkflow(session, workflowExpecting(reachedUrl))).rejects.toThrow(
      'the check returned no assertValue outcome: failed (url unreadable)',
    )
  })

  it('throws when the check does not hold', async () => {
    const { session } = sessionOver(actionDone, urlRead)

    await expect(
      runSessionWorkflow(session, workflowExpecting('https://app.example.test/#elsewhere')),
    ).rejects.toThrow('the check did not hold: url equals')
  })

  it('throws when the two observations carry the same id', async () => {
    const { session } = sessionOver(actionDone, urlRead)
    const repeating: CtrlSession = {
      ...session,
      observe: async options => ({ ...(await session.observe(options)), id: 'o1' }),
    }

    await expect(runSessionWorkflow(repeating, workflowExpecting(reachedUrl))).rejects.toThrow(
      'the two observations share the id o1',
    )
  })

  it('throws when a result is not recorded as decided by the caller', async () => {
    const { session } = sessionOver(actionDone, urlRead)
    const relabelled: CtrlSession = {
      ...session,
      dispatch: async (action, context) => ({
        ...(await session.dispatch(action, context)),
        decidedBy: 'agent-qa-loop',
      }),
    }

    await expect(runSessionWorkflow(relabelled, workflowExpecting(reachedUrl))).rejects.toThrow(
      'the action was recorded as decided by agent-qa-loop, not by the caller',
    )
  })

  it('throws when a result carries a verification other than none', async () => {
    const { session } = sessionOver(actionDone, urlRead)
    const verified: CtrlSession = {
      ...session,
      dispatch: async (action, context) => {
        const result = await session.dispatch(action, context)
        return action.type === 'assertValue' ? { ...result, verification: 'verifier' } : result
      },
    }

    await expect(runSessionWorkflow(verified, workflowExpecting(reachedUrl))).rejects.toThrow(
      'the check carries the verification verifier, not none',
    )
  })
})
