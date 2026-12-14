import { expect, it } from 'vitest'

import { asRef, screenIdentityHash, screenStateHash, type Action } from '@vostride/agent-qa-schema'

import type { ObservationFacts } from '../../adapter/platform.js'
import { buildScreenState } from '../../screen-builder.js'
import { SecretRedactor, SecretStore } from '../../secrets.js'
import { makeInterimNodes } from '../../testing/screen-fixtures.js'
import { createCtrlSession } from '../session.js'
import { makeFakeAdapter } from './fake-adapter.js'

const { buildInput, nodes } = makeInterimNodes('login-screen')
const viewport = { width: 1024, height: 720 }
const facts: ObservationFacts = {
  reader: 'aria-snapshot',
  frames: [
    { key: '', read: 'read', generation: 42, elementCount: 12, busyRegions: 1 },
    { key: 'f1', read: 'failed' },
    { key: 'f2', read: 'unreachable' },
    { key: 'f3', read: 'not-shown' },
  ],
}

it('keeps capture time, viewport and stable web refs outside both screen hashes', async () => {
  const { state } = buildScreenState({ ...buildInput, nodes, platform: 'web', viewport })
  const keys = Object.keys(state)
  const identity = screenIdentityHash(state)
  const hash = screenStateHash(state)
  const { adapter } = makeFakeAdapter({ observeResults: [state] })
  adapter.observationFactsOf = () => facts

  const observation = await createCtrlSession(adapter).observe()

  expect(observation.capturedAt).toBe(buildInput.timestamp)
  expect(observation.viewport).toStrictEqual(viewport)
  expect(observation.refMode).toBe('stable')
  expect(observation.hash).toBe(identity)
  expect(screenIdentityHash(observation.state)).toBe(identity)
  expect(screenStateHash(observation.state)).toBe(hash)
  expect(Object.keys(observation.state)).toStrictEqual(keys)
})

it.each(['android', 'ios'] as const)('reports per-observation refs on %s', async (platform) => {
  const { state } = buildScreenState({ ...buildInput, nodes, platform })
  const { adapter } = makeFakeAdapter({ observeResults: [state] })
  adapter.platform = platform

  const observation = await createCtrlSession(adapter).observe()

  expect(observation.refMode).toBe('per-observation')
  expect(observation.capturedAt).toBe(state.timestamp)
  expect(observation.viewport).toStrictEqual(buildInput.viewport)
})

it('asks for the reader and frames with the settled state before masking it', async () => {
  const first = buildScreenState({ ...buildInput, nodes, platform: 'web' }).state
  const last = { ...first, timestamp: first.timestamp + 1 }
  const { adapter } = makeFakeAdapter({ observeResults: [first, last] })
  adapter.observationFactsOf = (state) => (state === last ? facts : undefined)

  const observation = await createCtrlSession(adapter).observe({
    settle: { maxPolls: 2, intervalMs: 0 },
    secretRedactor: new SecretRedactor(new SecretStore({})),
  })

  expect(observation.settled).toBe(true)
  expect(observation.capturedAt).toBe(last.timestamp)
  expect(observation.reader).toBe(facts.reader)
  expect(observation.frames).toStrictEqual(facts.frames)
})

it('omits reader and frames when the adapter has no facts for the state', async () => {
  const { adapter } = makeFakeAdapter()
  const session = createCtrlSession(adapter)
  const withoutOperation = await session.observe()
  adapter.observationFactsOf = () => undefined

  for (const observation of [withoutOperation, await session.observe()]) {
    expect('reader' in observation).toBe(false)
    expect('frames' in observation).toBe(false)
  }
})

it('reports capture and frame facts on a stale binding and a reported ref miss', async () => {
  const { state } = buildScreenState({ ...buildInput, nodes, platform: 'web', viewport })
  const { adapter } = makeFakeAdapter({ observeResults: [state] })
  adapter.observationFactsOf = () => facts
  const session = createCtrlSession(adapter)
  const click = { type: 'click', ref: asRef('e9') } as Action
  const context = { decidedBy: 'caller', screen: state } as const
  const refusal = await session.dispatch(click, context)
  if (!('staleBinding' in refusal)) throw new Error('expected a stale binding')
  const reported = await session.reportRefMiss(click, { error: 'Unknown ref' }, context)

  for (const result of [refusal, reported]) {
    expect(result.staleBinding.observation).toMatchObject({
      capturedAt: state.timestamp,
      viewport,
      refMode: 'stable',
      ...facts,
    })
  }
})
