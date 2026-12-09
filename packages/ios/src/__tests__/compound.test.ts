import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Compound fill, scroll and openApp sequences against a call-logging mocked driver; no live Appium.

const IOS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT>
  <XCUIElementTypeApplication name="TestApp" label="TestApp" x="0" y="0" width="390" height="844">
    <XCUIElementTypeOther x="0" y="0" width="390" height="844">
      <XCUIElementTypeStaticText label="Welcome" x="50" y="100" width="290" height="40" enabled="true" />
      <XCUIElementTypeTextField label="Email" value="" x="50" y="180" width="290" height="44" enabled="true" />
      <XCUIElementTypeSecureTextField label="Password" value="" x="50" y="240" width="290" height="44" enabled="true" />
      <XCUIElementTypeButton label="Log In" x="50" y="320" width="290" height="50" enabled="true" />
    </XCUIElementTypeOther>
  </XCUIElementTypeApplication>
</AppiumAUT>`

const SCREENSHOT_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

// Last tapped point: the mock keyboard focus goes to the field whose rect contains it.
let lastTap: { x: number; y: number } | undefined

function createMockPointerAction() {
  const chain: Record<string, any> = {}
  chain.move = vi.fn().mockImplementation((p: { x: number; y: number }) => { lastTap = p; return chain })
  chain.down = vi.fn().mockReturnValue(chain)
  chain.up = vi.fn().mockReturnValue(chain)
  chain.pause = vi.fn().mockReturnValue(chain)
  chain.perform = vi.fn().mockResolvedValue(undefined)
  chain.toJSON = vi.fn().mockReturnValue({ type: 'pointer', actions: [] })
  return chain
}

// Ordered driver-call log so ordering/count pins survive implementation detail.
let calls: string[] = []

// Configurable re-read for the focused text-field element.
let fieldValueReturn: string
const FIELD_RECTS: Record<string, { x: number; y: number; width: number; height: number }> = {
  email: { x: 50, y: 180, width: 290, height: 44 },
  password: { x: 50, y: 240, width: 290, height: 44 },
}
function createMockElement(elementId: string) {
  return {
    elementId,
    isExisting: vi.fn().mockResolvedValue(true),
    setValue: vi.fn().mockImplementation((v: string) => { calls.push(`setValue:${v}`); return Promise.resolve() }),
    addValue: vi.fn().mockImplementation((v: string) => { calls.push(`addValue:${v}`); return Promise.resolve() }),
    clearValue: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn().mockImplementation((n: string) => {
      calls.push(`getAttr:${n}`)
      return Promise.resolve(n === 'value' ? fieldValueReturn : null)
    }),
    getValue: vi.fn().mockImplementation(() => { calls.push('getValue'); return Promise.resolve(fieldValueReturn) }),
  }
}
let mockElement: ReturnType<typeof createMockElement>
let mockSecureElement: ReturnType<typeof createMockElement>

// `mobile: listApps` returns a bundleId-keyed map with CFBundleName labels.
let listAppsReturn: Record<string, { CFBundleName?: string }>
let listAppsThrows: boolean
// The `mobile: deviceInfo` reply; undefined leaves the device type unknown.
let deviceInfoReturn: unknown
let isAppInstalledReturn: boolean

function createMockDriver() {
  const pointerAction = createMockPointerAction()
  return {
    getPageSource: vi.fn().mockImplementation(() => { calls.push('getPageSource'); return Promise.resolve(IOS_XML) }),
    getWindowSize: vi.fn().mockResolvedValue({ width: 390, height: 844 }),
    takeScreenshot: vi.fn().mockResolvedValue(SCREENSHOT_BASE64),
    deleteSession: vi.fn().mockResolvedValue(undefined),
    action: vi.fn().mockReturnValue(pointerAction),
    performActions: vi.fn().mockResolvedValue(undefined),
    releaseActions: vi.fn().mockResolvedValue(undefined),
    keys: vi.fn().mockImplementation((k: unknown) => { calls.push(`keys:${JSON.stringify(k)}`); return Promise.resolve() }),
    pause: vi.fn().mockResolvedValue(undefined),
    activateApp: vi.fn().mockImplementation((id: string) => { calls.push(`activateApp:${id}`); return Promise.resolve() }),
    terminateApp: vi.fn().mockResolvedValue(undefined),
    isAppInstalled: vi.fn().mockImplementation(() => { calls.push('isAppInstalled'); return Promise.resolve(isAppInstalledReturn) }),
    execute: vi.fn().mockImplementation((command: string, args?: unknown) => {
      calls.push(`execute:${command}:${JSON.stringify(args ?? null)}`)
      if (command === 'mobile: deviceInfo') return Promise.resolve(deviceInfoReturn)
      if (command === 'mobile: listApps') {
        if (listAppsThrows) return Promise.reject(new Error('listApps is only supported on real devices'))
        return Promise.resolve(listAppsReturn)
      }
      return Promise.resolve(undefined)
    }),
    deepLink: vi.fn().mockResolvedValue(undefined),
    url: vi.fn().mockRejectedValue(new Error('not supported')),
    $: vi.fn().mockImplementation(() => Promise.resolve(mockElement)),
    $$: vi.fn().mockImplementation((selector: string) => {
      if (selector === '-ios class chain:**/XCUIElementTypeTextField') return Promise.resolve([mockElement])
      if (selector === '-ios class chain:**/XCUIElementTypeSecureTextField') return Promise.resolve([mockSecureElement])
      return Promise.resolve([])
    }),
    getElementRect: vi.fn().mockImplementation((id: string) => Promise.resolve(FIELD_RECTS[id])),
    getActiveElement: vi.fn().mockImplementation(() => {
      const hit = Object.entries(FIELD_RECTS).find(([, r]) =>
        lastTap && lastTap.x >= r.x && lastTap.x <= r.x + r.width && lastTap.y >= r.y && lastTap.y <= r.y + r.height)
      return hit
        ? Promise.resolve({ 'element-6066-11e4-a52e-4f735a1b0f2d': hit[0] })
        : Promise.reject(new Error('no such element'))
    }),
    _pointerAction: pointerAction,
  }
}

vi.mock('webdriverio', () => ({ remote: vi.fn() }))

import { IOSPlatformAdapter } from '../adapter.js'
import { fakeAppiumStart } from './fixtures/fake-appium-start.js'

type ExecAction = Parameters<IOSPlatformAdapter['execute']>[0]

describe('IOSPlatformAdapter compound behaviors', () => {
  let adapter: IOSPlatformAdapter
  let mockDriver: ReturnType<typeof createMockDriver>

  beforeEach(async () => {
    vi.clearAllMocks()
    calls = []
    fieldValueReturn = ''
    listAppsReturn = {}
    listAppsThrows = false
    deviceInfoReturn = undefined
    isAppInstalledReturn = false
    lastTap = undefined
    mockElement = createMockElement('email')
    mockSecureElement = createMockElement('password')
    mockDriver = createMockDriver()
    const { remote } = await import('webdriverio')
    vi.mocked(remote).mockResolvedValue(mockDriver as any)
    adapter = new IOSPlatformAdapter({ startAppium: fakeAppiumStart().start })
  })

  afterEach(() => { vi.restoreAllMocks() })

  async function refFor(name: string): Promise<string> {
    const state = await adapter.observe()
    const el = state.elements.find(e => e.name === name)
    if (el?.ref === undefined) throw new Error(`test fixture: element "${name}" not observed`)
    return el.ref
  }

  describe('fill compound', () => {
    it('replace mode types then re-reads getAttribute("value") from the SAME handle', async () => {
      await adapter.setup({ platform: 'ios' })
      const ref = await refFor('Email')
      fieldValueReturn = 'user@test.com'
      calls.length = 0

      const result = await adapter.execute({ type: 'fill', ref, text: 'user@test.com', clearMode: 'replace', submit: false } as unknown as ExecAction)

      expect(result.success).toBe(true)
      expect(mockElement.getAttribute).toHaveBeenCalledWith('value')
      const typeIdx = calls.findIndex(c => c.startsWith('setValue:'))
      const readIdx = calls.indexOf('getAttr:value')
      expect(readIdx).toBeGreaterThan(typeIdx)
    })

    it('append mode captures prior getAttribute("value") BEFORE typing; expected = prior + typed', async () => {
      await adapter.setup({ platform: 'ios' })
      const ref = await refFor('Email')
      fieldValueReturn = 'abc'
      mockElement.addValue.mockImplementation((v: string) => {
        calls.push(`addValue:${v}`)
        fieldValueReturn = `abc${v}`
        return Promise.resolve()
      })
      calls.length = 0

      const result = await adapter.execute({ type: 'fill', ref, text: 'XYZ', clearMode: 'append', submit: false } as unknown as ExecAction)

      expect(result.success).toBe(true)
      const priorReadIdx = calls.indexOf('getAttr:value')
      const typeIdx = calls.findIndex(c => c.startsWith('addValue:') || c.startsWith('setValue:'))
      expect(priorReadIdx).toBeGreaterThanOrEqual(0)
      expect(priorReadIdx).toBeLessThan(typeIdx)
      expect(result.metadata?.fillReread).toMatchObject({ expected: 'abcXYZ' })
      expect(result.metadata?.fillVerdict).toEqual({ verb: 'fill', verdict: 'exact' })
    })

    it('secure field (XCUIElementTypeSecureTextField) verdicts on non-emptiness only; raw value absent from result', async () => {
      await adapter.setup({ platform: 'ios' })
      const ref = await refFor('Password')
      fieldValueReturn = '•••••••' // masked bullets — length may not equal typed length

      const result = await adapter.execute({ type: 'fill', ref, text: 'topSecretPw', clearMode: 'replace', submit: false } as unknown as ExecAction)

      expect(result.success).toBe(true)
      expect(result.metadata?.fillReread).toBeDefined()
      expect(result.metadata?.fillVerdict).toEqual({ verb: 'fill', verdict: 'unverified', secure: true })
      expect(JSON.stringify(result)).not.toContain('topSecretPw')
    })

    it('mismatch yields success:false + error + fillReread meta, single-shot typing', async () => {
      await adapter.setup({ platform: 'ios' })
      const ref = await refFor('Email')
      fieldValueReturn = 'wrong'

      const result = await adapter.execute({ type: 'fill', ref, text: 'intended', clearMode: 'replace', submit: false } as unknown as ExecAction)

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/reads .* after typing .* re-observe and retry/i)
      expect(result.metadata).toEqual({
        fillReread: { expected: 'intended', actual: 'wrong' },
        fillVerdict: { verb: 'fill', verdict: 'mismatch' },
      })
      expect(mockElement.setValue).toHaveBeenCalledTimes(1)
    })

    it('submit=true delivers a return/newline AFTER the re-read (loosely pinned)', async () => {
      await adapter.setup({ platform: 'ios' })
      const ref = await refFor('Email')
      fieldValueReturn = 'hello'
      calls.length = 0

      await adapter.execute({ type: 'fill', ref, text: 'hello', clearMode: 'replace', submit: true } as unknown as ExecAction)

      const isReturnPayload = (c: string) => /\\n|\\uE007|return|enter/i.test(c)
      const readIdx = calls.indexOf('getAttr:value')
      const submitIdx = calls.findIndex(c => (c.startsWith('keys:') || c.startsWith('execute:')) && isReturnPayload(c))
      expect(submitIdx).toBeGreaterThanOrEqual(0)
      expect(submitIdx).toBeGreaterThan(readIdx)
    })
  })

  describe('scroll untilVisible escapes or refuses a hostile predicate target', () => {
    it('tries native mobile: scroll with a CONTAINS predicateString FIRST', async () => {
      await adapter.setup({ platform: 'ios' })
      await adapter.observe()

      const result = await adapter.execute({
        type: 'scroll', mode: 'untilVisible', text: 'Settings', direction: 'down', maxSwipes: 4, retryOpposite: true,
      } as unknown as ExecAction)

      expect(result.success).toBe(true)
      const scrollCall = mockDriver.execute.mock.calls.find(c => c[0] === 'mobile: scroll')
      expect(scrollCall).toBeDefined()
      expect(String((scrollCall![1] as any).predicateString)).toMatch(/CONTAINS/)
      expect(result.metadata?.scrollUntilVisible).toBeDefined()
    })

    it('escapes quote/backslash in a hostile target inside the predicateString', async () => {
      await adapter.setup({ platform: 'ios' })
      await adapter.observe()

      await adapter.execute({
        type: 'scroll', mode: 'untilVisible', text: 'He said "hi" \\', direction: 'down', maxSwipes: 4, retryOpposite: false,
      } as unknown as ExecAction)

      const scrollCall = mockDriver.execute.mock.calls.find(c => c[0] === 'mobile: scroll')
      expect(scrollCall).toBeDefined()
      const predicate = String((scrollCall![1] as any).predicateString)
      expect(predicate).toContain('\\"')
    })

    it('rejects a control-character target with a structured error, never interpolating it', async () => {
      await adapter.setup({ platform: 'ios' })
      await adapter.observe()

      const hostile = `evil${String.fromCharCode(1)}break`
      const result = await adapter.execute({
        type: 'scroll', mode: 'untilVisible', text: hostile, direction: 'down', maxSwipes: 4, retryOpposite: false,
      } as unknown as ExecAction)

      expect(result.success).toBe(false)
      const scrollCall = mockDriver.execute.mock.calls.find(c => c[0] === 'mobile: scroll')
      expect(scrollCall).toBeUndefined()
    })
  })

  describe('iOS scroll signals', () => {
    type Primitives = { swipeOnce(direction: string, ref?: string): Promise<string> }
    const primitivesOf = (a: IOSPlatformAdapter): Promise<Primitives> =>
      (a as unknown as { buildIOSScrollPrimitives(d: string, m: number): Promise<Primitives> })
        .buildIOSScrollPrimitives('down', 0)
    const WITH_SETTINGS = IOS_XML.replace('label="Welcome"', 'label="Settings"')

    it('swipeOnce always reports unknown', async () => {
      await adapter.setup({ platform: 'ios' })
      await adapter.observe()
      const p = await primitivesOf(adapter)
      for (const direction of ['down', 'up', 'left', 'right']) {
        expect(await p.swipeOnce(direction)).toBe('unknown')
      }
      expect(mockDriver._pointerAction.perform).toHaveBeenCalledTimes(4)
    })

    it('toEnd ends unresolved at the cap', async () => {
      await adapter.setup({ platform: 'ios' })
      await adapter.observe()

      const result = await adapter.execute({
        type: 'scroll', mode: 'direction', direction: 'down', amount: 'toEnd', retryOpposite: false,
      } as unknown as ExecAction)

      expect(result.success).toBe(true)
      expect(mockDriver._pointerAction.perform).toHaveBeenCalledTimes(20)
      expect(result.metadata?.scrollUntilVisible).toEqual({ swipes: 20, reversedOnce: false, outcome: 'unresolved', endedBy: 'max-swipes' })
    })

    it('untilVisible finds the target only by the visibility probe', async () => {
      await adapter.setup({ platform: 'ios' })
      await adapter.observe()
      // The native rung resolves OK (WDA always does) but the target is not on screen: not found yet.
      let reads = 0
      mockDriver.getPageSource.mockImplementation(() => {
        reads += 1
        return Promise.resolve(reads >= 4 ? WITH_SETTINGS : IOS_XML)
      })

      const result = await adapter.execute({
        type: 'scroll', mode: 'untilVisible', text: 'Settings', direction: 'down', maxSwipes: 5, retryOpposite: false,
      } as unknown as ExecAction)

      expect(result.metadata?.scrollUntilVisible).toEqual({ swipes: 2, reversedOnce: false, outcome: 'found', endedBy: 'target-visible' })

      mockDriver.getPageSource.mockImplementation(() => Promise.resolve(IOS_XML))
      const never = await adapter.execute({
        type: 'scroll', mode: 'untilVisible', text: 'Settings', direction: 'down', maxSwipes: 2, retryOpposite: false,
      } as unknown as ExecAction)
      expect(never.metadata?.scrollUntilVisible).toEqual({ swipes: 2, reversedOnce: false, outcome: 'unresolved', endedBy: 'max-swipes' })
    })

    it('native search sends predicateString without direction', async () => {
      await adapter.setup({ platform: 'ios' })
      await adapter.observe()

      await adapter.execute({
        type: 'scroll', mode: 'untilVisible', text: 'Settings', direction: 'up', maxSwipes: 1, retryOpposite: false,
      } as unknown as ExecAction)

      const scrollCalls = mockDriver.execute.mock.calls.filter(c => c[0] === 'mobile: scroll')
      expect(scrollCalls).toHaveLength(1)
      const args = scrollCalls[0][1] as Record<string, unknown>
      expect(Object.keys(args)).toEqual(['predicateString'])
      expect(String(args.predicateString)).toMatch(/CONTAINS/)
    })
  })

  describe('a scroll inside a container the adapter does not know', () => {
    const searchesSent = () => mockDriver.execute.mock.calls.filter(c => c[0] === 'mobile: scroll')

    async function unknownContainer(): Promise<string> {
      await adapter.setup({ platform: 'ios' })
      const state = await adapter.observe()
      const ref = 'e999'
      expect(state.elements.some(e => e.ref === ref)).toBe(false)
      return ref
    }

    const scrollTo = (text: string, ref: string) => adapter.execute({
      type: 'scroll', mode: 'untilVisible', text, direction: 'down', maxSwipes: 4, retryOpposite: false, ref,
    } as unknown as ExecAction)

    it('fails before the search is sent when the text is not on the screen', async () => {
      const ref = await unknownContainer()

      const result = await scrollTo('Settings', ref)

      expect(result.success).toBe(false)
      expect(result.error).toContain('Unknown ref "e999"')
      expect(searchesSent()).toEqual([])
      expect(mockDriver._pointerAction.perform).not.toHaveBeenCalled()
    })

    it('finds a text that is already on the screen and sends nothing', async () => {
      const ref = await unknownContainer()

      const result = await scrollTo('Log In', ref)

      expect(result.success).toBe(true)
      expect(result.metadata?.scrollUntilVisible).toEqual({ swipes: 0, reversedOnce: false, outcome: 'found', endedBy: 'target-visible' })
      expect(searchesSent()).toEqual([])
      expect(mockDriver._pointerAction.perform).not.toHaveBeenCalled()
    })
  })

  describe('openApp resolution', () => {
    it('success lane: resolves a CFBundleName label and launches via activateApp(resolvedId) with metadata', async () => {
      listAppsReturn = {
        'com.apple.mobilecal': { CFBundleName: 'Calendar' },
        'com.apple.Preferences': { CFBundleName: 'Settings' },
      }
      await adapter.setup({ platform: 'ios' })

      const result = await adapter.execute({ type: 'openApp', appName: 'Calendar' } as unknown as ExecAction)

      expect(result.success).toBe(true)
      expect(mockDriver.activateApp).toHaveBeenCalledWith('com.apple.mobilecal')
      expect(result.metadata?.openApp).toMatchObject({ resolvedId: 'com.apple.mobilecal' })
    })

    it('simulator lane: appName on a simulator returns a structured error recommending an exact bundleId without asking for listApps', async () => {
      deviceInfoReturn = { isSimulator: true }
      await adapter.setup({ platform: 'ios' })

      const result = await adapter.execute({ type: 'openApp', appName: 'Calendar' } as unknown as ExecAction)

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/bundleId/i)
      expect(mockDriver.execute.mock.calls.some(c => c[0] === 'mobile: listApps')).toBe(false)
    })

    it('unknown device type: a listApps that throws leaves appName with the same bundleId advice', async () => {
      listAppsThrows = true
      await adapter.setup({ platform: 'ios' })

      const result = await adapter.execute({ type: 'openApp', appName: 'Calendar' } as unknown as ExecAction)

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/bundleId/i)
    })

    it('explicit {bundleId} on a simulator: invalid bundle NEVER yields success true', async () => {
      deviceInfoReturn = { isSimulator: true }
      isAppInstalledReturn = false
      await adapter.setup({ platform: 'ios' })

      const result = await adapter.execute({ type: 'openApp', bundleId: 'com.not.installed' } as unknown as ExecAction)

      expect(result.success).toBe(false)
      expect(result.error).toContain('com.not.installed')
    })

    it('session cache: mobile: listApps executed exactly once across two resolutions', async () => {
      listAppsReturn = {
        'com.apple.mobilecal': { CFBundleName: 'Calendar' },
        'com.apple.Preferences': { CFBundleName: 'Settings' },
      }
      await adapter.setup({ platform: 'ios' })

      await adapter.execute({ type: 'openApp', appName: 'Calendar' } as unknown as ExecAction)
      await adapter.execute({ type: 'openApp', appName: 'Settings' } as unknown as ExecAction)

      const listCount = mockDriver.execute.mock.calls.filter(c => c[0] === 'mobile: listApps').length
      expect(listCount).toBe(1)
    })
  })
})
