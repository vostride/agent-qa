import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Page } from 'playwright-core'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import type { Action, ScreenState } from '@vostride/agent-qa-schema'
import { asRef } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import type { SessionRefs } from '../session-refs.js'
import {
  letterPage,
  shadowingPage,
  startRefPages,
  type HostPage,
  type ListPage,
  type RefPages,
} from './fixtures/ref-pages.js'

let pages: RefPages
let adapter: WebPlatformAdapter | undefined

beforeAll(async () => {
  pages = await startRefPages()
}, 60_000)

afterAll(async () => {
  await pages.close()
}, 60_000)

afterEach(async () => {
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

function buttonRef(state: ScreenState, name: string): string {
  const ref = state.elements.find(e => e.role === 'button' && e.name === name)?.ref
  if (ref === undefined) throw new Error(`the observation holds no ${name} button with a ref`)
  return ref
}

function nativeRefOf(web: WebPlatformAdapter, ref: string): string {
  const { sessionRefs } = web as unknown as { sessionRefs: SessionRefs }
  const nativeRef = sessionRefs.entryOf(ref)?.nativeRef
  if (nativeRef === undefined) throw new Error(`the session holds no entry for ${ref}`)
  return nativeRef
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
