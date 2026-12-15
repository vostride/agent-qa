import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Page } from 'playwright-core'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import { imageSizeOf } from '@vostride/agent-qa-ctrl/adapter'
import { WebPlatformAdapter } from '../adapter.js'
import { generationCandidate } from '../generation-candidate.js'
import { readCaptureFacts } from '../page/capture-facts.js'
import {
  readCentreColour,
  readLabelAt,
  readShotPage,
  scrollShotPage,
  setShotPageHeight,
} from '../page/__tests__/shot-page.js'
import {
  BORDERLESS_IFRAME_PAGE,
  FITTING_PAGE,
  GROWING_PAGE,
  HALF_PIXEL_IFRAME_PAGE,
  MOVED_PAGE,
  PADDED_IFRAME_PAGE,
  SHOT_PAGE,
  WIDE_PAGE,
} from './fixtures/observation-pages.js'

const viewport = { width: 800, height: 600 }
const smallViewport = { width: 500, height: 500 }
let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function centreColour(page: Page, image: Buffer) {
  const blank = await page.context().newPage()
  try {
    return await blank.evaluate(readCentreColour, image.toString('base64'))
  } finally {
    await blank.close()
  }
}

async function expectPageEffect(
  page: Page,
  before: Awaited<ReturnType<typeof readShotPage>>,
  resized: boolean,
  pageSaw: string,
) {
  const after = await page.evaluate(readShotPage)
  expect(after).toEqual({ ...before, resizeEvents: after.resizeEvents })
  const count = after.resizeEvents - before.resizeEvents
  if (resized) expect(count).toBeGreaterThan(0)
  else expect(after.resizeEvents).toBe(before.resizeEvents)
  const effect = count > 0 ? 'resize-event' : 'nothing'
  expect(pageSaw, `page counted ${count} resize events`).toBe(effect)
}

async function observe(html: string, scrollY = 0, size = viewport, initialHeight?: number) {
  const web = new WebPlatformAdapter()
  try {
    await web.setup({
      platform: 'web',
      browser: { name: 'chromium', headless: true, viewport: size },
    })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = web
  const page = web.getPage()!
  await page.setContent(html)
  if (initialHeight !== undefined) await page.evaluate(setShotPageHeight, initialHeight)
  if (scrollY) await page.evaluate(scrollShotPage, scrollY)
  const session = createCtrlSession(web)
  const { id: observationId, state } = await session.observe()

  function element(name: string) {
    const match = state.elements.find((entry) => entry.name === name)
    if (!match?.ref || !match.bounds) throw new Error(`No box or ref for ${name} in ${state.tree}`)
    return { ref: match.ref, bounds: match.bounds }
  }

  async function shot(
    target: Parameters<typeof session.screenshot>[0]['target'],
    resized: boolean,
    maxSide?: number,
  ) {
    const before = await page.evaluate(readShotPage)
    expect(before).toMatchObject({ scrollX: 0, scrollY })
    const result = await session.screenshot({ observationId, target, maxSide })
    if (result.kind !== 'taken') throw new Error(result.reason)
    await expectPageEffect(page, before, resized, result.pageSaw)
    expect(result.observationId).toBe(observationId)
    expect(result.target).toEqual(target)
    expect(result.imageComparison).toEqual({ differs: [], notCompared: [] })
    expect(result.transform).toMatchObject({ scaleX: 1, scaleY: 1 })
    return result
  }

  return { web, page, element, shot, session, observationId }
}

describe('screenshots of a real page', () => {
  const fits = { shape: 'fits its viewport', from: 500, to: 500, width: 500 }
  const taller = { ...fits, shape: 'is taller', from: 1_400, to: 1_400 }
  const wider = { ...fits, shape: 'is wider but no taller', width: 1_400 }
  const shrank = { ...fits, shape: 'shrank to fit', from: 1_400 }
  const grew = { ...fits, shape: 'grew past its viewport', to: 1_400 }
  const fullPage = (maxSide: number) => ({ target: `full page at ${maxSide}`, maxSide })

  it.each([
    { ...fits, target: 'viewport', resized: false },
    { ...fits, ...fullPage(8_000), resized: false },
    { ...fits, ...fullPage(500), resized: false },
    { ...fits, ...fullPage(100), resized: false },
    { ...fits, target: 'Inside', resized: false },
    { ...fits, target: 'Overhang', resized: false },
    { ...taller, target: 'viewport', resized: false },
    { ...taller, ...fullPage(100), resized: true },
    { ...taller, target: 'Inside', resized: false },
    { ...taller, target: 'Edge', resized: true },
    { ...wider, target: 'viewport', resized: false },
    { ...wider, ...fullPage(8_000), resized: true },
    { ...wider, ...fullPage(100), resized: true },
    { ...wider, target: 'Near', resized: false },
    { ...wider, target: 'Right', resized: true },
    { ...shrank, target: 'viewport', resized: false },
    { ...shrank, ...fullPage(600), resized: false },
    { ...shrank, target: 'Inside', resized: false },
    { ...shrank, target: 'Overhang', resized: false },
    { ...grew, target: 'viewport', resized: false },
    { ...grew, ...fullPage(100), resized: true },
    { ...grew, ...fullPage(8_000), resized: true },
    { ...grew, target: 'Inside', resized: false },
    { ...grew, target: 'Overhang', resized: true },
  ])('reports what the page counted of a shot of a page that $shape ($target)', async (row) => {
    const { width, from, to, resized } = row
    const { page, element, shot, session, observationId } = await observe(
      width > smallViewport.width ? WIDE_PAGE : FITTING_PAGE,
      0,
      smallViewport,
      from,
    )
    if (from !== to) await page.evaluate(setShotPageHeight, to)
    const size = await page.evaluate(readCaptureFacts, generationCandidate())
    expect(size).toMatchObject({
      viewportWidth: smallViewport.width,
      viewportHeight: smallViewport.height,
      contentWidth: width,
      contentHeight: to,
    })
    if (row.target === 'Overhang') {
      const { y, height } = element('Overhang').bounds
      expect(y).toBeLessThan(smallViewport.height)
      expect(y + height).toBeGreaterThan(smallViewport.height)
    }
    if (row.target === 'Right') {
      expect(element('Right').bounds.x).toBeGreaterThan(smallViewport.width)
    }

    const maxSide = 'maxSide' in row ? row.maxSide : undefined
    const target =
      maxSide !== undefined
        ? 'full-page'
        : row.target === 'viewport'
          ? 'viewport'
          : { ref: element(row.target).ref }
    if (from === to) {
      await shot(target, resized, maxSide)
      return
    }
    const before = await page.evaluate(readShotPage)
    expect(before).toMatchObject({ scrollX: 0, scrollY: 0 })
    const result = await session.screenshot({ observationId, target, maxSide })
    if (result.kind !== 'taken') throw new Error(result.reason)
    await expectPageEffect(page, before, resized, result.pageSaw)
  })

  it(
    'takes no shot of an element whose observed place left the page, and says nothing of the page',
    async () => {
      const { page, element, session, observationId } = await observe(
        FITTING_PAGE,
        0,
        smallViewport,
        1_400,
      )
      const { ref, bounds } = element('Edge')
      await page.evaluate(setShotPageHeight, 500)
      const size = await page.evaluate(readCaptureFacts, generationCandidate())
      expect(size).toMatchObject({ contentWidth: 500, contentHeight: 500 })
      expect(bounds.y).toBeGreaterThan(smallViewport.height)
      const before = await page.evaluate(readShotPage)
      const result = await session.screenshot({ observationId, target: { ref } })

      expect(result).toStrictEqual({ kind: 'not-taken', reason: 'capture-failed' })
      expect(await page.evaluate(readShotPage)).toEqual(before)
    },
  )

  it('captures just the viewport without a resize or a scroll', async () => {
    const { shot } = await observe(SHOT_PAGE, 300)
    const result = await shot('viewport', false)

    expect(imageSizeOf(result.image)).toEqual(viewport)
    expect(result.covers).toEqual({ x: 0, y: 300, ...viewport })
    expect(result.transform).toMatchObject({ offsetX: 0, offsetY: 0 })
    expect(result.partial).toBe(false)
  })

  it('captures the full page with a resize and maps its origin to the viewport', async () => {
    const { shot } = await observe(SHOT_PAGE, 300)
    const result = await shot('full-page', true, 6_000)

    expect(imageSizeOf(result.image)).toEqual({ width: 800, height: 5_600 })
    expect(result.covers).toEqual({ x: 0, y: 0, width: 800, height: 5_600 })
    expect(result.transform).toMatchObject({ offsetX: 0, offsetY: -300, scroll: { x: 0, y: 300 } })
  })

  it('keeps the first thousand pixels of a tall page at full scale', async () => {
    const { page, shot } = await observe(SHOT_PAGE, 300)
    const result = await shot('full-page', true, 1_000)

    expect(imageSizeOf(result.image)).toEqual({ width: 800, height: 1_000 })
    expect(result.partial).toBe(true)
    expect(result.whole).toEqual({ width: 800, height: 5_600 })
    expect(result.covers).toEqual({ x: 0, y: 0, width: 800, height: 1_000 })
    expect(await centreColour(page, result.image)).toEqual([255, 0, 0, 255])
  })

  it('cuts a page that grew past the bound after it was observed', async () => {
    const { page, session, observationId } = await observe(GROWING_PAGE, 0, smallViewport)
    await page.evaluate(setShotPageHeight, 1_400)
    const result = await session.screenshot({ observationId, target: 'full-page', maxSide: 600 })
    if (result.kind !== 'taken') throw new Error(result.reason)

    const size = imageSizeOf(result.image)
    expect(size.height).toBe(600)
    expect(size.width).toBe(500)
    expect(result.covers).toEqual({ x: 0, y: 0, ...size })
    expect(result.whole).toEqual({ width: 500, height: 1_400 })
    expect(result.partial).toBe(true)
  })

  it('takes a page whole after it shrank below the bound', async () => {
    const { page, session, observationId } = await observe(GROWING_PAGE, 0, smallViewport, 1_400)
    await page.evaluate(setShotPageHeight, 500)
    const result = await session.screenshot({ observationId, target: 'full-page', maxSide: 600 })
    if (result.kind !== 'taken') throw new Error(result.reason)

    const size = imageSizeOf(result.image)
    expect(size).toEqual(smallViewport)
    expect(result.covers).toEqual({ x: 0, y: 0, ...size })
    expect(result.partial).toBe(false)
    expect(result.whole).toEqual(size)
  })

  it.each([100, 100.2, 100.8])(
    'holds a full page to the whole pixels of its bound and says what it cut (%s)',
    async (maxSide) => {
      const { web, session, observationId } = await observe(GROWING_PAGE, 0, smallViewport, 1_400)
      const capture = vi.spyOn(web, 'captureShot')
      const result = await session.screenshot({ observationId, target: 'full-page', maxSide })
      if (result.kind !== 'taken') throw new Error(result.reason)

      expect.soft(imageSizeOf(result.image)).toEqual({ width: 100, height: 100 })
      expect.soft(result.covers).toEqual({ x: 0, y: 0, width: 100, height: 100 })
      expect.soft(result.whole).toEqual({ width: 500, height: 1_400 })
      expect.soft(result.partial).toBe(true)
      expect(result.transform).toMatchObject({ scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 })
      expect(capture.mock.lastCall?.[0].maxSide).toBe(100)
    },
  )

  const targets = [
    { name: 'viewport', x: 0, y: 300, whole: smallViewport, limit: 100 },
    { name: 'full-page', x: 0, y: 0, whole: { width: 500, height: 3_000 }, limit: 100 },
    { name: 'Near', x: 20, y: 360, whole: { width: 100, height: 40 }, limit: 30 },
    { name: 'Far', x: 20, y: 900, whole: { width: 100, height: 40 }, limit: 30 },
  ] as const

  it.each(targets)(
    'holds every target to the whole pixels of its bound ($name)',
    async ({ name, x, y, whole, limit }) => {
      const { web, element, session, observationId } = await observe(MOVED_PAGE, 300, smallViewport)
      const target = name === 'Near' || name === 'Far' ? { ref: element(name).ref } : name
      const capture = vi.spyOn(web, 'captureShot')
      for (const maxSide of [limit, limit + 0.2, limit + 0.8, 8_000.5, 1]) {
        capture.mockClear()
        const result = await session.screenshot({ observationId, target, maxSide })
        if (result.kind !== 'taken') throw new Error(result.reason)

        const pixels = Math.floor(maxSide)
        const partial = pixels < whole.width || pixels < whole.height
        const size = partial ? { width: pixels, height: pixels } : whole
        const label = `${name} at ${maxSide}`
        expect.soft(imageSizeOf(result.image), label).toEqual(size)
        expect.soft(result.covers, label).toEqual({ x, y, ...size })
        expect.soft(result.whole, label).toEqual(whole)
        expect.soft(result.partial, label).toBe(partial)
        expect.soft(result.transform, label).toMatchObject({
          scaleX: 1,
          scaleY: 1,
          offsetX: x,
          offsetY: y - 300,
        })
        expect.soft(capture.mock.lastCall?.[0].maxSide, label).toBe(pixels)
      }
    },
  )

  it.each(targets)(
    'refuses a bound below one pixel before any capture ($name)',
    async ({ name }) => {
      const { web, page, element, session, observationId } = await observe(
        MOVED_PAGE,
        0,
        smallViewport,
      )
      const target = name === 'Near' || name === 'Far' ? { ref: element(name).ref } : name
      const capture = vi.spyOn(web, 'captureShot')
      const before = await page.evaluate(readShotPage)
      const result = await session.screenshot({ observationId, target, maxSide: 0.75 })

      expect.soft(result).toStrictEqual({
        kind: 'refused',
        reason: 'bound-invalid',
        sentence: "A screenshot's bound holds at least one whole pixel. Nothing was captured.",
      })
      expect.soft(capture).not.toHaveBeenCalled()
      expect(await page.evaluate(readShotPage)).toEqual(before)
    },
  )

  it('clips an element in the viewport without a resize', async () => {
    const { page, element, shot } = await observe(SHOT_PAGE, 300)
    const { ref, bounds } = element('Near')
    const result = await shot({ ref }, false)

    expect(imageSizeOf(result.image)).toEqual({ width: bounds.width, height: bounds.height })
    expect(result.covers).toEqual({ x: 310, y: 470, width: 180, height: 60 })
    expect(result.transform).toMatchObject({ offsetX: 310, offsetY: 170 })
    expect(await centreColour(page, result.image)).toEqual([255, 0, 0, 255])
  })

  it('clips a button far below the viewport with a resize and no scroll', async () => {
    const { page, element, shot } = await observe(SHOT_PAGE, 300)
    const { ref, bounds } = element('Far')
    const result = await shot({ ref }, true)

    expect(imageSizeOf(result.image)).toEqual({ width: bounds.width, height: bounds.height })
    expect(result.covers).toEqual({ x: 70, y: 5_000, width: 120, height: 40 })
    expect(result.transform).toMatchObject({ offsetX: 70, offsetY: 4_700 })
    expect(await centreColour(page, result.image)).toEqual([0, 0, 255, 255])
  })

  it('says where the pixels of a plain clip are after the page scrolled', async () => {
    const { page, element, session, observationId } = await observe(MOVED_PAGE, 300)
    const { ref, bounds } = element('Near')
    const request = { observationId, target: { ref } }
    expect(bounds).toEqual({ x: 20, y: 60, width: 100, height: 40 })
    const initial = await page.evaluate(readShotPage)
    expect(initial.scrollY).toBe(300)
    const first = await session.screenshot(request)
    if (first.kind !== 'taken') throw new Error(first.reason)
    expect(await page.evaluate(readShotPage)).toEqual(initial)
    expect(first.pageSaw).toBe('nothing')
    expect(await centreColour(page, first.image)).toEqual([255, 0, 0, 255])
    expect(first.covers).toEqual({ ...bounds, y: 360 })
    expect(first.transform).toMatchObject({ offsetX: 20, offsetY: 60, scroll: { x: 0, y: 300 } })

    await page.evaluate(scrollShotPage, 0)
    const moved = await page.evaluate(readShotPage)
    expect(moved.scrollY).toBe(0)
    const second = await session.screenshot(request)
    if (second.kind !== 'taken') throw new Error(second.reason)
    expect(await page.evaluate(readShotPage)).toEqual(moved)
    expect(second.pageSaw).toBe('nothing')
    expect(second.imageComparison?.differs).toEqual(['scroll'])
    expect(await centreColour(page, second.image)).toEqual([0, 0, 255, 255])
    expect(second.covers).toEqual(bounds)
    expect(second.transform).toMatchObject({ offsetX: 20, offsetY: 60, scroll: { x: 0, y: 0 } })
  })

  it(
    'keeps a far element in its clip after the page scrolled and maps it to where it is now',
    async () => {
      const { page, element, session, observationId } = await observe(MOVED_PAGE)
      const { ref, bounds } = element('Far')
      const request = { observationId, target: { ref } }
      expect(bounds).toEqual({ x: 20, y: 900, width: 100, height: 40 })
      const first = await session.screenshot(request)
      if (first.kind !== 'taken') throw new Error(first.reason)
      expect(await page.evaluate(readShotPage)).toMatchObject({ scrollX: 0, scrollY: 0 })
      expect(first.pageSaw).toBe('resize-event')
      expect(await centreColour(page, first.image)).toEqual([0, 128, 0, 255])
      expect(first.covers).toEqual(bounds)
      expect(first.transform).toMatchObject({ offsetX: 20, offsetY: 900, scroll: { x: 0, y: 0 } })

      await page.evaluate(scrollShotPage, 500)
      const second = await session.screenshot(request)
      if (second.kind !== 'taken') throw new Error(second.reason)
      expect(await page.evaluate(readShotPage)).toMatchObject({ scrollX: 0, scrollY: 500 })
      expect(second.pageSaw).toBe('resize-event')
      expect(second.imageComparison?.differs).toEqual(['scroll'])
      expect(await centreColour(page, second.image)).toEqual([0, 128, 0, 255])
      expect(second.covers).toEqual(bounds)
      expect(second.transform).toMatchObject({
        offsetX: 20,
        offsetY: 400,
        scroll: { x: 0, y: 500 },
      })
      const { offsetX, offsetY } = second.transform
      const centre = { x: offsetX + bounds.width / 2, y: offsetY + bounds.height / 2 }
      expect(await page.evaluate(readLabelAt, centre)).toBe('Far')
    },
  )

  it.each([
    {
      frame: 'with a border and padding',
      html: PADDED_IFRAME_PAGE,
      name: 'Save',
      inset: 12,
      colour: [0, 128, 0, 255],
    },
    {
      frame: 'without a border or padding',
      html: BORDERLESS_IFRAME_PAGE,
      name: 'Send',
      inset: 0,
      colour: [0, 0, 255, 255],
    },
  ])('clips the button inside an iframe $frame', async ({ html, name, inset, colour }) => {
    const { page, element, shot } = await observe(html)
    const host = await page.locator('iframe').boundingBox()
    if (!host) throw new Error('The iframe has no box')
    const { ref, bounds } = element(name)
    const result = await shot({ ref }, false)

    expect(await centreColour(page, result.image)).toEqual(colour)
    expect(imageSizeOf(result.image)).toEqual({ width: bounds.width, height: bounds.height })
    const offset = { x: host.x + inset, y: host.y + inset }
    expect(result.transform.frameOffsets).toEqual([offset])
    expect(result.transform.offsetX).toBe(offset.x + bounds.x)
    expect(result.transform.offsetY).toBe(offset.y + bounds.y)
  })

  it('clips an element under an iframe with a half-pixel inset in whole pixels', async () => {
    const { page, element, shot } = await observe(HALF_PIXEL_IFRAME_PAGE)
    const { ref } = element('Save')
    const result = await shot({ ref }, false)

    expect(result.transform.frameOffsets).toEqual([{ x: 8.5, y: 8.5 }])
    const whole = { width: 21, height: 21 }
    expect.soft(imageSizeOf(result.image)).toEqual(whole)
    expect.soft(result.covers).toEqual({ x: 8, y: 8, ...whole })
    expect.soft(result.whole).toEqual(whole)
    expect.soft(result.partial).toBe(false)
    expect.soft(result.transform).toMatchObject({ offsetX: 8, offsetY: 8 })
    expect(await centreColour(page, result.image)).toEqual([0, 128, 0, 255])

    const cut = await shot({ ref }, false, 10)
    expect(imageSizeOf(cut.image)).toEqual({ width: 10, height: 10 })
    expect.soft(cut.covers).toEqual({ x: 8, y: 8, width: 10, height: 10 })
    expect.soft(cut.whole).toEqual(whole)
    expect.soft(cut.transform).toMatchObject({ offsetX: 8, offsetY: 8 })
    expect(cut.partial).toBe(true)
  })

  it('keeps the coloured top of an element taller than the requested bound', async () => {
    const { page, element, shot } = await observe(SHOT_PAGE, 300)
    const { ref } = element('Tall')
    const result = await shot({ ref }, true, 400)

    expect(imageSizeOf(result.image)).toEqual({ width: 100, height: 400 })
    expect(result.partial).toBe(true)
    expect(result.whole).toEqual({ width: 100, height: 1_600 })
    expect(result.covers).toEqual({ x: 30, y: 1_500, width: 100, height: 400 })
    expect(result.transform).toMatchObject({ offsetX: 30, offsetY: 1_200 })
    expect(await centreColour(page, result.image)).toEqual([0, 128, 0, 255])
  })

  it('uses the default bound of eight thousand pixels and takes a shorter page whole', async () => {
    const { web, shot } = await observe(SHOT_PAGE)
    const capture = vi.spyOn(web, 'captureShot')
    const result = await shot('full-page', true)

    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ maxSide: 8_000 }))
    expect(result.partial).toBe(false)
    expect(imageSizeOf(result.image)).toEqual({ width: 800, height: 5_600 })
    expect(result.whole).toEqual(imageSizeOf(result.image))
  })
})
