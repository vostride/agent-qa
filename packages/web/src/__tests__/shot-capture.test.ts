import { expect, it, vi } from 'vitest'

import type { ShotCaptureRequest } from '@vostride/agent-qa-ctrl/adapter'
import { SCREENSHOT_TIMEOUT_MS, WebPlatformAdapter } from '../adapter.js'
import { readCaptureFacts } from '../page/capture-facts.js'

const viewport = { width: 800, height: 600 }
const scroll = { x: 30, y: 300 }
const facts = {
  generation: 42,
  scrollX: scroll.x,
  scrollY: scroll.y,
  viewportWidth: viewport.width,
  viewportHeight: viewport.height,
}
const options = { scale: 'css', timeout: SCREENSHOT_TIMEOUT_MS }
const view = { target: 'viewport', maxSide: 8_000 } as const
const fullPage = { target: 'full-page', maxSide: 8_000 } as const
const fitting = { ...facts, contentWidth: viewport.width, contentHeight: viewport.height }
const taller = { ...fitting, contentHeight: 2_000 }
const wider = { ...fitting, contentWidth: 1_400 }
const narrowWindow = { ...fitting, viewportWidth: 500 }
const element: ShotCaptureRequest = {
  target: 'element',
  maxSide: 8_000,
  viewport,
  scroll,
  box: { x: 40, y: 60, width: 90, height: 24 },
  frameOffsets: [],
}

function png(width: number, height: number) {
  const bytes = Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function withPage(image = png(viewport.width, viewport.height)) {
  const adapter = new WebPlatformAdapter()
  const page = {
    viewportSize: vi.fn().mockReturnValue(viewport),
    screenshot: vi.fn().mockResolvedValue(image),
    evaluate: vi.fn().mockResolvedValue(facts),
  }
  const heartbeat = { enter: vi.fn(), leave: vi.fn() }
  Object.assign(adapter, { page, heartbeat })
  return { adapter, page, heartbeat, image }
}

it('holds the heartbeat across the viewport shot and the one page read that follows', async () => {
  const { adapter, page, heartbeat, image } = withPage()

  const result = await adapter.captureShot(view)

  expect(result?.image).toBe(image)
  expect(result).toStrictEqual({
    image,
    covers: { ...scroll, ...viewport },
    whole: viewport,
    resizeEventSent: false,
    after: facts,
  })
  expect(page.screenshot.mock.calls).toStrictEqual([[options]])
  expect(page.evaluate.mock.calls).toEqual([[readCaptureFacts, expect.any(Number)]])
  const candidate = page.evaluate.mock.calls[0][1]
  expect(Number.isSafeInteger(candidate)).toBe(true)
  expect(candidate).toBeLessThan(0)
  expect(heartbeat.enter).toHaveBeenCalledBefore(page.screenshot)
  expect(page.screenshot).toHaveBeenCalledBefore(page.evaluate)
  expect(page.evaluate).toHaveBeenCalledBefore(heartbeat.leave)
})

it.each([
  { shape: 'fits', before: fitting, after: fitting, resized: false },
  { shape: 'taller', before: taller, after: taller, resized: true },
  { shape: 'wider', before: wider, after: wider, resized: true },
  { shape: 'wider then taller', before: wider, after: taller, resized: true },
  { shape: 'fits emulation', before: narrowWindow, after: narrowWindow, resized: false },
])(
  'says a shot beyond the viewport sent a resize only when the page is larger than its viewport before and after the image ($shape)',
  async ({ before, after, resized }) => {
    const { adapter, page } = withPage()
    page.evaluate.mockResolvedValueOnce(before).mockResolvedValueOnce(after)

    const result = await adapter.captureShot(fullPage)

    expect(result?.resizeEventSent).toBe(resized)
    expect(result?.after).toStrictEqual(after)
  },
)

it.each([
  { why: 'grew', before: fitting, after: taller },
  { why: 'shrank', before: wider, after: fitting },
  { why: 'width before', before: { ...taller, contentWidth: NaN }, after: taller },
  { why: 'height after', before: wider, after: { ...wider, contentHeight: undefined } },
  { why: 'viewport before', before: { ...wider, viewportHeight: undefined }, after: wider },
  { why: 'viewport after', before: taller, after: { ...taller, viewportWidth: Infinity } },
  { why: 'viewport narrowed', before: fitting, after: narrowWindow },
  { why: 'viewport widened', before: narrowWindow, after: fitting },
  { why: 'failed before', before: null, after: taller },
  { why: 'failed after', before: taller, after: null },
])(
  'does not say what the page saw when the two reads differ or lack a number ($why)',
  async ({ before, after }) => {
    const { adapter, page, image } = withPage()
    page.viewportSize.mockReturnValue(null)
    for (const reading of [before, after]) {
      if (reading) page.evaluate.mockResolvedValueOnce(reading)
      else page.evaluate.mockRejectedValueOnce(new Error('frame detached'))
    }

    const result = await adapter.captureShot(fullPage)

    expect(result?.image).toBe(image)
    expect(result).not.toHaveProperty('resizeEventSent')
    if (!before) expect(result?.after).toStrictEqual(after)
    if (!after) expect(result).not.toHaveProperty('after')
  },
)

it.each([
  { name: 'viewport', request: view, beyond: false },
  { name: 'inside', request: element, beyond: false },
  { name: 'full page', request: fullPage, beyond: true },
  { name: 'outside', request: { ...element, box: { ...element.box, y: 900 } }, beyond: true },
])(
  'reads the page before the image only for a shot taken with the full-page option ($name)',
  async ({ request, beyond }) => {
    const { adapter, page } = withPage()
    const order: string[] = []
    page.evaluate.mockImplementation(async () => {
      order.push('read')
      return taller
    })
    page.screenshot.mockImplementation(async () => {
      order.push('image')
      return png(90, 24)
    })

    const result = await adapter.captureShot(request)

    expect(order).toEqual(beyond ? ['read', 'image', 'read'] : ['image', 'read'])
    for (const call of page.evaluate.mock.calls) {
      expect(call).toEqual([readCaptureFacts, expect.any(Number)])
    }
    expect(result?.resizeEventSent).toBe(beyond)
  },
)

it.each([
  { name: 'fits', size: { ...wider, viewportWidth: wider.contentWidth }, resized: false },
  { name: 'too wide', size: narrowWindow, resized: true },
  { name: 'too tall', size: { ...fitting, viewportHeight: 500 }, resized: true },
])(
  'takes the viewport from the reads where none is emulated ($name)',
  async ({ size, resized }) => {
    const { adapter, page } = withPage()
    page.viewportSize.mockReturnValue(null)
    page.evaluate.mockResolvedValue(size)
    const result = await adapter.captureShot(fullPage)
    expect(result?.resizeEventSent).toBe(resized)
  },
)

it.each(
  (['firefox', 'webkit'] as const).flatMap((browserName) =>
    [view, fullPage, { ...element, box: { ...element.box, y: 900 } }].map((request) => ({
      browserName,
      request,
    })),
  ),
)(
  'says nothing of the page on an engine other than Chromium ($browserName, $request.target)',
  async ({ browserName, request }) => {
    const { adapter, page, image } = withPage()
    Object.assign(adapter, { browserName })
    page.evaluate.mockResolvedValue(taller)

    const result = await adapter.captureShot(request)

    expect(result?.image).toBe(image)
    expect(result).not.toHaveProperty('resizeEventSent')
    expect(page.evaluate.mock.calls).toEqual([[readCaptureFacts, expect.any(Number)]])
    expect(page.screenshot).toHaveBeenCalledBefore(page.evaluate)
  },
)

it('cuts a wide viewport from its top left at CSS scale', async () => {
  const { adapter, page } = withPage(png(700, 600))
  const result = await adapter.captureShot({ ...view, maxSide: 700 })

  const clip = { x: 0, y: 0, width: 700, height: 600 }
  expect(page.screenshot.mock.calls).toStrictEqual([[{ ...options, clip }]])
  expect(result).toMatchObject({
    covers: { ...clip, ...scroll },
    whole: viewport,
    resizeEventSent: false,
  })
})

it(
  'clips to the whole pixels of a bound with a fraction and sizes the page at that bound',
  async () => {
    const { adapter, page } = withPage(png(700, 600))
    const result = await adapter.captureShot({ ...view, maxSide: 700.6 })
    const clip = { x: 0, y: 0, width: 700, height: 600 }
    expect.soft(page.screenshot).toHaveBeenCalledWith({ ...options, clip })
    expect(result?.whole).toEqual(viewport)

    page.screenshot.mockResolvedValue(png(600, 600))
    page.evaluate.mockResolvedValue({ ...facts, contentWidth: 800, contentHeight: 1_400 })
    const full = await adapter.captureShot({ target: 'full-page', maxSide: 600.4 })
    expect(page.screenshot).toHaveBeenLastCalledWith({
      ...options,
      fullPage: true,
      clip: { x: 0, y: 0, width: 600, height: 600 },
    })
    expect(full?.whole).toEqual({ width: 800, height: 1_400 })

    page.screenshot.mockResolvedValue(png(30, 24))
    const button = await adapter.captureShot({ ...element, maxSide: 30.8 })
    expect(page.screenshot).toHaveBeenLastCalledWith({
      ...options,
      clip: { ...element.box, width: 30 },
    })
    expect(button?.whole).toEqual({ width: 90, height: 24 })
  },
)

it.each([view, { target: 'full-page' } as const, element])(
  'makes no page call for a bound below one pixel ($target)',
  async (request) => {
    const { adapter, page } = withPage()
    const result = await adapter.captureShot({ ...request, maxSide: 0.75 })

    expect.soft(page.viewportSize).not.toHaveBeenCalled()
    expect.soft(page.screenshot).not.toHaveBeenCalled()
    expect.soft(page.evaluate).not.toHaveBeenCalled()
    expect(result).toBeUndefined()
  },
)

it('bounds a native viewport and reads its whole size after the image', async () => {
  const { adapter, page } = withPage(png(420, 420))
  page.viewportSize.mockReturnValue(null)
  const result = await adapter.captureShot({ ...view, maxSide: 420 })

  const clip = { x: 0, y: 0, width: 420, height: 420 }
  expect(page.screenshot.mock.calls).toStrictEqual([[{ ...options, clip }]])
  expect(result?.covers).toStrictEqual({ ...clip, ...scroll })
  expect(result?.whole).toStrictEqual(viewport)
})

it('clips an element through both iframe offsets in viewport coordinates', async () => {
  const { adapter, page } = withPage(png(90, 24))
  const frameOffsets = [
    { x: 52, y: 34 },
    { x: 17, y: 11 },
  ]
  const result = await adapter.captureShot({ ...element, frameOffsets })

  const clip = { x: 109, y: 105, width: 90, height: 24 }
  expect(page.screenshot.mock.calls).toStrictEqual([[{ ...options, clip }]])
  expect(result).toMatchObject({
    covers: { ...clip, x: 139, y: 405 },
    whole: { width: 90, height: 24 },
    resizeEventSent: false,
  })
})

it.each([
  {
    y: 60.25,
    fullPage: false,
    clip: { x: 48, y: 72, width: 91, height: 26 },
    origin: { x: 78, y: 372 },
  },
  {
    y: 570.25,
    fullPage: true,
    clip: { x: 78, y: 883, width: 92, height: 25 },
    origin: { x: 78, y: 883 },
  },
])(
  'clips an element in the whole pixels its box touches (fullPage $fullPage)',
  async ({ y, fullPage, clip, origin }) => {
    const { adapter, page } = withPage(png(clip.width, clip.height))
    const result = await adapter.captureShot({
      ...element,
      box: { x: 40.5, y, width: 90.6, height: 24.4 },
      frameOffsets: [{ x: 7.5, y: 12.5 }],
      scroll: { x: 30.5, y: 300.5 },
    })

    const expected = fullPage ? { ...options, fullPage, clip } : { ...options, clip }
    expect.soft(page.screenshot.mock.calls).toStrictEqual([[expected]])
    expect.soft(result?.covers).toStrictEqual({ ...clip, ...origin })
    expect(result?.whole).toStrictEqual({ width: clip.width, height: clip.height })
  },
)

it('places a plain clip by the scroll read after the image', async () => {
  const { adapter, page } = withPage(png(90, 24))
  page.evaluate.mockResolvedValue({ ...facts, scrollX: 12, scrollY: 0 })

  const result = await adapter.captureShot(element)

  expect(page.screenshot.mock.calls).toStrictEqual([[{ ...options, clip: element.box }]])
  expect(result?.covers).toStrictEqual({ ...element.box, x: 52, y: 60 })
})

it('uses a full-page clip in document coordinates for a box crossing the viewport', async () => {
  const { adapter, page } = withPage(png(90, 24))
  page.evaluate.mockResolvedValue(taller)
  const box = { ...element.box, y: 570 }
  const result = await adapter.captureShot({ ...element, box, frameOffsets: [{ x: 7, y: 12 }] })

  const clip = { x: 77, y: 882, width: 90, height: 24 }
  expect(page.screenshot.mock.calls).toStrictEqual([[{ ...options, fullPage: true, clip }]])
  expect(result).toMatchObject({ covers: clip, resizeEventSent: true })
})

it('keeps the top of a tall element and reports the part covered and the full size', async () => {
  const { adapter, page } = withPage(png(90, 400))
  page.evaluate.mockResolvedValue(taller)
  const box = { ...element.box, height: 1_500 }
  const result = await adapter.captureShot({ ...element, box, maxSide: 400 })

  const clip = { x: 70, y: 360, width: 90, height: 400 }
  expect(page.screenshot.mock.calls).toStrictEqual([[{ ...options, fullPage: true, clip }]])
  expect(result).toMatchObject({
    covers: clip,
    whole: { width: 90, height: 1_500 },
    resizeEventSent: true,
  })
})

it('clips a full page to the bound whatever size the request carries', async () => {
  const { adapter, page } = withPage(png(900, 1_500))
  page.evaluate.mockResolvedValue({ ...facts, contentWidth: 950, contentHeight: 1_490 })
  const result = await adapter.captureShot({ target: 'full-page', maxSide: 2_000 })

  const clip = { x: 0, y: 0, width: 2_000, height: 2_000 }
  expect(page.screenshot.mock.calls).toStrictEqual([[{ ...options, fullPage: true, clip }]])
  expect(result).toMatchObject({
    covers: { x: 0, y: 0, width: 900, height: 1_500 },
    whole: { width: 900, height: 1_500 },
    resizeEventSent: true,
  })
})

it('sizes a full page from the read after the image where it reached the bound', async () => {
  const { adapter, page } = withPage(png(600, 600))
  page.evaluate.mockResolvedValue({ ...facts, contentWidth: 1_400, contentHeight: 400 })
  const result = await adapter.captureShot({ target: 'full-page', maxSide: 600 })

  expect(result?.covers).toStrictEqual({ x: 0, y: 0, width: 600, height: 600 })
  expect(result?.whole).toStrictEqual({ width: 1_400, height: 600 })
})

it('keeps the top left of a large page without shrinking either dimension', async () => {
  const { adapter, page } = withPage(png(800, 1_200))
  page.evaluate.mockResolvedValue({ ...facts, contentWidth: 800, contentHeight: 28_000 })
  const result = await adapter.captureShot({ target: 'full-page', maxSide: 1_200 })

  const clip = { x: 0, y: 0, width: 1_200, height: 1_200 }
  expect(page.screenshot.mock.calls).toStrictEqual([[{ ...options, fullPage: true, clip }]])
  expect(result).toMatchObject({
    covers: { x: 0, y: 0, width: 800, height: 1_200 },
    whole: { width: 800, height: 28_000 },
    resizeEventSent: true,
  })
})

it.each(['full-page', 'viewport'] as const)(
  'gives no whole size for a side at the bound that the read after the image did not size (%s)',
  async (target) => {
    const { adapter, page, image } = withPage(png(500, 600))
    page.viewportSize.mockReturnValue(null)
    page.evaluate.mockResolvedValue({ scrollX: scroll.x, scrollY: scroll.y })
    const origin = target === 'full-page' ? { x: 0, y: 0 } : scroll

    const bounded = await adapter.captureShot({ target, maxSide: 600 })
    expect(bounded?.image).toBe(image)
    expect(bounded?.covers).toStrictEqual({ ...origin, width: 500, height: 600 })
    expect(bounded).not.toHaveProperty('whole')

    const smaller = await adapter.captureShot({ target, maxSide: 700 })
    expect(smaller?.whole).toStrictEqual({ width: 500, height: 600 })
  },
)

it('retains only the finite page facts after the screenshot', async () => {
  const { adapter, page } = withPage()
  page.evaluate.mockResolvedValue({
    ...facts,
    generation: NaN,
    scrollY: '300',
    viewportWidth: Infinity,
    contentWidth: NaN,
    contentHeight: 1_400,
    other: 23,
  })
  const result = await adapter.captureShot(view)

  expect(result?.after).toStrictEqual({ scrollX: 30, viewportHeight: 600, contentHeight: 1_400 })
})

it.each(['non-object', 'rejection'])('keeps the image without facts on %s', async (why) => {
  const { adapter, page, image } = withPage()
  if (why === 'non-object') page.evaluate.mockResolvedValue('unreadable')
  else page.evaluate.mockRejectedValue(new Error('frame detached'))

  const result = await adapter.captureShot(view)

  expect(result?.image).toBe(image)
  expect(result).not.toHaveProperty('after')
  expect(result).not.toHaveProperty('covers')
})

it.each(['missing X', 'missing Y', 'rejection'])(
  'gives no covered part for a clip in the viewport when the scroll after the image is unknown %s',
  async (why) => {
    const { adapter, page, image } = withPage(png(90, 24))
    if (why === 'rejection') page.evaluate.mockRejectedValue(new Error('frame detached'))
    else page.evaluate.mockResolvedValue(why === 'missing X' ? { scrollY: 0 } : { scrollX: 0 })

    for (const request of [view, element]) {
      const result = await adapter.captureShot(request)
      expect(result?.image).toBe(image)
      expect(result).not.toHaveProperty('covers')
    }

    const full = await adapter.captureShot({ target: 'full-page', maxSide: 90 })
    expect(full?.covers).toEqual({ x: 0, y: 0, width: 90, height: 24 })
    const far = await adapter.captureShot({ ...element, box: { ...element.box, y: 900 } })
    expect(far?.covers).toEqual({ ...element.box, x: 70, y: 1_200 })
  },
)

it('releases the heartbeat on a screenshot failure and skips the page read', async () => {
  const { adapter, page, heartbeat } = withPage()
  page.screenshot.mockRejectedValue(new Error('page closed'))

  expect(await adapter.captureShot(view)).toBeUndefined()
  expect(page.screenshot.mock.calls).toStrictEqual([[options]])
  expect(page.evaluate).not.toHaveBeenCalled()
  expect(page.screenshot).toHaveBeenCalledBefore(heartbeat.leave)
})

it('returns no shot when the adapter has no page', async () => {
  expect(await new WebPlatformAdapter().captureShot(view)).toBeUndefined()
})
