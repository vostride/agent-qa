import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Page } from 'playwright-core'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import { imageSizeOf } from '@vostride/agent-qa-ctrl/adapter'
import { WebPlatformAdapter } from '../adapter.js'
import { scrollShotPage } from '../page/__tests__/shot-page.js'
import { readWindowScroll } from '../page/scroll-capture.js'
import { SHOT_PAGE } from './fixtures/observation-pages.js'

const viewport = { width: 800, height: 600 }
let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function openPage() {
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
  await page.setContent(SHOT_PAGE)
  const session = createCtrlSession(web)

  function beforeImage(change: (page: Page) => Promise<void>) {
    const capture = web.captureShot.bind(web)
    vi.spyOn(web, 'captureShot').mockImplementationOnce(async (request) => {
      await change(page)
      return capture(request)
    })
  }

  function onWindowRead(replace: (evaluate: Page['evaluate']) => Promise<unknown>) {
    const evaluate = page.evaluate.bind(page)
    vi.spyOn(page, 'evaluate').mockImplementation((fn, arg) =>
      Object.is(fn, readWindowScroll) ? replace(evaluate) : evaluate(fn, arg),
    )
  }

  return { page, session, beforeImage, onWindowRead }
}

function scrollDown(page: Page) {
  return page.evaluate(scrollShotPage, 300)
}

describe('an image and its tree on a real page', () => {
  it('retains the settled tree and matching viewport image under one id', async () => {
    const { session } = await openPage()
    const observation = await session.observe({
      screenshot: true,
      settle: { maxPolls: 2, intervalMs: 0 },
    })

    expect(observation.settled).toBe(true)
    expect(session.retained(observation.id)).toBe(observation)
    expect(observation.state.tree).toContain('button "Far"')
    expect(imageSizeOf(observation.screenshot!)).toEqual(viewport)
    expect(observation.imageComparison).toStrictEqual({ differs: [], notCompared: [] })
  })

  it(
    'lists the scroll and the viewport as not compared when the read beside the tree failed',
    async () => {
      const { session, onWindowRead } = await openPage()
      onWindowRead(async () => {
        throw new Error('Execution context was destroyed')
      })

      const observation = await session.observe({ screenshot: true })

      expect(observation.state.tree).toContain('button "Far"')
      expect(imageSizeOf(observation.screenshot!)).toEqual(viewport)
      expect(observation.measured).toStrictEqual({})
      expect(observation.imageComparison).toStrictEqual({
        differs: [],
        notCompared: ['scroll', 'viewport'],
      })
    },
  )

  it(
    'lists only the scroll as not compared when the read beside the tree gave half of it',
    async () => {
      const { session, onWindowRead } = await openPage()
      onWindowRead(async (evaluate) => ({
        ...(await evaluate(readWindowScroll)),
        offsetY: Number.NaN,
      }))

      const observation = await session.observe({ screenshot: true })

      expect(observation.measured).toStrictEqual({
        scrollX: 0,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
      })
      expect(observation.imageComparison).toStrictEqual({ differs: [], notCompared: ['scroll'] })
    },
  )

  it('compares a scroll of zero that both reads gave', async () => {
    const { session } = await openPage()
    const observation = await session.observe({ screenshot: true })

    expect(observation.measured).toMatchObject({ scrollX: 0, scrollY: 0 })
    expect(observation.imageComparison).toStrictEqual({ differs: [], notCompared: [] })
  })

  it('reports a scroll between the tree and the image', async () => {
    const { page, session, beforeImage } = await openPage()
    beforeImage(scrollDown)

    const observation = await session.observe({ screenshot: true })

    expect(observation.state.metadata.scroll.offsetY).toBe(0)
    expect((await page.evaluate(readWindowScroll)).offsetY).toBe(300)
    expect(observation.imageComparison).toStrictEqual({ differs: ['scroll'], notCompared: [] })
  })

  it('reports a viewport resize between the tree and the image', async () => {
    const { session, beforeImage } = await openPage()
    const resized = { width: 640, height: 480 }
    beforeImage((page) => page.setViewportSize(resized))

    const observation = await session.observe({ screenshot: true })

    expect(observation.viewport).toEqual(viewport)
    expect(imageSizeOf(observation.screenshot!)).toEqual(resized)
    expect(observation.imageComparison).toStrictEqual({ differs: ['viewport'], notCompared: [] })
  })

  it('reports a new document between the tree and the image', async () => {
    const { page, session, beforeImage } = await openPage()
    beforeImage(async (tab) => {
      await tab.goto('data:text/html,<title>Receipt</title><p>Paid</p>')
    })

    const observation = await session.observe({ screenshot: true })

    expect(observation.state.tree).toContain('button "Far"')
    expect(await page.title()).toBe('Receipt')
    expect(observation.imageComparison).toStrictEqual({ differs: ['document'], notCompared: [] })
  })

  it('compares a requested shot with the earlier observation the caller names', async () => {
    const { page, session } = await openPage()
    const first = await session.observe()
    await scrollDown(page)
    const latest = await session.observe()

    const result = await session.screenshot({ observationId: first.id, target: 'viewport' })

    expect(first.state.metadata.scroll.offsetY).toBe(0)
    expect(latest.state.metadata.scroll.offsetY).toBe(300)
    if (result.kind !== 'taken') throw new Error(result.reason)
    expect(result.observationId).toBe(first.id)
    expect(result.latest).toBe(false)
    expect(result.imageComparison).toStrictEqual({ differs: ['scroll'], notCompared: [] })
  })

  it('returns the tree without a comparison when no image was requested', async () => {
    const { session } = await openPage()
    const observation = await session.observe()

    expect(observation.state.tree).toContain('button "Far"')
    expect(observation).not.toHaveProperty('screenshot')
    expect(observation).not.toHaveProperty('imageComparison')
  })
})
