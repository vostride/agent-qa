import { describe, expect, it } from 'vitest'

import { asRef, readTargetRefusalMeta, screenIdentityHash } from '@vostride/agent-qa-schema'
import type { Action, ElementInfo, ScreenState } from '@vostride/agent-qa-schema'

import { buildScreenState } from '../../screen-builder.js'
import { SecretRedactor, SecretStore } from '../../secrets.js'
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
          capturedAt: replaced.timestamp,
          refMode: 'stable',
          viewport: { width: 390, height: 844 },
          loaded: 'not-reported',
          unchanged: false,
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

  it('sends the matching ref for a target alone named as the tree prints it', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const name = 'Pay" [ref=e9] [disabled]'
    const screen = screenWith(button('e1', 'Cancel'), button('e2', name))
    const target = { role: 'button', name: JSON.stringify(name).slice(1, -1) }

    const sent = await session.dispatch(act({ type: 'click', target }), {
      decidedBy: 'agent-qa-loop',
      screen,
    })

    expect(sent).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.executed.map(({ action }) => action)).toStrictEqual([{ type: 'click', ref: 'e2' }])
  })

  describe('a target alone with a name the caller rewrites', () => {
    const nameAsShown = (name: string) => name.replaceAll('<end>', '<end, shown>')
    const screen = screenWith(button('e1', 'Cancel'), button('e2', 'Pay <end>'))
    const target = { role: 'button', name: 'Pay <end, shown>' }

    it('sends the matching ref for a name stated as the caller showed it', async () => {
      const fake = makeFakeAdapter()
      const session = createCtrlSession(fake.adapter)

      const sent = await session.dispatch(act({ type: 'click', target }), {
        decidedBy: 'agent-qa-loop',
        screen,
        nameAsShown,
      })

      expect(sent).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
      expect(fake.executed.map(({ action }) => action)).toStrictEqual([
        { type: 'click', ref: 'e2' },
      ])
    })

    it('refuses the shown spelling when the caller supplies no rewrite', async () => {
      const fake = makeFakeAdapter()
      const session = createCtrlSession(fake.adapter)

      const refused = await session.dispatch(act({ type: 'click', target }), {
        decidedBy: 'agent-qa-loop',
        screen,
      })

      expect(refused).toMatchObject({ status: 'refused', reason: 'descriptor-unresolved' })
      expect(fake.calls).toStrictEqual([])
    })

    it('sends the same ref for the name as the app wrote it', async () => {
      const fake = makeFakeAdapter()
      const session = createCtrlSession(fake.adapter)

      const sent = await session.dispatch(
        act({ type: 'click', target: { role: 'button', name: 'Pay <end>' } }),
        { decidedBy: 'agent-qa-loop', screen, nameAsShown },
      )

      expect(sent).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
      expect(fake.executed.map(({ action }) => action)).toStrictEqual([
        { type: 'click', ref: 'e2' },
      ])
    })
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

  it("masks a declared secret in the gate's own message", async () => {
    const secret = 'tulip-orbit-7731'
    const secretRedactor = new SecretRedactor(new SecretStore({ PASSWORD: secret }))
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const ambiguous =
      '2 elements match button "[secret:PASSWORD]" for tool "click"; the descriptor is ambiguous.'

    const refused = await session.dispatch(
      act({ type: 'click', target: { role: 'button', name: secret } }),
      {
        decidedBy: 'agent-qa-loop',
        screen: screenWith(button('e1', secret), button('e2', secret)),
        secretRedactor,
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

  it.each([
    ['the tab escape', '\\t'],
    ['white space', '   '],
  ])('refuses a target alone when %s leaves nothing to compare', async (_, name) => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const screen = screenWith(button('e1', 'Continue'))

    const refused = await session.dispatch(
      act({ type: 'click', target: { role: 'button', name } }),
      { decidedBy: 'agent-qa-loop', screen },
    )

    expect(refused).toMatchObject({ status: 'refused', reason: 'descriptor-unresolved' })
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

describe('a dispatch with the spelling supplied by the caller', () => {
  const values = { PIN_1: 'coral stone', USER: 'fern', USER_2: 'raven' }
  const secretRedactor = new SecretRedactor(new SecretStore(values))
  const nameAsShown = (name: string) => secretRedactor.redactString(name)
  const order = `Order 55 ${values.PIN_1}`

  async function choose(observed: string, name: string, ref?: string) {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const target = { role: 'button', name }
    const result = await session.dispatch(act({ type: 'click', ref, target }), {
      decidedBy: 'agent-qa-loop',
      screen: screenWith(button('e1', observed)),
      secretRedactor,
      nameAsShown,
    })
    return { result, fake }
  }

  it('refuses a ref beside a digit borrowed from the whole name as shown', async () => {
    const { result, fake } = await choose(order, 'Order 1', 'e1')
    expect(result.status === 'refused' && result.reason).toBe('target-mismatch')
    expect(fake.calls).toEqual([])
  })

  it('refuses a ref beside another replacement instead of the whole name as shown', async () => {
    const { result, fake } = await choose(values.USER_2, nameAsShown(values.USER), 'e1')
    expect(result.status === 'refused' && result.reason).toBe('target-mismatch')
    expect(fake.calls).toEqual([])
  })

  it('sends one click for the whole name as shown with no ref', async () => {
    const { result, fake } = await choose(values.USER_2, nameAsShown(values.USER_2))
    expect.soft(result.status === 'refused' ? result.reason : result.status).toBe('dispatched')
    expect(fake.executed.map(({ action }) => action)).toEqual([{ type: 'click', ref: 'e1' }])
  })
})

describe('the stated-target check inside a dispatch', () => {
  it('scrubs the refusal text before it is cut and keeps the observed name', async () => {
    const name = `${'x'.repeat(71)} pebble\nviolet`
    const secretRedactor = new SecretRedactor(new SecretStore({ LABEL: 'pebble violet' }))
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const target = { role: 'button', name: 'Cancel' }
    const refused = await session.dispatch(act({ type: 'click', ref: 'e1', target }), {
      decidedBy: 'agent-qa-loop',
      screen: screenWith(button('e1', name)),
      secretRedactor,
    })

    expect(refused.status === 'refused' && refused.reason === 'target-mismatch').toBe(true)
    expect(fake.calls.length === 0).toBe(true)
    expect(readTargetRefusalMeta(refused.result)?.observed.name === name).toBe(true)
    expect(refused.result.error?.includes('pebble')).toBe(false)
    expect(refused.error === refused.result.error).toBe(true)
  })

  it('scrubs a value formed by quoting a name in the finished refusal', async () => {
    const name = 'marigold'
    const value = JSON.stringify(name)
    const secretRedactor = new SecretRedactor(new SecretStore({ LABEL: value }))
    const session = createCtrlSession(makeFakeAdapter().adapter)
    const target = { role: 'button', name: 'Cancel' }
    const refused = await session.dispatch(act({ type: 'click', ref: 'e1', target }), {
      decidedBy: 'agent-qa-loop',
      screen: screenWith(button('e1', name)),
      secretRedactor,
    })

    expect(refused.status === 'refused' && refused.reason === 'target-mismatch').toBe(true)
    expect(refused.result.error?.includes(value)).toBe(false)
    expect(refused.result.error?.includes(secretRedactor.redactString(value))).toBe(true)
  })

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

const followUp =
  'No input was sent. Re-observe the screen and use the ref of the element you mean, '
  + 'or state the element this ref really is.'

describe('what the stated-target check judges', () => {
  it('judges the stated targets the context hands in for an action that carries no target', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const mismatch =
      'target-mismatch: ref e2 is button "Log in", but the stated target is button "Sign up" '
      + `(name-no-shared-word). ${followUp}`

    const refused = await session.dispatch({ type: 'click', ref: 'e2' } as Action, {
      decidedBy: 'agent-qa-loop',
      screen: login,
      statedTargets: { ref: { role: 'button', name: 'Sign up' } },
    })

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
  })

  it('comes back with a declared secret masked in the stated and the observed name, in the block and in the sentence', async () => {
    const secret = 'tulip-orbit-7731'
    const [field, logIn] = login.elements
    const screen = makeScreenState({
      elements: [{ ...field!, name: `Notes ${secret}`, labels: {} }, logIn!],
    })
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const mismatch =
      'target-mismatch: ref e1 is textbox "Notes [secret:CODE]", but the stated target is '
      + `button "Open [secret:CODE]" (role-kind). ${followUp}`

    const refused = await session.dispatch(
      act({ type: 'click', ref: 'e1', target: { role: 'button', name: `Open ${secret}` } }),
      {
        decidedBy: 'agent-qa-loop',
        screen,
        secretRedactor: new SecretRedactor(new SecretStore({ CODE: secret })),
      },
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
            stated: { role: 'button', name: 'Open [secret:CODE]' },
            observed: { role: 'textbox', name: 'Notes [secret:CODE]' },
            reasons: ['role-kind'],
            rowStated: false,
            inputSent: false,
          },
        },
      },
      error: mismatch,
    })
    expect(fake.calls).toStrictEqual([])
  })

  it('cuts the observed row to 200 characters in the block', async () => {
    const order = `Order 1001 ${'with a long delivery note '.repeat(12).trim()}`
    const row = { ...button('e1', order), role: 'row' }
    const edit = { ...button('e2', 'Edit'), hierarchy: { parentRef: asRef('e1') } }
    const session = createCtrlSession(makeFakeAdapter().adapter)
    const observedRow = order.slice(0, 200)
    const mismatch =
      `target-mismatch: ref e2 is button "Edit" in row "${observedRow.slice(0, 80)}…", `
      + `but the stated target is button "Edit" in row "Order 2002" (row). ${followUp}`

    const stated = { role: 'button', name: 'Edit', row: 'Order 2002' }

    const refused = await session.dispatch(act({ type: 'click', ref: 'e2', target: stated }), {
      decidedBy: 'agent-qa-loop',
      screen: screenWith(row, edit),
    })

    expect(order.length).toBeGreaterThan(200)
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
            stated,
            observed: { role: 'button', name: 'Edit', row: observedRow },
            reasons: ['row'],
            rowStated: true,
            inputSent: false,
          },
        },
      },
      error: mismatch,
    })
  })

  it('refuses a valid ref when the conflicting name decodes to nothing', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const screen = screenWith(button('e1', 'Continue'))
    const target = { role: 'button', name: '\\t' }

    const refused = await session.dispatch(act({ type: 'click', ref: 'e1', target }), {
      decidedBy: 'agent-qa-loop',
      screen,
    })

    expect(refused).toMatchObject({
      status: 'refused',
      reason: 'target-mismatch',
      result: {
        metadata: {
          targetRefusal: { stated: target, reasons: ['name-no-shared-word'], inputSent: false },
        },
      },
    })
    expect(fake.calls).toStrictEqual([])
  })

  it('sends a ref for a name with a leading tab stated as the tree prints it', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const screen = screenWith(button('e1', '\tOK'))
    const target = { role: 'button', name: '\\tOK' }

    const sent = await session.dispatch(act({ type: 'click', ref: 'e1', target }), {
      decidedBy: 'agent-qa-loop',
      screen,
    })

    expect(sent).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.executed.map(({ action }) => action)).toStrictEqual([{ type: 'click', ref: 'e1' }])
  })

  it('sends a stated target that agrees with its ref, without the target', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const sent = await session.dispatch(
      act({ type: 'click', ref: 'e2', target: { role: 'button', name: 'Log in' } }),
      { decidedBy: 'agent-qa-loop', screen: login },
    )

    expect(sent).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.executed.map(({ action }) => action)).toStrictEqual([{ type: 'click', ref: 'e2' }])
  })
})

describe.each(['web', 'android', 'ios'] as const)('a name beside a ref on %s', (platform) => {
  async function click(observed: string, stated: string, nameAsShown?: (name: string) => string) {
    const bounds = { x: 10, y: 20, width: 100, height: 40 }
    const { state: screen } = buildScreenState({
      platform,
      nodes: [{ role: 'button', name: observed, bounds }],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1,
    })
    const ref = screen.elements[0].ref
    const target = { role: 'button', name: stated }
    const fake = makeFakeAdapter()
    fake.adapter.platform = platform
    const session = createCtrlSession(fake.adapter)
    const result = await session.dispatch(act({ type: 'click', ref, target }), {
      decidedBy: 'agent-qa-loop',
      screen,
      nameAsShown,
    })
    return { result, fake, ref }
  }

  const rewrite = (name: string) => name.replaceAll('Delete', 'Remove')
  const inParentheses = '(\\t5)'
  const inSquareBrackets = '[\\t5]'

  it.each([
    ['parentheses', inParentheses, undefined],
    ['square brackets', inSquareBrackets, undefined],
    ['parentheses with a rewrite', inParentheses, rewrite],
    ['square brackets with a rewrite', inSquareBrackets, rewrite],
  ] as const)('refuses a number in %s when the decoded key is empty', async (_, stated, show) => {
    const { result, fake } = await click('Delete 5', stated, show)
    expect({ status: result.status, calls: fake.calls }).toStrictEqual({
      status: 'refused',
      calls: [],
    })
    expect(result).toMatchObject({ reason: 'target-mismatch' })
  })

  it.each([
    ['another digit', '(\\t6)'],
    ['a literal t', '(t5)'],
  ])('refuses a conflicting badge with %s', async (_, stated) => {
    const { result, fake } = await click('Delete 5', stated)
    expect(result).toMatchObject({ status: 'refused', reason: 'target-mismatch' })
    expect(fake.calls).toStrictEqual([])
  })

  it.each([
    ['a tab before a shared digit', 'Delete 5', '\\t5'],
    ['a tab between words', 'Save\tnow', 'Save\\tnow'],
  ])('sends one click to the ref for %s stated with its escape', async (_, observed, stated) => {
    const { result, fake, ref } = await click(observed, stated)
    expect(result.status).toBe('dispatched')
    expect(fake.executed.map(({ action }) => action)).toStrictEqual([{ type: 'click', ref }])
  })
})

describe('what the stated-target check reads of a value', () => {
  const notes = { role: 'textbox', name: 'Shipping notes' }

  function unnamedField(platform: ScreenState['platform']): ScreenState {
    const [field, logIn] = login.elements
    return makeScreenState({
      platform,
      elements: [
        { ...field!, name: '', nameNormalized: '', labels: {}, value: 'alice@example.test' },
        logIn!,
      ],
    })
  }

  it('on a web screen leaves a field value out of the name comparison, and sends', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const sent = await session.dispatch(act({ type: 'click', ref: 'e1', target: notes }), {
      decidedBy: 'agent-qa-loop',
      screen: unnamedField('web'),
    })

    expect(sent.status).toBe('dispatched')
    expect(fake.executed.map(({ action }) => action)).toStrictEqual([{ type: 'click', ref: 'e1' }])
  })

  it('on a web screen refuses a named field stated by a word only its value holds', async () => {
    const [field, logIn] = login.elements
    const screen = makeScreenState({
      elements: [
        { ...field!, name: 'Login', nameNormalized: 'login', labels: {}, value: 'email' },
        logIn!,
      ],
    })
    const stated = { role: 'textbox', name: 'Email' }
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const mismatch =
      'target-mismatch: ref e1 is textbox "Login", but the stated target is textbox "Email" '
      + `(name-no-shared-word). ${followUp}`

    const refused = await session.dispatch(act({ type: 'click', ref: 'e1', target: stated }), {
      decidedBy: 'agent-qa-loop',
      screen,
    })

    expect(screen.platform).toBe('web')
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
            stated,
            observed: { role: 'textbox', name: 'Login' },
            reasons: ['name-no-shared-word'],
            rowStated: false,
            inputSent: false,
          },
        },
      },
      error: mismatch,
    })
    expect(fake.calls).toStrictEqual([])
  })

  it('on an Android screen reads a field value into the name comparison, and refuses an unrelated name', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const mismatch =
      'target-mismatch: ref e1 is textbox "", but the stated target is textbox "Shipping notes" '
      + `(name-no-shared-word). ${followUp}`

    const refused = await session.dispatch(act({ type: 'click', ref: 'e1', target: notes }), {
      decidedBy: 'agent-qa-loop',
      screen: unnamedField('android'),
    })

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
            stated: notes,
            observed: { role: 'textbox', name: '' },
            reasons: ['name-no-shared-word'],
            rowStated: false,
            inputSent: false,
          },
        },
      },
      error: mismatch,
    })
    expect(fake.calls).toStrictEqual([])
  })
})

describe('coordinates on the screen a dispatch grounds on', () => {
  it('refuses coordinates outside the viewport as coordinates-out-of-bounds, sending nothing', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const outside = 'Coordinates (500, 100) for tool "tapCoordinate" are outside bounds 390x844.'

    const refused = await session.dispatch({ type: 'tapCoordinate', x: 500, y: 100 } as Action, {
      decidedBy: 'agent-qa-loop',
      screen: login,
    })

    expect(refused).toStrictEqual({
      status: 'refused',
      reason: 'coordinates-out-of-bounds',
      ...loop,
      result: { success: false, error: outside },
      error: outside,
    })
    expect(fake.calls).toStrictEqual([])
  })
})

describe('the debit around the gate and the stated-target check', () => {
  const refusals: { label: string; action: Action }[] = [
    { label: 'a ref not on the screen', action: { type: 'click', ref: 'e9' } as Action },
    {
      label: 'a target that names two elements',
      action: act({ type: 'click', target: { role: 'button', name: 'Next' } }),
    },
    {
      label: 'a target that names no element',
      action: act({ type: 'click', target: { role: 'button', name: 'Sign up' } }),
    },
    { label: 'an element action with no handle', action: { type: 'click' } as Action },
    {
      label: 'a stated target that contradicts its ref',
      action: act({ type: 'click', ref: 'e1', target: { role: 'button', name: 'Back' } }),
    },
    {
      label: 'coordinates outside the viewport',
      action: { type: 'tapCoordinate', x: 500, y: 100 } as Action,
    },
  ]

  for (const { label, action } of refusals) {
    it(`leaves a bound meter undebited for ${label}`, async () => {
      const fake = makeFakeAdapter()
      const meter = countingMeter()
      const session = createCtrlSession(fake.adapter)

      const refused = await session.dispatch(action, {
        decidedBy: 'agent-qa-loop',
        screen: screenWith(button('e1', 'Next'), button('e2', 'Next')),
        meter,
      })

      expect(refused.status).toBe('refused')
      expect(fake.executed).toStrictEqual([])
      expect(meter.calls).toBe(0)
    })
  }

  it('debits once an action that passes both', async () => {
    const fake = makeFakeAdapter()
    const meter = countingMeter()
    const session = createCtrlSession(fake.adapter)

    const sent = await session.dispatch(
      act({ type: 'click', ref: 'e2', target: { role: 'button', name: 'Log in' } }),
      { decidedBy: 'agent-qa-loop', screen: login, meter },
    )

    expect(sent.status).toBe('dispatched')
    expect(meter.calls).toBe(1)
  })
})

describe('the screen the desired state is judged on', () => {
  const box = (checked: boolean): ElementInfo => ({
    ...button('e1', 'Remember me'),
    role: 'checkbox',
    state: { enabled: true, focused: false, visible: true, checked },
  })
  const tapChecked = { type: 'tap', ref: 'e1', desiredState: 'checked' } as Action

  it("is not the session's latest observation: with no screen handed in the action is sent", async () => {
    const fake = makeFakeAdapter({ observeResults: [screenWith(box(true))] })
    const session = createCtrlSession(fake.adapter)
    await session.observe()

    const sent = await session.dispatch(tapChecked, { decidedBy: 'caller' })

    expect(sent.status).toBe('dispatched')
    expect(fake.executed.map(({ action }) => action)).toStrictEqual([tapChecked])
  })

  it('is the screen handed in, whatever the latest observation shows', async () => {
    const fake = makeFakeAdapter({ observeResults: [screenWith(box(false))] })
    const session = createCtrlSession(fake.adapter)
    await session.observe()

    const skipped = await session.dispatch(tapChecked, {
      decidedBy: 'caller',
      screen: screenWith(box(true)),
    })

    expect(skipped.status).toBe('no-op')
    expect(fake.executed).toStrictEqual([])
  })
})
