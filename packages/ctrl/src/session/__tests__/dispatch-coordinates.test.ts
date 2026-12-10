import { describe, expect, it } from 'vitest'

import type { Action } from '@vostride/agent-qa-schema'

import { makeScreenState } from '../../testing/screen-fixtures.js'
import { createCtrlSession } from '../session.js'
import type { CtrlActionMeter, CtrlInputTransform } from '../status.js'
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

function androidSession() {
  const fake = makeFakeAdapter({ observeResults: [android] })
  fake.adapter.platform = 'android'
  return { fake, session: createCtrlSession(fake.adapter) }
}

const android = makeScreenState({ platform: 'android' })

const transform: CtrlInputTransform = {
  coordSpace: 'viewport',
  scaleX: 1,
  scaleY: 1,
  offsetX: 0,
  offsetY: 0,
}

const loop = { decidedBy: 'agent-qa-loop', verification: 'none' } as const

const tap = { type: 'tapCoordinate', x: 100, y: 200, coordSpace: 'viewport' } as Action

describe('a coordinate action and the observation it was read from', () => {
  it('refuses a tapCoordinate with no observation id as coordinate-observation-missing', async () => {
    const { fake, session } = androidSession()
    const meter = countingMeter()
    const missing =
      "tapCoordinate names a point, but no observation it was read from: a coordinate action needs the id of the session's latest observation. Nothing was sent."

    const refused = await session.dispatch(tap, {
      decidedBy: 'agent-qa-loop',
      screen: android,
      transform,
      meter,
    })

    expect(refused).toStrictEqual({
      status: 'refused',
      reason: 'coordinate-observation-missing',
      ...loop,
      result: { success: false, error: missing },
      error: missing,
    })
    expect(fake.calls).toStrictEqual([])
    expect(meter.calls).toBe(0)
  })

  it('refuses one with the id of an earlier observation as coordinate-observation-stale', async () => {
    const { fake, session } = androidSession()
    const meter = countingMeter()
    const earlier = await session.observe()
    const latest = await session.observe()
    const stale =
      "tapCoordinate names a point read from observation o1, which is not the session's latest observation: read the point again from the latest one. Nothing was sent."

    const refused = await session.dispatch(tap, {
      decidedBy: 'agent-qa-loop',
      screen: latest.state,
      observationId: earlier.id,
      transform,
      meter,
    })

    expect(refused).toStrictEqual({
      status: 'refused',
      reason: 'coordinate-observation-stale',
      ...loop,
      result: { success: false, error: stale },
      error: stale,
    })
    expect(fake.calls).toStrictEqual(['observe', 'observe'])
    expect(meter.calls).toBe(0)
  })

  it('refuses one with the latest id and no transform as coordinate-transform-missing', async () => {
    const { fake, session } = androidSession()
    const meter = countingMeter()
    const latest = await session.observe()
    const missing =
      'tapCoordinate names a point, but no transform from the observation to the input: a coordinate action needs one. Nothing was sent.'

    const refused = await session.dispatch(tap, {
      decidedBy: 'agent-qa-loop',
      screen: latest.state,
      observationId: latest.id,
      meter,
    })

    expect(refused).toStrictEqual({
      status: 'refused',
      reason: 'coordinate-transform-missing',
      ...loop,
      result: { success: false, error: missing },
      error: missing,
    })
    expect(fake.calls).toStrictEqual(['observe'])
    expect(meter.calls).toBe(0)
  })

  it('sends one with the latest id and a transform, and debits it once', async () => {
    const { fake, session } = androidSession()
    const meter = countingMeter()
    const latest = await session.observe()

    const sent = await session.dispatch(tap, {
      decidedBy: 'agent-qa-loop',
      screen: latest.state,
      observationId: latest.id,
      transform,
      meter,
    })

    expect(sent).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.calls).toStrictEqual(['observe', 'execute'])
    expect(fake.executed).toStrictEqual([{ action: tap, options: {} }])
    expect(meter.calls).toBe(1)
  })

  it('takes the observation a stale-binding result returned as the latest', async () => {
    const { fake, session } = androidSession()
    const planned = await session.observe()

    const missed = await session.dispatch({ type: 'tap', ref: 'e9' } as Action, {
      decidedBy: 'agent-qa-loop',
      screen: planned.state,
    })
    if (!('staleBinding' in missed)) throw new Error('expected a stale binding')
    const fresh = missed.staleBinding.observation

    const sent = await session.dispatch(tap, {
      decidedBy: 'agent-qa-loop',
      screen: fresh.state,
      observationId: fresh.id,
      transform,
    })

    expect(fresh.id).toBe('o2')
    expect(sent).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.calls).toStrictEqual(['observe', 'observe', 'execute'])
  })
})

describe('which actions are coordinate actions', () => {
  const byRef: { label: string; action: Action }[] = [
    { label: 'a multiTap', action: { type: 'multiTap', fingers: 2, ref: 'e1' } as Action },
    { label: 'a pinch', action: { type: 'pinch', scale: 2, ref: 'e1' } as Action },
  ]

  for (const { label, action } of byRef) {
    it(`sends ${label} that names a ref and no point with no observation id`, async () => {
      const { fake, session } = androidSession()

      const sent = await session.dispatch(action, { decidedBy: 'agent-qa-loop', screen: android })

      expect(sent).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
      expect(fake.executed).toStrictEqual([{ action, options: {} }])
    })
  }

  const byPoint: { label: string; verb: string; action: Action }[] = [
    {
      label: 'a multiTap with a point',
      verb: 'multiTap',
      action: { type: 'multiTap', fingers: 2, x: 100, y: 200, coordSpace: 'viewport' } as Action,
    },
    {
      label: 'a pinch with a point',
      verb: 'pinch',
      action: { type: 'pinch', scale: 2, x: 100, y: 200, coordSpace: 'viewport' } as Action,
    },
    {
      label: 'a swipe by points',
      verb: 'swipe',
      action: {
        type: 'swipe',
        mode: 'path',
        from: { x: 100, y: 600 },
        to: { x: 100, y: 200 },
        coordSpace: 'viewport',
        durationMs: 300,
      } as Action,
    },
  ]

  for (const { label, verb, action } of byPoint) {
    it(`refuses ${label} with no observation id`, async () => {
      const { fake, session } = androidSession()
      const meter = countingMeter()
      const missing =
        `${verb} names a point, but no observation it was read from: a coordinate action needs the id of the session's latest observation. Nothing was sent.`

      const refused = await session.dispatch(action, {
        decidedBy: 'agent-qa-loop',
        screen: android,
        transform,
        meter,
      })

      expect(refused).toStrictEqual({
        status: 'refused',
        reason: 'coordinate-observation-missing',
        ...loop,
        result: { success: false, error: missing },
        error: missing,
      })
      expect(fake.calls).toStrictEqual([])
      expect(meter.calls).toBe(0)
    })
  }

  it('sends a swipe by direction with no observation id', async () => {
    const { fake, session } = androidSession()
    const swipe = { type: 'swipe', mode: 'direction', direction: 'up', durationMs: 300 } as Action

    const sent = await session.dispatch(swipe, { decidedBy: 'agent-qa-loop', screen: android })

    expect(sent).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.executed).toStrictEqual([{ action: swipe, options: {} }])
  })
})
