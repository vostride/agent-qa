import { describe, expect, it } from 'vitest'

import { asRef, screenIdentityHash } from '@vostride/agent-qa-schema'
import type { Action, ElementInfo, ScreenState } from '@vostride/agent-qa-schema'

import { makeScreenState } from '../../testing/screen-fixtures.js'
import { createCtrlSession } from '../session.js'
import type { CtrlActionMeter } from '../status.js'
import { makeFakeAdapter } from './fake-adapter.js'

function countingMeter(): CtrlActionMeter & { calls: number } {
  const meter = {
    calls: 0,
    tryDebitAction() {
      meter.calls++
      return true
    },
  }
  return meter
}

function button(ref: string, name: string): ElementInfo {
  return {
    ref: asRef(ref),
    role: 'button',
    name,
    nameNormalized: name.toLowerCase(),
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
  }
}

// The fixture's ref map holds e1 and e2 only, whatever elements a screen is given.
const screenWith = (...elements: ElementInfo[]): ScreenState => makeScreenState({ elements })

// The schema's action carries no target; a caller can still hand one in.
const act = (fields: Record<string, unknown>): Action => fields as unknown as Action

const loop = { decidedBy: 'agent-qa-loop', verification: 'none' } as const

const login = makeScreenState()

describe('the gate inside a dispatch', () => {
  it('answers a ref not on the screen with a fresh observation and a proposal, and sends nothing', async () => {
    const planned = screenWith(button('e12', 'Next'), button('e13', 'Back'))
    const replaced = screenWith(button('e31', 'Next'), button('e32', 'Back'))
    const fake = makeFakeAdapter({ observeResults: [replaced] })
    const meter = countingMeter()
    const session = createCtrlSession(fake.adapter)
    const missed = 'Ref "e12" is not in the current screen snapshot for tool "click".'

    const refused = await session.dispatch({ type: 'click', ref: 'e12' } as Action, {
      decidedBy: 'agent-qa-loop',
      screen: planned,
      meter,
    })

    expect(refused).toStrictEqual({
      status: 'refused',
      reason: 'ref-unresolved',
      ...loop,
      result: {
        success: false,
        error: missed,
        metadata: {
          binding: {
            outcome: 'ref-unresolved',
            ref: 'e12',
            inputSent: false,
            proposal: { ref: 'e31' },
          },
        },
      },
      error: missed,
      staleBinding: {
        observation: {
          id: 'o1',
          state: replaced,
          hash: screenIdentityHash(replaced),
          settled: false,
        },
        proposal: { kind: 'proposed', refs: { ref: 'e31' }, rowsCompared: false },
      },
    })
    expect(fake.calls).toStrictEqual(['observe'])
    expect(meter.calls).toBe(0)
  })

  it("sends a target alone that names one element with that element's ref and no target", async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const sent = await session.dispatch(
      act({ type: 'click', target: { role: 'button', name: 'Log in' } }),
      { decidedBy: 'agent-qa-loop', screen: login },
    )

    expect(sent).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.executed.map(({ action }) => action)).toStrictEqual([{ type: 'click', ref: 'e2' }])
  })

  it('refuses a target that names two elements as ambiguous, with the count', async () => {
    const fake = makeFakeAdapter()
    const meter = countingMeter()
    const session = createCtrlSession(fake.adapter)
    const ambiguous =
      '2 elements match button "Next" for tool "click"; the descriptor is ambiguous.'

    const refused = await session.dispatch(
      act({ type: 'click', target: { role: 'button', name: 'Next' } }),
      {
        decidedBy: 'agent-qa-loop',
        screen: screenWith(button('e1', 'Next'), button('e2', 'Next')),
        meter,
      },
    )

    expect(refused).toStrictEqual({
      status: 'refused',
      reason: 'descriptor-ambiguous',
      ...loop,
      result: { success: false, error: ambiguous },
      error: ambiguous,
    })
    expect(fake.calls).toStrictEqual([])
    expect(meter.calls).toBe(0)
  })

  it('refuses a target that names no element as unresolved', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const unresolved =
      'no element matching button "Sign up" for tool "click" — re-observe or refine the descriptor'

    const refused = await session.dispatch(
      act({ type: 'click', target: { role: 'button', name: 'Sign up' } }),
      { decidedBy: 'agent-qa-loop', screen: login },
    )

    expect(refused).toStrictEqual({
      status: 'refused',
      reason: 'descriptor-unresolved',
      ...loop,
      result: { success: false, error: unresolved },
      error: unresolved,
    })
    expect(fake.calls).toStrictEqual([])
  })

  it('refuses an element action with neither a ref nor a target as invalid', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const invalid =
      'Invalid descriptor for tool "click": an element action needs a ref (with its stated target) '
      + 'or, with no confident ref, a target.'

    const refused = await session.dispatch({ type: 'click' } as Action, {
      decidedBy: 'agent-qa-loop',
      screen: login,
    })

    expect(refused).toStrictEqual({
      status: 'refused',
      reason: 'descriptor-invalid',
      ...loop,
      result: { success: false, error: invalid },
      error: invalid,
    })
    expect(fake.calls).toStrictEqual([])
  })
})

describe('the stated-target check inside a dispatch', () => {
  it('refuses a stated target that contradicts its ref, with the stored block', async () => {
    const fake = makeFakeAdapter()
    const meter = countingMeter()
    const session = createCtrlSession(fake.adapter)
    const mismatch =
      'target-mismatch: ref e2 is button "Log in", but the stated target is button "Sign up" '
      + '(name-no-shared-word). No input was sent. Re-observe the screen and use the ref of the '
      + 'element you mean, or state the element this ref really is.'

    const refused = await session.dispatch(
      act({ type: 'click', ref: 'e2', target: { role: 'button', name: 'Sign up' } }),
      { decidedBy: 'agent-qa-loop', screen: login, meter },
    )

    expect(refused).toStrictEqual({
      status: 'refused',
      reason: 'target-mismatch',
      ...loop,
      result: {
        success: false,
        error: mismatch,
        metadata: {
          targetRefusal: {
            kind: 'target-mismatch',
            lane: 'ref',
            path: 'live',
            stated: { role: 'button', name: 'Sign up' },
            observed: { role: 'button', name: 'Log in' },
            reasons: ['name-no-shared-word'],
            rowStated: false,
            inputSent: false,
          },
        },
      },
      error: mismatch,
    })
    expect(fake.calls).toStrictEqual([])
    expect(meter.calls).toBe(0)
  })
})

describe('the screen a dispatch grounds on', () => {
  it("grounds on the session's latest observation when no screen is handed in", async () => {
    const fake = makeFakeAdapter({ observeResults: [login] })
    const session = createCtrlSession(fake.adapter)
    await session.observe()

    const sent = await session.dispatch(
      act({ type: 'click', target: { role: 'button', name: 'Log in' } }),
      { decidedBy: 'caller' },
    )

    expect(sent).toStrictEqual({
      status: 'dispatched',
      decidedBy: 'caller',
      verification: 'none',
      result: { success: true },
    })
    expect(fake.executed.map(({ action }) => action)).toStrictEqual([{ type: 'click', ref: 'e2' }])
  })

  it('grounds the next dispatch on the fresh observation a refusal returned', async () => {
    const fake = makeFakeAdapter({ observeResults: [login] })
    const session = createCtrlSession(fake.adapter)
    await session.dispatch({ type: 'click', ref: 'e9' } as Action, {
      decidedBy: 'caller',
      screen: screenWith(button('e9', 'Log in')),
    })

    const sent = await session.dispatch(
      act({ type: 'click', target: { role: 'button', name: 'Log in' } }),
      { decidedBy: 'caller' },
    )

    expect(sent.status).toBe('dispatched')
    expect(fake.calls).toStrictEqual(['observe', 'execute'])
    expect(fake.executed.map(({ action }) => action)).toStrictEqual([{ type: 'click', ref: 'e2' }])
  })

  it('grounds nothing and sends, debited, when it has no screen and the session observed nothing', async () => {
    const fake = makeFakeAdapter()
    const meter = countingMeter()
    const session = createCtrlSession(fake.adapter)

    const sent = await session.dispatch({ type: 'click', ref: 'e9' } as Action, {
      decidedBy: 'caller',
      meter,
    })

    expect(sent).toStrictEqual({
      status: 'dispatched',
      decidedBy: 'caller',
      verification: 'none',
      result: { success: true },
    })
    expect(fake.executed.map(({ action }) => action)).toStrictEqual([{ type: 'click', ref: 'e9' }])
    expect(meter.calls).toBe(1)
  })
})
