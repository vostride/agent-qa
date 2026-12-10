import { describe, expect, it } from 'vitest'

import { asRef, type Action, type ElementInfo, type ScreenState } from '@vostride/agent-qa-schema'

import { SecretRedactor, SecretStore } from '../../secrets.js'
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

const box = { bounds: { x: 0, y: 0, width: 10, height: 10 }, center: { x: 5, y: 5 } }

// The ref map holds every element's ref beside the fixture's own, so the gate finds the refs.
const screenWith = (...elements: ElementInfo[]): ScreenState => {
  const fixture = makeScreenState({ elements })
  const refs = Object.fromEntries(elements.map((element) => [element.ref, box]))
  return { ...fixture, refMap: { ...fixture.refMap, ...refs } }
}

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
  it('still sends', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch({ type: 'tap', ref: 'e2' } as Action, {
      decidedBy: 'agent-qa-loop',
    })

    expect(dispatched.status).toBe('dispatched')
    expect(fake.executed).toHaveLength(1)
  })
})

describe('the order inside a dispatch', () => {
  it('grounds on the screen, then debits, then judges the desired state, then sends', async () => {
    const marks: string[] = []
    const fake = makeFakeAdapter()
    const execute = fake.adapter.execute
    fake.adapter.execute = async (action, options) => {
      marks.push('send')
      return execute(action, options)
    }
    const screen = screenWith(uncheckedBox)
    const { elements, refMap } = screen
    // The gate finds a ref in the ref map; the desired state reads the elements.
    Object.defineProperty(screen, 'refMap', {
      get() {
        marks.push('ground')
        return refMap
      },
    })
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

    expect(marks).toStrictEqual(['ground', 'debit', 'judge', 'send'])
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
      metadata: {
        idempotentNoop: { currentState: 'checked', property: 'checked', inputSent: false },
      },
    })
    expect(dispatched).not.toHaveProperty('error')
    expect(fake.executed).toStrictEqual([])
  })

  it('names the property it read, and masks a declared secret in the value it read', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const select = { type: 'select', ref: 'e3', value: 'Teal' } as Action

    const dispatched = await session.dispatch(select, {
      decidedBy: 'agent-qa-loop',
      screen: screenWith(
        element('e3', 'combobox', {
          value: 'Teal',
          selectedOptions: [{ label: 'Teal', value: 'shade-teal' }],
        }),
      ),
      secretRedactor: new SecretRedactor(new SecretStore({ SHADE: 'Teal' })),
    })

    expect(dispatched.status).toBe('no-op')
    expect(dispatched.result.metadata?.['idempotentNoop']).toStrictEqual({
      currentState: '[secret:SHADE]',
      property: 'value',
      inputSent: false,
    })
    expect(fake.executed).toStrictEqual([])
  })

  it('is a no-op naming expanded when a click asks for a section read as expanded', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const clickExpanded = { type: 'click', ref: 'e4', desiredState: 'expanded' } as Action

    const dispatched = await session.dispatch(clickExpanded, {
      decidedBy: 'agent-qa-loop',
      screen: screenWith(
        element('e4', 'button', {
          state: { enabled: true, focused: false, visible: true, expanded: true },
        }),
      ),
    })

    expect(dispatched.status).toBe('no-op')
    expect(dispatched.result.metadata?.['idempotentNoop']).toStrictEqual({
      currentState: 'expanded',
      property: 'expanded',
      inputSent: false,
    })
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

describe('a value judged on the masked screen the session observed', () => {
  const secretRedactor = new SecretRedactor(new SecretStore({ PLAN: 'Gold plan' }))

  async function observeThenDispatch(observed: ElementInfo, action: Action) {
    const fake = makeFakeAdapter({ observeResults: [screenWith(observed)] })
    const session = createCtrlSession(fake.adapter)
    const observation = await session.observe({ secretRedactor })
    const dispatched = await session.dispatch(action, {
      decidedBy: 'agent-qa-loop',
      screen: observation.state,
      secretRedactor,
    })
    return { dispatched, executed: fake.executed }
  }

  it('a picker whose masked value is still skipped when the action asks for it', async () => {
    const { dispatched, executed } = await observeThenDispatch(
      element('e1', 'combobox', { value: 'Gold plan' }),
      { type: 'pickerSelect', ref: 'e1', value: 'Gold plan' } as Action,
    )

    expect(dispatched.status).toBe('no-op')
    expect(dispatched.result.metadata?.['idempotentNoop']).toStrictEqual({
      currentState: '[secret:PLAN]',
      property: 'value',
      inputSent: false,
    })
    expect(executed).toStrictEqual([])
  })

  it.each([
    ['label', { label: 'Gold plan', value: 'plan-gold' }, '[secret:PLAN]'],
    ['value attribute', { label: 'Gold', value: 'Gold plan' }, 'Gold'],
  ])(
    "a select whose chosen option's %s holds a masked value is still skipped",
    async (_field, option, currentState) => {
      const { dispatched, executed } = await observeThenDispatch(
        element('e1', 'combobox', { value: option.label, selectedOptions: [option] }),
        { type: 'select', ref: 'e1', value: 'Gold plan' } as Action,
      )

      expect(dispatched.status).toBe('no-op')
      expect(dispatched.result.metadata?.['idempotentNoop']).toStrictEqual({
        currentState,
        property: 'value',
        inputSent: false,
      })
      expect(executed).toStrictEqual([])
    },
  )

  it('refuses an action whose value holds a secret marker, and makes it no no-op', async () => {
    const { dispatched, executed } = await observeThenDispatch(
      element('e1', 'combobox', { value: 'Gold plan' }),
      { type: 'pickerSelect', ref: 'e1', value: '[secret:PLAN]' } as Action,
    )

    expect(dispatched.status).toBe('refused')
    expect('reason' in dispatched ? dispatched.reason : undefined).toBe('literal-secret-marker')
    expect(executed).toStrictEqual([])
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
