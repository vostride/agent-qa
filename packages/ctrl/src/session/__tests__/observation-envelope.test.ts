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
  expect(observation.loaded).toBe('not-reported')
  expect('notLoaded' in observation).toBe(false)
})

it('reports a complete read without a list of gaps', async () => {
  const { state } = buildScreenState({ ...buildInput, nodes, platform: 'web' })
  const { adapter } = makeFakeAdapter({ observeResults: [state] })
  adapter.fullTreeOf = () =>
    nodes.map(({ role, name }, elementIndex) => ({ role, name, elementIndex, read: {} }))
  adapter.observationFactsOf = () => ({ reader: facts.reader, frames: [{ key: '', read: 'read' }] })

  const observation = await createCtrlSession(adapter).observe()

  expect(observation.loaded).toBe('loaded')
  expect('notLoaded' in observation).toBe(false)
})

it('keeps the frame key and the declared row count when masking a partly loaded grid', async () => {
  const field = { role: 'textbox', name: 'Filter', value: 'blue-mug' }
  const { state } = buildScreenState({ ...buildInput, nodes: [field], platform: 'web' })
  const { adapter } = makeFakeAdapter({ observeResults: [state] })
  adapter.fullTreeOf = () => [
    {
      role: 'iframe',
      frameKey: 'orders',
      children: [
        {
          role: 'grid',
          name: 'Orders',
          read: { declared: { rowCount: 500 } },
          children: [
            {
              role: 'row',
              children: [
                {
                  role: field.role,
                  name: field.name,
                  elementIndex: 0,
                  read: { value: field.value },
                },
              ],
            },
          ],
        },
      ],
    },
  ]
  adapter.observationFactsOf = () => ({
    reader: facts.reader,
    frames: [{ key: '', read: 'read' }, { key: 'orders', read: 'read' }],
  })
  const session = createCtrlSession(adapter)
  const plain = await session.observe()
  const masked = await session.observe({
    secretRedactor: new SecretRedactor(new SecretStore({ FILTER: field.value })),
  })

  expect(plain.loaded).toBe('partly-loaded')
  expect(plain.notLoaded).toStrictEqual([
    {
      kind: 'declares-more',
      what: 'rows',
      declared: 500,
      shown: 1,
      at: { role: 'grid', name: 'Orders' },
    },
  ])
  expect(masked.loaded).toBe(plain.loaded)
  expect(masked.notLoaded).toStrictEqual(plain.notLoaded)
  expect(masked.fullTree).toMatchObject([
    {
      frameKey: 'orders',
      children: [
        {
          read: { declared: { rowCount: 500 } },
          children: [{ children: [{ read: { value: '[secret:FILTER]' } }] }],
        },
      ],
    },
  ])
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
  adapter.fullTreeOf = () => [
    { role: 'iframe', frameKey: 'f1', name: 'Chat' },
    { role: 'iframe', frameKey: 'f2', name: 'Help' },
    { role: 'iframe', frameKey: 'f3' },
  ]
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
      loaded: 'partly-loaded',
      notLoaded: [
        { kind: 'busy', at: { role: 'document' } },
        { kind: 'frame-not-read', why: 'failed', at: { role: 'iframe', name: 'Chat' } },
        { kind: 'frame-not-read', why: 'unreachable', at: { role: 'iframe', name: 'Help' } },
      ],
    })
  }
})
