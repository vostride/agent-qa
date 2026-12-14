import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import type { ObservedNode } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import { readFrame } from '../page/read-frame.js'
import * as treeReader from '../tree-reader.js'
import {
  BORDERLESS_IFRAME_PAGE,
  BUSY_REGION_PAGE,
  COLOURS_LISTBOX_PAGE,
  EMPTY_BUSY_PAGE,
  EMPTY_IFRAME_PAGE,
  NO_POINTER_IFRAME_PAGE,
  ORDERS_GRID_PAGE,
  PADDED_IFRAME_PAGE,
  PLAIN_LIST_PAGE,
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

function nodesOf(tree: readonly (ObservedNode | string)[]): ObservedNode[] {
  return tree.flatMap((node) =>
    typeof node === 'string' ? [] : [node, ...nodesOf(node.children ?? [])],
  )
}

function omitIframeRef(node: unknown): void {
  if (Array.isArray(node)) return node.forEach(omitIframeRef)
  if (!node || typeof node !== 'object') return
  if (Reflect.get(node, 'role') === 'iframe') {
    Reflect.deleteProperty(node, 'ref')
    Reflect.deleteProperty(node, 'children')
  } else {
    omitIframeRef(Reflect.get(node, 'children'))
  }
}

async function observe(html: string) {
  const observation = await createCtrlSession(await openPage(html)).observe()
  for (const element of observation.state.elements) {
    expect(Object.keys(element.attributes ?? {})).not.toContainEqual(
      expect.stringMatching(/^(?:aria-?)?(?:row-?count|col-?count|set-?size|busy|holdsBusy)$/i),
    )
  }
  return observation
}

describe('what a page declares about the content it shows', () => {
  it('names the reader and the main document behind a stable web observation', async () => {
    const observation = await observe(PLAIN_LIST_PAGE)

    expect(observation.reader).toBe('aria-snapshot')
    expect(observation.refMode).toBe('stable')
    expect(observation.frames?.[0]).toMatchObject({
      key: '',
      read: 'read',
      generation: expect.any(Number),
      busyRegions: 0,
    })
    expect(observation.loaded).toBe('loaded')
  })

  it('compares the declared row and column counts with the rows and cells shown', async () => {
    const observation = await observe(ORDERS_GRID_PAGE)
    const grid = nodesOf(observation.fullTree!).find((node) => node.role === 'grid')

    expect(grid?.read?.declared).toEqual({ rowCount: 500, colCount: 12 })
    expect(observation.loaded).toBe('partly-loaded')
    const at = { role: 'grid', name: 'Orders' }
    expect(observation.notLoaded).toMatchObject([
      { kind: 'declares-more', what: 'rows', declared: 500, shown: 3, at },
      { kind: 'declares-more', what: 'columns', declared: 12, shown: 4, at },
    ])
  })

  it('places the missing items at the listbox whose options declare a larger set', async () => {
    const observation = await observe(COLOURS_LISTBOX_PAGE)

    expect(observation.loaded).toBe('partly-loaded')
    expect(observation.notLoaded).toMatchObject([
      {
        kind: 'declares-more',
        what: 'items',
        declared: 16,
        shown: 4,
        at: { role: 'listbox', name: 'Colours' },
      },
    ])
  })

  it('keeps the busy flag on the button and reports its busy region', async () => {
    const observation = await observe(BUSY_REGION_PAGE)
    const button = nodesOf(observation.fullTree!).find((node) => node.role === 'button')

    expect(button?.read?.declared?.busy).toBe(true)
    expect(observation.loaded).toBe('partly-loaded')
    expect(observation.notLoaded).toMatchObject([
      { kind: 'busy', at: { role: 'region', name: 'Results' } },
    ])
  })

  it('reports a busy document when the busy wrapper holds nothing the tree keeps', async () => {
    const observation = await observe(EMPTY_BUSY_PAGE)

    expect(observation.frames?.[0].busyRegions).toBe(1)
    expect(observation.loaded).toBe('partly-loaded')
    expect(observation.notLoaded).toEqual([{ kind: 'busy', at: { role: 'document' } }])
  })

  it('reports a failed page read at the document', async () => {
    const web = await openPage(PLAIN_LIST_PAGE)
    const page = web.getPage()!
    const evaluate = page.evaluate.bind(page)
    vi.spyOn(page, 'evaluate').mockImplementation((fn, arg) =>
      Object.is(fn, readFrame)
        ? Promise.reject(new Error('Execution context was destroyed'))
        : evaluate(fn, arg),
    )

    const observation = await createCtrlSession(web).observe()

    expect(observation.frames?.[0]).toMatchObject({ key: '', read: 'failed' })
    expect(observation.loaded).toBe('partly-loaded')
    expect(observation.notLoaded).toEqual([
      { kind: 'frame-not-read', why: 'failed', at: { role: 'document' } },
    ])
  })
})

describe('the frames behind an observation', () => {
  it('counts the body of an empty iframe as read and the page as loaded', async () => {
    const observation = await observe(EMPTY_IFRAME_PAGE)

    expect(observation.frames?.[1]).toMatchObject({
      read: 'read',
      generation: expect.any(Number),
      elementCount: 1,
      busyRegions: 0,
    })
    expect(observation.loaded).toBe('loaded')
  })

  it('leaves a zero-size iframe out of the loading gaps', async () => {
    const observation = await observe(ZERO_SIZE_IFRAME_PAGE)

    expect(observation.frames?.[1]).toEqual({
      key: expect.stringMatching(/^~/),
      read: 'not-shown',
    })
    expect(observation.loaded).toBe('loaded')
  })

  it('reads a button inside a visible iframe that takes no pointer input', async () => {
    const observation = await observe(NO_POINTER_IFRAME_PAGE)
    const host = nodesOf(observation.fullTree!).find((node) => node.role === 'iframe')

    expect(host?.frameKey).toMatch(/^[^~]/)
    expect(observation.frames?.[1]).toMatchObject({
      key: host?.frameKey,
      read: 'read',
      elementCount: 2,
    })
    expect(observation.state.tree).toContain('button "Open preview"')
    expect(observation.loaded).toBe('loaded')
  })

  it('reports a visible iframe as unreachable when the snapshot supplies no ref', async () => {
    const session = createCtrlSession(await openPage(NO_POINTER_IFRAME_PAGE))
    // Chromium gives even this iframe a ref. Exercise the missing-ref input by removing the
    // ref and the children it supplies before either reader walks the real host and its box.
    const list = treeReader.listFrameNodes
    vi.spyOn(treeReader, 'listFrameNodes').mockImplementationOnce((snapshot) => {
      omitIframeRef(snapshot)
      return list(snapshot)
    })

    const observation = await session.observe()

    expect(observation.frames?.[1]).toEqual({
      key: expect.stringMatching(/^~/),
      read: 'unreachable',
    })
    expect(observation.loaded).toBe('partly-loaded')
    expect(observation.notLoaded).toEqual([
      { kind: 'frame-not-read', why: 'unreachable', at: { role: 'iframe' } },
    ])
    const result = session.find({ observationId: observation.id, text: 'Open preview' })
    expect(result).toMatchObject({ kind: 'not-found', absent: false })
    if (result.kind !== 'not-found') throw new Error('expected a miss in the unread frame')
    expect(result.report).toContain('not loaded: iframe takes no pointer input and was not read')
  })

  it.each([
    { host: 'border and padding', page: PADDED_IFRAME_PAGE, inset: { x: 12, y: 12 } },
    { host: 'neither border nor padding', page: BORDERLESS_IFRAME_PAGE, inset: { x: 0, y: 0 } },
  ])('links the child document to the inset of an iframe with $host', async ({ page, inset }) => {
    const observation = await observe(page)
    const host = nodesOf(observation.fullTree!).find((node) => node.role === 'iframe')

    expect(host?.read?.inset).toEqual(inset)
    expect(host?.frameKey).toMatch(/^[^~]/)
    expect(observation.frames?.[1]).toMatchObject({
      key: host?.frameKey,
      read: 'read',
      generation: expect.any(Number),
    })
    expect(observation.loaded).toBe('loaded')
  })
})
