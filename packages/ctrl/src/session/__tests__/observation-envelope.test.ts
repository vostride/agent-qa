import { expect, it } from 'vitest'

import { asRef, screenIdentityHash, screenStateHash, type Action } from '@vostride/agent-qa-schema'

import type { ObservationFacts, ShotCapture, ShotCaptureRequest } from '../../adapter/platform.js'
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

const { state: web } = buildScreenState({ ...buildInput, nodes, platform: 'web', viewport })

it('carries what the adapter measured of its window, and no key when it reports none', async () => {
  const measured = { scrollX: 0, scrollY: 1, viewportWidth: 1024, viewportHeight: 720 }
  const { adapter } = makeFakeAdapter({ observeResults: [web] })
  const session = createCtrlSession(adapter)
  expect('measured' in (await session.observe())).toBe(false)
  adapter.observationFactsOf = () => facts
  expect('measured' in (await session.observe())).toBe(false)
  adapter.observationFactsOf = () => ({ ...facts, measured })
  const observation = await session.observe()
  expect(observation.measured).toStrictEqual(measured)
  expect('measured' in observation.state).toBe(false)
})

it('keeps what was measured outside both screen hashes', async () => {
  const { state } = buildScreenState({ ...buildInput, nodes, platform: 'web', viewport })
  const { adapter } = makeFakeAdapter({ observeResults: [web, state] })
  adapter.observationFactsOf = (screen) => ({
    ...facts,
    measured: { scrollX: 0, scrollY: screen === web ? 0 : 1 },
  })
  const session = createCtrlSession(adapter)
  const first = await session.observe()
  const second = await session.observe()

  expect(second.measured).not.toEqual(first.measured)
  expect(second.hash).toBe(first.hash)
  expect(screenIdentityHash(second.state)).toBe(screenIdentityHash(first.state))
  expect(screenStateHash(second.state)).toBe(screenStateHash(first.state))
})

const shot: ShotCapture = {
  image: Buffer.from('viewport'),
  covers: { x: 0, y: 0, ...viewport },
  whole: viewport,
  resizeEventSent: false,
}
const measured = {
  scrollX: web.metadata.scroll.offsetX,
  scrollY: web.metadata.scroll.offsetY,
  viewportWidth: viewport.width,
  viewportHeight: viewport.height,
}
const measuredFacts = { ...facts, measured }
const after = { generation: 42, ...measured }
const unit = { coordSpace: 'viewport', scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 }

it('retains the tree and viewport shot together under one observation id', async () => {
  const requests: ShotCaptureRequest[] = []
  const { adapter, calls } = makeFakeAdapter({
    observeResults: [web],
    screenshot: async () => Buffer.from('fallback'),
    async captureShot(request) {
      requests.push(request)
      return { ...shot, after }
    },
  })
  adapter.observationFactsOf = (state) => (state === web ? measuredFacts : undefined)
  const session = createCtrlSession(adapter)

  const observation = await session.observe({ screenshot: true })

  expect(observation.screenshot).toBe(shot.image)
  expect(observation.state).toBe(web)
  expect(session.retained(observation.id)).toBe(observation)
  expect(observation.imageCapturedAt).toEqual(expect.any(Number))
  expect(observation.transform).toStrictEqual(unit)
  expect(observation.imageComparison).toStrictEqual({ differs: [], notCompared: [] })
  expect(requests).toStrictEqual([{ target: 'viewport', maxSide: 8_000 }])
  expect(calls).toStrictEqual(['observe', 'captureShot'])
  expect((await session.observe()).id).toBe('o2')
})

it(
  'lists the scroll as not compared on an observe whose own scroll read gave nothing',
  async () => {
    const image = Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex')
    image.writeUInt32BE(viewport.width, 16)
    image.writeUInt32BE(viewport.height, 20)
    const { adapter } = makeFakeAdapter({
      observeResults: [web],
      captureShot: async () => ({ ...shot, image, after }),
    })
    adapter.observationFactsOf = () => ({
      ...facts,
      measured: { viewportWidth: viewport.width, viewportHeight: viewport.height },
    })
    const session = createCtrlSession(adapter)
    const observation = await session.observe({ screenshot: true })
    const result = await session.screenshot({ observationId: observation.id, target: 'viewport' })

    expect(observation.imageComparison).toStrictEqual({ differs: [], notCompared: ['scroll'] })
    if (result.kind !== 'taken') throw new Error(result.reason)
    expect(result.imageComparison).toStrictEqual(observation.imageComparison)
  },
)

it.each([
  { fact: 'scroll', change: { scrollY: 20 } },
  { fact: 'viewport', change: { viewportWidth: 800 } },
  { fact: 'document', change: { generation: 43 } },
])('reports a changed $fact without taking another observation', async ({ fact, change }) => {
  const { adapter, calls } = makeFakeAdapter({
    observeResults: [web],
    captureShot: async () => ({ ...shot, after: { ...after, ...change } }),
  })
  adapter.observationFactsOf = () => measuredFacts

  const observation = await createCtrlSession(adapter).observe({ screenshot: true })

  expect(observation.imageComparison).toStrictEqual({ differs: [fact], notCompared: [] })
  expect(calls).toStrictEqual(['observe', 'captureShot'])
})

it.each(['tree', 'image'])(
  'reports a document it cannot compare when the %s lacks a generation',
  async (source) => {
    const { adapter } = makeFakeAdapter({
      observeResults: [web],
      captureShot: async () => ({
        ...shot,
        after: source === 'tree' ? after : { ...after, generation: undefined },
      }),
    })
    adapter.observationFactsOf = () =>
      source === 'image' ? measuredFacts : { ...measuredFacts, frames: [{ key: '', read: 'read' }] }

    const observation = await createCtrlSession(adapter).observe({ screenshot: true })

    expect(observation.imageComparison).toStrictEqual({ differs: [], notCompared: ['document'] })
  },
)

it('keeps the image with no comparison when the adapter read no facts after it', async () => {
  const { adapter } = makeFakeAdapter({ observeResults: [web], captureShot: async () => shot })
  const observation = await createCtrlSession(adapter).observe({ screenshot: true })

  expect(observation.screenshot).toBe(shot.image)
  expect(observation.transform).toStrictEqual(unit)
  expect('imageComparison' in observation).toBe(false)
})

it("keeps an observe's image when the read after it gave no scroll", async () => {
  const { adapter, calls } = makeFakeAdapter({
    observeResults: [web],
    captureShot: async () => ({ image: shot.image, whole: viewport, resizeEventSent: false }),
    screenshot: async () => Buffer.from('fallback'),
  })
  adapter.observationFactsOf = () => measuredFacts

  const observation = await createCtrlSession(adapter).observe({ screenshot: true })

  expect(observation.screenshot).toBe(shot.image)
  expect(observation.imageCapturedAt).toEqual(expect.any(Number))
  expect(observation.transform).toStrictEqual(unit)
  expect('imageComparison' in observation).toBe(false)
  expect(calls).toStrictEqual(['observe', 'captureShot'])
})

it('reports incomplete scroll and viewport readings separately from a changed document', async () => {
  const { adapter } = makeFakeAdapter({
    observeResults: [web],
    captureShot: async () => ({
      ...shot,
      after: { generation: 43, scrollX: 0, viewportHeight: viewport.height },
    }),
  })
  adapter.observationFactsOf = () => measuredFacts

  const observation = await createCtrlSession(adapter).observe({ screenshot: true })

  expect(observation.imageComparison).toStrictEqual({
    differs: ['document'],
    notCompared: ['scroll', 'viewport'],
  })
})

it('scales each axis of a device screenshot from the size in its header', async () => {
  const image = Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex')
  image.writeUInt32BE(viewport.width * 2, 16)
  image.writeUInt32BE(viewport.height * 4, 20)
  const { state } = buildScreenState({ ...buildInput, nodes, platform: 'android', viewport })
  const { adapter, calls } = makeFakeAdapter({
    observeResults: [state],
    screenshot: async () => image,
  })
  adapter.platform = 'android'
  const observation = await createCtrlSession(adapter).observe({ screenshot: true })

  expect(observation.screenshot).toBe(image)
  expect(observation.imageCapturedAt).toEqual(expect.any(Number))
  expect(observation.transform).toStrictEqual({ ...unit, scaleX: 0.5, scaleY: 0.25 })
  expect('imageComparison' in observation).toBe(false)
  expect(calls).toStrictEqual(['observe', 'screenshot'])
})

it('keeps a device image larger than the bound on an observe', async () => {
  const image = Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex')
  image.writeUInt32BE(9_000, 16)
  image.writeUInt32BE(100, 20)
  const { state } = buildScreenState({ ...buildInput, nodes, platform: 'android', viewport })
  const { adapter, calls } = makeFakeAdapter({
    observeResults: [state],
    screenshot: async () => image,
  })
  adapter.platform = 'android'
  const observation = await createCtrlSession(adapter).observe({ screenshot: true })

  expect(observation.screenshot).toBe(image)
  expect(observation.imageCapturedAt).toEqual(expect.any(Number))
  expect(observation.transform).toStrictEqual({
    ...unit,
    scaleX: viewport.width / 9_000,
    scaleY: viewport.height / 100,
  })
  expect(calls).toStrictEqual(['observe', 'screenshot'])
})

it('keeps the original screenshot and capture time when the header gives no size', async () => {
  const image = Buffer.from('unrecognised header')
  const { adapter } = makeFakeAdapter({ screenshot: async () => image })
  const observation = await createCtrlSession(adapter).observe({ screenshot: true })

  expect(observation.screenshot).toBe(image)
  expect(Number.isFinite(observation.imageCapturedAt)).toBe(true)
  expect('transform' in observation).toBe(false)
  expect('imageComparison' in observation).toBe(false)
  for (const value of Object.values(observation)) {
    if (typeof value === 'number') expect(Number.isFinite(value)).toBe(true)
  }
})

it('returns only the tree when a shot is skipped or fails', async () => {
  const { adapter, calls } = makeFakeAdapter({
    observeResults: [web],
    async captureShot() {
      throw new Error('capture failed')
    },
  })
  const session = createCtrlSession(adapter)
  const skipped = await session.observe()
  expect(calls).toStrictEqual(['observe'])
  const failed = await session.observe({ screenshot: true })
  expect(calls).toStrictEqual(['observe', 'observe', 'captureShot'])

  for (const observation of [skipped, failed]) {
    expect(observation.state).toBe(web)
    expect('screenshot' in observation).toBe(false)
    expect('imageCapturedAt' in observation).toBe(false)
    expect('transform' in observation).toBe(false)
    expect('imageComparison' in observation).toBe(false)
  }
})

it('compares the fresh image returned with a stale binding', async () => {
  const { adapter } = makeFakeAdapter({
    observeResults: [web],
    captureShot: async () => ({ ...shot, after: { ...after, scrollX: 12 } }),
  })
  adapter.observationFactsOf = () => measuredFacts
  const session = createCtrlSession(adapter)
  const refusal = await session.dispatch({ type: 'click', ref: asRef('e9') } as Action, {
    decidedBy: 'caller',
    screen: web,
    staleBindingObserve: { screenshot: true },
  })
  if (!('staleBinding' in refusal)) throw new Error('expected a stale binding')
  const { observation } = refusal.staleBinding

  expect(session.retained(observation.id)).toBe(observation)
  expect(observation.screenshot).toBe(shot.image)
  expect(observation.imageCapturedAt).toEqual(expect.any(Number))
  expect(observation.transform).toStrictEqual(unit)
  expect(observation.imageComparison).toStrictEqual({ differs: ['scroll'], notCompared: [] })
})
