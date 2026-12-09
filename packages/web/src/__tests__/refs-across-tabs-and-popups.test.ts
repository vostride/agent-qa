import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Page } from 'playwright-core'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import type { ScreenState } from '@vostride/agent-qa-schema'
import { asRef } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import type { SessionRefs } from '../session-refs.js'
import { startRefPages, type OpenerPage, type RefPages } from './fixtures/ref-pages.js'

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

function refOf(state: ScreenState, role: string, name: string): string {
  const ref = state.elements.find(e => e.role === role && e.name === name)?.ref
  if (ref === undefined) throw new Error(`the observation holds no ${role} ${name} with a ref`)
  return ref
}

function nativeRefOf(web: WebPlatformAdapter, ref: string): string | undefined {
  const { sessionRefs } = web as unknown as { sessionRefs: SessionRefs }
  return sessionRefs.entryOf(ref)?.nativeRef
}

function click(web: WebPlatformAdapter, ref: string) {
  return web.execute({ type: 'click', ref: asRef(ref) })
}

function tabs(web: WebPlatformAdapter): Page[] {
  return web.getPage()!.context().pages()
}

async function switchTo(web: WebPlatformAdapter, page: Page): Promise<void> {
  const result = await web.execute({ type: 'tab', action: 'switch', index: tabs(web).indexOf(page) })
  expect(result.success).toBe(true)
  expect(web.getPage()).toBe(page)
}

async function openTab(web: WebPlatformAdapter, path: string): Promise<Page> {
  const before = web.getPage()
  const result = await web.execute({ type: 'tab', action: 'new', url: pages.url(path) })
  expect(result.success).toBe(true)
  const opened = web.getPage()!
  expect(opened).not.toBe(before)
  return opened
}

// Clicks the opener's control through its ref and waits, on the context, for the page it opens.
async function openThrough(web: WebPlatformAdapter, ref: string): Promise<Page> {
  const [popup, result] = await Promise.all([
    web.getPage()!.context().waitForEvent('page'),
    click(web, ref),
  ])
  expect(result.success).toBe(true)
  return popup
}

function expectRefused(result: ActionResult, ref: string): void {
  expect(result.success).toBe(false)
  expect(result.error).toMatch(/^stale-observation:/)
  expect(result.metadata?.['binding']).toEqual({ outcome: 'stale-observation', ref, inputSent: false })
}

describe('a held ref and the page it was issued on', () => {
  it('the same button on two tabs of the same page has two different refs', async () => {
    const web = await open('/a')
    const first = refOf(await web.observe(), 'button', 'Pay')

    await openTab(web, '/a')
    const second = refOf(await web.observe(), 'button', 'Pay')

    expect(nativeRefOf(web, second)).toBe(nativeRefOf(web, first))
    expect(second).not.toBe(first)
  }, 60_000)

  it('a ref of the first tab is refused as a new document while another tab is the acting page, nothing is clicked in the first tab, and after a switch back it reaches its element', async () => {
    const web = await open('/a')
    const firstTab = web.getPage()!
    const secondTab = await openTab(web, '/a')
    await switchTo(web, firstTab)
    const pay = refOf(await web.observe(), 'button', 'Pay')

    await switchTo(web, secondTab)
    const refused = await click(web, pay)

    expectRefused(refused, pay)
    expect(await firstTab.title()).toBe('a')
    expect(await secondTab.title()).toBe('a')

    await switchTo(web, firstTab)
    const result = await click(web, pay)

    expect(result.success).toBe(true)
    expect(result.metadata?.['binding']).toBeUndefined()
    await expect.poll(() => firstTab.title()).toBe('a-pay')
    expect(await secondTab.title()).toBe('a')
  }, 60_000)

  it('a ref of the first tab reaches its element after switching back to its tab, though the other tab was observed and clicked through its own ref in between', async () => {
    const web = await open('/a')
    const firstTab = web.getPage()!
    const pay = refOf(await web.observe(), 'button', 'Pay')

    const secondTab = await openTab(web, '/b')
    const otherPay = refOf(await web.observe(), 'button', 'Pay')
    expect((await click(web, otherPay)).success).toBe(true)
    await expect.poll(() => secondTab.title()).toBe('b-pay')

    await switchTo(web, firstTab)
    const result = await click(web, pay)

    expect(result.success).toBe(true)
    expect(result.metadata?.['binding']).toBeUndefined()
    await expect.poll(() => firstTab.title()).toBe('a-pay')
  }, 60_000)

  it('a ref of the first tab is refused after the adapter opened a new tab, which becomes the acting page', async () => {
    const web = await open('/a')
    const firstTab = web.getPage()!
    const pay = refOf(await web.observe(), 'button', 'Pay')

    const secondTab = await openTab(web, '/a')
    const result = await click(web, pay)

    expectRefused(result, pay)
    expect(await firstTab.title()).toBe('a')
    expect(await secondTab.title()).toBe('a')
  }, 60_000)
})

describe("a popup's refs", () => {
  it('a popup opened straight to a URL is observed after a switch to it, and its button is clicked through its own ref', async () => {
    const web = await open('/opener')
    const opener = web.getPage()!
    const state = await web.observe()
    const openerPay = refOf(state, 'button', 'Pay')

    const popup = await openThrough(web, refOf(state, 'button', 'Open b'))
    await popup.waitForURL(pages.url('/b'), { waitUntil: 'load' })
    await switchTo(web, popup)
    const pay = refOf(await web.observe(), 'button', 'Pay')
    expect(pay).not.toBe(openerPay)

    const result = await click(web, pay)

    expect(result.success).toBe(true)
    expect(result.metadata?.['binding']).toBeUndefined()
    await expect.poll(() => popup.title()).toBe('b-pay')
    expect(await opener.title()).toBe('opener')
  }, 60_000)

  it('a popup that opened on about:blank and then loaded a URL refuses a ref held from its first document, and the loaded page\'s button is not clicked', async () => {
    const web = await open('/opener')
    const opener = web.getPage()!
    const popup = await openThrough(web, refOf(await web.observe(), 'button', 'Open blank'))
    await popup.getByRole('button', { name: 'Pay' }).waitFor()
    expect(popup.url()).not.toBe(pages.url('/b'))
    await switchTo(web, popup)
    const pay = refOf(await web.observe(), 'button', 'Pay')

    await Promise.all([
      popup.waitForURL(pages.url('/b'), { waitUntil: 'load' }),
      opener.evaluate(() => { (globalThis as unknown as OpenerPage).sendBlankToB() }),
    ])
    await popup.getByRole('button', { name: 'Pay' }).waitFor()
    const result = await click(web, pay)

    expectRefused(result, pay)
    expect(await popup.title()).toBe('b')
    expect(await opener.title()).toBe('opener')
  }, 60_000)

  it('a link that opens its target in a new tab gives a page that is observed after a switch to it, and its button is clicked through its own ref', async () => {
    const web = await open('/opener')
    const opener = web.getPage()!
    const state = await web.observe()
    const openerPay = refOf(state, 'button', 'Pay')

    const tab = await openThrough(web, refOf(state, 'link', 'New tab'))
    await tab.waitForURL(pages.url('/b'), { waitUntil: 'load' })
    await switchTo(web, tab)
    const pay = refOf(await web.observe(), 'button', 'Pay')
    expect(pay).not.toBe(openerPay)

    const result = await click(web, pay)

    expect(result.success).toBe(true)
    expect(result.metadata?.['binding']).toBeUndefined()
    await expect.poll(() => tab.title()).toBe('b-pay')
    expect(await opener.title()).toBe('opener')
  }, 60_000)
})
