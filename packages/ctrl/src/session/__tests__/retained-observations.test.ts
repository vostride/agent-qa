import { expect, it } from 'vitest'

import { asRef, type Action } from '@vostride/agent-qa-schema'

import { buildScreenState } from '../../screen-builder.js'
import { SecretRedactor, SecretStore } from '../../secrets.js'
import { makeInterimNodes, makeScreenState } from '../../testing/screen-fixtures.js'
import { createCtrlSession } from '../session.js'
import type { CtrlObservation } from '../status.js'
import { makeFakeAdapter } from './fake-adapter.js'

const caller = { decidedBy: 'caller' } as const

function screenNamed(name: string) {
  const { buildInput } = makeInterimNodes('login-screen')
  return buildScreenState({
    ...buildInput,
    platform: 'web',
    nodes: [{ role: 'button', name, bounds: { x: 0, y: 0, width: 80, height: 40 } }],
  }).state
}

function expectNext(previous: CtrlObservation, next: CtrlObservation) {
  expect(Number(next.id.slice(1))).toBe(Number(previous.id.slice(1)) + 1)
}

it('retains each returned observation with its masked state, tree and image', async () => {
  const { buildInput } = makeInterimNodes('login-screen')
  const states = ['From', 'To'].map((name) =>
    buildScreenState({
      ...buildInput,
      platform: 'web',
      nodes: [{ role: 'textbox', name, value: 'sample' }],
    }).state,
  )
  const images = [Buffer.from('first'), Buffer.from('second')]
  const shots = [...images]
  const fake = makeFakeAdapter({ observeResults: states, screenshot: async () => shots.shift() })
  fake.adapter.fullTreeOf = (state) => [
    { role: 'textbox', name: state.elements[0].name, read: { value: state.elements[0].value } },
  ]
  const session = createCtrlSession(fake.adapter)
  const options = {
    screenshot: true,
    secretRedactor: new SecretRedactor(new SecretStore({ CODE: 'sample' })),
  }
  const returned = [await session.observe(options), await session.observe(options)]

  for (const [index, observation] of returned.entries()) {
    const held = session.retained(observation.id)
    expect(held).toBe(observation)
    expect(held?.state.elements[0].value).toBe('[secret:CODE]')
    expect(held?.fullTree?.[0].read?.value).toBe('[secret:CODE]')
    expect(held?.screenshot).toBe(images[index])
  }
})

it('keeps fresh observations from both a stale binding and a reported ref miss', async () => {
  const fake = makeFakeAdapter({
    observeResults: [screenNamed('Start'), screenNamed('Back'), screenNamed('Next')],
  })
  const session = createCtrlSession(fake.adapter)
  const first = await session.observe()
  const click = { type: 'click', ref: asRef('e9') } as Action
  const refusal = await session.dispatch(click, { ...caller, screen: first.state })
  if (!('staleBinding' in refusal)) throw new Error('expected a stale binding')
  const fresh = refusal.staleBinding.observation
  const reported = await session.reportRefMiss(
    click,
    { error: 'Unknown ref' },
    { ...caller, screen: fresh.state },
  )
  const latest = reported.staleBinding.observation

  expect(session.retained(first.id)).toBe(first)
  expect(session.retained(fresh.id)).toBe(fresh)
  expect(session.retained(latest.id)).toBe(latest)
})

it('issues one id for the settled screen across several polls', async () => {
  const ready = screenNamed('Ready')
  const fake = makeFakeAdapter({
    observeResults: [screenNamed('Start'), screenNamed('Loading'), ready, ready],
  })
  const session = createCtrlSession(fake.adapter)
  const before = await session.observe()
  const settled = await session.observe({ settle: { maxPolls: 4, intervalMs: 0 } })
  const after = await session.observe()

  expect(settled.settled).toBe(true)
  expect(settled.state).toBe(ready)
  expectNext(before, settled)
  expectNext(settled, after)
  expect(session.retained(settled.id)).toBe(settled)
})

it('releases all but the last observation and continues numbering from it', async () => {
  const session = createCtrlSession(makeFakeAdapter().adapter)
  const first = await session.observe()
  const middle = await session.observe()
  const last = await session.observe()
  session.releaseObservations()

  expect(session.retained(first.id)).toBeUndefined()
  expect(session.retained(middle.id)).toBeUndefined()
  expect(session.retained(last.id)).toBe(last)
  expectNext(last, await session.observe())
})

it('forgets every observation and continues numbering across attempts', async () => {
  const session = createCtrlSession(makeFakeAdapter().adapter)
  const first = await session.observe()
  const last = await session.observe()
  session.forgetObservations()

  expect(session.retained(first.id)).toBeUndefined()
  expect(session.retained(last.id)).toBeUndefined()
  expectNext(last, await session.observe())
  expect(session.retained(first.id)).toBeUndefined()
})

const tap = { type: 'tapCoordinate', x: 50, y: 50, coordSpace: 'viewport' } as Action
const transform = { coordSpace: 'viewport', scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 } as const

function androidSession() {
  const fake = makeFakeAdapter({ observeResults: [makeScreenState({ platform: 'android' })] })
  fake.adapter.platform = 'android'
  return createCtrlSession(fake.adapter)
}

it('takes the last retained observation as latest after a stale binding', async () => {
  const session = androidSession()
  const press = (observationId: string) =>
    session.dispatch(tap, { ...caller, observationId, transform })
  const first = await session.observe()
  expect((await press(first.id)).status).toBe('dispatched')

  const missed = await session.dispatch({ type: 'tap', ref: asRef('e9') } as Action, caller)
  if (!('staleBinding' in missed)) throw new Error('expected a stale binding')
  const fresh = missed.staleBinding.observation
  expect(session.retained(fresh.id)).toBe(fresh)
  expect(await press(first.id)).toMatchObject({ reason: 'coordinate-observation-stale' })
  expect((await press(fresh.id)).status).toBe('dispatched')
  session.releaseObservations()
  expect((await press(fresh.id)).status).toBe('dispatched')
  session.forgetObservations()
  expect(await press(fresh.id)).toMatchObject({ reason: 'coordinate-observation-stale' })
})

it('grounds a dispatch on the kept screen after release and on none after forgetting', async () => {
  const fake = makeFakeAdapter({ observeResults: [screenNamed('Start'), screenNamed('Finish')] })
  const session = createCtrlSession(fake.adapter)
  await session.observe()
  const last = await session.observe()
  const click = { type: 'click', target: { role: 'button', name: 'Finish' } } as unknown as Action
  session.releaseObservations()
  await session.dispatch(click, caller)
  session.forgetObservations()
  await session.dispatch(click, caller)

  expect(fake.executed.map(({ action }) => action)).toStrictEqual([
    { type: 'click', ref: last.state.elements[0].ref },
    click,
  ])
})

it('accepts a point on the kept observation and refuses the same id once forgotten', async () => {
  const session = androidSession()
  await session.observe()
  const last = await session.observe()
  const context = { ...caller, observationId: last.id, transform, screen: last.state }
  session.releaseObservations()
  expect((await session.dispatch(tap, context)).status).toBe('dispatched')
  session.forgetObservations()
  expect(await session.dispatch(tap, context)).toMatchObject({
    status: 'refused',
    reason: 'coordinate-observation-stale',
  })
})

it('cannot retrieve an id only another session issued', async () => {
  const session = createCtrlSession(makeFakeAdapter().adapter)
  const other = createCtrlSession(makeFakeAdapter().adapter)
  await session.observe()
  await other.observe()
  const foreign = await other.observe()

  expect(session.retained(foreign.id)).toBeUndefined()
  expect(other.retained(foreign.id)).toBe(foreign)
})
