import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { chromium } from 'playwright-core'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { readFrames } from '../enrichment.js'
import { takeSnapshot } from '../observation.js'
import { listFrameNodes } from '../tree-reader.js'
import type { SnapshotFrame } from '../tree-reader.js'
import { startReaderPages } from './fixtures/reader-pages.js'
import type { ReaderPageName, ReaderPages } from './fixtures/reader-pages.js'

const BOUND = { timeoutMs: 5_000 }

let browser: Browser
let pages: ReaderPages
let context: BrowserContext | undefined

beforeAll(async () => {
  try {
    browser = await chromium.launch({ headless: true })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  pages = await startReaderPages()
}, 60_000)

afterAll(async () => {
  await browser?.close()
  await pages?.close()
}, 60_000)

afterEach(async () => {
  vi.restoreAllMocks()
  await context?.close()
  context = undefined
}, 60_000)

async function open(name: ReaderPageName): Promise<Page> {
  context = await browser.newContext({ viewport: { width: 1000, height: 800 } })
  const tab = await context.newPage()
  await tab.goto(pages.url(name), { waitUntil: 'load' })
  if (name === 'frames') {
    await tab.frameLocator('iframe >> nth=0').getByRole('button').first().waitFor()
    await tab.frameLocator('iframe >> nth=1').getByRole('button').first().waitFor()
  }
  if (name === 'iframe-served') await tab.frameLocator('iframe').getByRole('button').waitFor()
  return tab
}

async function framesOf(tab: Page): Promise<SnapshotFrame[]> {
  return listFrameNodes(await takeSnapshot(tab, { boxes: true }))
}

function keyOf(frames: SnapshotFrame[], role: string, name: string): string {
  for (const frame of frames) {
    const node = frame.nodes.find((candidate) => candidate.role === role && candidate.name === name)
    if (node) return node.key
  }
  throw new Error(`no ${role} "${name}" in the snapshot`)
}

function frameHolding(frames: SnapshotFrame[], role: string, name: string): SnapshotFrame {
  const key = keyOf(frames, role, name)
  const frame = frames.find((candidate) => candidate.nodes.some((node) => node.key === key))
  if (!frame) throw new Error(`no frame holds ${key}`)
  return frame
}

describe('one page read per frame', () => {
  it('reads a page with no iframe with exactly one page-level evaluate and no handle lookup', async () => {
    const tab = await open('names-and-rows')
    const frames = await framesOf(tab)
    const evaluate = vi.spyOn(tab, 'evaluate')
    const lookUp = vi.spyOn(tab, '$')
    const locate = vi.spyOn(tab, 'locator')

    const read = await readFrames(tab, frames, BOUND)

    expect(evaluate).toHaveBeenCalledTimes(1)
    expect(lookUp).not.toHaveBeenCalled()
    expect(locate).not.toHaveBeenCalled()
    expect(frames).toHaveLength(1)
    expect(read.facts.get(keyOf(frames, 'link', 'Order 42'))?.tag).toBe('a')
  })

  it('reads a same-origin and a cross-site iframe each with one evaluate in its own frame', async () => {
    const tab = await open('frames')
    const frames = await framesOf(tab)
    const sameOrigin = frameHolding(frames, 'button', 'Approve')
    const crossSite = frameHolding(frames, 'button', 'Cross 0')
    const evaluate = vi.spyOn(tab, 'evaluate')
    const locate = vi.spyOn(tab, 'locator')

    const read = await readFrames(tab, frames, BOUND)

    const crossUrl = tab.frames()
      .map((frame) => new URL(frame.url()))
      .find((url) => url.pathname === '/cross-frame')
    expect(crossUrl?.hostname).not.toBe(new URL(tab.url()).hostname)
    expect(frames).toHaveLength(3)
    expect(evaluate).toHaveBeenCalledTimes(1)
    expect(locate.mock.calls.map(([selector]) => selector).sort()).toEqual(
      [`aria-ref=${String(sameOrigin.ref)}`, `aria-ref=${String(crossSite.ref)}`].sort(),
    )
    expect(read.facts.get(keyOf(frames, 'button', 'Approve'))?.tag).toBe('button')
    const crossField = read.facts.get(keyOf(frames, 'textbox', 'Cross field 1'))
    expect(crossField?.value).toBe('v1')
    expect(crossField?.labels).toEqual({ ariaLabel: 'Cross field 1' })
  })

  it('does not read a frame with no native ref, and gives its nodes no facts', async () => {
    const tab = await open('iframe-served')
    const [main, child] = await framesOf(tab)
    const locate = vi.spyOn(tab, 'locator')

    const read = await readFrames(tab, [main, { nodes: child.nodes }], BOUND)

    expect(locate).not.toHaveBeenCalled()
    expect(child.nodes.filter((node) => read.facts.has(node.key))).toEqual([])
    expect(read.frames[1]).toEqual({
      nodes: child.nodes.length,
      matched: 0,
      reached: false,
      failed: false,
    })
    expect(read.facts.get(keyOf([main], 'button', 'Outside'))?.tag).toBe('button')
  })

  it("keeps the other frames' facts and throws nothing when one frame's evaluate throws", async () => {
    const tab = await open('frames')
    const frames = await framesOf(tab)
    const crossSite = frameHolding(frames, 'button', 'Cross 0')
    const locate = tab.locator.bind(tab)
    vi.spyOn(tab, 'locator').mockImplementation((selector, options) => {
      const found = locate(selector, options)
      if (selector === `aria-ref=${String(crossSite.ref)}`) {
        vi.spyOn(found, 'evaluate').mockRejectedValue(new Error('Frame was detached'))
      }
      return found
    })

    const read = await readFrames(tab, frames, BOUND)

    expect(read.frames[frames.indexOf(crossSite)]).toEqual({
      nodes: crossSite.nodes.length,
      matched: 0,
      reached: true,
      failed: true,
    })
    expect(crossSite.nodes.filter((node) => read.facts.has(node.key))).toEqual([])
    expect(read.facts.get(keyOf(frames, 'textbox', 'Item field 3'))?.value).toBe('v3')
    expect(read.facts.get(keyOf(frames, 'button', 'Approve'))?.tag).toBe('button')
  })

  it('drops a record that is not an object, a field of the wrong type and records past the payload, without a throw', async () => {
    context = await browser.newContext()
    const tab = await context.newPage()
    const box = { x: 0, y: 0, width: 10, height: 10 }
    const frames: SnapshotFrame[] = [{
      nodes: [
        { key: 'a', role: 'button', box },
        { key: 'b', role: 'textbox', box },
        { key: 'c', role: 'button', box },
      ],
    }]
    vi.spyOn(tab, 'evaluate').mockResolvedValue([
      'not a record',
      {
        tag: 7,
        enabled: 'yes',
        password: false,
        value: '',
        autocomplete: ['on', 3],
        selectedOptions: [{ label: 'only a label' }],
        ariaChecked: null,
        ariaPressed: 1,
        checked: true,
        rect: { x: '1', y: 0, width: 1, height: 1 },
        testId: '',
      },
      { tag: 'button', password: 'no', value: 'never given' },
      { tag: 'past the payload' },
    ])

    const read = await readFrames(tab, frames, BOUND)

    expect([...read.facts]).toEqual([
      ['b', { password: false, value: '', ariaChecked: null, checked: true }],
      ['c', { tag: 'button' }],
    ])
    expect(read.frames).toEqual([{ nodes: 3, matched: 2, reached: true, failed: false }])
  })

  it('says for each frame how many nodes it had and how many were matched', async () => {
    const tab = await open('frames')
    const frames = await framesOf(tab)
    // Moves the first button only: a relative offset leaves the layout around it as it was.
    await tab.evaluate("Object.assign(document.querySelector('button').style, { position: 'relative', left: '5px' })")

    const read = await readFrames(tab, frames, BOUND)

    expect(read.frames).toEqual(frames.map((frame, i) => ({
      nodes: frame.nodes.length,
      matched: i === 0 ? frame.nodes.length - 1 : frame.nodes.length,
      reached: true,
      failed: false,
    })))
    expect(read.facts.has(keyOf(frames, 'button', 'Item 0'))).toBe(false)
    expect(read.facts.get(keyOf(frames, 'button', 'Item 1'))?.tag).toBe('button')
  })
})
