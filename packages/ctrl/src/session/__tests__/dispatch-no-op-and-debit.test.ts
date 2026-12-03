import { describe, expect, it } from 'vitest'

import { asRef, type Action, type ElementInfo, type ScreenState } from '@vostride/agent-qa-schema'

import type { StorageStatePort } from '../../storage-state/port.js'
import { makeScreenState } from '../../testing/screen-fixtures.js'
import { createCtrlSession } from '../session.js'
import type { CtrlActionMeter } from '../status.js'
import { makeFakeAdapter } from './fake-adapter.js'

function countingMeter(marks: string[] = []): CtrlActionMeter & { calls: number } {
  const meter = {
    calls: 0,
    tryDebitAction() {
      meter.calls++
      marks.push('debit')
      return true
    },
  }
  return meter
}

function element(ref: string, role: string, extra: Partial<ElementInfo>): ElementInfo {
  return {
    ref: asRef(ref),
    role,
    name: ref,
    nameNormalized: ref,
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
    ...extra,
  }
}

const checkedBox = element('e1', 'checkbox', {
  state: { enabled: true, focused: false, visible: true, checked: true },
})
const uncheckedBox = element('e1', 'checkbox', {
  state: { enabled: true, focused: false, visible: true, checked: false },
})

const screenWith = (...elements: ElementInfo[]): ScreenState => makeScreenState({ elements })

const tapChecked = { type: 'tap', ref: 'e1', desiredState: 'checked' } as Action

const store: StorageStatePort = {
  async save(name) {
    return { name, fingerprint: `fp-${name}` }
  },
  async load() {
    return { cookies: [] }
  },
}

describe('a dispatch with a meter bound debits it once', () => {
  const cases: { label: string; action: Action; storageState?: StorageStatePort }[] = [
    { label: 'a plain send', action: { type: 'tap', ref: 'e2' } as Action },
    {
      label: 'a refusal',
      action: {
        type: 'fill', ref: 'e2', text: '[secret:PASSWORD]', clearMode: 'replace', submit: false,
      } as Action,
    },
    { label: 'a setVariable', action: { type: 'setVariable', name: 'x', value: '1' } as Action },
    { label: 'a uniqueValue', action: { type: 'uniqueValue', prefix: 'user_' } as Action },
    {
      label: 'an assertValue',
      action: { type: 'assertValue', source: 'url', op: 'contains', expected: 'x' } as Action,
    },
    {
      label: 'a storage-state action',
      action: { type: 'storageState', op: 'restore', name: 'authed' } as Action,
      storageState: store,
    },
    { label: 'a no-op', action: tapChecked },
  ]

  for (const { label, action, storageState } of cases) {
    it(label, async () => {
      const meter = countingMeter()
      const session = createCtrlSession(makeFakeAdapter().adapter)

      await session.dispatch(action, {
        decidedBy: 'agent-qa-loop',
        meter,
        screen: screenWith(checkedBox),
        ...(storageState ? { storageState } : {}),
      })

      expect(meter.calls).toBe(1)
    })
  }
})

describe('a dispatch with no meter bound', () => {
  it('debits nothing and still sends', async () => {
    const meter = countingMeter()
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch({ type: 'tap', ref: 'e2' } as Action, {
      decidedBy: 'agent-qa-loop',
    })

    expect(meter.calls).toBe(0)
    expect(dispatched.status).toBe('dispatched')
    expect(fake.executed).toHaveLength(1)
  })
})

describe('the order inside a dispatch', () => {
  it('debits before the desired state is judged and before anything is sent', async () => {
    const marks: string[] = []
    const fake = makeFakeAdapter()
    const execute = fake.adapter.execute
    fake.adapter.execute = async (action, options) => {
      marks.push('send')
      return execute(action, options)
    }
    const screen = screenWith(uncheckedBox)
    const elements = screen.elements
    Object.defineProperty(screen, 'elements', {
      get() {
        marks.push('judge')
        return elements
      },
    })
    const session = createCtrlSession(fake.adapter)

    await session.dispatch(tapChecked, {
      decidedBy: 'agent-qa-loop',
      meter: countingMeter(marks),
      screen,
    })

    expect(marks).toStrictEqual(['debit', 'judge', 'send'])
  })
})

describe('the desired state of an action', () => {
  it('is a no-op with no input and no error when it already holds on the screen', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(tapChecked, {
      decidedBy: 'agent-qa-loop',
      screen: screenWith(checkedBox),
    })

    expect(dispatched.status).toBe('no-op')
    expect(dispatched.result).toStrictEqual({
      success: false,
      metadata: { idempotentNoop: { currentState: 'checked', inputSent: false } },
    })
    expect(dispatched).not.toHaveProperty('error')
    expect(fake.executed).toStrictEqual([])
  })

  it('is sent when it does not hold on the screen', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(tapChecked, {
      decidedBy: 'agent-qa-loop',
      screen: screenWith(uncheckedBox),
    })

    expect(dispatched.status).toBe('dispatched')
    expect(fake.executed.map((call) => call.action)).toStrictEqual([tapChecked])
  })

  it('is sent with no screen, even when it would hold', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(tapChecked, { decidedBy: 'agent-qa-loop' })

    expect(dispatched.status).toBe('dispatched')
    expect(fake.executed.map((call) => call.action)).toStrictEqual([tapChecked])
  })
})

describe('a value verb is never a no-op', () => {
  const held = { ref: 'e1', desiredState: 'checked', value: 'Blue' }
  const screen = screenWith(checkedBox, element('e3', 'combobox', { value: 'Blue' }))
  const cases: { label: string; action: Action; storageState?: StorageStatePort }[] = [
    { label: 'a uniqueValue', action: { type: 'uniqueValue', prefix: 'u_', ...held } as Action },
    {
      label: 'an assertValue',
      action: { type: 'assertValue', source: 'url', op: 'contains', ...held } as Action,
    },
    {
      label: 'a storage-state action',
      action: { type: 'storageState', op: 'restore', name: 'authed', ...held } as Action,
      storageState: store,
    },
  ]

  for (const { label, action, storageState } of cases) {
    it(label, async () => {
      const session = createCtrlSession(makeFakeAdapter().adapter)

      const dispatched = await session.dispatch(action, {
        decidedBy: 'agent-qa-loop',
        screen,
        ...(storageState ? { storageState } : {}),
      })

      expect(dispatched.status).not.toBe('no-op')
      expect(dispatched.result.metadata?.['idempotentNoop']).toBeUndefined()
    })
  }
})

describe('a resend goes to the adapter as it is', () => {
  const answer = { success: true, data: 'https://x.test/actual' }
  const cases: { label: string; action: Action }[] = [
    {
      label: 'an assertValue',
      action: {
        type: 'assertValue', source: 'url', op: 'equals', expected: 'https://x.test/expected',
      } as Action,
    },
    { label: 'a uniqueValue', action: { type: 'uniqueValue', prefix: 'user_' } as Action },
    {
      label: 'a storage-state save with no store bound',
      action: { type: 'storageState', op: 'save', name: 'authed' } as Action,
    },
  ]

  for (const { label, action } of cases) {
    it(`sends ${label} and returns the adapter's answer`, async () => {
      const fake = makeFakeAdapter({ executeResult: answer })
      const session = createCtrlSession(fake.adapter)
      const outcomes: unknown[] = []

      const dispatched = await session.dispatch(action, {
        decidedBy: 'agent-qa-loop',
        resend: true,
        recorder: { recordAssertOutcome: (outcome) => outcomes.push(outcome) },
      })

      expect(dispatched).toStrictEqual({
        status: 'dispatched',
        decidedBy: 'agent-qa-loop',
        verification: 'none',
        result: answer,
      })
      expect(fake.executed.map((call) => call.action)).toStrictEqual([action])
      expect(outcomes).toStrictEqual([])
    })
  }

  it('sends an action whose desired state already holds on the screen', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(tapChecked, {
      decidedBy: 'agent-qa-loop',
      resend: true,
      screen: screenWith(checkedBox),
    })

    expect(dispatched.status).toBe('dispatched')
    expect(fake.executed.map((call) => call.action)).toStrictEqual([tapChecked])
  })

  it('still debits the meter once', async () => {
    const meter = countingMeter()
    const session = createCtrlSession(makeFakeAdapter().adapter)

    await session.dispatch(tapChecked, { decidedBy: 'agent-qa-loop', resend: true, meter })

    expect(meter.calls).toBe(1)
  })
})
