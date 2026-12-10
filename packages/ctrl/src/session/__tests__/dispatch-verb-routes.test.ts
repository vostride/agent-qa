import { describe, expect, it } from 'vitest'

import type { Action } from '@vostride/agent-qa-schema'

import { SecretRedactor, SecretStore } from '../../secrets.js'
import { makeScreenState } from '../../testing/screen-fixtures.js'
import { defaultRegistry } from '../../tools/registry.js'
import { createCtrlSession } from '../session.js'
import type { CtrlActionMeter } from '../status.js'
import { makeFakeAdapter } from './fake-adapter.js'

const loop = { decidedBy: 'agent-qa-loop', verification: 'none' } as const

const OPEN_APP_ON_WEB =
  "openApp is not executable on web — use navigate(url) with the target app's web address instead."

// Built the way the loop builds a planned action: the bare fields, parsed with the tool's schema.
function bare(toolId: string, fields: Record<string, unknown>): Action {
  const def = defaultRegistry.get(toolId)
  if (def === undefined) throw new Error(`no tool ${toolId}`)
  return { type: def.type, ...(def.schema.parse(fields) as Record<string, unknown>) } as Action
}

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

describe('a verb is sent, answered inside the core, or refused by type', () => {
  it('sends a click to the adapter once', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const click = bare('web_click', { ref: 'e1' })

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.executed.map((call) => call.action)).toStrictEqual([click])
  })

  it('hands a setVariable to the variable sink and executes nothing', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const stored: Array<[string, string]> = []

    const dispatched = await session.dispatch(
      bare('common_setVariable', { name: 'ORDER', value: '1042' }),
      { decidedBy: 'agent-qa-loop', onSetVariable: (name, value) => stored.push([name, value]) },
    )

    expect(dispatched).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(stored).toStrictEqual([['ORDER', '1042']])
    expect(fake.calls).toStrictEqual([])
  })

  it('mints a uniqueValue and executes nothing', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(bare('web_uniqueValue', { prefix: 'user' }), {
      decidedBy: 'agent-qa-loop',
      uniqueValueGenerator: () => 'abc123',
    })

    expect(dispatched).toStrictEqual({
      status: 'dispatched',
      ...loop,
      result: { success: true, metadata: { uniqueValue: { value: 'userabc123', prefix: 'user' } } },
    })
    expect(fake.calls).toStrictEqual([])
  })

  it('refuses an openApp on a web adapter and executes nothing', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(bare('common_openApp', { appName: 'Settings' }), {
      decidedBy: 'agent-qa-loop',
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'verb-not-on-platform',
      ...loop,
      result: { success: false, error: OPEN_APP_ON_WEB },
      error: OPEN_APP_ON_WEB,
    })
    expect(fake.calls).toStrictEqual([])
  })

  it('sends an openApp on an Android adapter', async () => {
    const fake = makeFakeAdapter()
    fake.adapter.platform = 'android'
    const session = createCtrlSession(fake.adapter)
    const openApp = bare('common_openApp', { appName: 'Settings' })

    const dispatched = await session.dispatch(openApp, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.executed.map((call) => call.action)).toStrictEqual([openApp])
  })

  it.each([
    ['assertAI', 'common_assertAI', { claim: 'the banner is visible' }],
    [
      'extractAI',
      'common_extractAI',
      { query: 'the order id', schema: [{ name: 'id', type: 'string', description: 'the id' }] },
    ],
    ['reportValue', 'common_reportValue', { value: '42' }],
  ])('refuses %s as a verb the run loop answers and executes nothing', async (verb, id, fields) => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const sentence = `${verb} is not dispatched by the control core: the run loop answers it. Nothing was sent.`

    const dispatched = await session.dispatch(bare(id, fields), { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'loop-only-verb',
      ...loop,
      result: { success: false, error: sentence },
      error: sentence,
    })
    expect(fake.calls).toStrictEqual([])
  })

  it('debits a bound meter once for a verb it refuses', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const meter = countingMeter()

    const dispatched = await session.dispatch(bare('common_openApp', { appName: 'Settings' }), {
      decidedBy: 'agent-qa-loop',
      meter,
    })

    expect(dispatched.status).toBe('refused')
    expect(meter.calls).toBe(1)
    expect(fake.calls).toStrictEqual([])
  })

  it('refuses an action whose verb is not in the catalog and executes nothing', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const sentence = 'wait is not a verb of the action catalog. Nothing was sent.'

    const dispatched = await session.dispatch({ type: 'wait' } as unknown as Action, {
      decidedBy: 'agent-qa-loop',
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'unknown-verb',
      ...loop,
      result: { success: false, error: sentence },
      error: sentence,
    })
    expect(fake.calls).toStrictEqual([])
  })

  it('refuses a verb the catalog lacks before anything is grounded, debited once, asking the adapter nothing', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const meter = countingMeter()
    const sentence = 'wait is not a verb of the action catalog. Nothing was sent.'

    const dispatched = await session.dispatch({ type: 'wait', ref: 'e9' } as unknown as Action, {
      decidedBy: 'agent-qa-loop',
      screen: makeScreenState(),
      meter,
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'unknown-verb',
      ...loop,
      result: { success: false, error: sentence },
      error: sentence,
    })
    expect(meter.calls).toBe(1)
    expect(fake.calls).toStrictEqual([])
  })

  it("masks a declared secret's value in the verb it names as not in the catalog", async () => {
    const session = createCtrlSession(makeFakeAdapter().adapter)
    const sentence = '[secret:PASSWORD] is not a verb of the action catalog. Nothing was sent.'

    const dispatched = await session.dispatch({ type: 'tulip-orbit-7731' } as unknown as Action, {
      decidedBy: 'agent-qa-loop',
      secretRedactor: new SecretRedactor(new SecretStore({ PASSWORD: 'tulip-orbit-7731' })),
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'unknown-verb',
      ...loop,
      result: { success: false, error: sentence },
      error: sentence,
    })
  })
})
