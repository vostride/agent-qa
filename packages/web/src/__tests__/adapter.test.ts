import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Mock, MockInstance } from 'vitest'
import { createTimeoutAbortReason } from '@vostride/agent-qa-ctrl'
import type { ActionsFor } from '@vostride/agent-qa-ctrl/adapter'
import { asRef, readCutShortMeta } from '@vostride/agent-qa-schema'
import {
  ACTION_TIMEOUT_MS,
  OBSERVE_SNAPSHOT_TIMEOUT_MS,
  WITNESS_READ_TIMEOUT_MS,
  WebPlatformAdapter,
} from '../adapter.js'
import { lookupTimeoutMs } from '../enrichment.js'
import { writeClipboardText } from '../page/clipboard.js'
import { readInputWitness } from '../page/input-witness.js'
import { hideAgentQaElements, restoreAgentQaElements } from '../page/overlays.js'
import { readTargetState } from '../page/target-state.js'

// The overlay pair answers one fixed generation, so every observation is of one known document.
const GENERATION = 1000
function overlayGeneration(fn: unknown): number | undefined {
  return fn === hideAgentQaElements || fn === restoreAgentQaElements ? GENERATION : undefined
}

// Track browser event listeners so tests can simulate disconnect
let browserListeners: Record<string, Function[]> = {}
let mockPageListeners: Record<string, Function[]> = {}
let mockPage2Listeners: Record<string, Function[]> = {}
let newPageCallCount = 0

// One locator double is both the root's, which answers the ai snapshot, and the element that
// `page.getByRef('e1')` resolves to.
const DEFAULT_TREE = [{ role: 'button', name: 'Test', ref: 'e1' }]
const mockLocator = {
  ariaSnapshotJSON: vi.fn().mockResolvedValue(DEFAULT_TREE),
  click: vi.fn().mockResolvedValue(undefined),
  fill: vi.fn().mockResolvedValue(undefined),
  selectOption: vi.fn().mockResolvedValue(undefined),
  hover: vi.fn().mockResolvedValue(undefined),
  dblclick: vi.fn().mockResolvedValue(undefined),
  evaluate: vi.fn().mockResolvedValue(undefined),
  boundingBox: vi.fn().mockResolvedValue({ x: 50, y: 100, width: 200, height: 40 }),
  setInputFiles: vi.fn().mockResolvedValue(undefined),
  textContent: vi.fn().mockResolvedValue('hello world'),
  focus: vi.fn().mockResolvedValue(undefined),
  clear: vi.fn().mockResolvedValue(undefined),
}

// What `page.getByText(text).first()` resolves to, for an explicit wait on text.
const mockTextLocator = {
  first: vi.fn(),
  waitFor: vi.fn().mockResolvedValue(undefined),
}
mockTextLocator.first.mockReturnValue(mockTextLocator)

const mockPage = {
  goto: vi.fn().mockResolvedValue(undefined),
  keyboard: { press: vi.fn().mockResolvedValue(undefined) },
  mouse: {
    move: vi.fn().mockResolvedValue(undefined),
    wheel: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
  },
  waitForSelector: vi.fn().mockResolvedValue(undefined),
  waitForTimeout: vi.fn().mockResolvedValue(undefined),
  waitForURL: vi.fn().mockResolvedValue(undefined),
  bringToFront: vi.fn().mockResolvedValue(undefined),
  evaluate: vi.fn(async (fn: unknown, _arg?: unknown) => overlayGeneration(fn)),
  screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-screenshot')),
  addInitScript: vi.fn().mockResolvedValue(undefined),
  video: vi.fn().mockReturnValue(null),
  locator: vi.fn().mockReturnValue(mockLocator),
  getByRef: vi.fn().mockReturnValue(mockLocator),
  getByText: vi.fn().mockReturnValue(mockTextLocator),
  on: vi.fn().mockImplementation((event: string, cb: Function) => {
    if (!mockPageListeners[event]) mockPageListeners[event] = []
    mockPageListeners[event].push(cb)
  }),
  url: vi.fn().mockReturnValue('https://example.com'),
  title: vi.fn().mockResolvedValue('Example Page'),
  viewportSize: vi.fn().mockReturnValue({ width: 1280, height: 720 }),
  route: vi.fn().mockResolvedValue(undefined),
  unroute: vi.fn().mockResolvedValue(undefined),
  goBack: vi.fn().mockResolvedValue(null),
  close: vi.fn().mockResolvedValue(undefined),
  isClosed: vi.fn().mockReturnValue(false),
}

const mockLocator2 = {
  ariaSnapshotJSON: vi.fn().mockResolvedValue([{ role: 'button', name: 'Test2', ref: 'e2' }]),
  click: vi.fn().mockResolvedValue(undefined),
  fill: vi.fn().mockResolvedValue(undefined),
  selectOption: vi.fn().mockResolvedValue(undefined),
  hover: vi.fn().mockResolvedValue(undefined),
  dblclick: vi.fn().mockResolvedValue(undefined),
  evaluate: vi.fn().mockResolvedValue(undefined),
  boundingBox: vi.fn().mockResolvedValue({ x: 50, y: 100, width: 200, height: 40 }),
}

const mockPage2 = {
  goto: vi.fn().mockResolvedValue(undefined),
  keyboard: { press: vi.fn().mockResolvedValue(undefined) },
  mouse: {
    move: vi.fn().mockResolvedValue(undefined),
    wheel: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
  },
  waitForSelector: vi.fn().mockResolvedValue(undefined),
  evaluate: vi.fn(async (fn: unknown, _arg?: unknown) => overlayGeneration(fn)),
  screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-screenshot-2')),
  addInitScript: vi.fn().mockResolvedValue(undefined),
  video: vi.fn().mockReturnValue(null),
  locator: vi.fn().mockReturnValue(mockLocator2),
  getByRef: vi.fn().mockReturnValue(mockLocator2),
  on: vi.fn().mockImplementation((event: string, cb: Function) => {
    if (!mockPage2Listeners[event]) mockPage2Listeners[event] = []
    mockPage2Listeners[event].push(cb)
  }),
  url: vi.fn().mockReturnValue('https://other.com/page'),
  title: vi.fn().mockResolvedValue('Other Page'),
  viewportSize: vi.fn().mockReturnValue({ width: 1280, height: 720 }),
}

const mockContext = {
  newPage: vi.fn().mockImplementation(() => {
    newPageCallCount++
    return Promise.resolve(newPageCallCount <= 1 ? mockPage : mockPage2)
  }),
  close: vi.fn().mockResolvedValue(undefined),
  pages: vi.fn().mockReturnValue([mockPage, mockPage2]),
  addInitScript: vi.fn().mockResolvedValue(undefined),
  grantPermissions: vi.fn().mockResolvedValue(undefined),
  exposeBinding: vi.fn().mockResolvedValue(undefined),
  setDefaultNavigationTimeout: vi.fn(),
  on: vi.fn(),
}

const mockBrowser = {
  newContext: vi.fn().mockResolvedValue(mockContext),
  close: vi.fn().mockResolvedValue(undefined),
  on: vi.fn().mockImplementation((event: string, cb: Function) => {
    if (!browserListeners[event]) browserListeners[event] = []
    browserListeners[event].push(cb)
  }),
}

// Mock playwright-core to avoid real browser launches
vi.mock('playwright-core', () => {
  return {
    chromium: { launch: vi.fn().mockResolvedValue(mockBrowser) },
    firefox: { launch: vi.fn().mockResolvedValue(mockBrowser) },
    webkit: { launch: vi.fn().mockResolvedValue(mockBrowser) },
  }
})

function lastCallArg(mockFn: { mock: { calls: unknown[][] } }): Record<string, unknown> {
  const calls = mockFn.mock.calls
  const last = calls[calls.length - 1]?.[0]
  return last && typeof last === 'object' ? last as Record<string, unknown> : {}
}

describe('WebPlatformAdapter', () => {
  let adapter: WebPlatformAdapter

  beforeEach(() => {
    adapter = new WebPlatformAdapter()
    browserListeners = {}
    mockPageListeners = {}
    mockPage2Listeners = {}
    newPageCallCount = 0
    vi.clearAllMocks()
    mockLocator.ariaSnapshotJSON.mockResolvedValue(DEFAULT_TREE)
  })

  it('has platform set to web', () => {
    expect(adapter.platform).toBe('web')
  })

  it('throws on execute() before setup()', async () => {
    await expect(adapter.execute({ type: 'click', ref: asRef('e1') })).rejects.toThrow(
      'WebPlatformAdapter not initialized'
    )
  })

  it('throws on observe() before setup()', async () => {
    await expect(adapter.observe()).rejects.toThrow(
      'WebPlatformAdapter not initialized'
    )
  })

  it('sets up browser and page via setup()', async () => {
    await adapter.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })

    const page = adapter.getPage()
    expect(page).not.toBeNull()
  })

  describe('auth state', () => {
    let folder: string

    beforeEach(async () => {
      folder = await mkdtemp(join(tmpdir(), 'agent-qa-adapter-auth-state-'))
    })

    afterEach(async () => {
      await rm(folder, { recursive: true, force: true })
    })

    async function authStateWith(payload: unknown) {
      const storageStatePath = join(folder, 'admin.json')
      await writeFile(storageStatePath, JSON.stringify(payload))
      return {
        version: 2 as const,
        kind: 'web' as const,
        targetName: 'staging-web',
        stateName: 'admin',
        capturedAt: '2026-05-17T00:00:00.000Z',
        storageStatePath,
      }
    }

    it('hands the selected payload to the context before creating the first page', async () => {
      const payload = {
        cookies: [],
        origins: [{ origin: 'https://example.com', localStorage: [{ name: 'made-up', value: 'made-up-local' }] }],
      }
      await adapter.setup({
        platform: 'web',
        browser: { name: 'chromium', headless: true },
        authState: await authStateWith(payload),
      })

      expect(mockBrowser.newContext).toHaveBeenCalledWith(expect.objectContaining({ storageState: payload }))
      expect(mockBrowser.newContext.mock.invocationCallOrder[0]).toBeLessThan(
        mockContext.newPage.mock.invocationCallOrder[0],
      )
      expect(mockPage.route).not.toHaveBeenCalled()
    })

    it('opens the session on a fresh page when the sessionStorage restore fails, naming only the origin', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      mockPage.goto.mockRejectedValueOnce(new Error('made-up refusal made-up-session-value'))
      try {
        await adapter.setup({
          platform: 'web',
          browser: { name: 'chromium', headless: true },
          authState: await authStateWith({
            cookies: [],
            origins: [
              {
                origin: 'https://example.com',
                localStorage: [],
                sessionStorage: [{ name: 'made-up:user', value: 'made-up-session-value' }],
              },
            ],
          }),
        })

        expect(mockPage.unroute).toHaveBeenCalledWith('**/*', mockPage.route.mock.calls[0]?.[1])
        expect(mockPage.close).toHaveBeenCalled()
        expect(adapter.getPage()).toBe(mockPage2)
        expect(lastCallArg(mockBrowser.newContext).storageState).toEqual({ cookies: [], origins: [] })
        expect(warn).toHaveBeenCalledTimes(1)
        const message = String(warn.mock.calls[0]?.[0])
        expect(message).toContain('Could not restore sessionStorage for https://example.com.')
        expect(message).not.toContain('made-up-session-value')
      } finally {
        warn.mockRestore()
      }
    })
  })

  it('captureAuthState refuses before a browser context exists', async () => {
    await expect(adapter.captureAuthState()).rejects.toThrow('WebPlatformAdapter has no browser context to capture')
  })

  describe('setup — navigation timeout', () => {
    it("sets the context's default navigation timeout to 2m when timeouts are unset", async () => {
      await adapter.setup({ platform: 'web' })
      expect(mockContext.setDefaultNavigationTimeout).toHaveBeenCalledWith(120_000)
      expect(mockContext.setDefaultNavigationTimeout.mock.invocationCallOrder[0]).toBeLessThan(
        mockContext.newPage.mock.invocationCallOrder[0],
      )
    })

    it("sets the context's default navigation timeout to timeouts.navigation", async () => {
      await adapter.setup({ platform: 'web', timeouts: { navigation: 5_000 } })
      expect(mockContext.setDefaultNavigationTimeout).toHaveBeenCalledWith(5_000)
    })
  })

  it('replaces Playwright missing-browser launch errors with agent-qa install guidance', async () => {
    const { webkit } = await import('playwright-core')
    const launch = webkit.launch as unknown as ReturnType<typeof vi.fn>
    launch.mockRejectedValueOnce(new Error([
      "browserType.launch: Executable doesn't exist at /Users/me/Library/Caches/ms-playwright/webkit-2272/pw_run.sh",
      'Looks like Playwright was just installed or updated.',
      'Please run the following command to download new browsers:',
      'npx playwright install',
    ].join('\n')))

    await expect(adapter.setup({ platform: 'web', browser: { name: 'webkit', headless: true } }))
      .rejects.toThrow('agent-qa install-browsers --webkit')
  })

  describe('operation capture support', () => {
    it('a Chromium adapter declares download and clipboard capture', async () => {
      await adapter.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
      expect(adapter.operationCaptureSupport).toEqual({ download: true, clipboard: true })
    })

    it.each(['firefox', 'webkit'] as const)('a %s adapter declares no capture and names its browser', async (name) => {
      await adapter.setup({ platform: 'web', browser: { name, headless: true } })
      expect(adapter.operationCaptureSupport).toEqual({ download: false, clipboard: false, reason: name })
    })
  })

  describe('clipboard-write permission grant', () => {
    it('grants clipboard-write permission on chromium setup', async () => {
      await adapter.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
      expect(mockContext.grantPermissions).toHaveBeenCalledWith(['clipboard-write'])
    })

    it('does NOT grant clipboard-write permission on firefox setup', async () => {
      await adapter.setup({ platform: 'web', browser: { name: 'firefox', headless: true } })
      expect(mockContext.grantPermissions).not.toHaveBeenCalled()
    })

    it('does NOT grant clipboard-write permission on webkit setup', async () => {
      await adapter.setup({ platform: 'web', browser: { name: 'webkit', headless: true } })
      expect(mockContext.grantPermissions).not.toHaveBeenCalled()
    })

    it('grants clipboard-write permission when browser.name is unset (defaults to chromium)', async () => {
      await adapter.setup({ platform: 'web' })
      expect(mockContext.grantPermissions).toHaveBeenCalledWith(['clipboard-write'])
    })
  })

  it('execute() handles navigate action', async () => {
    await adapter.setup({ platform: 'web' })

    const result = await adapter.execute({ type: 'navigate', to: 'url', url: 'https://example.com' })
    expect(result.success).toBe(true)

    const page = adapter.getPage()!
    expect(page.goto).toHaveBeenCalledWith('https://example.com', { waitUntil: 'domcontentloaded' })
  })

  it('execute() assertValue read returns the RAW value on data — never an envelope', async () => {
    await adapter.setup({ platform: 'web' })

    // The runner-side comparator does String(result.data); a `{ value }` wrapper
    // collapses to "[object Object]" and fails every deterministic assert.
    const result = await adapter.execute({ type: 'assertValue', source: 'url', op: 'equals', expected: 'https://example.com' })
    expect(result.success).toBe(true)
    expect(result.data).toBe('https://example.com')
  })

  it('execute() handles click action with ref', async () => {
    await adapter.setup({ platform: 'web' })

    // First observe to populate refs
    await adapter.observe()

    const result = await adapter.execute({ type: 'click', ref: asRef('e1') })
    // The adapter checks the session's entry for the ref and acts through `page.getByRef` on the
    // native ref it stored
    // Since refs are populated from observe, this should succeed
    expect(result.success).toBe(true)
  })

  it('execute() refuses a ref the session never issued with a typed block', async () => {
    await adapter.setup({ platform: 'web' })

    // Try to click a ref that doesn't exist (no observe() called, the session issued no ref)
    const result = await adapter.execute({ type: 'click', ref: asRef('nonexistent') })
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^ref-unresolved:/)
    expect(result.metadata?.['binding']).toEqual({
      outcome: 'ref-unresolved',
      ref: 'nonexistent',
      inputSent: false,
    })
  })

  it("a click whose check cannot re-capture a closed page fails with the re-capture's message, no binding block and no box", async () => {
    await adapter.setup({ platform: 'web' })
    await adapter.observe()
    mockPage.evaluate.mockImplementation(async (fn: unknown) => {
      if (fn === hideAgentQaElements) throw new Error('Target page, context or browser has been closed')
      return overlayGeneration(fn)
    })
    mockPage.isClosed.mockReturnValue(true)
    try {
      const result = await adapter.execute({ type: 'click', ref: asRef('e1') })

      expect(result.success).toBe(false)
      expect(result.error).toBe('Target page, context or browser has been closed')
      expect(result.metadata?.['binding']).toBeUndefined()
      expect(result.boundingBox).toBeUndefined()
      expect(mockLocator.click).not.toHaveBeenCalled()
    } finally {
      mockPage.evaluate.mockImplementation(async (fn: unknown) => overlayGeneration(fn))
      mockPage.isClosed.mockReturnValue(false)
    }
  })

  it("a click that fails after its check carries the checked element's box", async () => {
    await adapter.setup({ platform: 'web' })
    await adapter.observe()
    mockLocator.click.mockRejectedValueOnce(new Error('Element is not attached to the DOM'))

    const result = await adapter.execute({ type: 'click', ref: asRef('e1') })

    expect(result.success).toBe(false)
    expect(result.error).toBe('Element is not attached to the DOM')
    expect(result.boundingBox).toEqual({ x: 50, y: 100, width: 200, height: 40 })
  })

  // The live read's answer for a target that is not visible and that nothing else blocks. On a real
  // page only an element hidden between the check's re-capture and its read gets this answer.
  const NOT_VISIBLE = {
    box: { x: 0, y: 0, width: 0, height: 0 },
    disabled: false,
    visible: false,
    inert: false,
  }

  for (const type of ['click', 'hover'] as const) {
    it(`a ${type} whose target is hidden at the live read is refused as hidden with nothing sent`, async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      mockLocator.evaluate.mockImplementation(async (fn: unknown) =>
        fn === readTargetState ? NOT_VISIBLE : undefined,
      )
      try {
        const result = await adapter.execute({ type, ref: asRef('e1') })

        expect(result.success).toBe(false)
        expect(result.error).toBe(
          'target-hidden: ref e1 — the element is not visible; nothing was sent',
        )
        expect(result.metadata?.['blockedTarget']).toStrictEqual({
          reason: 'hidden',
          ref: 'e1',
          inputSent: false,
        })
        expect(mockLocator.click).not.toHaveBeenCalled()
        expect(mockLocator.hover).not.toHaveBeenCalled()
      } finally {
        mockLocator.evaluate.mockResolvedValue(undefined)
      }
    })
  }

  // For text entry, select and focus the read also answers read-only.
  const TEXT_VERBS: Array<{ role: string; action: ActionsFor<'web'> }> = [
    {
      role: 'textbox',
      action: { type: 'fill', ref: asRef('e1'), text: 'typed', clearMode: 'replace', submit: false },
    },
    { role: 'combobox', action: { type: 'select', ref: asRef('e1'), value: 'CA' } },
    { role: 'textbox', action: { type: 'focus', ref: asRef('e1') } },
  ]

  for (const { role, action } of TEXT_VERBS) {
    it(`a ${action.type} whose target the live read finds hidden is refused as hidden with nothing sent`, async () => {
      await adapter.setup({ platform: 'web' })
      mockLocator.ariaSnapshotJSON.mockResolvedValue([{ role, name: 'Field', ref: 'e1' }])
      await adapter.observe()
      mockLocator.evaluate.mockImplementation(async (fn: unknown) =>
        fn === readTargetState ? { ...NOT_VISIBLE, readOnly: false } : undefined,
      )
      try {
        const result = await adapter.execute(action)

        expect(result.success).toBe(false)
        expect(result.error).toBe(
          'target-hidden: ref e1 — the element is not visible; nothing was sent',
        )
        expect(result.metadata?.['blockedTarget']).toStrictEqual({
          reason: 'hidden',
          ref: 'e1',
          inputSent: false,
        })
        expect(mockLocator.fill).not.toHaveBeenCalled()
        expect(mockLocator.selectOption).not.toHaveBeenCalled()
        expect(mockLocator.focus).not.toHaveBeenCalled()
      } finally {
        mockLocator.evaluate.mockResolvedValue(undefined)
      }
    })
  }

  const ELEMENT_GONE = 'binding-lost: ref e1 — the observed element is no longer on the page; '
    + 'nothing was sent'

  it('a click whose live read throws is refused as an element gone, and nothing is clicked', async () => {
    await adapter.setup({ platform: 'web' })
    await adapter.observe()
    mockLocator.evaluate.mockImplementation(async (fn: unknown) => {
      if (fn === readTargetState) throw new Error('Execution context was destroyed')
      return undefined
    })
    try {
      const result = await adapter.execute({ type: 'click', ref: asRef('e1') })

      expect(result.success).toBe(false)
      expect(result.error).toBe(ELEMENT_GONE)
      expect(result.metadata?.['binding']).toStrictEqual({
        outcome: 'binding-lost',
        ref: 'e1',
        inputSent: false,
      })
      expect(mockLocator.click).not.toHaveBeenCalled()
    } finally {
      mockLocator.evaluate.mockResolvedValue(undefined)
    }
  })

  it("a click whose live read runs out is refused as an element gone, nothing is clicked, and the read was handed the lookup's bound", async () => {
    await adapter.setup({ platform: 'web' })
    await adapter.observe()
    mockLocator.evaluate.mockImplementation(async (fn: unknown) => {
      if (fn === readTargetState) {
        const error = new Error('locator.evaluate: Timeout 2000ms exceeded.')
        error.name = 'TimeoutError'
        throw error
      }
      return undefined
    })
    try {
      const result = await adapter.execute({ type: 'click', ref: asRef('e1') })

      expect(result.success).toBe(false)
      expect(result.error).toBe(ELEMENT_GONE)
      expect(result.metadata?.['binding']).toStrictEqual({
        outcome: 'binding-lost',
        ref: 'e1',
        inputSent: false,
      })
      expect(mockLocator.evaluate).toHaveBeenCalledWith(readTargetState, expect.anything(), {
        timeout: lookupTimeoutMs(OBSERVE_SNAPSHOT_TIMEOUT_MS),
      })
      expect(mockLocator.click).not.toHaveBeenCalled()
    } finally {
      mockLocator.evaluate.mockResolvedValue(undefined)
    }
  })

  it('a fill on a stale ref whose role the verb does not fit is refused as the stale ref it is', async () => {
    await adapter.setup({ platform: 'web' })
    await adapter.observe()
    mockLocator.ariaSnapshotJSON.mockResolvedValue([])

    const result = await adapter.execute({
      type: 'fill',
      ref: asRef('e1'),
      text: 'typed',
      clearMode: 'replace',
      submit: false,
    })

    expect(result).toEqual({
      success: false,
      error: ELEMENT_GONE,
      metadata: { binding: { outcome: 'binding-lost', ref: 'e1', inputSent: false } },
    })
    expect(mockLocator.fill).not.toHaveBeenCalled()
  })

  it('a click whose ref is missing gets the Unknown ref text and no binding block', async () => {
    await adapter.setup({ platform: 'web' })
    await adapter.observe()

    const result = await adapter.execute({ type: 'click' } as any)

    expect(result.success).toBe(false)
    expect(result.error).toBe('Unknown ref "undefined"')
    expect(result.metadata?.['binding']).toBeUndefined()
  })

  it('cleanup() sets internal state to null', async () => {
    await adapter.setup({ platform: 'web' })
    expect(adapter.getPage()).not.toBeNull()

    await adapter.cleanup()
    expect(adapter.getPage()).toBeNull()
  })

  describe('browser disconnect detection', () => {
    it('isBrowserDisconnected is false before any disconnect', async () => {
      await adapter.setup({ platform: 'web' })
      expect(adapter.isBrowserDisconnected).toBe(false)
    })

    it('isBrowserDisconnected is true after browser disconnects unexpectedly', async () => {
      await adapter.setup({ platform: 'web' })
      // Simulate browser disconnect (user closes window)
      const cbs = browserListeners['disconnected'] ?? []
      for (const cb of cbs) cb()
      expect(adapter.isBrowserDisconnected).toBe(true)
    })

    it('intentional cleanup does NOT set isBrowserDisconnected', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.cleanup()
      expect(adapter.isBrowserDisconnected).toBe(false)
    })

    it('cleanup resets disconnect state', async () => {
      await adapter.setup({ platform: 'web' })
      const cbs = browserListeners['disconnected'] ?? []
      for (const cb of cbs) cb()
      expect(adapter.isBrowserDisconnected).toBe(true)
      await adapter.cleanup()
      expect(adapter.isBrowserDisconnected).toBe(false)
    })
  })

  describe('newTab action', () => {
    it('creates a new page and navigates to URL', async () => {
      await adapter.setup({ platform: 'web' })
      const result = await adapter.execute({ type: 'tab', action: 'new', url: 'https://new-page.com' })
      expect(result.success).toBe(true)
      expect(mockPage2.goto).toHaveBeenCalledWith('https://new-page.com', { waitUntil: 'domcontentloaded' })
    })

    it('switches active page to the new tab', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.execute({ type: 'tab', action: 'new', url: 'https://new-page.com' })
      expect(adapter.getPage()).toBe(mockPage2)
    })
  })

  describe('switchTab action', () => {
    it('switches to tab by index', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.execute({ type: 'tab', action: 'new', url: 'https://other.com' })
      const result = await adapter.execute({ type: 'tab', action: 'switch', index: 0 })
      expect(result.success).toBe(true)
      expect(adapter.getPage()).toBe(mockPage)
    })

    it('returns error for out-of-range index', async () => {
      await adapter.setup({ platform: 'web' })
      const result = await adapter.execute({ type: 'tab', action: 'switch', index: 99 })
      expect(result.success).toBe(false)
      expect(result.error).toContain('out of range')
    })

    it('switches to tab by title substring', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.execute({ type: 'tab', action: 'new', url: 'https://other.com' })
      // Switch back to first tab
      await adapter.execute({ type: 'tab', action: 'switch', index: 0 })
      // Now switch by title
      const result = await adapter.execute({ type: 'tab', action: 'switch', title: 'Other' })
      expect(result.success).toBe(true)
      expect(adapter.getPage()).toBe(mockPage2)
    })

    it('switches to tab by URL substring', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.execute({ type: 'tab', action: 'new', url: 'https://other.com' })
      await adapter.execute({ type: 'tab', action: 'switch', index: 0 })
      const result = await adapter.execute({ type: 'tab', action: 'switch', url: 'other.com' })
      expect(result.success).toBe(true)
      expect(adapter.getPage()).toBe(mockPage2)
    })

    it('returns error when no tab matches', async () => {
      await adapter.setup({ platform: 'web' })
      const result = await adapter.execute({ type: 'tab', action: 'switch', title: 'Nonexistent' })
      expect(result.success).toBe(false)
      expect(result.error).toContain('No tab found')
    })

    it('returns error when no params provided (unreachable for a well-typed TabSelector — via as any)', async () => {
      await adapter.setup({ platform: 'web' })
      const result = await adapter.execute({ type: 'tab', action: 'switch' } as any)
      expect(result.success).toBe(false)
      expect(result.error).toContain('No tab found')
    })
  })

  describe('cross-tab log drain and read', () => {
    function simulateConsole(listeners: Record<string, Function[]>, text: string, type: string = 'log') {
      const cbs = listeners['console'] ?? []
      for (const cb of cbs) cb({ text: () => text, type: () => type, location: () => ({ url: '', lineNumber: 0, columnNumber: 0 }) })
    }

    async function setupTwoTabs() {
      await adapter.setup({ platform: 'web' })
      await adapter.execute({ type: 'tab', action: 'new', url: 'https://other.com' })
    }

    it('drainConsoleLogs collects from all tabs', async () => {
      await setupTwoTabs()
      simulateConsole(mockPageListeners, 'tab1 log')
      simulateConsole(mockPage2Listeners, 'tab2 log')

      const logs = (adapter as any).drainConsoleLogs()
      expect(logs.length).toBe(2)
      const texts = logs.map((l: any) => l.text)
      expect(texts).toContain('tab1 log')
      expect(texts).toContain('tab2 log')
    })

    it('drainConsoleLogs with level filter collects from all tabs', async () => {
      await setupTwoTabs()
      simulateConsole(mockPageListeners, 'tab1 warn', 'warning')
      simulateConsole(mockPage2Listeners, 'tab2 error', 'error')
      simulateConsole(mockPageListeners, 'tab1 log', 'log')

      const errors = (adapter as any).drainConsoleLogs('error')
      expect(errors.length).toBe(1)
      expect(errors[0].text).toBe('tab2 error')
    })

    it('drainConsoleLogs returns a console warning under the warn filter', async () => {
      await adapter.setup({ platform: 'web' })
      simulateConsole(mockPageListeners, 'low stock', 'warning')
      simulateConsole(mockPageListeners, 'plain log', 'log')

      const warnings = (adapter as any).drainConsoleLogs('warn')
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatchObject({ text: 'low stock', level: 'warn' })
    })

    it('drainNetworkLogs collects from all tabs', async () => {
      await setupTwoTabs()
      // Simulate network via request+response events
      const page1ReqCbs = mockPageListeners['request'] ?? []
      for (const cb of page1ReqCbs) cb({ url: () => 'https://example.com/api', method: () => 'GET', headers: () => ({}), postData: () => null })
      const page1ResCbs = mockPageListeners['response'] ?? []
      for (const cb of page1ResCbs) cb({
        url: () => 'https://example.com/api', status: () => 200, headers: () => ({}),
        request: () => ({ method: () => 'GET', headers: () => ({}), timing: () => ({}) }),
        body: () => Promise.resolve(Buffer.from('ok')),
      })

      const page2ReqCbs = mockPage2Listeners['request'] ?? []
      for (const cb of page2ReqCbs) cb({ url: () => 'https://other.com/data', method: () => 'POST', headers: () => ({}), postData: () => null })
      const page2ResCbs = mockPage2Listeners['response'] ?? []
      for (const cb of page2ResCbs) cb({
        url: () => 'https://other.com/data', status: () => 201, headers: () => ({}),
        request: () => ({ method: () => 'POST', headers: () => ({}), timing: () => ({}) }),
        body: () => Promise.resolve(Buffer.from('created')),
      })

      // Wait for async response handlers to complete
      await new Promise(r => setTimeout(r, 50))

      const logs = (adapter as any).drainNetworkLogs()
      expect(logs.length).toBe(2)
      const urls = logs.map((l: any) => l.url)
      expect(urls).toContain('https://example.com/api')
      expect(urls).toContain('https://other.com/data')
    })

    it('readConsoleLogs with tab targets specific tab', async () => {
      await setupTwoTabs()
      simulateConsole(mockPageListeners, 'tab1 msg')
      simulateConsole(mockPage2Listeners, 'tab2 msg')

      const result = await adapter.execute({ type: 'inspect', what: 'console', tab: { index: 1 } })
      expect(result.success).toBe(true)
      const entries = result.data as any[]
      expect(entries.length).toBe(1)
      expect(entries[0].text).toBe('tab2 msg')
    })

    it('readConsoleLogs without tab returns all tabs', async () => {
      await setupTwoTabs()
      simulateConsole(mockPageListeners, 'tab1 msg')
      simulateConsole(mockPage2Listeners, 'tab2 msg')

      const result = await adapter.execute({ type: 'inspect', what: 'console' })
      expect(result.success).toBe(true)
      const entries = result.data as any[]
      expect(entries.length).toBe(2)
    })

    it('readConsoleLogs with non-matching tab returns error', async () => {
      await setupTwoTabs()
      const result = await adapter.execute({ type: 'inspect', what: 'console', tab: { title: 'Nonexistent' } })
      expect(result.success).toBe(false)
      expect(result.error).toContain('No tab found')
    })

    it('readNetworkLogs with tab targets specific tab', async () => {
      await setupTwoTabs()
      // Simulate network on both tabs
      const page1ReqCbs = mockPageListeners['request'] ?? []
      for (const cb of page1ReqCbs) cb({ url: () => 'https://example.com/api', method: () => 'GET', headers: () => ({}), postData: () => null })
      const page1ResCbs = mockPageListeners['response'] ?? []
      for (const cb of page1ResCbs) cb({
        url: () => 'https://example.com/api', status: () => 200, headers: () => ({}),
        request: () => ({ method: () => 'GET', headers: () => ({}), timing: () => ({}) }),
        body: () => Promise.resolve(Buffer.from('ok')),
      })
      const page2ReqCbs = mockPage2Listeners['request'] ?? []
      for (const cb of page2ReqCbs) cb({ url: () => 'https://other.com/data', method: () => 'POST', headers: () => ({}), postData: () => null })
      const page2ResCbs = mockPage2Listeners['response'] ?? []
      for (const cb of page2ResCbs) cb({
        url: () => 'https://other.com/data', status: () => 201, headers: () => ({}),
        request: () => ({ method: () => 'POST', headers: () => ({}), timing: () => ({}) }),
        body: () => Promise.resolve(Buffer.from('created')),
      })

      await new Promise(r => setTimeout(r, 50))

      const result = await adapter.execute({ type: 'inspect', what: 'network', tab: { url: 'other.com' } })
      expect(result.success).toBe(true)
      const entries = result.data as any[]
      expect(entries.length).toBe(1)
      expect(entries[0].url).toBe('https://other.com/data')
    })

    it('readNetworkLogs without tab returns all tabs', async () => {
      await setupTwoTabs()
      const page1ReqCbs = mockPageListeners['request'] ?? []
      for (const cb of page1ReqCbs) cb({ url: () => 'https://example.com/api', method: () => 'GET', headers: () => ({}), postData: () => null })
      const page1ResCbs = mockPageListeners['response'] ?? []
      for (const cb of page1ResCbs) cb({
        url: () => 'https://example.com/api', status: () => 200, headers: () => ({}),
        request: () => ({ method: () => 'GET', headers: () => ({}), timing: () => ({}) }),
        body: () => Promise.resolve(Buffer.from('ok')),
      })
      const page2ReqCbs = mockPage2Listeners['request'] ?? []
      for (const cb of page2ReqCbs) cb({ url: () => 'https://other.com/data', method: () => 'POST', headers: () => ({}), postData: () => null })
      const page2ResCbs = mockPage2Listeners['response'] ?? []
      for (const cb of page2ResCbs) cb({
        url: () => 'https://other.com/data', status: () => 201, headers: () => ({}),
        request: () => ({ method: () => 'POST', headers: () => ({}), timing: () => ({}) }),
        body: () => Promise.resolve(Buffer.from('created')),
      })

      await new Promise(r => setTimeout(r, 50))

      const result = await adapter.execute({ type: 'inspect', what: 'network' })
      expect(result.success).toBe(true)
      const entries = result.data as any[]
      expect(entries.length).toBe(2)
    })
  })

  describe('doubleClick and rightClick actions', () => {
    it('doubleClick executes dblclick on the resolved locator', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'doubleClick', ref: asRef('e1') })
      expect(result.success).toBe(true)
      expect(mockLocator.dblclick).toHaveBeenCalled()
      expect(lastCallArg(mockLocator.dblclick)).not.toHaveProperty('position')
      expect(lastCallArg(mockLocator.dblclick)).not.toHaveProperty('delay')
    })

    it('doubleClick passes relativePosition as Playwright position option', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'doubleClick', ref: asRef('e1'), relativePosition: { x: 10, y: 20 } })
      expect(result.success).toBe(true)
      expect(mockLocator.dblclick).toHaveBeenCalledWith(expect.objectContaining({ position: { x: 10, y: 20 } }))
    })

    it('doubleClick passes clickDelay as Playwright delay option', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'doubleClick', ref: asRef('e1'), clickDelay: 500 })
      expect(result.success).toBe(true)
      expect(mockLocator.dblclick).toHaveBeenCalledWith(expect.objectContaining({ delay: 500 }))
    })

    it('doubleClick does not pass zero clickDelay as Playwright delay option', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'doubleClick', ref: asRef('e1'), clickDelay: 0 })
      expect(result.success).toBe(true)
      expect(lastCallArg(mockLocator.dblclick)).not.toHaveProperty('delay')
    })

    it('rightClick executes click with button right on the resolved locator', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'rightClick', ref: asRef('e1') })
      expect(result.success).toBe(true)
      expect(mockLocator.click).toHaveBeenCalledWith(expect.objectContaining({ button: 'right' }))
      expect(lastCallArg(mockLocator.click)).not.toHaveProperty('position')
      expect(lastCallArg(mockLocator.click)).not.toHaveProperty('delay')
    })

    it('rightClick passes relativePosition as Playwright position option', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'rightClick', ref: asRef('e1'), relativePosition: { x: 5, y: 15 } })
      expect(result.success).toBe(true)
      expect(mockLocator.click).toHaveBeenCalledWith(expect.objectContaining({ button: 'right', position: { x: 5, y: 15 } }))
    })

    it('click passes clickDelay as Playwright delay option', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'click', ref: asRef('e1'), clickDelay: 200 })
      expect(result.success).toBe(true)
      expect(mockLocator.click).toHaveBeenCalledWith(expect.objectContaining({ delay: 200 }))
    })

    it('rightClick passes non-zero clickDelay as Playwright delay option', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'rightClick', ref: asRef('e1'), clickDelay: 300 })
      expect(result.success).toBe(true)
      expect(mockLocator.click).toHaveBeenCalledWith(expect.objectContaining({ button: 'right', delay: 300 }))
    })

    it('rightClick does not pass zero clickDelay as Playwright delay option', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'rightClick', ref: asRef('e1'), clickDelay: 0 })
      expect(result.success).toBe(true)
      expect(lastCallArg(mockLocator.click)).not.toHaveProperty('delay')
    })

    it('click does not pass omitted or zero clickDelay as Playwright delay option', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const locator = mockLocator

      await adapter.execute({ type: 'click', ref: asRef('e1') })
      expect(lastCallArg(locator.click)).not.toHaveProperty('delay')

      locator.click.mockClear()
      const result = await adapter.execute({ type: 'click', ref: asRef('e1'), clickDelay: 0 })
      expect(result.success).toBe(true)
      expect(lastCallArg(locator.click)).not.toHaveProperty('delay')
    })

    it('doubleClick returns coordinates at relativePosition offset', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'doubleClick', ref: asRef('e1'), relativePosition: { x: 10, y: 20 } })
      expect(result.success).toBe(true)
      expect(result.coordinates).toEqual({ x: 60, y: 120 })
    })

    it('doubleClick returns center coordinates when no relativePosition', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'doubleClick', ref: asRef('e1') })
      expect(result.success).toBe(true)
      expect(result.coordinates).toEqual({ x: 150, y: 120 })
    })

    it('rightClick returns coordinates at relativePosition offset', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'rightClick', ref: asRef('e1'), relativePosition: { x: 5, y: 15 } })
      expect(result.success).toBe(true)
      expect(result.coordinates).toEqual({ x: 55, y: 115 })
    })

    it('rightClick returns center coordinates when no relativePosition', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'rightClick', ref: asRef('e1') })
      expect(result.success).toBe(true)
      expect(result.coordinates).toEqual({ x: 150, y: 120 })
    })
  })

  describe('the action bound in every Playwright call', () => {
    let now: MockInstance<() => number>
    let folder: string | undefined

    beforeEach(() => {
      now = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    })

    afterEach(async () => {
      now.mockRestore()
      mockLocator.evaluate.mockResolvedValue(undefined)
      if (folder !== undefined) await rm(folder, { recursive: true, force: true })
      folder = undefined
    })

    async function observeOne(role: string) {
      await adapter.setup({ platform: 'web' })
      mockLocator.ariaSnapshotJSON.mockResolvedValue([{ role, name: 'Field', ref: 'e1' }])
      const state = await adapter.observe()
      vi.clearAllMocks()
      return state
    }

    it('the bound is 30 seconds', () => {
      expect(ACTION_TIMEOUT_MS).toBe(30_000)
    })

    it('with no step timeout a select is given the 30 s bound', async () => {
      const state = await observeOne('combobox')
      expect(state.elements[0].role).toBe('combobox')

      const result = await adapter.execute({ type: 'select', ref: asRef('e1'), value: 'CA' })

      expect(result.success).toBe(true)
      expect(mockPage.getByRef).toHaveBeenCalledWith('e1')
      expect(mockLocator.selectOption).toHaveBeenCalledWith(
        'CA',
        expect.objectContaining({ timeout: ACTION_TIMEOUT_MS }),
      )
    })

    it('with 2 500 ms left of the step a select is given 2 500', async () => {
      await observeOne('combobox')

      await adapter.execute({ type: 'select', ref: asRef('e1'), value: 'CA' }, { remainingStepMs: 2_500 })

      expect(mockLocator.selectOption).toHaveBeenCalledWith(
        'CA',
        expect.objectContaining({ timeout: 2_500 }),
      )
    })

    it('with more than 30 s left of the step a select is given the 30 s bound', async () => {
      await observeOne('combobox')

      await adapter.execute({ type: 'select', ref: asRef('e1'), value: 'CA' }, { remainingStepMs: 120_000 })

      expect(mockLocator.selectOption).toHaveBeenCalledWith(
        'CA',
        expect.objectContaining({ timeout: ACTION_TIMEOUT_MS }),
      )
    })

    it('with nothing left of the step no Playwright call is made and the select is cut short before input', async () => {
      await observeOne('combobox')

      const result = await adapter.execute(
        { type: 'select', ref: asRef('e1'), value: 'CA' },
        { remainingStepMs: 0 },
      )

      expect(result.success).toBe(false)
      expect(result.error).toBe(
        'cancelled-before-input: the select was cut short before any input reached the page',
      )
      expect(readCutShortMeta(result)).toEqual({ by: 'step-budget', input: 'none' })
      for (const method of Object.values(mockLocator)) expect(method).not.toHaveBeenCalled()
      expect(mockPage.getByRef).not.toHaveBeenCalled()
      expect(mockPage.evaluate).not.toHaveBeenCalled()
      expect(mockPage.screenshot).not.toHaveBeenCalled()
    })

    it("a click whose budget runs out after the check's reads makes no click and is cut short before input", async () => {
      await observeOne('button')
      mockLocator.evaluate.mockImplementation(async (fn: unknown) => {
        if (fn === readTargetState) now.mockReturnValue(1_000 + 2_500)
        return undefined
      })

      const result = await adapter.execute(
        { type: 'click', ref: asRef('e1') },
        { remainingStepMs: 2_500 },
      )

      expect(mockLocator.evaluate).toHaveBeenCalledWith(readTargetState, expect.anything(), expect.anything())
      expect(mockLocator.click).not.toHaveBeenCalled()
      expect(result.success).toBe(false)
      expect(result.error).toBe(
        'cancelled-before-input: the click was cut short before any input reached the page',
      )
      expect(readCutShortMeta(result)).toEqual({ by: 'step-budget', input: 'none' })
      expect(mockPage.screenshot).not.toHaveBeenCalled()
    })

    const INPUT_CALLS: Array<{
      role: string
      action: ActionsFor<'web'>
      method: keyof typeof mockLocator
    }> = [
      { role: 'button', action: { type: 'click', ref: asRef('e1') }, method: 'click' },
      { role: 'button', action: { type: 'doubleClick', ref: asRef('e1') }, method: 'dblclick' },
      { role: 'button', action: { type: 'rightClick', ref: asRef('e1') }, method: 'click' },
      { role: 'button', action: { type: 'hover', ref: asRef('e1') }, method: 'hover' },
      { role: 'textbox', action: { type: 'focus', ref: asRef('e1') }, method: 'focus' },
      { role: 'textbox', action: { type: 'paste', ref: asRef('e1'), value: 'pasted' }, method: 'focus' },
      { role: 'textbox', action: { type: 'clearText', ref: asRef('e1') }, method: 'clear' },
      { role: 'button', action: { type: 'copy', ref: asRef('e1') }, method: 'textContent' },
    ]

    for (const { role, action, method } of INPUT_CALLS) {
      it(`a ${action.type} is given what is left of the step in its ${method} call`, async () => {
        await observeOne(role)

        const result = await adapter.execute(action, { remainingStepMs: 2_500 })

        expect(result.success).toBe(true)
        expect(mockLocator[method]).toHaveBeenCalledWith(expect.objectContaining({ timeout: 2_500 }))
      })
    }

    it('a file upload is given what is left of the step in its setInputFiles call', async () => {
      folder = await mkdtemp(join(tmpdir(), 'agent-qa-action-bound-'))
      const file = join(folder, 'upload.txt')
      await writeFile(file, 'made-up upload')
      await observeOne('button')

      const result = await adapter.execute(
        { type: 'fileUpload', ref: asRef('e1'), files: [file] },
        { remainingStepMs: 2_500 },
      )

      expect(result.success).toBe(true)
      expect(mockLocator.setInputFiles).toHaveBeenCalledWith(
        [file],
        expect.objectContaining({ timeout: 2_500 }),
      )
    })

    it("a click's box read is given what is left of the step", async () => {
      await observeOne('button')

      await adapter.execute({ type: 'click', ref: asRef('e1') }, { remainingStepMs: 2_500 })

      expect(mockLocator.boundingBox).toHaveBeenCalledWith(expect.objectContaining({ timeout: 2_500 }))
    })
  })

  describe('an action cut short by the abort or by its own bound', () => {
    let now: MockInstance<() => number>
    let folder: string | undefined

    // The live read's answer for a target nothing blocks, with its box, after it armed the witness.
    const ARMED = {
      box: { x: 50, y: 100, width: 200, height: 40 },
      origin: { x: 0, y: 0 },
      visible: true,
      inert: false,
      disabled: false,
      scrolled: false,
      witness: true,
    }
    const BOX = { x: 50, y: 100, width: 200, height: 40 }
    const CANCELLED =
      'cancelled-before-input: the click was cut short before any input reached the page'
    const unknownFor = (verb: string) =>
      `outcome-unknown: the ${verb} was cut short after input may have reached the page; whether it took effect is not known`

    beforeEach(() => {
      now = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    })

    afterEach(async () => {
      now.mockRestore()
      mockLocator.evaluate.mockResolvedValue(undefined)
      mockLocator.click.mockResolvedValue(undefined)
      mockLocator.textContent.mockResolvedValue('hello world')
      mockLocator.setInputFiles.mockResolvedValue(undefined)
      mockPage.goto.mockResolvedValue(undefined)
      mockPage.waitForTimeout.mockResolvedValue(undefined)
      mockPage.waitForURL.mockResolvedValue(undefined)
      mockTextLocator.waitFor.mockResolvedValue(undefined)
      mockPage.screenshot.mockResolvedValue(Buffer.from('fake-screenshot'))
      mockPage.waitForSelector.mockResolvedValue(undefined)
      mockLocator.boundingBox.mockResolvedValue(BOX)
      if (folder !== undefined) await rm(folder, { recursive: true, force: true })
      folder = undefined
    })

    async function observeOne(role: string): Promise<void> {
      await adapter.setup({ platform: 'web' })
      mockLocator.ariaSnapshotJSON.mockResolvedValue([{ role, name: 'Field', ref: 'e1' }])
      await adapter.observe()
      vi.clearAllMocks()
    }

    function named(name: 'AbortError' | 'TimeoutError', message: string): Error {
      const error = new Error(message)
      error.name = name
      return error
    }

    // The live read answers `read`; the witness's read answers `count`, or throws it.
    function witnessAnswers(count: unknown, read: unknown = ARMED): void {
      mockLocator.evaluate.mockImplementation(async (fn: unknown) => {
        if (fn === readTargetState) return read
        if (fn === readInputWitness) {
          if (count instanceof Error) throw count
          return count
        }
        return undefined
      })
    }

    // The step is aborted while the call is in flight, and the call rejects as Playwright does once
    // the signal in its own options aborts. A call handed no signal fails at once.
    function abortedInFlight(
      mock: Mock,
      controller: AbortController,
      message: string,
      reason?: unknown,
    ): void {
      mock.mockImplementation((...args: unknown[]) => new Promise((_resolve, reject) => {
        const options = args[args.length - 1]
        const signal: unknown = options && typeof options === 'object'
          ? Reflect.get(options, 'signal')
          : undefined
        if (!(signal instanceof AbortSignal)) {
          reject(new Error('the call was handed no signal'))
          return
        }
        signal.addEventListener('abort', () => reject(named('AbortError', message)), { once: true })
        controller.abort(reason)
      }))
    }

    it('the witness is read for 1 000 ms at most', () => {
      expect(WITNESS_READ_TIMEOUT_MS).toBe(1_000)
    })

    const SIGNALLED_CALLS: Array<{
      role: string
      action: ActionsFor<'web'>
      method: keyof typeof mockLocator
      before?: unknown[]
    }> = [
      { role: 'button', action: { type: 'click', ref: asRef('e1') }, method: 'click' },
      { role: 'button', action: { type: 'click', ref: asRef('e1') }, method: 'boundingBox' },
      { role: 'button', action: { type: 'doubleClick', ref: asRef('e1') }, method: 'dblclick' },
      { role: 'button', action: { type: 'rightClick', ref: asRef('e1') }, method: 'click' },
      { role: 'button', action: { type: 'hover', ref: asRef('e1') }, method: 'hover' },
      { role: 'textbox', action: { type: 'focus', ref: asRef('e1') }, method: 'focus' },
      { role: 'textbox', action: { type: 'clearText', ref: asRef('e1') }, method: 'clear' },
      {
        role: 'combobox',
        action: { type: 'select', ref: asRef('e1'), value: 'CA' },
        method: 'selectOption',
        before: ['CA'],
      },
      { role: 'button', action: { type: 'copy', ref: asRef('e1') }, method: 'textContent' },
    ]

    for (const { role, action, method, before = [] } of SIGNALLED_CALLS) {
      it(`a ${action.type} hands the step's abort signal to its ${method} call`, async () => {
        await observeOne(role)
        const controller = new AbortController()

        const result = await adapter.execute(action, {
          remainingStepMs: 2_500,
          abortSignal: controller.signal,
        })

        expect(result.success).toBe(true)
        expect(mockLocator[method]).toHaveBeenCalledWith(
          ...before,
          expect.objectContaining({ timeout: 2_500, signal: controller.signal }),
        )
      })
    }

    it("a file upload hands the step's abort signal to its setInputFiles call", async () => {
      folder = await mkdtemp(join(tmpdir(), 'agent-qa-cut-short-'))
      const file = join(folder, 'upload.txt')
      await writeFile(file, 'made-up upload')
      await observeOne('button')
      const controller = new AbortController()

      await adapter.execute(
        { type: 'fileUpload', ref: asRef('e1'), files: [file] },
        { abortSignal: controller.signal },
      )

      expect(mockLocator.setInputFiles).toHaveBeenCalledWith(
        [file],
        expect.objectContaining({ timeout: ACTION_TIMEOUT_MS, signal: controller.signal }),
      )
    })

    const ABORTED_WITNESS: Array<{
      witness: string
      count: unknown
      error: string
      input: 'none' | 'sent' | 'unknown'
    }> = [
      { witness: 'counted nothing', count: 0, error: CANCELLED, input: 'none' },
      { witness: 'counted input', count: 3, error: unknownFor('click'), input: 'sent' },
      {
        witness: 'cannot be read',
        count: named('TimeoutError', 'locator.evaluate: Timeout 1000ms exceeded.'),
        error: unknownFor('click'),
        input: 'unknown',
      },
      { witness: 'answers no number', count: 'three', error: unknownFor('click'), input: 'unknown' },
    ]

    for (const { witness, count, error, input } of ABORTED_WITNESS) {
      it(`a click aborted in flight whose witness ${witness} reads by the abort with input ${input}`, async () => {
        await observeOne('button')
        witnessAnswers(count)
        const controller = new AbortController()
        abortedInFlight(mockLocator.click, controller, 'locator.click: The operation was aborted')

        const result = await adapter.execute(
          { type: 'click', ref: asRef('e1') },
          { abortSignal: controller.signal },
        )

        expect(result).toEqual({
          success: false,
          error,
          metadata: { cutShort: { by: 'abort', input } },
        })
        expect(mockLocator.evaluate).toHaveBeenCalledWith(
          readInputWitness,
          undefined,
          { timeout: WITNESS_READ_TIMEOUT_MS },
        )
        expect(mockPage.screenshot).not.toHaveBeenCalled()
        expect(mockLocator.boundingBox).not.toHaveBeenCalled()
      })
    }

    it("a click aborted with the abort's reason, the loop's own timeout object, gives the adapter's own sentence whole", async () => {
      await observeOne('button')
      witnessAnswers(0)
      const controller = new AbortController()
      abortedInFlight(
        mockLocator.click,
        controller,
        'locator.click: [object Object]',
        createTimeoutAbortReason('step', 5_000),
      )

      const result = await adapter.execute(
        { type: 'click', ref: asRef('e1') },
        { abortSignal: controller.signal },
      )

      expect(result.error).toBe(CANCELLED)
      expect(readCutShortMeta(result)).toEqual({ by: 'abort', input: 'none' })
    })

    it('a click aborted in flight whose check armed no witness reads outcome unknown without reading one', async () => {
      await observeOne('button')
      const { witness: _armed, ...unarmed } = ARMED
      witnessAnswers(0, unarmed)
      const controller = new AbortController()
      abortedInFlight(mockLocator.click, controller, 'locator.click: The operation was aborted')

      const result = await adapter.execute(
        { type: 'click', ref: asRef('e1') },
        { abortSignal: controller.signal },
      )

      expect(result.error).toBe(unknownFor('click'))
      expect(readCutShortMeta(result)).toEqual({ by: 'abort', input: 'unknown' })
      expect(mockLocator.evaluate).not.toHaveBeenCalledWith(
        readInputWitness,
        expect.anything(),
        expect.anything(),
      )
    })

    it('a click aborted in flight after the check scrolled says the page was scrolled', async () => {
      await observeOne('button')
      witnessAnswers(0, { ...ARMED, scrolled: true })
      const controller = new AbortController()
      abortedInFlight(mockLocator.click, controller, 'locator.click: The operation was aborted')

      const result = await adapter.execute(
        { type: 'click', ref: asRef('e1') },
        { abortSignal: controller.signal },
      )

      expect(result.metadata).toEqual({
        cutShort: { by: 'abort', input: 'none' },
        targetScrolled: true,
      })
    })

    const TIMED_OUT_WITNESS: Array<{
      witness: string
      count: unknown
      input: 'none' | 'sent' | 'unknown'
    }> = [
      { witness: 'counted input', count: 2, input: 'sent' },
      {
        witness: 'cannot be read',
        count: new Error('Target page, context or browser has been closed'),
        input: 'unknown',
      },
    ]

    it("a click that runs out of its own bound with no input fails with Playwright's message, its screenshot and box bounded", async () => {
      await observeOne('button')
      witnessAnswers(0)
      const message = 'locator.click: Timeout 10000ms exceeded.'
      mockLocator.click.mockRejectedValue(named('TimeoutError', message))

      const result = await adapter.execute(
        { type: 'click', ref: asRef('e1') },
        { remainingStepMs: 10_000 },
      )

      expect(result).toEqual({
        success: false,
        error: message,
        screenshot: Buffer.from('fake-screenshot'),
        boundingBox: BOX,
        metadata: { cutShort: { by: 'timeout', input: 'none' } },
      })
      expect(mockPage.screenshot).toHaveBeenCalledWith({ scale: 'css', timeout: 10_000 })
      expect(mockLocator.boundingBox).toHaveBeenCalledWith(
        expect.objectContaining({ timeout: 10_000 }),
      )
    })

    for (const { witness, count, input } of TIMED_OUT_WITNESS) {
      it(`a click that runs out of its own bound whose witness ${witness} reads outcome unknown`, async () => {
        await observeOne('button')
        witnessAnswers(count)
        mockLocator.click.mockRejectedValue(named('TimeoutError', 'locator.click: Timeout 30000ms exceeded.'))

        const result = await adapter.execute({ type: 'click', ref: asRef('e1') })

        expect(result.success).toBe(false)
        expect(result.error).toBe(unknownFor('click'))
        expect(readCutShortMeta(result)).toEqual({ by: 'timeout', input })
      })
    }

    it('a click that runs out of its own bound when the step has nothing left takes no screenshot and reads no box', async () => {
      await observeOne('button')
      witnessAnswers(0)
      mockLocator.click.mockImplementation(async () => {
        now.mockReturnValue(1_000 + 10_000)
        throw named('TimeoutError', 'locator.click: Timeout 10000ms exceeded.')
      })

      const result = await adapter.execute(
        { type: 'click', ref: asRef('e1') },
        { remainingStepMs: 10_000 },
      )

      expect(readCutShortMeta(result)).toEqual({ by: 'timeout', input: 'none' })
      expect(result.screenshot).toBeUndefined()
      expect(mockPage.screenshot).not.toHaveBeenCalled()
      expect(mockLocator.boundingBox).not.toHaveBeenCalled()
    })

    it('a click rejected with an error named AbortError while the signal is not aborted fails as any failure does', async () => {
      await observeOne('button')
      witnessAnswers(0)
      const controller = new AbortController()
      mockLocator.click.mockRejectedValue(named('AbortError', 'locator.click: aborted elsewhere'))

      const result = await adapter.execute(
        { type: 'click', ref: asRef('e1') },
        { abortSignal: controller.signal },
      )

      expect(result).toEqual({
        success: false,
        error: 'locator.click: aborted elsewhere',
        screenshot: Buffer.from('fake-screenshot'),
        boundingBox: BOX,
      })
      expect(mockPage.screenshot).toHaveBeenCalledWith({
        scale: 'css',
        timeout: ACTION_TIMEOUT_MS,
        signal: controller.signal,
      })
    })

    it("a file upload that fails with 3 000 ms left of the step hands its screenshot and its box read that time and the step's signal", async () => {
      folder = await mkdtemp(join(tmpdir(), 'agent-qa-cut-short-'))
      const file = join(folder, 'upload.txt')
      await writeFile(file, 'made-up upload')
      await observeOne('button')
      const controller = new AbortController()
      mockLocator.setInputFiles.mockRejectedValue(
        new Error('locator.setInputFiles: Error: Element is not an <input> element'),
      )

      const result = await adapter.execute(
        { type: 'fileUpload', ref: asRef('e1'), files: [file] },
        { remainingStepMs: 3_000, abortSignal: controller.signal },
      )

      expect(result).toEqual({
        success: false,
        error: 'locator.setInputFiles: Error: Element is not an <input> element',
        screenshot: Buffer.from('fake-screenshot'),
        boundingBox: BOX,
      })
      expect(mockPage.screenshot).toHaveBeenCalledWith({
        scale: 'css',
        timeout: 3_000,
        signal: controller.signal,
      })
      expect(mockLocator.boundingBox).toHaveBeenCalledWith({
        timeout: 3_000,
        signal: controller.signal,
      })
    })

    it('a file upload that fails with 3 000 ms left of the step, whose screenshot used all that was left, carries the screenshot and reads no box', async () => {
      folder = await mkdtemp(join(tmpdir(), 'agent-qa-cut-short-'))
      const file = join(folder, 'upload.txt')
      await writeFile(file, 'made-up upload')
      await observeOne('button')
      mockLocator.setInputFiles.mockRejectedValue(
        new Error('locator.setInputFiles: Error: Element is not an <input> element'),
      )
      mockPage.screenshot.mockImplementation(async () => {
        now.mockReturnValue(1_000 + 3_000)
        return Buffer.from('fake-screenshot')
      })

      const result = await adapter.execute(
        { type: 'fileUpload', ref: asRef('e1'), files: [file] },
        { remainingStepMs: 3_000 },
      )

      expect(result).toEqual({
        success: false,
        error: 'locator.setInputFiles: Error: Element is not an <input> element',
        screenshot: Buffer.from('fake-screenshot'),
      })
      const shotAt = mockPage.screenshot.mock.invocationCallOrder[0]
      expect(
        mockLocator.boundingBox.mock.invocationCallOrder.filter((order) => order > shotAt),
      ).toEqual([])
    })

    it("a file upload that fails with 3 000 ms left of the step hands its box read what is left after the screenshot and the step's signal", async () => {
      folder = await mkdtemp(join(tmpdir(), 'agent-qa-cut-short-'))
      const file = join(folder, 'upload.txt')
      await writeFile(file, 'made-up upload')
      await observeOne('button')
      const controller = new AbortController()
      mockLocator.setInputFiles.mockRejectedValue(
        new Error('locator.setInputFiles: Error: Element is not an <input> element'),
      )
      mockPage.screenshot.mockImplementation(async () => {
        now.mockReturnValue(1_000 + 1_000)
        return Buffer.from('fake-screenshot')
      })

      const result = await adapter.execute(
        { type: 'fileUpload', ref: asRef('e1'), files: [file] },
        { remainingStepMs: 3_000, abortSignal: controller.signal },
      )

      expect(result).toEqual({
        success: false,
        error: 'locator.setInputFiles: Error: Element is not an <input> element',
        screenshot: Buffer.from('fake-screenshot'),
        boundingBox: BOX,
      })
      expect(mockLocator.boundingBox).toHaveBeenCalledWith({
        timeout: 2_000,
        signal: controller.signal,
      })
    })

    it('a click that fails once the step has nothing left takes no screenshot and reads no box', async () => {
      await observeOne('button')
      witnessAnswers(0)
      mockLocator.click.mockImplementation(async () => {
        now.mockReturnValue(1_000 + 3_000)
        throw new Error('Element is not attached to the DOM')
      })

      const result = await adapter.execute(
        { type: 'click', ref: asRef('e1') },
        { remainingStepMs: 3_000 },
      )

      expect(result).toEqual({ success: false, error: 'Element is not attached to the DOM' })
      expect(mockPage.screenshot).not.toHaveBeenCalled()
      expect(mockLocator.boundingBox).not.toHaveBeenCalled()
    })

    it('a click whose screenshot the abort cuts stays a failed action with its own message', async () => {
      await observeOne('button')
      witnessAnswers(0)
      const controller = new AbortController()
      mockLocator.click.mockRejectedValue(new Error('Element is not attached to the DOM'))
      abortedInFlight(mockPage.screenshot, controller, 'page.screenshot: The operation was aborted')
      mockLocator.boundingBox.mockImplementation(async (options?: { signal?: AbortSignal }) => {
        if (options?.signal?.aborted) {
          throw named('AbortError', 'locator.boundingBox: The operation was aborted')
        }
        return BOX
      })

      const result = await adapter.execute(
        { type: 'click', ref: asRef('e1') },
        { abortSignal: controller.signal },
      )

      expect(result).toEqual({ success: false, error: 'Element is not attached to the DOM' })
      expect(mockPage.screenshot).toHaveBeenCalledWith({
        scale: 'css',
        timeout: ACTION_TIMEOUT_MS,
        signal: controller.signal,
      })
    })

    it('a click that fails after the check scrolled says the page was scrolled', async () => {
      await observeOne('button')
      witnessAnswers(0, { ...ARMED, scrolled: true })
      mockLocator.click.mockRejectedValue(new Error('Element is not attached to the DOM'))

      const result = await adapter.execute({ type: 'click', ref: asRef('e1') })

      expect(result).toEqual({
        success: false,
        error: 'Element is not attached to the DOM',
        screenshot: Buffer.from('fake-screenshot'),
        boundingBox: BOX,
        metadata: { targetScrolled: true },
      })
    })

    it('a click whose failure only says Timeout in its text fails as any failure does', async () => {
      await observeOne('button')
      witnessAnswers(2)
      mockLocator.click.mockRejectedValue(new Error('locator.click: Timeout 30000ms exceeded.'))

      const result = await adapter.execute({ type: 'click', ref: asRef('e1') })

      expect(result).toEqual({
        success: false,
        error: 'locator.click: Timeout 30000ms exceeded.',
        screenshot: Buffer.from('fake-screenshot'),
        boundingBox: BOX,
      })
    })

    it("a navigation that runs out fails with the rejection's own message and no cut-short block", async () => {
      await adapter.setup({ platform: 'web' })
      vi.clearAllMocks()
      mockPage.goto.mockRejectedValue(
        named('TimeoutError', 'page.goto: Timeout 120000ms exceeded.'),
      )

      const result = await adapter.execute({ type: 'navigate', to: 'url', url: 'https://example.com/slow' })

      expect(result).toEqual({
        success: false,
        error: 'page.goto: Timeout 120000ms exceeded.',
        screenshot: Buffer.from('fake-screenshot'),
        boundingBox: undefined,
      })
    })

    it('a navigation aborted while its call is in flight reads outcome unknown with no screenshot', async () => {
      await adapter.setup({ platform: 'web' })
      vi.clearAllMocks()
      const controller = new AbortController()
      abortedInFlight(mockPage.goto, controller, 'page.goto: [object Object]', createTimeoutAbortReason('step', 5_000))

      const result = await adapter.execute(
        { type: 'navigate', to: 'url', url: 'https://example.com/slow' },
        { abortSignal: controller.signal },
      )

      expect(result).toEqual({
        success: false,
        error: unknownFor('navigate'),
        metadata: { cutShort: { by: 'abort', input: 'unknown' } },
      })
      expect(mockPage.goto).toHaveBeenCalledWith('https://example.com/slow', {
        waitUntil: 'domcontentloaded',
        signal: controller.signal,
      })
      expect(mockPage.screenshot).not.toHaveBeenCalled()
    })

    it('a copy that runs out fails as it did, with no cut-short block', async () => {
      await observeOne('button')
      mockLocator.textContent.mockRejectedValue(
        named('TimeoutError', 'locator.textContent: Timeout 30000ms exceeded.'),
      )

      const result = await adapter.execute({ type: 'copy', ref: asRef('e1') })

      expect(result).toEqual({
        success: false,
        error: 'locator.textContent: Timeout 30000ms exceeded.',
        screenshot: Buffer.from('fake-screenshot'),
        boundingBox: BOX,
      })
    })

    it('a file upload that runs out fails as it did, with no cut-short block', async () => {
      folder = await mkdtemp(join(tmpdir(), 'agent-qa-cut-short-'))
      const file = join(folder, 'upload.txt')
      await writeFile(file, 'made-up upload')
      await observeOne('button')
      mockLocator.setInputFiles.mockRejectedValue(
        named('TimeoutError', 'locator.setInputFiles: Timeout 30000ms exceeded.'),
      )

      const result = await adapter.execute({ type: 'fileUpload', ref: asRef('e1'), files: [file] })

      expect(result).toEqual({
        success: false,
        error: 'locator.setInputFiles: Timeout 30000ms exceeded.',
        screenshot: Buffer.from('fake-screenshot'),
        boundingBox: BOX,
      })
    })

    it('an explicit wait that runs out keeps its own sentence', async () => {
      await adapter.setup({ platform: 'web' })
      mockTextLocator.waitFor.mockRejectedValue(
        named('TimeoutError', 'locator.waitFor: Timeout 3000ms exceeded.'),
      )

      const result = await adapter.execute({ type: 'waitFor', on: 'text', text: 'Saved', timeoutMs: 3_000 })

      expect(result).toEqual({
        success: false,
        error: 'waitFor: text "Saved" did not appear within 3000ms.',
      })
    })

    it('an explicit wait aborted in flight reads outcome unknown', async () => {
      await adapter.setup({ platform: 'web' })
      const controller = new AbortController()
      abortedInFlight(mockTextLocator.waitFor, controller, 'locator.waitFor: [object Object]')

      const result = await adapter.execute(
        { type: 'waitFor', on: 'text', text: 'Saved', timeoutMs: 3_000 },
        { abortSignal: controller.signal },
      )

      expect(result).toEqual({
        success: false,
        error: unknownFor('waitFor'),
        metadata: { cutShort: { by: 'abort', input: 'unknown' } },
      })
      expect(mockTextLocator.waitFor).toHaveBeenCalledWith({
        state: 'visible',
        timeout: 3_000,
        signal: controller.signal,
      })
    })

    const NO_USABLE_TIMEOUT =
      'waitFor: timeoutMs must be a finite number above 0. Nothing was waited for.'

    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      it(`an explicit wait given a timeout of ${String(timeoutMs)} on text is refused before any page call`, async () => {
        await adapter.setup({ platform: 'web' })
        vi.clearAllMocks()

        const result = await adapter.execute({ type: 'waitFor', on: 'text', text: 'Saved', timeoutMs })

        expect(result).toEqual({ success: false, error: NO_USABLE_TIMEOUT })
        expect(mockPage.getByText).not.toHaveBeenCalled()
        expect(mockTextLocator.waitFor).not.toHaveBeenCalled()
        expect(mockPage.waitForSelector).not.toHaveBeenCalled()
      })
    }

    it('an explicit wait given a timeout of 0 on text gone is refused before any page call', async () => {
      await adapter.setup({ platform: 'web' })
      vi.clearAllMocks()

      const result = await adapter.execute({ type: 'waitFor', on: 'gone', text: 'Saving', timeoutMs: 0 })

      expect(result).toEqual({ success: false, error: NO_USABLE_TIMEOUT })
      expect(mockPage.getByText).not.toHaveBeenCalled()
      expect(mockTextLocator.waitFor).not.toHaveBeenCalled()
      expect(mockPage.waitForSelector).not.toHaveBeenCalled()
    })

    it('an explicit wait given a timeout of 0 on a selector is refused before any page call', async () => {
      await adapter.setup({ platform: 'web' })
      vi.clearAllMocks()

      const result = await adapter.execute({
        type: 'waitFor',
        on: 'selector',
        selector: '#saved',
        timeoutMs: 0,
      })

      expect(result).toEqual({ success: false, error: NO_USABLE_TIMEOUT })
      expect(mockPage.getByText).not.toHaveBeenCalled()
      expect(mockTextLocator.waitFor).not.toHaveBeenCalled()
      expect(mockPage.waitForSelector).not.toHaveBeenCalled()
    })

    it('an explicit wait given 5 000 ms on text is handed 5 000 ms', async () => {
      await adapter.setup({ platform: 'web' })

      const result = await adapter.execute({ type: 'waitFor', on: 'text', text: 'Saved', timeoutMs: 5_000 })

      expect(result).toEqual({ success: true })
      expect(mockTextLocator.waitFor).toHaveBeenCalledWith({ state: 'visible', timeout: 5_000 })
    })

    it("a selector wait hands the step's abort signal to its waitForSelector call", async () => {
      await adapter.setup({ platform: 'web' })
      const controller = new AbortController()

      const result = await adapter.execute(
        { type: 'waitFor', on: 'selector', selector: '#saved', timeoutMs: 5_000 },
        { abortSignal: controller.signal },
      )

      expect(result).toEqual({ success: true })
      expect(mockPage.waitForSelector).toHaveBeenCalledWith('#saved', {
        timeout: 5_000,
        signal: controller.signal,
      })
    })

    it('a selector wait with no signal hands its waitForSelector call the timeout alone', async () => {
      await adapter.setup({ platform: 'web' })

      await adapter.execute({ type: 'waitFor', on: 'selector', selector: '#saved', timeoutMs: 5_000 })

      expect(mockPage.waitForSelector).toHaveBeenCalledWith('#saved', { timeout: 5_000 })
    })

    it('a selector wait aborted in flight reads outcome unknown', async () => {
      await adapter.setup({ platform: 'web' })
      const controller = new AbortController()
      abortedInFlight(mockPage.waitForSelector, controller, 'page.waitForSelector: [object Object]')

      const result = await adapter.execute(
        { type: 'waitFor', on: 'selector', selector: '#saved', timeoutMs: 5_000 },
        { abortSignal: controller.signal },
      )

      expect(result).toEqual({
        success: false,
        error: unknownFor('waitFor'),
        metadata: { cutShort: { by: 'abort', input: 'unknown' } },
      })
    })

    it('a waitForUrl aborted in flight reads outcome unknown', async () => {
      await adapter.setup({ platform: 'web', timeouts: { navigation: 5_000 } })
      const controller = new AbortController()
      abortedInFlight(mockPage.waitForURL, controller, 'page.waitForURL: [object Object]')

      const result = await adapter.execute(
        { type: 'waitForUrl', pattern: '**/dashboard**' },
        { abortSignal: controller.signal },
      )

      expect(result).toEqual({
        success: false,
        error: unknownFor('waitForUrl'),
        metadata: { cutShort: { by: 'abort', input: 'unknown' } },
      })
      expect(mockPage.waitForURL).toHaveBeenCalledWith('**/dashboard**', {
        timeout: 5_000,
        signal: controller.signal,
      })
    })
  })

  describe('execute — delay', () => {
    it('calls page.waitForTimeout with action.ms', async () => {
      await adapter.setup({ platform: 'web' })
      const result = await adapter.execute({ type: 'delay', ms: 1500 })
      expect(result.success).toBe(true)
      expect(mockPage.waitForTimeout).toHaveBeenCalledWith(1500)
    })

    it('a delay ends when the signal aborts and reports cancelled before input', async () => {
      await adapter.setup({ platform: 'web' })
      const controller = new AbortController()
      mockPage.waitForTimeout.mockImplementationOnce(() => {
        controller.abort(createTimeoutAbortReason('step', 5_000))
        return new Promise(() => undefined)
      })

      const result = await adapter.execute(
        { type: 'delay', ms: 60_000 },
        { abortSignal: controller.signal },
      )

      expect(result).toEqual({
        success: false,
        error: 'cancelled-before-input: the delay was cut short before any input reached the page',
        metadata: { cutShort: { by: 'abort', input: 'none' } },
      })
    })
  })

  describe('execute — waitForUrl', () => {
    it('calls page.waitForURL with the configured navigation timeout', async () => {
      await adapter.setup({ platform: 'web', timeouts: { navigation: 5_000 } })
      const result = await adapter.execute({ type: 'waitForUrl', pattern: '**/dashboard**' })
      expect(result.success).toBe(true)
      expect(mockPage.waitForURL).toHaveBeenCalledWith('**/dashboard**', { timeout: 5_000 })
    })

    it('returns success:false with helpful error message on timeout', async () => {
      mockPage.waitForURL.mockRejectedValueOnce(new Error('Timeout 5000ms exceeded'))
      await adapter.setup({ platform: 'web', timeouts: { navigation: 5_000 } })
      const result = await adapter.execute({ type: 'waitForUrl', pattern: '/dashboard' })
      expect(result.success).toBe(false)
      expect(result.error).toContain('URL pattern "/dashboard"')
      expect(result.error).toContain('within 5000ms')
      expect(result.error).toContain('**')
    })
  })

  describe('execute — fileUpload', () => {
    it('calls locator.setInputFiles after verifying files exist', async () => {
      vi.doMock('node:fs', () => ({ existsSync: vi.fn().mockReturnValue(true) }))
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'fileUpload', ref: asRef('e1'), files: ['/tmp/test.pdf'] })
      expect(result.success).toBe(true)
      const locator = mockLocator
      expect(locator.setInputFiles).toHaveBeenCalledWith(
        ['/tmp/test.pdf'],
        expect.objectContaining({ timeout: ACTION_TIMEOUT_MS }),
      )
    })

    it('returns error if file does not exist', async () => {
      vi.doMock('node:fs', () => ({ existsSync: vi.fn().mockReturnValue(false) }))
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'fileUpload', ref: asRef('e1'), files: ['/missing/file.pdf'] })
      expect(result.success).toBe(false)
      expect(result.error).toContain('File not found')
      expect(result.error).toContain('/missing/file.pdf')
    })
  })

  describe('execute — copy', () => {
    it('reads textContent, hands page.evaluate the clipboard write and the text, returns copied data', async () => {
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'copy', ref: asRef('e1') })
      expect(result.success).toBe(true)
      expect(result.data).toEqual({ copied: 'hello world' })
      expect(mockPage.evaluate).toHaveBeenCalledWith(writeClipboardText, 'hello world')
    })

    it('coalesces null textContent to empty string', async () => {
      const locator = mockLocator
      locator.textContent.mockResolvedValueOnce(null)
      await adapter.setup({ platform: 'web' })
      await adapter.observe()
      const result = await adapter.execute({ type: 'copy', ref: asRef('e1') })
      expect(result.success).toBe(true)
      expect(result.data).toEqual({ copied: '' })
    })
  })

})
