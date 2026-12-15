import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Page } from 'playwright-core'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import { imageSizeOf } from '@vostride/agent-qa-ctrl/adapter'
import { WebPlatformAdapter } from '../adapter.js'
import {
  BORDERLESS_IFRAME_PAGE,
  PADDED_IFRAME_PAGE,
  SHOT_PAGE,
} from './fixtures/observation-pages.js'

const viewport = { width: 800, height: 600 }
let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

function pageState(page: Page) {
  return page.evaluate(async () => {
    const win = globalThis as unknown as {
      requestAnimationFrame(callback: () => void): void
      scrollX: number
      scrollY: number
      resizeEvents: number
      scrollEvents: number
    }
    // Scroll and resize events queued by the browser run before the next frame.
    await new Promise<void>((resolve) => win.requestAnimationFrame(resolve))
    const { scrollX, scrollY, resizeEvents, scrollEvents } = win
    return { scrollX, scrollY, resizeEvents, scrollEvents }
  })
}

async function centreColour(page: Page, image: Buffer) {
  const blank = await page.context().newPage()
  try {
    return await blank.evaluate(async (bytes) => {
      const { document } = globalThis as any
      const img = document.createElement('img')
      img.src = 'data:image/png;base64,' + bytes
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = img.width
      canvas.height = img.height
      const context = canvas.getContext('2d')
      context.drawImage(img, 0, 0)
      return [...context.getImageData(img.width / 2, img.height / 2, 1, 1).data]
    }, image.toString('base64'))
  } finally {
    await blank.close()
  }
}

async function observe(html: string, scrollY = 0) {
  const web = new WebPlatformAdapter()
  try {
    await web.setup({ platform: 'web', browser: { name: 'chromium', headless: true, viewport } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = web
  const page = web.getPage()!
  await page.setContent(html)
  if (scrollY) {
    await page.evaluate((y) => {
      const win = globalThis as unknown as { scrollTo(x: number, y: number): void }
      win.scrollTo(0, y)
    }, scrollY)
  }
  const session = createCtrlSession(web)
  const { id: observationId, state } = await session.observe()

  function element(name: string) {
    const match = state.elements.find((entry) => entry.name === name)
    if (!match?.ref || !match.bounds) throw new Error(`No box or ref for ${name} in ${state.tree}`)
    return { ref: match.ref, bounds: match.bounds }
  }

  async function shot(
    target: Parameters<typeof session.screenshot>[0]['target'],
    resizeEvents: 0 | 1,
    maxSide?: number,
  ) {
    const before = await pageState(page)
    expect(before).toMatchObject({ scrollX: 0, scrollY })
    const result = await session.screenshot({ observationId, target, maxSide })
    if (result.kind !== 'taken') throw new Error(result.reason)
    expect(await pageState(page)).toEqual({
      ...before,
      resizeEvents: before.resizeEvents + resizeEvents,
    })
    expect(result.pageSaw).toBe(resizeEvents ? 'resize-event' : 'nothing')
    expect(result.observationId).toBe(observationId)
    expect(result.target).toEqual(target)
    expect(result.imageComparison).toEqual({ differs: [], notCompared: [] })
    expect(result.transform).toMatchObject({ scaleX: 1, scaleY: 1 })
    return result
  }

  return { web, page, element, shot }
}

describe('screenshots of a real page', () => {
  it('captures just the viewport without a resize or a scroll', async () => {
    const { shot } = await observe(SHOT_PAGE, 300)
    const result = await shot('viewport', 0)

    expect(imageSizeOf(result.image)).toEqual(viewport)
    expect(result.covers).toEqual({ x: 0, y: 300, ...viewport })
    expect(result.transform).toMatchObject({ offsetX: 0, offsetY: 0 })
    expect(result.partial).toBe(false)
  })

  it('captures the full page with one resize and maps its origin to the viewport', async () => {
    const { shot } = await observe(SHOT_PAGE, 300)
    const result = await shot('full-page', 1, 6_000)

    expect(imageSizeOf(result.image)).toEqual({ width: 800, height: 5_600 })
    expect(result.covers).toEqual({ x: 0, y: 0, width: 800, height: 5_600 })
    expect(result.transform).toMatchObject({ offsetX: 0, offsetY: -300, scroll: { x: 0, y: 300 } })
  })

  it('keeps the first thousand pixels of a tall page at full scale', async () => {
    const { page, shot } = await observe(SHOT_PAGE, 300)
    const result = await shot('full-page', 1, 1_000)

    expect(imageSizeOf(result.image)).toEqual({ width: 800, height: 1_000 })
    expect(result.partial).toBe(true)
    expect(result.whole).toEqual({ width: 800, height: 5_600 })
    expect(result.covers).toEqual({ x: 0, y: 0, width: 800, height: 1_000 })
    expect(await centreColour(page, result.image)).toEqual([255, 0, 0, 255])
  })

  it('clips an element in the viewport without a resize', async () => {
    const { page, element, shot } = await observe(SHOT_PAGE, 300)
    const { ref, bounds } = element('Near')
    const result = await shot({ ref }, 0)

    expect(imageSizeOf(result.image)).toEqual({ width: bounds.width, height: bounds.height })
    expect(result.covers).toEqual({ x: 310, y: 470, width: 180, height: 60 })
    expect(result.transform).toMatchObject({ offsetX: 310, offsetY: 170 })
    expect(await centreColour(page, result.image)).toEqual([255, 0, 0, 255])
  })

  it('clips a button far below the viewport with one resize and no scroll', async () => {
    const { page, element, shot } = await observe(SHOT_PAGE, 300)
    const { ref, bounds } = element('Far')
    const result = await shot({ ref }, 1)

    expect(imageSizeOf(result.image)).toEqual({ width: bounds.width, height: bounds.height })
    expect(result.covers).toEqual({ x: 70, y: 5_000, width: 120, height: 40 })
    expect(result.transform).toMatchObject({ offsetX: 70, offsetY: 4_700 })
    expect(await centreColour(page, result.image)).toEqual([0, 0, 255, 255])
  })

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
    const result = await shot({ ref }, 0)

    expect(await centreColour(page, result.image)).toEqual(colour)
    expect(imageSizeOf(result.image)).toEqual({ width: bounds.width, height: bounds.height })
    const offset = { x: host.x + inset, y: host.y + inset }
    expect(result.transform.frameOffsets).toEqual([offset])
    expect(result.transform.offsetX).toBe(offset.x + bounds.x)
    expect(result.transform.offsetY).toBe(offset.y + bounds.y)
  })

  it('keeps the coloured top of an element taller than the requested bound', async () => {
    const { page, element, shot } = await observe(SHOT_PAGE, 300)
    const { ref } = element('Tall')
    const result = await shot({ ref }, 1, 400)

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
    const result = await shot('full-page', 1)

    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ maxSide: 8_000 }))
    expect(result.partial).toBe(false)
    expect(imageSizeOf(result.image)).toEqual({ width: 800, height: 5_600 })
    expect(result.whole).toEqual(imageSizeOf(result.image))
  })
})
