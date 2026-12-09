import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Page } from 'playwright-core'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import type { Planner, PlannerConfig } from '@vostride/agent-qa-runner'
import type { Action, ScreenState } from '@vostride/agent-qa-schema'
import { asRef, readBindingOutcomeMeta } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import { checkRef } from '../binding.js'
import { hideAgentQaElements } from '../page/overlays.js'
import { readFrame } from '../page/read-frame.js'
import type { SessionRefs } from '../session-refs.js'
import {
  act,
  changingBeforeDispatch,
  giveUp,
  refFor,
  runScriptedStep,
  scriptedPlanner,
  scriptedVerifier,
  type PageChange,
} from './fixtures/scripted-loop.js'
import {
  letterPage,
  shadowingPage,
  startRefPages,
  type HostPage,
  type ListPage,
  type NestedFramePage,
  type RefPages,
} from './fixtures/ref-pages.js'

// While `on`, the reader keys every child frame as it keys a frame behind an iframe node with no
// native ref: local to its snapshot. Chromium listed no such frame in any page tried.
const unnamedFrames = vi.hoisted(() => ({ on: false }))

vi.mock('../tree-reader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tree-reader.js')>()
  const local = (key: string): string => (unnamedFrames.on && key !== '' ? `~${key}` : key)
  return {
    ...actual,
    listFrameNodes: (snapshot: unknown) =>
      actual.listFrameNodes(snapshot).map(frame => ({ ...frame, key: local(frame.key) })),
    readSnapshotTree: (...args: Parameters<typeof actual.readSnapshotTree>) => {
      const read = actual.readSnapshotTree(...args)
      return { ...read, frameKeys: read.frameKeys.map(local) }
    },
  }
})

let pages: RefPages
let adapter: WebPlatformAdapter | undefined

beforeAll(async () => {
  pages = await startRefPages()
}, 60_000)

afterAll(async () => {
  await pages.close()
}, 60_000)

afterEach(async () => {
  vi.restoreAllMocks()
  unnamedFrames.on = false
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function launch(): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  return created
}

async function open(path: string): Promise<WebPlatformAdapter> {
  const created = await launch()
  await created.getPage()!.goto(pages.url(path), { waitUntil: 'load' })
  return created
}

async function openHost(): Promise<WebPlatformAdapter> {
  const web = await open('/host')
  await web.getPage()!.frameLocator('#inner').getByRole('button', { name: 'Pay' }).waitFor()
  return web
}

function refOf(state: ScreenState, role: string, name: string): string {
  const ref = state.elements.find(e => e.role === role && e.name === name)?.ref
  if (ref === undefined) throw new Error(`the observation holds no ${role} ${name} with a ref`)
  return ref
}

function buttonRef(state: ScreenState, name: string): string {
  return refOf(state, 'button', name)
}

function entryOf(web: WebPlatformAdapter, ref: string) {
  const { sessionRefs } = web as unknown as { sessionRefs: SessionRefs }
  const entry = sessionRefs.entryOf(ref)
  if (entry === undefined) throw new Error(`the session holds no entry for ${ref}`)
  return entry
}

function nativeRefOf(web: WebPlatformAdapter, ref: string): string {
  return entryOf(web, ref).nativeRef
}

function click(web: WebPlatformAdapter, ref: string) {
  return web.execute({ type: 'click', ref: asRef(ref) })
}

describe('a ref held across a new document', () => {
  it("is refused after an iframe loads a second document with the same buttons, and nothing in the second document is clicked", async () => {
    const web = await openHost()
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    const frame = page.frame({ url: /\/inner-a$/ })!
    await page.evaluate(path => (globalThis as unknown as HostPage).loadInner(path), '/inner-b')
    await frame.waitForURL(/\/inner-b$/)
    await frame.getByRole('button', { name: 'Pay' }).waitFor()

    const result = await click(web, pay)

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^stale-observation:/)
    expect(result.metadata?.['binding']).toEqual({
      outcome: 'stale-observation',
      ref: pay,
      inputSent: false,
    })
    expect(await page.title()).toBe('host')
  }, 60_000)

  it('a ref the session never issued is refused with a typed block and no input', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const state = await web.observe()
    const never = 'e9999'
    expect(state.elements.map(e => e.ref)).not.toContain(never)

    const result = await click(web, never)

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^ref-unresolved:/)
    expect(result.metadata?.['binding']).toEqual({
      outcome: 'ref-unresolved',
      ref: never,
      inputSent: false,
    })
    expect(await page.title()).toBe('a')
  }, 60_000)

  it('a ref inside an iframe whose document did not change is clicked', async () => {
    const web = await openHost()
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    const result = await click(web, pay)

    expect(result.success).toBe(true)
    await page.waitForFunction(() =>
      (globalThis as unknown as { document: { title: string } }).document.title === 'a')
    expect(await page.title()).toBe('a')
  }, 60_000)

  it('is refused after a page whose first document was about:blank loads a served page with the same button', async () => {
    const web = await launch()
    const page = web.getPage()!
    await page.setContent(letterPage('a'))
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.goto(pages.url('/b'), { waitUntil: 'load' })
    const result = await click(web, pay)

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^stale-observation:/)
    expect(result.metadata?.['binding']).toEqual({
      outcome: 'stale-observation',
      ref: pay,
      inputSent: false,
    })
    expect(await page.title()).toBe('b')
  }, 60_000)

  it('is refused after a main-frame navigation from one served page to another', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.goto(pages.url('/b'), { waitUntil: 'load' })
    const result = await click(web, pay)

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^stale-observation:/)
    expect(result.metadata?.['binding']).toEqual({
      outcome: 'stale-observation',
      ref: pay,
      inputSent: false,
    })
    expect(await page.title()).toBe('b')
  }, 60_000)

  it('a ref inside an iframe hidden with display none, whose frame is alive, is refused as binding-lost', async () => {
    const web = await openHost()
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.locator('#inner').evaluate((iframe) => {
      (iframe as unknown as { style: { display: string } }).style.display = 'none'
    })
    const result = await click(web, pay)

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^binding-lost:/)
    expect(result.metadata?.['binding']).toEqual({
      outcome: 'binding-lost',
      ref: pay,
      inputSent: false,
    })
    expect(page.frame({ url: /\/inner-a$/ })?.isDetached()).toBe(false)
    expect(await page.title()).toBe('host')
  }, 60_000)

  it("through the session, the refusal reads stale-ref with its cause, a fresh observation and the new page's button as the proposal", async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const session = createCtrlSession(web)
    const first = await session.observe()
    const pay = buttonRef(first.state, 'Pay')

    await page.goto(pages.url('/b'), { waitUntil: 'load' })
    const result = await session.dispatch({ type: 'click', ref: pay } as Action, {
      decidedBy: 'caller',
      screen: first.state,
    })

    expect(result.status).toBe('refused')
    if (!('staleBinding' in result)) throw new Error('the result carries no stale binding')
    expect(result.reason).toBe('stale-ref')
    expect('cause' in result ? result.cause : undefined).toBe('stale-observation')
    const fresh = result.staleBinding.observation
    const freshPay = buttonRef(fresh.state, 'Pay')
    expect(freshPay).not.toBe(pay)
    expect(result.staleBinding.proposal).toMatchObject({ kind: 'proposed', refs: { ref: freshPay } })
    expect(fresh.id).toBe(`o${String(Number(first.id.slice(1)) + 1)}`)
    expect(await page.title()).toBe('b')
  }, 60_000)
})

type WebAction = Parameters<WebPlatformAdapter['execute']>[0]

function scrollDown(ref: string): WebAction {
  return {
    type: 'scroll',
    mode: 'direction',
    direction: 'down',
    amount: 'page',
    retryOpposite: false,
    ref: asRef(ref),
  }
}

function resultsRef(state: ScreenState): string {
  const ref = state.elements.find(e => e.role === 'region' && e.name === 'Results')?.ref
  if (ref === undefined) throw new Error('the observation holds no Results container with a ref')
  return ref
}

function listOffset(page: Page): Promise<number> {
  return page.evaluate(() => (globalThis as unknown as ListPage).listOffset())
}

function pageOffset(page: Page): Promise<number> {
  return page.evaluate(() => (globalThis as unknown as ListPage).pageOffset())
}

function expectRefused(result: ActionResult, outcome: string, ref: string): void {
  expect(result.success).toBe(false)
  expect(result.error).toMatch(new RegExp(`^${outcome}:`))
  expect(result.metadata?.['binding']).toEqual({ outcome, ref, inputSent: false })
}

describe("a scroll through a container's ref", () => {
  it('scrolls the container', async () => {
    const web = await open('/list')
    const page = web.getPage()!
    const results = resultsRef(await web.observe())

    const result = await web.execute(scrollDown(results))

    expect(result.success).toBe(true)
    expect(result.metadata?.['binding']).toBeUndefined()
    expect(await listOffset(page)).toBeGreaterThan(0)
  }, 60_000)

  it('held from an earlier document is refused as a new document, and nothing scrolls', async () => {
    const web = await open('/list')
    const page = web.getPage()!
    const results = resultsRef(await web.observe())

    await page.goto(pages.url('/list'), { waitUntil: 'load' })
    const result = await web.execute(scrollDown(results))

    expectRefused(result, 'stale-observation', results)
    expect(await listOffset(page)).toBe(0)
    expect(await pageOffset(page)).toBe(0)
  }, 60_000)

  it('is not refused when only its rows changed, and scrolls', async () => {
    const web = await open('/list')
    const page = web.getPage()!
    const results = resultsRef(await web.observe())

    await page.evaluate(() => { (globalThis as unknown as ListPage).renameRows() })
    const result = await web.execute(scrollDown(results))

    expect(result.success).toBe(true)
    expect(result.metadata?.['binding']).toBeUndefined()
    expect(await listOffset(page)).toBeGreaterThan(0)
  }, 60_000)

  it('the session never issued is refused with the typed ref-unresolved block', async () => {
    const web = await open('/list')
    const page = web.getPage()!
    const state = await web.observe()
    const never = 'e9999'
    expect(state.elements.map(e => e.ref)).not.toContain(never)

    const result = await web.execute(scrollDown(never))

    expectRefused(result, 'ref-unresolved', never)
    expect(await listOffset(page)).toBe(0)
    expect(await pageOffset(page)).toBe(0)
  }, 60_000)

  it('whose container left the page is refused as an element that is gone', async () => {
    const web = await open('/list')
    const page = web.getPage()!
    const results = resultsRef(await web.observe())

    await page.evaluate(() => { (globalThis as unknown as ListPage).removeList() })
    const result = await web.execute(scrollDown(results))

    expectRefused(result, 'binding-lost', results)
    expect(await pageOffset(page)).toBe(0)
  }, 60_000)
})

interface WritableDocument {
  document: { open(): void; write(markup: string): void; close(): void }
}

// From the call on, the page's evaluate rejects the hide function of the overlay pair, which the
// check's re-capture runs first.
function failRecapture(page: Page): void {
  const evaluate = page.evaluate.bind(page)
  vi.spyOn(page, 'evaluate').mockImplementation((fn, arg) => {
    if (Object.is(fn, hideAgentQaElements)) {
      return Promise.reject(new Error('Execution context was destroyed'))
    }
    return evaluate(fn as never, arg)
  })
}

function sessionRefsOf(web: WebPlatformAdapter): SessionRefs {
  return (web as unknown as { sessionRefs: SessionRefs }).sessionRefs
}

describe('a held ref whose page cannot be re-captured at the check', () => {
  it('is refused as a new document on an open page, and nothing is clicked', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    failRecapture(page)
    const result = await click(web, pay)
    vi.restoreAllMocks()

    expectRefused(result, 'stale-observation', pay)
    expect(await page.title()).toBe('a')
  }, 60_000)

  it("through a scroll's container is refused as a new document on an open page, and nothing scrolls", async () => {
    const web = await open('/list')
    const page = web.getPage()!
    const results = resultsRef(await web.observe())

    failRecapture(page)
    const result = await web.execute(scrollDown(results))
    vi.restoreAllMocks()

    expectRefused(result, 'stale-observation', results)
    expect(await listOffset(page)).toBe(0)
    expect(await pageOffset(page)).toBe(0)
  }, 60_000)

  it('rejects on a page that was closed, and answers no outcome', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.close()

    await expect(checkRef(page, sessionRefsOf(web), pay, { compare: true })).rejects.toThrow()
  }, 60_000)
})

describe('a held ref after the page changes its URL or its document', () => {
  it('still acts after pushState, which keeps the document', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.evaluate("history.pushState({}, '', '/a/moved')")
    expect(page.url()).toBe(pages.url('/a/moved'))
    const result = await click(web, pay)

    expect(result.success).toBe(true)
    expect(result.metadata?.['binding']).toBeUndefined()
    await expect.poll(() => page.title()).toBe('a-pay')
  }, 60_000)

  it('still acts after a hash change, which keeps the document', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.evaluate("location.hash = 'moved'")
    expect(page.url()).toBe(pages.url('/a#moved'))
    const result = await click(web, pay)

    expect(result.success).toBe(true)
    expect(result.metadata?.['binding']).toBeUndefined()
    await expect.poll(() => page.title()).toBe('a-pay')
  }, 60_000)

  it('is refused as an element that is gone after document.open rewrote the page with the same buttons', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.evaluate((markup) => {
      const { document } = globalThis as unknown as WritableDocument
      document.open()
      document.write(markup)
      document.close()
    }, letterPage('a'))
    await page.getByRole('button', { name: 'Pay' }).waitFor()
    const result = await click(web, pay)

    expectRefused(result, 'binding-lost', pay)
    expect(await page.title()).toBe('a')
  }, 60_000)

  it('is refused as a new document after a reload', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.reload({ waitUntil: 'load' })
    const result = await click(web, pay)

    expectRefused(result, 'stale-observation', pay)
    expect(await page.title()).toBe('a')
  }, 60_000)

  it('is refused as a new document after going to another page and back', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.goto(pages.url('/b'), { waitUntil: 'load' })
    await page.goBack({ waitUntil: 'load' })
    expect(page.url()).toBe(pages.url('/a'))
    const result = await click(web, pay)

    expectRefused(result, 'stale-observation', pay)
    expect(await page.title()).toBe('a')
  }, 60_000)

  it('is refused as a new document after the page replaced its location', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    await Promise.all([
      page.waitForURL(pages.url('/b'), { waitUntil: 'load' }),
      page.evaluate((url) => {
        (globalThis as unknown as { location: { replace(url: string): void } }).location.replace(url)
      }, pages.url('/b')),
    ])
    const result = await click(web, pay)

    expectRefused(result, 'stale-observation', pay)
    expect(await page.title()).toBe('b')
  }, 60_000)

  it('is refused as a new document on a page that shadows performance.timeOrigin, though its native refs repeat', async () => {
    const web = await launch()
    const page = web.getPage()!
    await page.setContent(shadowingPage('a'))
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(1000)
    const pay = buttonRef(await web.observe(), 'Pay')
    const held = nativeRefOf(web, pay)

    await page.goto(pages.url('/shadow-b'), { waitUntil: 'load' })
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(1000)
    const fresh = buttonRef(await web.observe(), 'Pay')
    expect(nativeRefOf(web, fresh)).toBe(held)
    expect(fresh).not.toBe(pay)
    const result = await click(web, pay)

    expectRefused(result, 'stale-observation', pay)
    expect(await page.title()).toBe('shadow-b')
  }, 60_000)

  it('is refused after an iframe served from another origin loads its second document', async () => {
    const web = await open('/host-cross-origin')
    const page = web.getPage()!
    await page.frameLocator('#inner').getByRole('button', { name: 'Pay' }).waitFor()
    const frame = page.frame({ url: pages.otherOrigin('/inner-a') })!
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.evaluate(
      url => (globalThis as unknown as HostPage).loadInner(url),
      pages.otherOrigin('/inner-b'),
    )
    await frame.waitForURL(pages.otherOrigin('/inner-b'))
    await frame.getByRole('button', { name: 'Pay' }).waitFor()
    const result = await click(web, pay)

    expectRefused(result, 'stale-observation', pay)
    expect(await page.title()).toBe('host')
  }, 60_000)
})

function fill(web: WebPlatformAdapter, ref: string, text: string) {
  return web.execute({ type: 'fill', ref: asRef(ref), text, clearMode: 'replace', submit: false })
}

async function openNested(): Promise<WebPlatformAdapter> {
  const web = await open('/nest')
  await web.getPage()!
    .frameLocator('iframe').frameLocator('iframe').frameLocator('iframe')
    .getByRole('button', { name: 'Level 3' })
    .waitFor()
  return web
}

async function openNoteHost(): Promise<WebPlatformAdapter> {
  const web = await open('/note-host')
  await web.getPage()!.frameLocator('#note-frame').getByRole('textbox', { name: 'Note' }).waitFor()
  return web
}

function noteValue(page: Page): Promise<string> {
  return page.frame({ url: /\/note$/ })!.getByRole('textbox', { name: 'Note' }).inputValue()
}

describe('a held ref inside a frame', () => {
  it('is refused as a detached frame after its iframe was removed', async () => {
    const web = await openHost()
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.evaluate(() => { (globalThis as unknown as HostPage).removeInner() })
    const result = await click(web, pay)

    expectRefused(result, 'frame-detached', pay)
    expect(await page.title()).toBe('host')
  }, 60_000)

  it("is refused as a detached frame after its iframe was replaced by a new iframe element, and the new iframe's button acts through its own ref", async () => {
    const web = await openHost()
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    await page.evaluate(() => { (globalThis as unknown as HostPage).replaceInner() })
    await page.frameLocator('#inner').getByRole('button', { name: 'Pay' }).waitFor()
    const result = await click(web, pay)

    expectRefused(result, 'frame-detached', pay)
    expect(await page.title()).toBe('host')

    const fresh = buttonRef(await web.observe(), 'Pay')
    const again = await click(web, fresh)

    expect(again.success).toBe(true)
    await expect.poll(() => page.title()).toBe('a')
  }, 60_000)

  it('is refused as a new document after its iframe reloaded itself', async () => {
    const web = await openHost()
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    const frame = page.frame({ url: /\/inner-a$/ })!
    await Promise.all([
      page.waitForEvent('framenavigated', { predicate: navigated => navigated === frame }),
      frame.evaluate(() => {
        (globalThis as unknown as { location: { reload(): void } }).location.reload()
      }),
    ])
    await frame.getByRole('button', { name: 'Pay' }).waitFor()
    const result = await click(web, pay)

    expectRefused(result, 'stale-observation', pay)
    expect(await page.title()).toBe('host')
  }, 60_000)

  it("in three nested frames, is refused after the innermost loaded a new document, while the middle frame's ref still acts", async () => {
    const web = await openNested()
    const page = web.getPage()!
    const state = await web.observe()
    const middle = buttonRef(state, 'Level 2')
    const innermost = buttonRef(state, 'Level 3')

    const middleFrame = page.frame({ url: /\/nest-2$/ })!
    const innermostFrame = page.frame({ url: /\/nest-3$/ })!
    await middleFrame.evaluate(
      path => (globalThis as unknown as NestedFramePage).loadChild(path),
      '/nest-3?second',
    )
    await innermostFrame.waitForURL(/\/nest-3\?second$/)
    await innermostFrame.getByRole('button', { name: 'Level 3' }).waitFor()
    const refused = await click(web, innermost)

    expectRefused(refused, 'stale-observation', innermost)
    expect(await page.title()).toBe('nest')

    const result = await click(web, middle)

    expect(result.success).toBe(true)
    expect(result.metadata?.['binding']).toBeUndefined()
    await expect.poll(() => page.title()).toBe('level-2')
  }, 60_000)

  it('in a frame keyed as one whose iframe node has no native ref, takes a fill right after its observation', async () => {
    const web = await openNoteHost()
    const page = web.getPage()!
    unnamedFrames.on = true
    const note = refOf(await web.observe(), 'textbox', 'Note')
    expect(entryOf(web, note).frame.startsWith('~')).toBe(true)

    const result = await fill(web, note, 'first')

    expect(result.success).toBe(true)
    expect(result.metadata?.['binding']).toBeUndefined()
    expect(await noteValue(page)).toBe('first')
  }, 60_000)

  it("in a frame keyed as one whose iframe node has no native ref, is refused as a new document once the page was observed again, and the later observation's ref takes the fill", async () => {
    const web = await openNoteHost()
    const page = web.getPage()!
    unnamedFrames.on = true
    const note = refOf(await web.observe(), 'textbox', 'Note')
    const later = refOf(await web.observe(), 'textbox', 'Note')
    expect(later).not.toBe(note)

    const refused = await fill(web, note, 'first')

    expectRefused(refused, 'stale-observation', note)
    expect(await noteValue(page)).toBe('')

    const result = await fill(web, later, 'second')

    expect(result.success).toBe(true)
    expect(await noteValue(page)).toBe('second')
  }, 60_000)

  it("whose frame's page read failed at observe is refused once as a new document, and after another observation the frame's button acts through its new ref", async () => {
    const web = await openHost()
    const page = web.getPage()!
    let readsRefused = 0
    const byRef = page.getByRef.bind(page)
    // The host has one child frame, and its page read is the one call through a ref that runs
    // `readFrame` on a payload not handed to a single node.
    vi.spyOn(page, 'getByRef').mockImplementation((ref) => {
      const found = byRef(ref)
      const evaluate = found.evaluate.bind(found)
      vi.spyOn(found, 'evaluate').mockImplementation((fn, arg, options) => {
        if (fn === readFrame && !Reflect.get(Object(arg), 'handed')) {
          readsRefused++
          return Promise.reject(new Error('Frame was detached'))
        }
        return evaluate(fn as never, arg, options)
      })
      return found
    })

    const unread = await web.observe()
    vi.restoreAllMocks()
    expect(readsRefused).toBe(1)
    const pay = buttonRef(unread, 'Pay')
    const result = await click(web, pay)

    expectRefused(result, 'stale-observation', pay)
    expect(await page.title()).toBe('host')

    const fresh = buttonRef(await web.observe(), 'Pay')
    const again = await click(web, fresh)

    expect(again.success).toBe(true)
    await expect.poll(() => page.title()).toBe('a')
  }, 60_000)
})

const LOOP_LIMITS: PlannerConfig = { maxActions: 30, maxPlanningTurns: 30, previousStepCount: 0 }

const passes = scriptedVerifier(() => ({ pass: true, reason: 'the click landed' }))

interface Replan {
  screen: ScreenState
  staleBinding: string | undefined
  failureContext: string | undefined
}

function hostTitle(web: WebPlatformAdapter): Promise<string> {
  return web.getPage()!.title()
}

const loadSecondInner: PageChange = async (page) => {
  const frame = page.frame({ url: /\/inner-a$/ })!
  await page.evaluate(path => (globalThis as unknown as HostPage).loadInner(path), '/inner-b')
  await frame.waitForURL(/\/inner-b$/)
  await frame.getByRole('button', { name: 'Pay' }).waitFor()
}

const removeInner: PageChange = (page) =>
  page.evaluate(() => { (globalThis as unknown as HostPage).removeInner() })

function payOn(screen: ScreenState) {
  return act({ type: 'click', ref: refFor(screen, 'button', 'Pay') }, true, 'Pay in the inner frame')
}

// The host page is changed right before the first click reaches the adapter. Each turn takes its
// ref from the screen it is handed, and the second gives up when that screen holds no "Pay".
async function payThroughTheLoop(change: PageChange) {
  const web = await openHost()
  const changing = changingBeforeDispatch(web, change, hostTitle)
  const replans: Replan[] = []
  const planner = scriptedPlanner([
    payOn,
    (screen) => screen.elements.some(e => e.role === 'button' && e.name === 'Pay')
      ? payOn(screen)
      : giveUp('the inner frame holds no Pay button'),
  ])
  const reading: Planner = {
    async plan(step, screen, context) {
      if (planner.calls > 0) {
        replans.push({
          screen,
          staleBinding: context.staleBinding,
          failureContext: context.failureContext,
        })
      }
      return planner.plan(step, screen, context)
    },
  }
  const run = await runScriptedStep({
    adapter: changing.adapter,
    instruction: 'Click Pay in the inner frame',
    planner: reading,
    verifier: passes,
    plannerConfig: LOOP_LIMITS,
  })
  const [refused] = run.result.evidence!.subActions
  const planned = (refused.plannedAction as { ref?: string }).ref
  return { web, run, planner, replans, changing, planned }
}

describe('a held ref refused through the loop', () => {
  it("after an iframe loads its second document right before the click is sent, nothing is clicked through the old ref, and one planning turn on the fresh observation sends the same click on the proposed ref, which lands in the second document", async () => {
    const { web, run, planner, replans, changing, planned } = await payThroughTheLoop(loadSecondInner)

    expect(changing.firstResult()?.metadata?.['binding']).toEqual({
      outcome: 'stale-observation',
      ref: planned,
      inputSent: false,
    })
    expect(changing.logAfterFirst()).toBe('host')

    expect(replans).toHaveLength(1)
    const [turn] = replans
    const proposed = refFor(turn.screen, 'button', 'Pay')
    expect(proposed).not.toBe(planned)
    expect(turn.staleBinding).toContain(
      'The page loaded a new document after the screen was observed.',
    )
    expect(turn.staleBinding).toContain(`- send the same action on ref ${proposed},`)
    expect(turn.failureContext).toBeUndefined()

    await expect.poll(() => web.getPage()!.title()).toBe('b')
    expect(planner.calls).toBe(2)
    expect(run.executed).toHaveLength(2)
    expect((run.executed[1] as { ref?: string }).ref).toBe(proposed)
    expect(run.result.status).toBe('passed')
  }, 90_000)

  it("stores the refused sub-action's block with its outcome, the old ref, no input sent and the proposed ref", async () => {
    const { run, replans, planned } = await payThroughTheLoop(loadSecondInner)

    const [refused, reissued] = run.result.evidence!.subActions
    expect(refused.result.success).toBe(false)
    expect(readBindingOutcomeMeta(refused.result)).toEqual({
      outcome: 'stale-observation',
      ref: planned,
      inputSent: false,
      proposal: { ref: refFor(replans[0]!.screen, 'button', 'Pay') },
    })
    expect(reissued.result.success).toBe(true)
  }, 90_000)

  it('after the iframe is removed right before the click is sent, the turn says the frame is gone, nothing is proposed, and the step ends with no click in any frame', async () => {
    const { web, run, planner, replans, changing, planned } = await payThroughTheLoop(removeInner)

    expect(changing.firstResult()?.metadata?.['binding']).toEqual({
      outcome: 'frame-detached',
      ref: planned,
      inputSent: false,
    })
    expect(replans).toHaveLength(1)
    expect(replans[0]!.staleBinding).toContain('The frame that held that element is gone.')
    expect(replans[0]!.staleBinding).toContain(
      'On the current screen no element has the same role, exact name and row.',
    )
    expect(replans[0]!.failureContext).toBeUndefined()

    const [refused] = run.result.evidence!.subActions
    expect(readBindingOutcomeMeta(refused.result)).toEqual({
      outcome: 'frame-detached',
      ref: planned,
      inputSent: false,
      heal: 'absent',
    })
    expect(planner.calls).toBe(2)
    expect(planner.planned[1]!.stepFailed).toBe(true)
    expect(run.executed).toHaveLength(1)
    expect(await web.getPage()!.title()).toBe('host')
    expect(run.result.status).toBe('failed')
  }, 90_000)
})
