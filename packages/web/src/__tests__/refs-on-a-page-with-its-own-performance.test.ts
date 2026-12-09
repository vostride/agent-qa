import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Page } from 'playwright-core'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import type { ScreenState } from '@vostride/agent-qa-schema'
import { asRef } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import { hideAgentQaElements } from '../page/overlays.js'
import { startRefPages, type HostPage, type RefPages } from './fixtures/ref-pages.js'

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
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function open(path: string): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  await created.getPage()!.goto(pages.url(path), { waitUntil: 'load' })
  return created
}

function elementOf(state: ScreenState, role: string, name: string) {
  const element = state.elements.find(e => e.role === role && e.name === name)
  if (element === undefined) throw new Error(`the observation holds no ${role} ${name}`)
  return element
}

function buttonRef(state: ScreenState, name: string): string {
  const ref = elementOf(state, 'button', name).ref
  if (ref === undefined) throw new Error(`the observation gave button ${name} no ref`)
  return ref
}

function click(web: WebPlatformAdapter, ref: string) {
  return web.execute({ type: 'click', ref: asRef(ref) })
}

function expectRefusedAsNewDocument(result: ActionResult, ref: string): void {
  expect(result.success).toBe(false)
  expect(result.error).toMatch(/^stale-observation:/)
  expect(result.metadata?.['binding']).toEqual({
    outcome: 'stale-observation',
    ref,
    inputSent: false,
  })
}

interface OverlayPage {
  document: {
    getElementById(id: string): {
      style: { display: string }
      hasAttribute(name: string): boolean
    } | null
  }
}

function overlayOf(page: Page) {
  return page.evaluate(() => {
    const overlay = (globalThis as unknown as OverlayPage).document.getElementById('overlay')
    return overlay === null
      ? null
      : { display: overlay.style.display, ariaHidden: overlay.hasAttribute('aria-hidden') }
  })
}

// What the document holds under agent-qa's key, as its own property.
function tokenOf(page: Page) {
  return page.evaluate(() => {
    const held = Object.getOwnPropertyDescriptor(
      (globalThis as unknown as { document: object }).document,
      Symbol.for('agent-qa.document-generation'),
    )
    return held === undefined ? null : { value: held.value as unknown, enumerable: held.enumerable }
  })
}

async function observesAndClicks(path: string, letter: 'a' | 'b'): Promise<void> {
  const web = await open(path)
  const page = web.getPage()!

  const first = await web.observe()

  expect(await overlayOf(page)).toEqual({ display: '', ariaHidden: false })
  const pay = buttonRef(first, 'Pay')
  expect(buttonRef(await web.observe(), 'Pay')).toBe(pay)
  const token = await tokenOf(page)
  expect(token?.enumerable).toBe(false)
  expect(Number.isInteger(token?.value)).toBe(true)
  expect(token?.value).toBeLessThan(0)

  const result = await click(web, pay)

  expect(result.success).toBe(true)
  await expect.poll(() => page.title()).toBe(`${letter}-pay`)
}

async function refusedAfterANewDocument(from: string, to: string): Promise<void> {
  const web = await open(from)
  const page = web.getPage()!
  const pay = buttonRef(await web.observe(), 'Pay')

  await page.goto(pages.url(to), { waitUntil: 'load' })
  const result = await click(web, pay)

  expectRefusedAsNewDocument(result, pay)
  expect(await page.title()).toBe('b')
}

describe('refs on a page whose performance is not the browser\'s', () => {
  it('a page that replaces window.performance is observed with its overlay shown again, keeps its button\'s ref on a second observation, and a click through the held ref lands', async () => {
    await observesAndClicks('/clock-a', 'a')
  }, 60_000)

  it('a ref held on a page that replaces window.performance is refused as a new document after the page loads another such document, and nothing is clicked', async () => {
    await refusedAfterANewDocument('/clock-a', '/clock-b')
  }, 60_000)

  it('a page that declares its own Performance is observed with its overlay shown again, keeps its button\'s ref on a second observation, and a click through the held ref lands', async () => {
    await observesAndClicks('/metrics-a', 'a')
  }, 60_000)

  it('a ref held on a page that declares its own Performance is refused as a new document after the page loads another such document, and nothing is clicked', async () => {
    await refusedAfterANewDocument('/metrics-a', '/metrics-b')
  }, 60_000)

  it('inside an iframe whose document replaces window.performance, the frame keeps its values and state, a held ref clicks, and after the iframe loads another such document the ref is refused with nothing clicked', async () => {
    const web = await open('/clock-host')
    const page = web.getPage()!
    await page.frameLocator('#inner').getByRole('button', { name: 'Pay' }).waitFor()

    const state = await web.observe()

    expect(elementOf(state, 'textbox', 'Note').value).toBe('kept')
    expect(elementOf(state, 'button', 'Archive').state.enabled).toBe(false)
    const pay = buttonRef(state, 'Pay')
    const clicked = await click(web, pay)
    expect(clicked.success).toBe(true)
    await expect.poll(() => page.title()).toBe('a')

    const frame = page.frame({ url: /\/clock-inner-a$/ })!
    await page.evaluate(path => (globalThis as unknown as HostPage).loadInner(path), '/clock-inner-b')
    await frame.waitForURL(/\/clock-inner-b$/)
    await frame.getByRole('button', { name: 'Pay' }).waitFor()
    const result = await click(web, pay)

    expectRefusedAsNewDocument(result, pay)
    expect(await page.title()).not.toBe('b')
  }, 60_000)

  it('an observation whose document is replaced between its hide and its restore, on a page that replaces window.performance, holds no generation for it, and its ref is refused as a new document with nothing clicked', async () => {
    const web = await open('/clock-a')
    const page = web.getPage()!
    const evaluate = page.evaluate.bind(page)
    let replaced = false
    vi.spyOn(page, 'evaluate').mockImplementation(async (fn, arg) => {
      const value: unknown = await evaluate(fn, arg)
      if (!replaced && Object.is(fn, hideAgentQaElements)) {
        replaced = true
        await page.goto(pages.url('/clock-b'), { waitUntil: 'load' })
      }
      return value as never
    })

    const state = await web.observe()
    vi.restoreAllMocks()

    expect(replaced).toBe(true)
    expect(await page.title()).toBe('b')
    const pay = buttonRef(state, 'Pay')
    const result = await click(web, pay)

    expectRefusedAsNewDocument(result, pay)
    expect(await page.title()).toBe('b')
  }, 60_000)

  it('a page that replaces window.performance and runs Object.preventExtensions(document) is observed with its overlay shown again and no token, and a held ref is refused as a new document at every dispatch, the next observation\'s ref too, with nothing clicked', async () => {
    const web = await open('/sealed-clock')
    const page = web.getPage()!

    const first = buttonRef(await web.observe(), 'Pay')

    expect(await overlayOf(page)).toEqual({ display: '', ariaHidden: false })
    expect(await tokenOf(page)).toBeNull()
    const refusedFirst = await click(web, first)
    expectRefusedAsNewDocument(refusedFirst, first)

    const second = buttonRef(await web.observe(), 'Pay')
    const refusedSecond = await click(web, second)

    expect(second).not.toBe(first)
    expectRefusedAsNewDocument(refusedSecond, second)
    expect(await page.title()).toBe('a')
  }, 60_000)

  it('a ref held on a page that starts replacing window.performance after the observation is refused as a new document with nothing clicked, and the next observation\'s ref clicks', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const held = buttonRef(await web.observe(), 'Pay')

    await page.evaluate(() => {
      (globalThis as unknown as { performance: unknown }).performance = { now: () => 0 }
    })
    const refused = await click(web, held)

    expectRefusedAsNewDocument(refused, held)
    expect(await page.title()).toBe('a')
    const fresh = buttonRef(await web.observe(), 'Pay')
    const result = await click(web, fresh)
    expect(result.success).toBe(true)
    await expect.poll(() => page.title()).toBe('a-pay')
  }, 60_000)

  it('a page with the browser\'s own performance has no token on its document after an observation and a click', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const pay = buttonRef(await web.observe(), 'Pay')

    const result = await click(web, pay)

    expect(result.success).toBe(true)
    await expect.poll(() => page.title()).toBe('a-pay')
    expect(await tokenOf(page)).toBeNull()
  }, 60_000)
})
