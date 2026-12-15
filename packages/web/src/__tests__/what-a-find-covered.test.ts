import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCtrlSession, type CtrlSession } from '@vostride/agent-qa-ctrl'
import { WebPlatformAdapter } from '../adapter.js'
import { readFrame, type ReadFramePayload } from '../page/read-frame.js'
import {
  BUSY_REGION_PAGE,
  EMPTY_IFRAME_PAGE,
  NO_POINTER_IFRAME_PAGE,
  ORDERS_GRID_PAGE,
  PLAIN_LIST_PAGE,
  TWO_FRAMES_PAGE,
  ZERO_SIZE_IFRAME_PAGE,
} from './fixtures/observation-pages.js'

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function openPage(html: string): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  await created.getPage()!.setContent(html)
  return created
}

async function checkFailedFrame(
  session: CtrlSession,
  textbox: string,
  role: 'iframe' | 'document',
) {
  const { id: observationId, state, loaded, notLoaded } = await session.observe()
  const index = state.elements.findIndex((element) => element.name === textbox)
  const ship = state.elements.findIndex((element) => element.name === 'Ship')
  const ref = state.elements[index]?.ref
  if (!ref) throw new Error(`expected a ref for ${textbox}`)
  const coverage = {
    loaded: 'partly-loaded',
    notLoaded: [{ kind: 'frame-not-read', why: 'failed', at: { role } }],
  }
  expect({ loaded, notLoaded }).toMatchObject(coverage)

  const miss = session.find({ observationId, within: { index }, text: 'Missing' })
  const hit = session.find({ observationId, within: { index }, text: textbox })
  const read = session.read({ observationId, ref })
  const beside = session.find({ observationId, within: { index: ship }, text: 'Missing' })

  expect(miss).toMatchObject({ kind: 'not-found', absent: false, coverage })
  if (miss.kind !== 'not-found') throw new Error('expected a scoped miss')
  expect(miss.report.at(-1)).toBe(`not loaded: ${role} could not be read`)
  expect(hit).toMatchObject({ kind: 'found', coverage: miss.coverage })
  expect(read).toMatchObject({ kind: 'read', coverage: miss.coverage })
  expect(beside).toMatchObject({
    kind: 'not-found',
    absent: true,
    coverage: { loaded: 'loaded', notLoaded: [] },
  })
}

describe('what a find covered on a web page', () => {
  it('reports the missing rows and columns on both a miss and a hit', async () => {
    const session = createCtrlSession(await openPage(ORDERS_GRID_PAGE))
    const { id: observationId } = await session.observe()

    const miss = session.find({ observationId, text: 'Order 240' })
    const hit = session.find({ observationId, text: 'Order 101' })

    if (miss.kind !== 'not-found' || hit.kind !== 'found') {
      throw new Error('expected a miss and a hit')
    }
    expect(miss.absent).toBe(false)
    expect(miss.report).toEqual([
      'find text "Order 240"',
      'not found in what was searched',
      'not loaded: grid "Orders" shows 3 of 500 rows',
      'not loaded: grid "Orders" shows 4 of 12 columns',
    ])
    expect(miss.coverage.loaded).toBe('partly-loaded')
    expect(hit.coverage).toEqual(miss.coverage)
    expect(hit.report.slice(2)).toEqual(miss.report.slice(2))
  })

  it('can report absence inside one loaded row of a partly loaded grid', async () => {
    const session = createCtrlSession(await openPage(ORDERS_GRID_PAGE))
    const { id: observationId, state } = await session.observe()
    const index = state.elements.findIndex((element) => element.role === 'row')

    const miss = session.find({ observationId, text: 'Order 102', within: { index } })

    expect(miss).toMatchObject({
      kind: 'not-found',
      absent: true,
      coverage: {
        searched: { scope: 'element', at: { role: 'row', index } },
        loaded: 'loaded',
        notLoaded: [],
      },
    })
    expect(session.find({ observationId, text: 'Order 102' }).kind).toBe('found')
  })

  it('names the busy region that prevents a scoped miss from proving absence', async () => {
    const session = createCtrlSession(await openPage(BUSY_REGION_PAGE))
    const { id: observationId, state } = await session.observe()
    const index = state.elements.findIndex((element) => element.role === 'region')

    const miss = session.find({ observationId, text: 'Complete', within: { index } })

    expect(miss).toMatchObject({
      kind: 'not-found',
      absent: false,
      coverage: { loaded: 'partly-loaded' },
      report: [
        'find text "Complete", inside region "Results"',
        'not found in what was searched',
        'not searched: outside region "Results"',
        'not loaded: region "Results" is busy',
      ],
    })
  })

  it.each([
    { content: 'a list that declares no size', page: PLAIN_LIST_PAGE },
    { content: 'an empty iframe', page: EMPTY_IFRAME_PAGE },
    { content: 'a zero-size iframe', page: ZERO_SIZE_IFRAME_PAGE },
  ])('reports absence on a loaded page with $content', async ({ page }) => {
    const session = createCtrlSession(await openPage(page))
    const { id: observationId } = await session.observe()

    const miss = session.find({ observationId, text: 'Missing' })

    expect(miss).toMatchObject({
      kind: 'not-found',
      absent: true,
      coverage: { loaded: 'loaded', notSearched: [], notLoaded: [] },
      report: ['find text "Missing"', 'absent: its whole scope was searched and loaded'],
    })
  })

  it('searches the button read through an iframe that takes no pointer input', async () => {
    const session = createCtrlSession(await openPage(NO_POINTER_IFRAME_PAGE))
    const { id: observationId } = await session.observe()

    expect(session.find({ observationId, role: 'button', name: 'Open preview' })).toMatchObject({
      kind: 'found',
      coverage: { loaded: 'loaded' },
    })
    expect(session.find({ observationId, text: 'Close preview' })).toMatchObject({
      kind: 'not-found',
      absent: true,
    })
  })

  it('names the iframe on a miss when the child read fails', async () => {
    const web = await openPage(NO_POINTER_IFRAME_PAGE)
    const page = web.getPage()!
    const byRef = page.getByRef.bind(page)
    vi.spyOn(page, 'getByRef').mockImplementation((ref) => {
      const locator = byRef(ref)
      vi.spyOn(locator, 'evaluate').mockRejectedValue(new Error('Frame was detached'))
      return locator
    })
    const session = createCtrlSession(web)
    const { id: observationId } = await session.observe()

    const miss = session.find({ observationId, text: 'Close preview' })

    expect(miss).toMatchObject({
      kind: 'not-found',
      absent: false,
      coverage: {
        loaded: 'partly-loaded',
        notLoaded: [{ kind: 'frame-not-read', why: 'failed', at: { role: 'iframe' } }],
      },
      report: [
        'find text "Close preview"',
        'not found in what was searched',
        'not loaded: iframe could not be read',
      ],
    })
  })

  it('cannot say absent in a scope inside an iframe whose read failed, and can in the iframe beside it', async () => {
    const web = await openPage(TWO_FRAMES_PAGE)
    const page = web.getPage()!
    const byRef = page.getByRef.bind(page)
    vi.spyOn(page, 'getByRef').mockImplementation((ref) => {
      const locator = byRef(ref)
      const evaluate = locator.evaluate.bind(locator)
      vi.spyOn(locator, 'evaluate').mockImplementation((fn, arg, options) => {
        if (fn === readFrame && (arg as ReadFramePayload).nodes.some((n) => n.role === 'textbox')) {
          return Promise.reject(new Error('Frame was detached'))
        }
        return evaluate(fn as never, arg, options)
      })
      return locator
    })

    await checkFailedFrame(createCtrlSession(web), 'Card number', 'iframe')
  })

  it('cannot say absent in a scope of the main document when its read failed', async () => {
    const web = await openPage(TWO_FRAMES_PAGE)
    const page = web.getPage()!
    const evaluate = page.evaluate.bind(page)
    vi.spyOn(page, 'evaluate').mockImplementation((fn, arg) =>
      Object.is(fn, readFrame)
        ? Promise.reject(new Error('Execution context was destroyed'))
        : evaluate(fn, arg),
    )

    await checkFailedFrame(createCtrlSession(web), 'Email', 'document')
  })

  it('answers from the named observation after another page has been observed', async () => {
    const web = await openPage(ORDERS_GRID_PAGE)
    const session = createCtrlSession(web)
    const first = await session.observe()
    await web.getPage()!.setContent(PLAIN_LIST_PAGE)
    const latest = await session.observe()

    const earlier = session.find({ observationId: first.id, text: 'Order 101' })

    if (earlier.kind !== 'found') throw new Error('expected to find the retained order')
    expect(earlier.coverage.observation).toEqual({
      id: first.id,
      capturedAt: first.capturedAt,
      latest: false,
    })
    expect(earlier.coverage.loaded).toBe('partly-loaded')
    expect(earlier.report).toContain(
      `answered from observation ${first.id}, which is not the latest`,
    )
    expect(session.find({ observationId: latest.id, text: 'Order 101' })).toMatchObject({
      kind: 'not-found',
      absent: true,
    })
  })

  it('searches a retained observation without calling the adapter again', async () => {
    const web = await openPage(PLAIN_LIST_PAGE)
    const session = createCtrlSession(web)
    const { id: observationId } = await session.observe()
    const observe = vi.spyOn(web, 'observe')
    const execute = vi.spyOn(web, 'execute')
    const screenshot = vi.spyOn(web, 'screenshot')

    const hit = session.find({ observationId, text: 'Tea' })

    expect(hit.kind).toBe('found')
    expect(observe).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(screenshot).not.toHaveBeenCalled()
  })
})
