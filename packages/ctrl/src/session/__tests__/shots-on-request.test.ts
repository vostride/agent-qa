import { describe, expect, it } from 'vitest'
import type { ObservedNode, Point, ScreenState } from '@vostride/agent-qa-schema'

import type { ShotCapture, ShotCaptureRequest, WindowMeasurements } from '../../adapter/platform.js'
import { buildScreenState } from '../../screen-builder.js'
import { SecretRedactor, SecretStore } from '../../secrets.js'
import { makeScreenState } from '../../testing/screen-fixtures.js'
import { createCtrlSession } from '../session.js'
import { makeFakeAdapter } from './fake-adapter.js'

function pngHeader(width: number, height: number) {
  const bytes = Buffer.alloc(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12)
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

const viewport = { width: 800, height: 600 }
const scroll = { x: 30, y: 170 }
const box = { x: 7, y: 11, width: 60, height: 24 }
const { state: web } = buildScreenState({
  platform: 'web',
  nodes: [{ role: 'button', name: 'Pay', bounds: box }, { role: 'group', name: 'Cart' }],
  viewport,
  scroll: { offsetX: scroll.x, offsetY: scroll.y, contentWidth: 900, contentHeight: 9_000 },
  coordSpace: 'viewport',
  timestamp: 1,
})
const button = { ref: web.elements[0].ref! }
const unit = { coordSpace: 'viewport', scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 }
const windowFacts = {
  scrollX: scroll.x,
  scrollY: scroll.y,
  viewportWidth: viewport.width,
  viewportHeight: viewport.height,
}
const viewportShot = {
  image: pngHeader(viewport.width, viewport.height),
  covers: { ...scroll, ...viewport },
  whole: viewport,
  resizeEventSent: false,
  after: windowFacts,
}

function webSession(shot: ShotCapture = viewportShot, observeResults = [web]) {
  const requests: ShotCaptureRequest[] = []
  const fake = makeFakeAdapter({
    observeResults,
    async captureShot(request) {
      requests.push(request)
      return shot
    },
  })
  return { fake, requests, session: createCtrlSession(fake.adapter) }
}

const frameBox = { x: 80, y: 50, width: 400, height: 300 }
const buttonNode = { role: 'button', elementIndex: 0, box }
function frame(child: ObservedNode, inset?: Point): ObservedNode {
  return {
    role: 'iframe',
    box: frameBox,
    ...(inset ? { read: { inset } } : {}),
    children: [child],
  }
}

describe('a screenshot of a retained observation', () => {
  it.each([
    { width: 101, height: 100 },
    { width: 100, height: 101 },
    { width: 100, height: 100 },
  ])(
    'does not hand back an image larger than its bound from an adapter that clips ' +
      '($width × $height)',
    async (size) => {
      const image = pngHeader(size.width, size.height)
      const covers = { ...scroll, width: 100, height: 100 }
      const { session, fake } = webSession({ ...viewportShot, image, covers })
      const { id } = await session.observe()
      const result = await session.screenshot({
        observationId: id,
        target: 'viewport',
        maxSide: 100,
      })

      expect(fake.calls).toStrictEqual(['observe', 'captureShot'])
      if (size.width === 100 && size.height === 100) {
        if (result.kind !== 'taken') throw new Error(result.reason)
        expect(result.image).toBe(image)
      } else {
        expect(result).toStrictEqual({
          kind: 'not-taken',
          reason: 'bound-unsupported',
          size,
          maxSide: 100,
        })
      }
    },
  )

  it(
    'does not hand back an image whose size cannot be read from an adapter that clips',
    async () => {
      for (const image of [Buffer.from('unknown'), pngHeader(0, 10), pngHeader(10, 0)]) {
        const { session, fake } = webSession({ ...viewportShot, image })
        const { id } = await session.observe()
        const result = await session.screenshot({ observationId: id, target: 'viewport' })

        expect(fake.calls).toStrictEqual(['observe', 'captureShot'])
        expect(result).toStrictEqual({ kind: 'not-taken', reason: 'size-unknown' })
      }
    },
  )

  it.each([
    [100.2, 100],
    [100.8, 100],
    [8_000.5, 8_000],
    [undefined, 8_000],
    [1.9, 1],
  ])(
    'hands the adapter the whole pixels of a bound with a fraction (%s)',
    async (maxSide, pixels) => {
      const { session, requests } = webSession({
        ...viewportShot,
        image: pngHeader(1, 1),
        covers: { ...scroll, width: 1, height: 1 },
      })
      const { id } = await session.observe()
      const result = await session.screenshot({ observationId: id, target: 'viewport', maxSide })

      expect(requests).toStrictEqual([{ target: 'viewport', maxSide: pixels }])
      expect(result.kind).toBe('taken')
    },
  )

  it('returns the viewport image and its transform at the default bound', async () => {
    const { session, fake, requests } = webSession()
    const { id } = await session.observe()
    const result = await session.screenshot({ observationId: id, target: 'viewport' })

    expect(result).toStrictEqual({
      kind: 'taken',
      target: 'viewport',
      observationId: id,
      latest: true,
      image: viewportShot.image,
      capturedAt: expect.any(Number),
      covers: viewportShot.covers,
      whole: viewport,
      partial: false,
      transform: unit,
      pageSaw: 'nothing',
      imageComparison: { differs: [], notCompared: ['document', 'scroll', 'viewport'] },
    })
    if (result.kind === 'taken') expect(result.image).toBe(viewportShot.image)
    expect(requests).toStrictEqual([{ target: 'viewport', maxSide: 8_000 }])
    expect(fake.calls).toStrictEqual(['observe', 'captureShot'])
  })

  it(
    'reports what the adapter says the page saw, and not-reported where it does not say',
    async () => {
      const { image, covers, whole, after } = viewportShot
      for (const [capture, pageSaw] of [
        [{ ...viewportShot, resizeEventSent: true }, 'resize-event'],
        [viewportShot, 'nothing'],
        [{ image, covers, whole, after }, 'not-reported'],
      ] as const) {
        const { session } = webSession(capture)
        const { id } = await session.observe()
        const result = await session.screenshot({ observationId: id, target: 'viewport' })
        if (result.kind !== 'taken') throw new Error(result.reason)
        expect(result.image).toBe(image)
        expect(result.covers).toStrictEqual(covers)
        expect(result.whole).toStrictEqual(whole)
        expect(result.transform).toStrictEqual(unit)
        expect(result.pageSaw).toBe(pageSaw)
      }
    },
  )

  it('uses the current capture method and reports a viewport cut across its width', async () => {
    const { session, fake } = webSession()
    const { id } = await session.observe()
    const covers = { ...viewportShot.covers, width: 640 }
    fake.adapter.captureShot = async () => ({
      ...viewportShot,
      image: pngHeader(covers.width, covers.height),
      covers,
    })
    const result = await session.screenshot({ observationId: id, target: 'viewport', maxSide: 640 })

    expect(result).toMatchObject({
      kind: 'taken',
      covers,
      whole: viewport,
      partial: true,
      transform: unit,
    })
    expect(fake.calls).toStrictEqual(['observe'])
  })

  it('reports the part of a full page that fits and maps it back through the scroll', async () => {
    const whole = { width: 900, height: 9_000 }
    const covers = { x: 0, y: 0, width: 900, height: 1_200 }
    const { session, requests } = webSession({
      image: pngHeader(covers.width, covers.height),
      covers,
      whole,
      resizeEventSent: true,
      after: windowFacts,
    })
    const { id } = await session.observe()
    const result = await session.screenshot({
      observationId: id,
      target: 'full-page',
      maxSide: 1_200,
    })

    expect(requests).toStrictEqual([{ target: 'full-page', maxSide: 1_200 }])
    expect(result).toMatchObject({
      kind: 'taken',
      target: 'full-page',
      covers,
      whole,
      partial: true,
      transform: { ...unit, scroll, offsetX: -30, offsetY: -170 },
      pageSaw: 'resize-event',
    })
  })

  it.each([
    {
      target: 'full-page' as const,
      covers: { x: 0, y: 0, width: 900, height: 9_000 },
      offsetX: -50,
      offsetY: -20,
    },
    { target: button, covers: { ...box, x: 57, y: 31 }, offsetX: 7, offsetY: 11 },
  ])('maps a shot through the scroll read after its image ($target)', async (entry) => {
    const { target, covers, offsetX, offsetY } = entry
    const { session } = webSession({
      image: pngHeader(covers.width, covers.height),
      covers,
      whole: { width: covers.width, height: covers.height },
      resizeEventSent: target === 'full-page',
      after: { scrollX: 50, scrollY: 20 },
    })
    const { id } = await session.observe()
    const result = await session.screenshot({ observationId: id, target, maxSide: 10_000 })

    expect(result).toMatchObject({
      kind: 'taken',
      covers,
      transform: { ...unit, offsetX, offsetY, scroll: { x: 50, y: 20 } },
    })
  })

  it('uses the earlier box and frame offsets when a later observe moves the ref', async () => {
    const frameOffsets = [{ x: 82, y: 53 }, { x: 85, y: 56 }]
    const covers = { ...box, x: 204, y: 290 }
    const { session, fake, requests } = webSession(
      {
        image: pngHeader(box.width, box.height),
        covers,
        whole: { width: box.width, height: box.height },
        resizeEventSent: false,
        after: windowFacts,
      },
      [web, makeScreenState()],
    )
    const inner = frame(buttonNode, { x: 5, y: 6 })
    fake.adapter.fullTreeOf = (state) =>
      state === web ? [frame(inner, { x: 2, y: 3 })] : undefined
    const first = await session.observe()
    await session.observe()
    const result = await session.screenshot({ observationId: first.id, target: button })

    expect(requests).toStrictEqual([
      { target: 'element', maxSide: 8_000, box, frameOffsets, scroll, viewport },
    ])
    expect(result).toMatchObject({
      kind: 'taken',
      observationId: first.id,
      latest: false,
      target: button,
      covers,
      partial: false,
      transform: { ...unit, offsetX: 174, offsetY: 120, scroll, frameOffsets },
    })
    expect(fake.calls).toStrictEqual(['observe', 'observe', 'captureShot'])
  })

  it('uses the iframe origin as the frame offset when the inset is zero', async () => {
    const { session, fake, requests } = webSession()
    fake.adapter.fullTreeOf = () => [frame(buttonNode, { x: 0, y: 0 })]
    const { id } = await session.observe()
    const result = await session.screenshot({ observationId: id, target: button })

    expect(requests).toMatchObject([{ target: 'element', frameOffsets: [{ x: 80, y: 50 }] }])
    expect(result).toMatchObject({ kind: 'taken' })
    expect(fake.calls).toStrictEqual(['observe', 'captureShot'])
  })

  it('refuses a clip through an iframe whose inset was never read', async () => {
    const { session, fake } = webSession()
    fake.adapter.fullTreeOf = () => [frame(buttonNode)]
    const { id } = await session.observe()
    const result = await session.screenshot({ observationId: id, target: button })

    expect(result).toStrictEqual({
      kind: 'refused',
      reason: 'box-unknown',
      sentence:
        `Ref ${button.ref} has no box that can be clipped in observation ${id}. ` +
        'Nothing was captured.',
    })
    expect(fake.calls).toStrictEqual(['observe'])
  })
})

describe('requests refused before capture', () => {
  const secretRedactor = new SecretRedactor(new SecretStore({ CODE: 'private' }))

  it('refuses an unknown observation and masks its id', async () => {
    const { session, fake } = webSession()
    const result = await session.screenshot({
      observationId: 'private',
      target: 'viewport',
      secretRedactor,
    })

    expect(result).toStrictEqual({
      kind: 'refused',
      reason: 'observation-not-retained',
      sentence:
        'Observation [secret:CODE] is not retained by this session: observe again and name ' +
        'the new one. Nothing was read.',
    })
    expect(fake.calls).toStrictEqual([])
  })

  it.each([0.75, 0.999, 0, -1, NaN, Infinity, -Infinity])(
    'refuses a bound that holds no whole pixel (%s)',
    async (maxSide) => {
      const clipping = makeFakeAdapter({
        observeResults: [web],
        captureShot: async () => viewportShot,
      })
      const native = makeFakeAdapter({ screenshot: async () => viewportShot.image })
      for (const fake of [clipping, native]) {
        const session = createCtrlSession(fake.adapter)
        const { id } = await session.observe()
        for (const target of ['viewport', 'full-page', button] as const) {
          const result = await session.screenshot({ observationId: id, target, maxSide })
          expect(result).toStrictEqual({
            kind: 'refused',
            reason: 'bound-invalid',
            sentence: "A screenshot's bound holds at least one whole pixel. Nothing was captured.",
          })
        }
        expect(fake.calls).toStrictEqual(['observe'])
      }
    },
  )

  it('masks an unknown ref that a redactor handed with its observation declares', async () => {
    const { session, fake } = webSession()
    const { id } = await session.observe({ secretRedactor })
    const result = await session.screenshot({ observationId: id, target: { ref: 'private' } })

    expect(result).toStrictEqual({
      kind: 'refused',
      reason: 'ref-not-found',
      sentence: `Ref [secret:CODE] is not in observation ${id}. Nothing was read.`,
    })
    expect(fake.calls).toStrictEqual(['observe'])
  })

  it('refuses a ref whose element has no box', async () => {
    const { session, fake } = webSession()
    const { id } = await session.observe()
    const target = { ref: web.elements[1].ref! }
    const redactor = new SecretRedactor(new SecretStore({ REF: target.ref, ID: id }))
    const result = await session.screenshot({ observationId: id, target, secretRedactor: redactor })

    expect(result).toStrictEqual({
      kind: 'refused',
      reason: 'box-unknown',
      sentence:
        'Ref [secret:REF] has no box that can be clipped in observation [secret:ID]. ' +
        'Nothing was captured.',
    })
    expect(fake.calls).toStrictEqual(['observe'])
  })

  it('refuses a ref whose box has no area before any capture', async () => {
    const empty = { x: 0, y: 0, width: 0, height: 0 }
    const { state } = buildScreenState({
      platform: 'web',
      nodes: [
        { role: 'group', bounds: box },
        { role: 'button', parentIndex: 0, bounds: empty },
        { role: 'button', parentIndex: 0, bounds: { ...empty, width: 100 } },
        { role: 'button', parentIndex: 0, bounds: { ...empty, height: 30 } },
      ],
      viewport,
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 800, contentHeight: 600 },
      coordSpace: 'viewport',
      timestamp: 1,
    })
    const { session, fake } = webSession(viewportShot, [state])
    const { id } = await session.observe()

    for (const element of state.elements.slice(1)) {
      const ref = element.ref!
      expect(await session.screenshot({ observationId: id, target: { ref } })).toStrictEqual({
        kind: 'refused',
        reason: 'box-unknown',
        sentence:
          `Ref ${ref} has no box that can be clipped in observation ${id}. ` +
          'Nothing was captured.',
      })
    }
    expect(fake.calls).toStrictEqual(['observe'])
  })

  it.each([{ scrollX: 0 }, { scrollY: 0 }])(
    'refuses an element of an observation whose scroll was not read (%o)',
    async (measured) => {
      const { session, fake } = webSession()
      fake.adapter.observationFactsOf = () => ({ reader: 'aria-snapshot', frames: [], measured })
      const { id } = await session.observe()

      expect(await session.screenshot({ observationId: id, target: button })).toStrictEqual({
        kind: 'refused',
        reason: 'box-unknown',
        sentence:
          `Ref ${button.ref} has no box that can be clipped in observation ${id}. ` +
          'Nothing was captured.',
      })
      expect(fake.calls).toStrictEqual(['observe'])
    },
  )

  it('uses the measured scroll or the state if measurements are absent', async () => {
    for (const measured of [{ scrollX: 0, scrollY: 0 }, undefined]) {
      const { session, fake, requests } = webSession()
      fake.adapter.observationFactsOf = () => ({ reader: 'aria-snapshot', frames: [], measured })
      const { id } = await session.observe()
      const result = await session.screenshot({ observationId: id, target: button })

      expect(result.kind).toBe('taken')
      const expected = measured ? { x: 0, y: 0 } : scroll
      expect(requests).toMatchObject([{ target: 'element', scroll: expected }])
    }
  })
})

describe('an adapter with only a viewport screenshot', () => {
  const android = makeScreenState({ platform: 'android' })

  async function takeViewport(state: ScreenState, image: Buffer, maxSide?: number) {
    const { adapter, calls } = makeFakeAdapter({
      observeResults: [state],
      screenshot: async () => image,
    })
    adapter.platform = state.platform
    const session = createCtrlSession(adapter)
    const { id } = await session.observe()
    const result = await session.screenshot({ observationId: id, target: 'viewport', maxSide })
    expect(calls).toStrictEqual(['observe', 'screenshot'])
    return result
  }

  describe.each(['android', 'ios'] as const)('a %s image and its bound', (platform) => {
    const state = makeScreenState({ platform })
    const image = pngHeader(780, 844)

    it('compares a device image with the whole pixels of a bound with a fraction', async () => {
      const result = await takeViewport(state, image, 844.9)
      if (result.kind !== 'taken') throw new Error(result.reason)
      expect(result.image).toBe(image)
      expect(result.partial).toBe(false)
      expect(result.transform).toStrictEqual({ ...unit, scaleX: 0.5 })

      for (const maxSide of [843.2, 843.8, 843.9, 1]) {
        expect(await takeViewport(state, image, maxSide)).toStrictEqual({
          kind: 'not-taken',
          reason: 'bound-unsupported',
          size: { width: 780, height: 844 },
          maxSide: Math.floor(maxSide),
        })
      }
    })

    it('is not handed back when it is larger than the bound', async () => {
      for (const maxSide of [100, 843]) {
        expect(await takeViewport(state, image, maxSide)).toStrictEqual({
          kind: 'not-taken',
          reason: 'bound-unsupported',
          size: { width: 780, height: 844 },
          maxSide,
        })
      }
    })

    it('is returned at its native scale when it is within the bound', async () => {
      const { viewportWidth, viewportHeight } = state.metadata
      for (const maxSide of [844, undefined]) {
        const result = await takeViewport(state, image, maxSide)
        if (result.kind !== 'taken') throw new Error(result.reason)
        expect(result.image).toBe(image)
        expect(result.partial).toBe(false)
        expect(result.transform).toStrictEqual({
          ...unit,
          scaleX: viewportWidth / 780,
          scaleY: viewportHeight / 844,
        })
      }
    })
  })

  it.each([
    { width: 900, height: 100, fits: false },
    { width: 100, height: 900, fits: false },
    { width: 800, height: 800, fits: true },
  ])('compares the width and the height each with the bound ($width × $height)', async (entry) => {
    const { width, height, fits } = entry
    const image = pngHeader(width, height)
    const result = await takeViewport(android, image, 800)
    if (fits) {
      expect(result.kind).toBe('taken')
      if (result.kind === 'taken') expect(result.image).toBe(image)
    } else {
      expect(result).toStrictEqual({
        kind: 'not-taken',
        reason: 'bound-unsupported',
        size: { width, height },
        maxSide: 800,
      })
    }
  })

  it('returns the same image in one call and scales each axis from the header', async () => {
    const image = pngHeader(780, 844)
    const fake = makeFakeAdapter({ observeResults: [android], screenshot: async () => image })
    fake.adapter.platform = 'android'
    const session = createCtrlSession(fake.adapter)
    const { id } = await session.observe()
    const result = await session.screenshot({ observationId: id, target: 'viewport' })

    expect(result).toStrictEqual({
      kind: 'taken',
      observationId: id,
      latest: true,
      target: 'viewport',
      capturedAt: expect.any(Number),
      image,
      covers: { x: 0, y: 0, width: 390, height: 844 },
      whole: { width: 390, height: 844 },
      partial: false,
      transform: { ...unit, scaleX: 0.5 },
      pageSaw: 'not-reported',
    })
    if (result.kind === 'taken') expect(result.image).toBe(image)
    expect(fake.calls).toStrictEqual(['observe', 'screenshot'])
  })

  it('refuses a full page or element without taking the viewport instead', async () => {
    const fake = makeFakeAdapter({
      observeResults: [android],
      screenshot: async () => pngHeader(1, 1),
    })
    fake.adapter.platform = 'android'
    const session = createCtrlSession(fake.adapter)
    const { id } = await session.observe()

    for (const target of ['full-page', button] as const) {
      expect(await session.screenshot({ observationId: id, target })).toStrictEqual({
        kind: 'refused',
        reason: 'unsupported',
        sentence: 'This adapter takes viewport screenshots only. Nothing was captured.',
      })
      expect(fake.calls).toStrictEqual(['observe'])
    }
  })

  it('cannot give a transform for an unknown size or a zero side', async () => {
    for (const image of [Buffer.from('unknown'), pngHeader(0, 10), pngHeader(10, 0)]) {
      const fake = makeFakeAdapter({ screenshot: async () => image })
      const session = createCtrlSession(fake.adapter)
      const { id } = await session.observe()

      expect(await session.screenshot({ observationId: id, target: 'viewport' })).toStrictEqual({
        kind: 'not-taken',
        reason: 'size-unknown',
      })
      expect(fake.calls).toStrictEqual(['observe', 'screenshot'])
    }
  })
})

describe('a capture that cannot finish', () => {
  const fail = async () => {
    throw new Error('capture failed')
  }

  it('reports when the adapter has no screenshot or throws taking one', async () => {
    for (const screenshot of [undefined, fail, async () => undefined]) {
      const fake = makeFakeAdapter({ screenshot })
      const session = createCtrlSession(fake.adapter)
      const { id } = await session.observe()

      expect(await session.screenshot({ observationId: id, target: 'viewport' })).toStrictEqual({
        kind: 'not-taken',
        reason: 'capture-failed',
      })
      expect(fake.calls).toStrictEqual(screenshot ? ['observe', 'screenshot'] : ['observe'])
    }
  })

  it('reports a failed shot without taking a second image', async () => {
    for (const captureShot of [fail, async () => undefined]) {
      const fake = makeFakeAdapter({ captureShot, screenshot: async () => viewportShot.image })
      const session = createCtrlSession(fake.adapter)
      const { id } = await session.observe()

      expect(await session.screenshot({ observationId: id, target: 'viewport' })).toStrictEqual({
        kind: 'not-taken',
        reason: 'capture-failed',
      })
      expect(fake.calls).toStrictEqual(['observe', 'captureShot'])
    }
  })

  it.each(['viewport', 'full-page', button] as const)(
    'does not hand back a shot the read after its image did not place (%o)',
    async (target) => {
      for (const after of [undefined, { scrollX: 0 }, { scrollY: 0 }]) {
        const { adapter, calls } = makeFakeAdapter({
          observeResults: [web],
          captureShot: async () => ({ ...viewportShot, after }),
          screenshot: async () => viewportShot.image,
        })
        const session = createCtrlSession(adapter)
        const { id } = await session.observe()
        expect(await session.screenshot({ observationId: id, target })).toStrictEqual({
          kind: 'not-taken',
          reason: 'place-unknown',
        })
        expect(calls).toStrictEqual(['observe', 'captureShot'])
      }
    },
  )

  it.each(['full-page', 'viewport'] as const)(
    'does not hand back a shot whose whole size could not be read (%s)',
    async (target) => {
      const { session, fake } = webSession({
        image: pngHeader(500, 600),
        covers: { x: 0, y: 0, width: 500, height: 600 },
        resizeEventSent: target === 'full-page',
        after: { scrollX: 0, scrollY: 0 },
      })
      const { id } = await session.observe()
      const shot = session.screenshot({ observationId: id, target, maxSide: 600 })
      await expect(shot).resolves.toStrictEqual({ kind: 'not-taken', reason: 'place-unknown' })
      expect(fake.calls).toStrictEqual(['observe', 'captureShot'])
    },
  )

  it('requires coverage even when the scroll after a viewport image is known', async () => {
    const { image, whole, resizeEventSent, after } = viewportShot
    const { session, fake } = webSession({ image, whole, resizeEventSent, after })
    const { id } = await session.observe()
    expect(await session.screenshot({ observationId: id, target: 'viewport' })).toStrictEqual({
      kind: 'not-taken',
      reason: 'place-unknown',
    })
    expect(fake.calls).toStrictEqual(['observe', 'captureShot'])
  })

  it('does not start capture when the caller has already cancelled', async () => {
    const { session, fake } = webSession()
    const { id } = await session.observe()
    const signal = AbortSignal.abort()
    const result = await session.screenshot({ observationId: id, target: 'viewport', signal })

    expect(result).toStrictEqual({ kind: 'not-taken', reason: 'cancelled' })
    expect(fake.calls).toStrictEqual(['observe'])
  })

  it('returns when the caller cancels a pending capture', async () => {
    const fake = makeFakeAdapter({ captureShot: () => new Promise(() => {}) })
    const session = createCtrlSession(fake.adapter)
    const { id } = await session.observe()
    const controller = new AbortController()
    const pending = session.screenshot({
      observationId: id,
      target: 'viewport',
      signal: controller.signal,
    })
    controller.abort()

    expect(await pending).toStrictEqual({ kind: 'not-taken', reason: 'cancelled' })
    expect(fake.calls).toStrictEqual(['observe', 'captureShot'])
  })
})

describe('the page after the image compared with the named tree', () => {
  const dimensions = { viewportWidth: viewport.width, viewportHeight: viewport.height }
  const measured = windowFacts
  const same = { generation: 4, ...measured }
  const origin = { scrollX: 0, scrollY: 0, ...dimensions }
  const { state: atTop } = buildScreenState({
    platform: 'web',
    nodes: [],
    viewport,
    scroll: { ...web.metadata.scroll, offsetX: 0, offsetY: 0 },
    coordSpace: 'viewport',
    timestamp: 1,
  })

  async function compareShot(measured: WindowMeasurements | undefined, after = same, state = web) {
    const { session, fake } = webSession({ ...viewportShot, after }, [state])
    fake.adapter.observationFactsOf = () => ({
      reader: 'aria-snapshot',
      frames: [{ key: '', read: 'read', generation: 4 }],
      ...(measured ? { measured } : {}),
    })
    const { id } = await session.observe()
    const result = await session.screenshot({ observationId: id, target: 'viewport' })
    if (result.kind !== 'taken') throw new Error(result.reason)
    return result.imageComparison
  }

  it.each([
    { fact: 'none', change: {}, differs: [] },
    { fact: 'document', change: { generation: 5 }, differs: ['document'] },
    { fact: 'scroll', change: { scrollX: 31 }, differs: ['scroll'] },
    { fact: 'viewport', change: { viewportHeight: 599 }, differs: ['viewport'] },
    {
      fact: 'all',
      change: { generation: 5, scrollY: 0, viewportWidth: 790 },
      differs: ['document', 'scroll', 'viewport'],
    },
  ])('reports which facts changed when the difference is $fact', async ({ change, differs }) => {
    const { session, fake } = webSession({ ...viewportShot, after: { ...same, ...change } })
    fake.adapter.observationFactsOf = () => ({
      reader: 'aria-snapshot',
      frames: [{ key: '', read: 'read', generation: 4 }],
      measured,
    })
    const { id } = await session.observe()

    expect(await session.screenshot({ observationId: id, target: 'viewport' })).toMatchObject({
      kind: 'taken',
      imageComparison: { differs, notCompared: [] },
    })
  })

  it.each([
    { missing: 'scrollX', pair: 'scroll', other: 'viewport' },
    { missing: 'scrollY', pair: 'scroll', other: 'viewport' },
    { missing: 'viewportWidth', pair: 'viewport', other: 'scroll' },
    { missing: 'viewportHeight', pair: 'viewport', other: 'scroll' },
  ] as const)(
    "lists a pair as not compared when the tree's own read lacks one of its numbers ($missing)",
    async ({ missing, pair, other }) => {
      const partial: WindowMeasurements = { ...measured }
      delete partial[missing]
      const comparison = await compareShot(partial, {
        generation: 5,
        scrollX: 31,
        scrollY: 171,
        viewportWidth: 801,
        viewportHeight: 601,
      })

      expect(comparison).toStrictEqual({ differs: ['document', other], notCompared: [pair] })
    },
  )

  it('compares neither pair when the adapter reports no measurements', async () => {
    expect(await compareShot(undefined)).toStrictEqual({
      differs: [],
      notCompared: ['scroll', 'viewport'],
    })
  })

  it('compares a scroll of zero that both reads gave', async () => {
    const comparison = await compareShot(origin, { ...same, ...origin }, atTop)
    expect(comparison).toStrictEqual({ differs: [], notCompared: [] })
  })

  it('does not take a defaulted offset for a reading', async () => {
    const comparison = await compareShot(dimensions, { ...same, ...origin }, atTop)
    expect(comparison).toStrictEqual({ differs: [], notCompared: ['scroll'] })
  })

  it('compares what was measured where it differs from the state', async () => {
    const read = { ...origin, viewportWidth: 640, viewportHeight: 480 }
    const comparison = await compareShot(read, { ...same, ...read })
    expect(comparison).toStrictEqual({ differs: [], notCompared: [] })
  })

  it('flags the document when either read lacks its generation', async () => {
    for (const missing of ['tree', 'image']) {
      const after = { ...same, generation: missing === 'image' ? undefined : 4 }
      const { session, fake } = webSession({ ...viewportShot, after })
      fake.adapter.observationFactsOf = () => ({
        reader: 'aria-snapshot',
        measured,
        frames: [
          { key: '', read: 'read', generation: missing === 'tree' ? undefined : 4 },
          { key: 'child', read: 'read', generation: 4 },
        ],
      })
      const { id } = await session.observe()

      expect(await session.screenshot({ observationId: id, target: 'viewport' })).toMatchObject({
        kind: 'taken',
        imageComparison: { differs: [], notCompared: ['document'] },
      })
    }
  })
})
