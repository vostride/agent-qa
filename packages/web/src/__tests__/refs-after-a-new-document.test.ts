import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import type { Action, ScreenState } from '@vostride/agent-qa-schema'
import { asRef } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import { letterPage, startRefPages, type HostPage, type RefPages } from './fixtures/ref-pages.js'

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
