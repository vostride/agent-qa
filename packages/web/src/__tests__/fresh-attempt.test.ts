import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ActionsFor, PlatformConfig } from '@vostride/agent-qa-ctrl/adapter'
import { InfrastructureOutcomeSchema, readBindingOutcomeMeta } from '@vostride/agent-qa-schema'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { Browser, Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { WebPlatformAdapter } from '../adapter.js'
import {
  askForName,
  readDraft,
  readGreeting,
  SITE_GREETING,
  startLeakPages,
} from './fixtures/outcome-pages.js'
import type { LeakPages } from './fixtures/outcome-pages.js'
import { refuseWithoutChromium } from './fixtures/remote-browsers.js'

const CELL_TIMEOUT_MS = 60_000
const MOCKED_GREETING = '{"from":"mock"}'
const NO_BROWSER = 'No browser could be started for this attempt'
const ADDRESS = /127\.0\.0\.1|localhost|:\/\//

// What a page script reads; the package's tsconfig has no DOM lib.
interface PageGlobals {
  localStorage: { setItem(name: string, value: string): void }
  console: { log(text: string): void }
  navigator: object
  document: { addEventListener(type: string, listener: () => void, capture: boolean): void }
  __clicks: string[]
}

function refsOf(state: ScreenState): string[] {
  return state.elements.flatMap((element) => (element.ref === undefined ? [] : [element.ref]))
}

function numberOf(ref: string): number {
  return Number(ref.slice(1))
}

describe('a fresh attempt on a browser launched here', () => {
  let pages: LeakPages
  let folder = ''
  const opened: Array<() => Promise<void>> = []

  beforeAll(async () => {
    refuseWithoutChromium()
    pages = await startLeakPages()
    folder = await mkdtemp(join(tmpdir(), 'agent-qa-fresh-attempt-'))
  })

  afterEach(async () => {
    for (const close of opened.splice(0).reverse()) await close()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    await pages.close()
    await rm(folder, { recursive: true, force: true })
  })

  async function started(config: Partial<PlatformConfig> = {}): Promise<WebPlatformAdapter> {
    const adapter = new WebPlatformAdapter()
    opened.push(() => adapter.cleanup())
    await adapter.setup({ platform: 'web', browser: { name: 'chromium' }, ...config })
    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
    return adapter
  }

  async function act(adapter: WebPlatformAdapter, action: ActionsFor<'web'>): Promise<void> {
    const result = await adapter.execute(action)
    expect(result.error).toBeUndefined()
    expect(result.success).toBe(true)
  }

  function pageOf(adapter: WebPlatformAdapter): Page {
    const page = adapter.getPage()
    if (page === null) throw new Error('the adapter has no page')
    return page
  }

  function browserOf(adapter: WebPlatformAdapter): Browser {
    const browser = pageOf(adapter).context().browser()
    if (browser === null) throw new Error('the page has no browser')
    return browser
  }

  // The adapter's listener was attached first, so it has the line once the test's own fires.
  async function logs(page: Page, text: string): Promise<void> {
    const logged = page.waitForEvent('console')
    await page.evaluate((line) => (globalThis as unknown as PageGlobals).console.log(line), text)
    await logged
  }

  // Every browser launched from here on, and when the first launch began; the cell's end closes
  // any still running.
  async function watchLaunches(prepare?: (browser: Browser) => void): Promise<{
    began: Promise<void>
    browsers(): Promise<Browser[]>
  }> {
    const { chromium } = await import('playwright-core')
    const realLaunch = chromium.launch.bind(chromium)
    let begin!: () => void
    const began = new Promise<void>((resolve) => { begin = resolve })
    const launch = vi.spyOn(chromium, 'launch').mockImplementation(async (options) => {
      begin()
      const browser = await realLaunch(options)
      prepare?.(browser)
      return browser
    })
    const browsers = async (): Promise<Browser[]> => {
      const settled = await Promise.allSettled(
        launch.mock.results.map((result) => result.value as Promise<Browser>),
      )
      return settled.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []))
    }
    opened.push(async () => {
      for (const browser of await browsers()) await browser.close()
    })
    return { began, browsers }
  }

  // Records every click the page receives from here on.
  async function recordClicks(page: Page): Promise<void> {
    await page.evaluate(() => {
      const globals = globalThis as unknown as PageGlobals
      globals.__clicks = []
      globals.document.addEventListener('click', () => globals.__clicks.push('click'), true)
    })
  }

  function clicksOn(page: Page): Promise<string[]> {
    return page.evaluate(() => (globalThis as unknown as PageGlobals).__clicks)
  }

  function askRef(state: ScreenState): string {
    const ask = state.elements.find((element) => element.name === 'Ask a name')
    if (ask?.ref === undefined) throw new Error('the observation holds no Ask a name button')
    return ask.ref
  }

  async function observesAndActs(adapter: WebPlatformAdapter): Promise<void> {
    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/other') })
    const screen = await adapter.observe()
    expect(JSON.stringify(screen)).toContain('Ask a name')
    expect(pageOf(adapter).url()).toBe(pages.url('/other'))
  }

  it('starts on a new context of the same browser with nothing the failed attempt left', async () => {
    const adapter = await started()
    const page = pageOf(adapter)
    const context = page.context()
    const browser = browserOf(adapter)
    await page.evaluate(() => {
      ;(globalThis as unknown as PageGlobals).localStorage.setItem('draft', 'left by attempt 1')
    })
    expect(await readDraft(page)).toBe('left by attempt 1')
    await act(adapter, {
      type: 'route',
      urlPattern: '**/api/greeting*',
      contentType: 'application/json',
      body: MOCKED_GREETING,
    })
    await act(adapter, { type: 'networkState', mode: 'offline' })
    await act(adapter, { type: 'handleDialog', accept: true, promptText: 'Ada' })

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    const fresh = pageOf(adapter)
    expect(fresh).not.toBe(page)
    expect(fresh.context()).not.toBe(context)
    expect(browserOf(adapter)).toBe(browser)
    expect(browser.isConnected()).toBe(true)
    expect(page.isClosed()).toBe(true)
    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
    expect(await readDraft(fresh)).toBeNull()
    expect(await readGreeting(fresh)).toBe(SITE_GREETING)
    expect(await askForName(fresh)).toBe('No answer')
  }, CELL_TIMEOUT_MS)

  it('refuses a ref from before the attempt as a new document, and the new page receives no click', async () => {
    const adapter = await started()
    const held = askRef(await adapter.observe())

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })
    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
    const fresh = pageOf(adapter)
    await recordClicks(fresh)
    const result = await adapter.execute({ type: 'click', ref: held } as never)

    expect(result.success).toBe(false)
    expect(readBindingOutcomeMeta(result)).toEqual({
      outcome: 'stale-observation',
      ref: held,
      inputSent: false,
    })
    expect(await clicksOn(fresh)).toEqual([])
  }, CELL_TIMEOUT_MS)

  it('numbers every element of the first observation after the attempt above every ref issued before it', async () => {
    const adapter = await started()
    const before = refsOf(await adapter.observe())

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })
    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
    const after = refsOf(await adapter.observe())

    expect(before.length).toBeGreaterThan(0)
    expect(after).toHaveLength(before.length)
    expect(Math.min(...after.map(numberOf))).toBeGreaterThan(Math.max(...before.map(numberOf)))
  }, CELL_TIMEOUT_MS)

  it('applies the saved login again and drops a cookie the failed attempt added', async () => {
    const origin = new URL(pages.url('/')).origin
    const storageStatePath = join(folder, 'saved-login.json')
    await writeFile(storageStatePath, JSON.stringify({
      cookies: [{
        name: 'saved-session',
        value: 'made-up-saved-value',
        domain: 'localhost',
        path: '/',
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: 'Lax',
      }],
      origins: [],
    }))
    const adapter = await started({
      authState: {
        version: 2,
        kind: 'web',
        targetName: 'made-up-target',
        stateName: 'made-up-state',
        capturedAt: '2026-01-01T00:00:00.000Z',
        storageStatePath,
      },
    })
    const browser = browserOf(adapter)
    const context = pageOf(adapter).context()
    expect((await context.cookies(origin)).map((cookie) => cookie.name)).toEqual(['saved-session'])
    await context.clearCookies({ name: 'saved-session' })
    await context.addCookies([{ name: 'cart', value: 'made-up-cart-value', url: origin }])

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    const fresh = pageOf(adapter).context()
    expect(fresh).not.toBe(context)
    expect(browserOf(adapter)).toBe(browser)
    expect((await fresh.cookies(origin)).map((cookie) => cookie.name)).toEqual(['saved-session'])
  }, CELL_TIMEOUT_MS)

  it("does not hand the failed attempt's console lines to the next one", async () => {
    const adapter = await started()
    const browser = browserOf(adapter)
    await logs(pageOf(adapter), 'written by attempt 1')

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    expect(browserOf(adapter)).toBe(browser)
    await logs(pageOf(adapter), 'written by attempt 2')
    expect(adapter.drainConsoleLogs().map((entry) => entry.text)).toEqual(['written by attempt 2'])
  }, CELL_TIMEOUT_MS)

  it('still offers a recording, and one started then records the new page', async () => {
    const videoDir = await mkdtemp(join(folder, 'video-'))
    const adapter = await started({ recording: { enabled: true, videoDir } })
    const browser = browserOf(adapter)
    const first = adapter.recording
    expect(first).toBeDefined()
    await first!.start()

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    expect(browserOf(adapter)).toBe(browser)
    const recording = adapter.recording
    expect(recording).toBeDefined()
    expect(recording).not.toBe(first)
    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
    await recording!.start()
    await pageOf(adapter).waitForTimeout(350)
    const stopped = await recording!.stop()
    expect(stopped?.contentType).toBe('video/webm')
    const bytes = await readFile(stopped!.stagingPath)
    expect([...bytes.subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3])
  }, CELL_TIMEOUT_MS)

  it('hides navigator.webdriver on the new page through the init script', async () => {
    const adapter = await started()
    const browser = browserOf(adapter)

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    expect(browserOf(adapter)).toBe(browser)
    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
    const webdriver = await pageOf(adapter).evaluate(() => {
      const navigator = (globalThis as unknown as PageGlobals).navigator
      return {
        own: Object.getOwnPropertyDescriptor(navigator, 'webdriver') !== undefined,
        value: (navigator as { webdriver?: boolean }).webdriver,
      }
    })
    expect(webdriver).toEqual({ own: true, value: false })
  }, CELL_TIMEOUT_MS)

  it('starts on a new context of the same browser after the page crashed', async () => {
    const adapter = await started()
    const page = pageOf(adapter)
    const context = page.context()
    const browser = browserOf(adapter)
    const crashed = new Promise<void>((resolve) => { page.once('crash', () => resolve()) })
    await page.goto('chrome://crash').catch(() => undefined)
    await crashed

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    expect(pageOf(adapter)).not.toBe(page)
    expect(pageOf(adapter).context()).not.toBe(context)
    expect(browserOf(adapter)).toBe(browser)
    expect(adapter.isBrowserDisconnected).toBe(false)
    await observesAndActs(adapter)
  }, CELL_TIMEOUT_MS)

  it('launches the browser again after it was closed from outside', async () => {
    const adapter = await started()
    const browser = browserOf(adapter)
    await browser.close()
    expect(adapter.isBrowserDisconnected).toBe(true)

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    expect(adapter.isBrowserDisconnected).toBe(false)
    const relaunched = browserOf(adapter)
    expect(relaunched).not.toBe(browser)
    expect(relaunched.isConnected()).toBe(true)
    await observesAndActs(adapter)
  }, CELL_TIMEOUT_MS)

  it('closes a live browser whose context will not open and launches one again, once', async () => {
    const adapter = await started()
    const browser = browserOf(adapter)
    vi.spyOn(browser, 'newContext').mockRejectedValueOnce(new Error('made-up context refusal'))
    const { chromium } = await import('playwright-core')
    const launch = vi.spyOn(chromium, 'launch')

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    expect(launch).toHaveBeenCalledTimes(1)
    expect(browser.isConnected()).toBe(false)
    expect(browserOf(adapter)).not.toBe(browser)
    expect(adapter.isBrowserDisconnected).toBe(false)
    await observesAndActs(adapter)
  }, CELL_TIMEOUT_MS)

  it('answers a typed failure with the install sentence when the relaunch fails', async () => {
    const adapter = await started()
    await browserOf(adapter).close()
    expect(adapter.isBrowserDisconnected).toBe(true)
    const { chromium } = await import('playwright-core')
    vi.spyOn(chromium, 'launch').mockRejectedValueOnce(new Error([
      "browserType.launch: Executable doesn't exist at /made-up/ms-playwright/chromium/chrome",
      'Looks like Playwright was just installed or updated.',
      'Please run the following command to download new browsers:',
      'npx playwright install',
    ].join('\n')))

    const result = await adapter.startFreshAttempt()

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(InfrastructureOutcomeSchema.parse(result.outcome)).toEqual(result.outcome)
    expect(result.outcome.cause).toBe('session-unavailable')
    expect(result.outcome.message).toContain(NO_BROWSER)
    expect(result.outcome.message).toContain('agent-qa install-browsers --chromium')
    expect(result.outcome.message).not.toMatch(ADDRESS)
    expect(adapter.getPage()).toBeNull()
    await expect(adapter.cleanup()).resolves.toBeUndefined()
  }, CELL_TIMEOUT_MS)

  it('closes the browser it launched again when no context opens on it', async () => {
    const adapter = await started()
    await browserOf(adapter).close()
    const launches = await watchLaunches((browser) => {
      vi.spyOn(browser, 'newContext').mockRejectedValue(new Error('made-up context refusal'))
    })

    const result = await adapter.startFreshAttempt()

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.outcome.cause).toBe('session-unavailable')
    expect(result.outcome.message).toContain('made-up context refusal')
    const launched = await launches.browsers()
    expect(launched).toHaveLength(1)
    expect(launched[0]!.isConnected()).toBe(false)
    expect(adapter.getPage()).toBeNull()
    expect(adapter.isBrowserDisconnected).toBe(false)
    await expect(adapter.cleanup()).resolves.toBeUndefined()
  }, CELL_TIMEOUT_MS)

  it('leaves no browser running when cleanup runs while the browser is being launched again', async () => {
    const adapter = await started()
    await browserOf(adapter).close()
    const launches = await watchLaunches()

    const fresh = adapter.startFreshAttempt()
    await launches.began
    const cleaned = adapter.cleanup()
    await Promise.all([fresh, cleaned])

    const launched = await launches.browsers()
    expect(launched).toHaveLength(1)
    expect(launched[0]!.isConnected()).toBe(false)
    expect(adapter.getPage()).toBeNull()
  }, CELL_TIMEOUT_MS)

  it('leaves no browser running when cleanup starts beside a fresh attempt on a live browser', async () => {
    const adapter = await started()
    const first = browserOf(adapter)
    const launches = await watchLaunches()

    const fresh = adapter.startFreshAttempt()
    const cleaned = adapter.cleanup()
    await Promise.all([fresh, cleaned])

    expect(first.isConnected()).toBe(false)
    const launched = await launches.browsers()
    expect(launched.filter((browser) => browser.isConnected())).toEqual([])
    expect(adapter.getPage()).toBeNull()
  }, CELL_TIMEOUT_MS)

  it('answers a typed failure on an adapter that was never set up', async () => {
    const adapter = new WebPlatformAdapter()

    const result = await adapter.startFreshAttempt()

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(InfrastructureOutcomeSchema.parse(result.outcome)).toEqual(result.outcome)
    expect(result.outcome.cause).toBe('session-unavailable')
    expect(result.outcome.message).toContain(NO_BROWSER)
    expect(result.outcome.message).not.toMatch(ADDRESS)
  }, CELL_TIMEOUT_MS)
})
