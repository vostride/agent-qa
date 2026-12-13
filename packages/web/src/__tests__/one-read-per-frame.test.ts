// Every password in this file is made up.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { chromium } from 'playwright-core'
import type { Browser, BrowserContext, Frame, Page } from 'playwright-core'
import { readFrames } from '../enrichment.js'
import { observeTree, recaptureTree, takeSnapshot } from '../observation.js'
import { hideAgentQaElements, restoreAgentQaElements } from '../page/overlays.js'
import { readFrame } from '../page/read-frame.js'
import { listFrameNodes } from '../tree-reader.js'
import type { FrameNode, SnapshotFrame } from '../tree-reader.js'
import { startReaderPages } from './fixtures/reader-pages.js'
import type { ReaderPageName, ReaderPages } from './fixtures/reader-pages.js'

const BOUND = { timeoutMs: 5_000 }

// A button labelled by itself and a password field, whose name holds what the field holds.
const LABELLED_THROUGH_PASSWORD = `
  <label>Password <input id="pw" type="password"></label>
  <button type="button" id="show" aria-labelledby="show pw">Show</button>
  <p>Forgot it?</p>`

const TYPED_PASSWORD = 'made-up-strings-pw-81'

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

interface NamedFrame extends SnapshotFrame {
  nodes: (FrameNode & { name?: unknown })[]
}

// The snapshot's node at a first-pass key: its index in each list of children on the way down.
function nameAt(snapshot: unknown, key: string): unknown {
  const [first, ...path] = key.split('.').map(Number)
  let node: unknown = (Array.isArray(snapshot) ? snapshot : [snapshot])[first]
  for (const i of path) {
    const children: unknown = Reflect.get(Object(node), 'children')
    node = Array.isArray(children) ? children[i] : undefined
  }
  return Reflect.get(Object(node), 'name')
}

// The first pass's frames, each node beside the name the snapshot gives it, to find it by.
function listNamed(snapshot: unknown): NamedFrame[] {
  return listFrameNodes(snapshot).map((frame) => ({
    ...frame,
    nodes: frame.nodes.map((node) => ({ ...node, name: nameAt(snapshot, node.key) })),
  }))
}

async function framesOf(tab: Page): Promise<NamedFrame[]> {
  return listNamed((await takeSnapshot(tab, { boxes: true })).snapshot)
}

function keyOf(frames: NamedFrame[], role: string, name: string): string {
  for (const frame of frames) {
    const node = frame.nodes.find((candidate) => candidate.role === role && candidate.name === name)
    if (node) return node.key
  }
  throw new Error(`no ${role} "${name}" in the snapshot`)
}

function frameHolding(frames: NamedFrame[], role: string, name: string): SnapshotFrame {
  const key = keyOf(frames, role, name)
  const frame = frames.find((candidate) => candidate.nodes.some((node) => node.key === key))
  if (!frame) throw new Error(`no frame holds ${key}`)
  return frame
}

describe('one page read per frame, and one more call, a lookup by its own ref, for each kept node with a native ref and no box that the read left without an element: one that has nothing located inside it, and one the walk could not place through a located descendant', () => {
  it('reads a page with no iframe with exactly one page-level evaluate and no handle lookup', async () => {
    const tab = await open('names-and-rows')
    const frames = await framesOf(tab)
    const evaluate = vi.spyOn(tab, 'evaluate')
    const lookUp = vi.spyOn(tab, '$')
    const lookUpByRef = vi.spyOn(tab, 'getByRef')

    const read = await readFrames(tab, frames, BOUND)

    expect(evaluate).toHaveBeenCalledTimes(1)
    expect(lookUp).not.toHaveBeenCalled()
    expect(lookUpByRef).not.toHaveBeenCalled()
    expect(frames).toHaveLength(1)
    expect(read.facts.get(keyOf(frames, 'link', 'Order 42'))?.tag).toBe('a')
  })

  it('reads a same-origin and a cross-site iframe each with one evaluate in its own frame', async () => {
    const tab = await open('frames')
    const frames = await framesOf(tab)
    const sameOrigin = frameHolding(frames, 'button', 'Approve')
    const crossSite = frameHolding(frames, 'button', 'Cross 0')
    const evaluate = vi.spyOn(tab, 'evaluate')
    const lookUpByRef = vi.spyOn(tab, 'getByRef')

    const read = await readFrames(tab, frames, BOUND)

    const crossUrl = tab.frames()
      .map((frame) => new URL(frame.url()))
      .find((url) => url.pathname === '/cross-frame')
    expect(crossUrl?.hostname).not.toBe(new URL(tab.url()).hostname)
    expect(frames).toHaveLength(3)
    expect(evaluate).toHaveBeenCalledTimes(1)
    expect(lookUpByRef.mock.calls.map(([ref]) => ref).sort()).toEqual(
      [String(sameOrigin.ref), String(crossSite.ref)].sort(),
    )
    expect(read.facts.get(keyOf(frames, 'button', 'Approve'))?.tag).toBe('button')
    const crossField = read.facts.get(keyOf(frames, 'textbox', 'Cross field 1'))
    expect(crossField?.value).toBe('v1')
    expect(crossField?.labels).toEqual({ ariaLabel: 'Cross field 1' })
  })

  // A child frame's key ends with its iframe's native ref, here the whole key.
  it("reads a frame with no native ref of its own through its iframe's ref, in one evaluate, and gives its nodes facts", async () => {
    const tab = await open('iframe-served')
    const [main, child] = await framesOf(tab)
    const evaluate = vi.spyOn(tab, 'evaluate')
    const lookUpByRef = vi.spyOn(tab, 'getByRef')

    const read = await readFrames(tab, [main, { key: child.key, nodes: child.nodes }], BOUND)

    expect(evaluate).toHaveBeenCalledTimes(1)
    expect(lookUpByRef.mock.calls.map(([ref]) => ref)).toEqual([child.key])
    expect(read.facts.get(keyOf([child], 'button', 'Approve'))?.tag).toBe('button')
    expect(read.frames[1]).toEqual({
      nodes: child.nodes.length,
      matched: child.nodes.length,
      reached: true,
      failed: false,
      generation: expect.any(Number),
    })
    expect(read.facts.get(keyOf([main], 'button', 'Outside'))?.tag).toBe('button')
  })

  it('leaves unread a frame keyed by its place that has no native ref of its own, whether its key ends with the place or with a ref', async () => {
    const tab = await open('iframe-served')
    const [main, child] = await framesOf(tab)
    const place = main.nodes.find((node) => node.role === 'iframe')!.key
    const keys = [`~${place}`, `~${place}/${child.key}`]
    const lookUpByRef = vi.spyOn(tab, 'getByRef')

    const read = await readFrames(
      tab,
      [main, ...keys.map((key) => ({ key, nodes: child.nodes }))],
      BOUND,
    )

    expect(lookUpByRef).not.toHaveBeenCalled()
    expect(child.nodes.filter((node) => read.facts.has(node.key))).toEqual([])
    expect(read.frames.slice(1)).toEqual(keys.map(() => ({
      nodes: child.nodes.length,
      matched: 0,
      reached: false,
      failed: false,
    })))
    expect(read.facts.get(keyOf([main], 'button', 'Outside'))?.tag).toBe('button')
  })

  it("keeps the other frames' facts and throws nothing when one frame's evaluate throws", async () => {
    const tab = await open('frames')
    const frames = await framesOf(tab)
    const crossSite = frameHolding(frames, 'button', 'Cross 0')
    const byRef = tab.getByRef.bind(tab)
    vi.spyOn(tab, 'getByRef').mockImplementation((ref) => {
      const found = byRef(ref)
      if (ref === String(crossSite.ref)) {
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
      key: '',
      nodes: [
        { key: 'a', role: 'button', box },
        { key: 'b', role: 'textbox', box },
        { key: 'c', role: 'button', box },
      ],
    }]
    vi.spyOn(tab, 'evaluate').mockResolvedValue({
      records: [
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
          testId: '',
        },
        { tag: 'button', password: 'no', value: 'never given' },
        { tag: 'past the payload' },
      ],
      generation: 1234.5,
    })

    const read = await readFrames(tab, frames, BOUND)

    expect([...read.facts]).toEqual([
      ['b', { password: false, value: '', ariaChecked: null, checked: true }],
      ['c', { tag: 'button' }],
    ])
    expect(read.frames).toEqual([
      { nodes: 3, matched: 2, reached: true, failed: false, generation: 1234.5 },
    ])
  })

  it("hands a frame's one evaluate the frame's names and text strings, and observes a page with a filled password field with one page read and the two overlay evaluates", async () => {
    const tab = await openHtml(LABELLED_THROUGH_PASSWORD)
    await tab.fill('#pw', TYPED_PASSWORD)
    const evaluate = vi.spyOn(tab, 'evaluate')
    const lookUp = vi.spyOn(tab, '$')
    const lookUpByRef = vi.spyOn(tab, 'getByRef')
    const handle = vi.spyOn(tab, 'evaluateHandle')

    const observed = await observeTree(tab, BOUND)

    expect(evaluate.mock.calls.map(([fn]) => fn)).toEqual([
      hideAgentQaElements,
      restoreAgentQaElements,
      readFrame,
    ])
    expect(evaluate.mock.calls[2][1]).toMatchObject({
      names: expect.arrayContaining([`Show ${TYPED_PASSWORD}`]),
      texts: expect.arrayContaining(['Forgot it?']),
    })
    expect(lookUp).not.toHaveBeenCalled()
    expect(lookUpByRef).not.toHaveBeenCalled()
    expect(handle).not.toHaveBeenCalled()
    expect(observed.nodes.find((node) => node.role === 'button')?.name).toBe('Show')
  })

  it("drops an answer for a frame's strings that is not an object, a pair of the wrong type and an index past the strings handed, without a throw, and keeps the frame's facts as they were", async () => {
    context = await browser.newContext()
    const tab = await context.newPage()
    const box = { x: 0, y: 0, width: 10, height: 10 }
    const frame: SnapshotFrame = {
      key: '',
      nodes: [{ key: 'a', role: 'button', box }],
      names: [`Show ${TYPED_PASSWORD}`, 'Go'],
      texts: [TYPED_PASSWORD],
    }
    const answers: unknown[] = [
      'not an answer',
      [[0, 'Show']],
      {
        names: [['0', 'Show'], [0, 7], 'pair', [0.5, 'Show'], [-1, 'Show'], [2, 'Show']],
        texts: [[1, '']],
      },
      { names: [[0, 'Show'], [9, 'Show']], texts: 'not a list' },
    ]
    const evaluate = vi.spyOn(tab, 'evaluate')
    for (const cleaned of answers) {
      evaluate.mockResolvedValueOnce({
        records: [{ tag: 'button', password: false }],
        generation: 7,
        cleaned,
      })
    }

    const reads: Awaited<ReturnType<typeof readFrames>>[] = []
    while (reads.length < answers.length) reads.push(await readFrames(tab, [frame], BOUND))

    expect(evaluate.mock.calls.map(([, payload]) => payload)).toEqual(
      answers.map(() => expect.objectContaining({ names: frame.names, texts: frame.texts })),
    )
    expect(reads.map((read) => [...read.cleaned])).toEqual([
      [],
      [],
      [],
      [['', { names: new Map([[`Show ${TYPED_PASSWORD}`, 'Show']]), texts: new Map() }]],
    ])
    for (const read of reads) {
      expect([...read.facts]).toEqual([['a', { tag: 'button', password: false }]])
      expect(read.frames).toEqual([
        { nodes: 1, matched: 1, reached: true, failed: false, generation: 7 },
      ])
    }
  })

  it('drops an answer that is not the handed string with characters removed: a longer string, an unrelated one, a reordered one and one with a line break put in, and keeps one that is', async () => {
    context = await browser.newContext()
    const tab = await context.newPage()
    const box = { x: 0, y: 0, width: 10, height: 10 }
    const [first, second] = ['made-up-first', 'made-up-second']
    const frame: SnapshotFrame = {
      key: '',
      nodes: [{ key: 'a', role: 'button', box }],
      names: [`${first} ${second}`, `Show ${TYPED_PASSWORD}`],
    }
    const answers: [number, string][] = [
      [0, `${first} ${second} made-up-third`],
      [0, 'made-up-unrelated'],
      [0, `${second} ${first}`],
      [0, `${first}\n${second}`],
      [1, 'Show'],
    ]
    const evaluate = vi.spyOn(tab, 'evaluate')
    for (const pair of answers) {
      evaluate.mockResolvedValueOnce({
        records: [{ tag: 'button', password: false }],
        generation: 7,
        cleaned: { names: [pair], texts: [] },
      })
    }

    const reads: Awaited<ReturnType<typeof readFrames>>[] = []
    while (reads.length < answers.length) reads.push(await readFrames(tab, [frame], BOUND))

    expect(reads.map((read) => [...read.cleaned])).toEqual([
      [],
      [],
      [],
      [],
      [['', { names: new Map([[`Show ${TYPED_PASSWORD}`, 'Show']]), texts: new Map() }]],
    ])
  })

  it('reads one answer for each handed string: a later pair for an index whose first pair is no cut of its string is not read, a pair longer than its string is dropped, and a string with one honest pair keeps it', async () => {
    context = await browser.newContext()
    const tab = await context.newPage()
    const box = { x: 0, y: 0, width: 10, height: 10 }
    const [first, second] = ['made-up-first', 'made-up-second']
    const frame: SnapshotFrame = {
      key: '',
      nodes: [{ key: 'a', role: 'button', box }],
      names: [`Show ${TYPED_PASSWORD}`, `${first} ${second}`, `Hide ${TYPED_PASSWORD}`],
    }
    vi.spyOn(tab, 'evaluate').mockResolvedValue({
      records: [{ tag: 'button', password: false }],
      generation: 7,
      cleaned: {
        names: [
          [0, 'made-up-unrelated'],
          [0, 'Show'],
          [1, `${first} ${second} made-up-third`],
          [2, 'Hide'],
        ],
        texts: [],
      },
    })

    const read = await readFrames(tab, [frame], BOUND)

    expect([...read.cleaned]).toEqual([
      ['', { names: new Map([[`Hide ${TYPED_PASSWORD}`, 'Hide']]), texts: new Map() }],
    ])
  })

  it('keeps each form the search answers with: a cut in the middle with one space left, a cut at either edge, a string cut to nothing, a zero-width space and a soft hyphen removed, and a run of whitespace made one space', async () => {
    context = await browser.newContext()
    const tab = await context.newPage()
    const box = { x: 0, y: 0, width: 10, height: 10 }
    // Each string beside what the page function answers for it while the field holds the password
    // and Playwright joins the field to its neighbours with no space.
    const names: [string, string][] = [
      [`Show ${TYPED_PASSWORD} here`, 'Show here'],
      [`${TYPED_PASSWORD} hidden`, 'hidden'],
      [`Show ${TYPED_PASSWORD}`, 'Show'],
      [`Show \u{200b}${TYPED_PASSWORD}\u{00ad} here`, 'Show here'],
      [`Show\t${TYPED_PASSWORD}  here`, 'Show here'],
    ]
    const texts: [string, string][] = [[TYPED_PASSWORD, '']]
    const frame: SnapshotFrame = {
      key: '',
      nodes: [{ key: 'a', role: 'button', box }],
      names: names.map(([handed]) => handed),
      texts: texts.map(([handed]) => handed),
    }
    vi.spyOn(tab, 'evaluate').mockResolvedValue({
      records: [{ tag: 'button', password: false }],
      generation: 7,
      cleaned: {
        names: names.map(([, answer], i) => [i, answer]),
        texts: texts.map(([, answer], i) => [i, answer]),
      },
    })

    const read = await readFrames(tab, [frame], BOUND)

    expect([...read.cleaned]).toEqual([['', { names: new Map(names), texts: new Map(texts) }]])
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
      generation: expect.any(Number),
    })))
    expect(read.facts.has(keyOf(frames, 'button', 'Item 0'))).toBe(false)
    expect(read.facts.get(keyOf(frames, 'button', 'Item 1'))?.tag).toBe('button')
  })

  it('reads a long closed select and a grid of display:contents rows with exactly one page-level evaluate and no lookup', async () => {
    const options = Array.from({ length: 60 }, (_, i) => `<option>Choice ${String(i)}</option>`)
    const rows = Array.from({ length: 20 }, (_, i) =>
      `<div role="row" style="display:contents" data-testid="row-${String(i)}">`
      + `<div role="gridcell">A${String(i)}</div><div role="gridcell">B${String(i)}</div></div>`)
    const tab = await openHtml(`
      <select aria-label="Long">${options.join('')}</select>
      <div role="grid" aria-label="Orders" style="display:grid;grid-template-columns:100px 100px">
        ${rows.join('')}
      </div>`)
    const frames = await framesOf(tab)
    const evaluate = vi.spyOn(tab, 'evaluate')
    const lookUp = vi.spyOn(tab, '$')
    const lookUpByRef = vi.spyOn(tab, 'getByRef')
    const handle = vi.spyOn(tab, 'evaluateHandle')

    const read = await readFrames(tab, frames, BOUND)

    expect(evaluate).toHaveBeenCalledTimes(1)
    expect(lookUp).not.toHaveBeenCalled()
    expect(lookUpByRef).not.toHaveBeenCalled()
    expect(handle).not.toHaveBeenCalled()
    const rowNodes = frames[0].nodes.filter((node) => node.role === 'row')
    expect(rowNodes.map((node) => read.facts.get(node.key)?.labels?.testId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `row-${String(i)}`),
    )
  })

  it('reads a text-only display:contents control by its own ref, with one page-level evaluate and one lookup', async () => {
    const tab = await openHtml(`
      <button type="button" data-testid="plain">Plain</button>
      <button type="button" style="display:contents" data-testid="contents">Contents</button>`)
    const { snapshot } = await takeSnapshot(tab, { boxes: true })
    const frames = listNamed(snapshot)
    const ref = nativeRefOf(snapshot, 'button', 'Contents')
    const evaluate = vi.spyOn(tab, 'evaluate')
    const lookUp = vi.spyOn(tab, '$')
    const lookUpByRef = vi.spyOn(tab, 'getByRef')
    const handle = vi.spyOn(tab, 'evaluateHandle')

    const read = await readFrames(tab, frames, BOUND)

    expect(evaluate).toHaveBeenCalledTimes(1)
    expect(lookUpByRef.mock.calls.map(([called]) => called)).toEqual([ref])
    expect(lookUp).not.toHaveBeenCalled()
    expect(handle).not.toHaveBeenCalled()
    expect(read.facts.get(keyOf(frames, 'button', 'Contents'))?.labels).toEqual({
      testId: 'contents',
    })
    expect(read.facts.get(keyOf(frames, 'button', 'Plain'))?.labels).toEqual({ testId: 'plain' })
    expect(read.frames[0]).toMatchObject({ lookups: 1 })
  })

  it('leaves a node whose lookup by its own ref throws unread, and every other node as it was', async () => {
    const tab = await openHtml(`
      <button type="button" data-testid="plain">Plain</button>
      <button type="button" style="display:contents" data-testid="first">First</button>
      <button type="button" style="display:contents" data-testid="second">Second</button>`)
    const { snapshot } = await takeSnapshot(tab, { boxes: true })
    const frames = listNamed(snapshot)
    const failing = nativeRefOf(snapshot, 'button', 'First')
    const byRef = tab.getByRef.bind(tab)
    vi.spyOn(tab, 'getByRef').mockImplementation((ref) => {
      const found = byRef(ref)
      if (ref === failing) {
        vi.spyOn(found, 'evaluate').mockRejectedValue(new Error('Element is not attached'))
      }
      return found
    })

    const read = await readFrames(tab, frames, BOUND)

    expect(read.facts.has(keyOf(frames, 'button', 'First'))).toBe(false)
    expect(read.facts.get(keyOf(frames, 'button', 'Second'))?.labels).toEqual({
      testId: 'second',
    })
    expect(read.facts.get(keyOf(frames, 'button', 'Plain'))?.labels).toEqual({ testId: 'plain' })
    expect(read.frames[0]).toMatchObject({ failed: false, lookups: 2 })
  })

  it("leaves a node whose element left the page after the snapshot unread within its own bound, shorter than the caller's, and every other node as it was", async () => {
    const tab = await openHtml(`
      <button type="button" data-testid="plain">Plain</button>
      <input aria-label="Name" value="Ada">
      <a href="#next" data-testid="next">Next</a>
      <button type="button" style="display:contents" data-testid="gone">Gone</button>`)
    const frames = await framesOf(tab)
    const gone = keyOf(frames, 'button', 'Gone')
    const unchanged = await readFrames(tab, frames, BOUND)
    await tab.evaluate("document.querySelector('[data-testid=gone]').remove()")

    const started = Date.now()
    const read = await readFrames(tab, frames, { timeoutMs: 20_000 })
    const took = Date.now() - started

    expect(took).toBeLessThan(10_000)
    expect(unchanged.facts.get(gone)?.labels).toEqual({ testId: 'gone' })
    expect(read.facts.has(gone)).toBe(false)
    expect([...read.facts]).toEqual([...unchanged.facts].filter(([key]) => key !== gone))
    expect(read.frames[0]).toMatchObject({ failed: false, lookups: 1 })
  }, 60_000)
})

type Observed = Awaited<ReturnType<typeof observeTree>>

// The frame key the observation gave the frame that holds this node.
function frameKeyOf(observed: Observed, role: string, name: string): string {
  const at = observed.nodes.findIndex((node) => node.role === role && node.name === name)
  if (at < 0) throw new Error(`no ${role} "${name}" in the observation`)
  return observed.frameKeys[at]
}

// The generation of a frame's document as the frame itself reads it.
async function ownGeneration(frame: Frame | Page): Promise<number | null> {
  return (await frame.evaluate(readFrame, { nodes: [] })).generation
}

function frameAt(tab: Page, pathname: string): Frame {
  const frame = tab.frames().find((candidate) => new URL(candidate.url()).pathname === pathname)
  if (!frame) throw new Error(`no frame at ${pathname}`)
  return frame
}

const shapeOf = ({ nodes }: Observed) => nodes.map(({ role, name }) => ({ role, name }))

describe("each frame's document generation, read where a read already runs", () => {
  it("returns the snapshot with the main frame's generation read before it and the one read after it", async () => {
    const tab = await open('names-and-rows')

    const { snapshot, before, after } = await takeSnapshot(tab, { boxes: true })

    expect(listFrameNodes(snapshot)[0].nodes.length).toBeGreaterThan(0)
    expect(Number.isFinite(before)).toBe(true)
    expect(before).toBe(await ownGeneration(tab))
    expect(after).toBe(before)
  })

  it("holds the main frame's generation under the empty key and each child frame's, from its own page read, under that frame's key", async () => {
    const tab = await open('frames')

    const observed = await observeTree(tab, BOUND)

    const sameOrigin = frameKeyOf(observed, 'button', 'Approve')
    const crossSite = frameKeyOf(observed, 'button', 'Cross 0')
    expect(new Set([sameOrigin, crossSite, ''])).toHaveProperty('size', 3)
    expect(observed.generations).toEqual(new Map([
      ['', await ownGeneration(tab)],
      [sameOrigin, await ownGeneration(frameAt(tab, '/frame'))],
      [crossSite, await ownGeneration(frameAt(tab, '/cross-frame'))],
    ]))
    for (const generation of observed.generations.values()) {
      expect(Number.isFinite(generation)).toBe(true)
    }
  })

  it('makes one page read per frame and the two overlay evaluates, and no call for the generation', async () => {
    const tab = await open('frames')
    const evaluate = vi.spyOn(tab, 'evaluate')
    const lookUp = vi.spyOn(tab, '$')
    const lookUpByRef = vi.spyOn(tab, 'getByRef')
    const handle = vi.spyOn(tab, 'evaluateHandle')

    const observed = await observeTree(tab, BOUND)

    expect(evaluate.mock.calls.map(([fn]) => fn)).toEqual([
      hideAgentQaElements,
      restoreAgentQaElements,
      readFrame,
    ])
    expect(lookUpByRef).toHaveBeenCalledTimes(2)
    expect(lookUp).not.toHaveBeenCalled()
    expect(handle).not.toHaveBeenCalled()
    expect(observed.generations.size).toBe(3)
  })

  it('gives a child frame whose page read fails no generation, keeps its nodes in the tree, and leaves every other frame its own', async () => {
    const tab = await open('frames')
    const crossRef = String(frameHolding(await framesOf(tab), 'button', 'Cross 0').ref)
    const working = await observeTree(tab, BOUND)
    const byRef = tab.getByRef.bind(tab)
    vi.spyOn(tab, 'getByRef').mockImplementation((ref) => {
      const found = byRef(ref)
      if (ref === crossRef) {
        vi.spyOn(found, 'evaluate').mockRejectedValue(new Error('Frame was detached'))
      }
      return found
    })

    const failed = await observeTree(tab, BOUND)

    const crossSite = frameKeyOf(failed, 'button', 'Cross 0')
    expect(shapeOf(failed)).toEqual(shapeOf(working))
    expect(failed.generations.has(crossSite)).toBe(false)
    expect(failed.generations).toEqual(new Map(
      [...working.generations].filter(([key]) => key !== crossSite),
    ))
    expect(failed.generations.size).toBe(2)
  })

  it("gives the main frame no generation when its read after the snapshot differs from the one before, and still returns the tree", async () => {
    const tab = await open('frames')
    const working = await observeTree(tab, BOUND)
    const evaluate = tab.evaluate.bind(tab)
    vi.spyOn(tab, 'evaluate').mockImplementation(async (fn, arg) => {
      const value: unknown = await evaluate(fn, arg)
      return (Object.is(fn, restoreAgentQaElements) ? Number(value) + 1 : value) as never
    })

    const changed = await observeTree(tab, BOUND)

    expect(shapeOf(changed)).toEqual(shapeOf(working))
    expect(changed.generations.has('')).toBe(false)
    expect(changed.generations).toEqual(new Map(
      [...working.generations].filter(([key]) => key !== ''),
    ))
  })

  it("holds a negative number both functions of the overlay pair answer as the main frame's generation, and gives the main frame none for a value that is no finite number, with the same tree", async () => {
    const tab = await open('frames')
    const working = await observeTree(tab, BOUND)
    const evaluate = tab.evaluate.bind(tab)
    let answer: unknown = -42
    vi.spyOn(tab, 'evaluate').mockImplementation(async (fn, arg) => {
      const value: unknown = await evaluate(fn, arg)
      const pair = Object.is(fn, hideAgentQaElements) || Object.is(fn, restoreAgentQaElements)
      return (pair ? answer : value) as never
    })

    const token = await observeTree(tab, BOUND)
    answer = Number.POSITIVE_INFINITY
    const none = await observeTree(tab, BOUND)

    expect(token.generations.get('')).toBe(-42)
    expect(none.generations.has('')).toBe(false)
    expect(shapeOf(token)).toEqual(shapeOf(working))
    expect(shapeOf(none)).toEqual(shapeOf(working))
  })

  it("returns with the re-capture the main frame's generation read after its snapshot", async () => {
    const tab = await open('frames')
    const own = await ownGeneration(tab)
    const evaluate = tab.evaluate.bind(tab)
    vi.spyOn(tab, 'evaluate').mockImplementation(async (fn, arg) => {
      const value: unknown = await evaluate(fn, arg)
      return (Object.is(fn, hideAgentQaElements) ? Number(value) + 1 : value) as never
    })

    const recaptured = await recaptureTree(tab, BOUND)

    expect(Number.isFinite(recaptured.generation)).toBe(true)
    expect(recaptured.generation).toBe(own)
    expect(recaptured.nodes.some((node) => node.name === 'Approve')).toBe(true)
  })
})

async function openHtml(body: string): Promise<Page> {
  context = await browser.newContext({ viewport: { width: 1000, height: 800 } })
  const tab = await context.newPage()
  await tab.setContent(
    `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`,
  )
  return tab
}

// The native ref Playwright's snapshot gives the one node of this role and name.
function nativeRefOf(snapshot: unknown, role: string, name: string): string {
  const found: string[] = []
  const visit = (value: unknown): void => {
    if (typeof value !== 'object' || value === null) return
    const ref: unknown = Reflect.get(value, 'ref')
    if (
      Reflect.get(value, 'role') === role && Reflect.get(value, 'name') === name
      && typeof ref === 'string'
    ) {
      found.push(ref)
    }
    const children: unknown = Reflect.get(value, 'children')
    if (Array.isArray(children)) children.forEach(visit)
  }
  if (Array.isArray(snapshot)) snapshot.forEach(visit)
  else visit(snapshot)
  if (found.length !== 1) throw new Error(`expected one ${role} "${name}" with a native ref`)
  return found[0]
}
