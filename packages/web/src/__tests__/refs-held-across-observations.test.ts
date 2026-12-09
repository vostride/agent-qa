import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import type { Action, ElementInfo, ScreenState } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import type { SessionRefs } from '../session-refs.js'
import { letterPage, startRefPages, type HostPage, type RefPages } from './fixtures/ref-pages.js'

const ARCHIVE_PAGE = `<!doctype html><html><head><script>
  window.__clicks = []
  window.addNewAbove = () => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = 'New'
    button.onclick = () => window.__clicks.push('New')
    const archive = document.getElementById('archive')
    archive.parentElement.insertBefore(button, archive)
  }
</script></head><body><main>
  <h1>Messages</h1>
  <button type="button" id="archive" onclick="window.__clicks.push('Archive')">Archive</button>
</main></body></html>`

interface ArchivePage {
  __clicks: string[]
  addNewAbove: () => void
}

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function open(html: string): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  await created.getPage()!.setContent(html)
  return created
}

function button(state: ScreenState, name: string): ElementInfo {
  const found = state.elements.find(e => e.role === 'button' && e.name === name)
  if (found === undefined) throw new Error(`the observation holds no ${name} button`)
  return found
}

function numberOf(ref: string): number {
  return Number(ref.slice(1))
}

describe('refs a caller holds across observations', () => {
  it('a ref held from an earlier observation reaches the element it was issued for', async () => {
    const web = await open(ARCHIVE_PAGE)
    const page = web.getPage()!
    const session = createCtrlSession(web)

    const first = await session.observe()
    const firstRefs = first.state.elements.map(e => e.ref!)
    expect(firstRefs).toEqual(firstRefs.map((_, i) => `e${i + 1}`))
    const archive = button(first.state, 'Archive').ref

    await page.evaluate(() => (globalThis as unknown as ArchivePage).addNewAbove())
    const second = await session.observe()

    expect(button(second.state, 'Archive').ref).toBe(archive)
    const added = button(second.state, 'New').ref!
    expect(firstRefs).not.toContain(added)
    expect(numberOf(added)).toBeGreaterThan(Math.max(...firstRefs.map(numberOf)))

    const result = await session.dispatch({ type: 'click', ref: archive } as Action, {
      decidedBy: 'caller',
      screen: second.state,
    })

    expect(result.status).toBe('dispatched')
    const clicks = await page.evaluate(() => (globalThis as unknown as ArchivePage).__clicks)
    expect(clicks).toEqual(['Archive'])
  })
})

let pages: RefPages

beforeAll(async () => {
  pages = await startRefPages()
}, 60_000)

afterAll(async () => {
  await pages.close()
}, 60_000)

function sessionRefsOf(web: WebPlatformAdapter): SessionRefs {
  return (web as unknown as { sessionRefs: SessionRefs }).sessionRefs
}

function refsOf(state: ScreenState): string[] {
  return state.elements.flatMap(e => (e.ref === undefined ? [] : [e.ref]))
}

// The refs of the elements in the main frame, or in any other frame, as the session issued them.
function refsIn(web: WebPlatformAdapter, state: ScreenState, where: 'main' | 'child'): string[] {
  const refs = sessionRefsOf(web)
  return refsOf(state).filter(ref => (refs.entryOf(ref)?.frame === '') === (where === 'main'))
}

function nativeRefOf(web: WebPlatformAdapter, ref: string | undefined): string | undefined {
  return ref === undefined ? undefined : sessionRefsOf(web).entryOf(ref)?.nativeRef
}

describe('refs across documents whose native refs repeat', () => {
  it('after a first document of about:blank, the served page that replaces it gets a number never issued before for each of its elements', async () => {
    const web = await open(letterPage('a'))
    const page = web.getPage()!
    const session = createCtrlSession(web)

    const first = await session.observe()
    const firstPay = button(first.state, 'Pay').ref
    await page.goto(pages.url('/b'), { waitUntil: 'load' })
    const second = await session.observe()
    const secondPay = button(second.state, 'Pay').ref

    expect(nativeRefOf(web, secondPay)).toBe(nativeRefOf(web, firstPay))
    expect(refsOf(second.state).length).toBeGreaterThan(0)
    expect(refsOf(second.state).filter(ref => refsOf(first.state).includes(ref))).toEqual([])
  })

  it("an iframe's second document, with the same buttons, gets new numbers for its elements while the host's elements keep theirs", async () => {
    const web = await open('')
    const page = web.getPage()!
    await page.goto(pages.url('/host'), { waitUntil: 'load' })
    await page.frameLocator('#inner').getByRole('button', { name: 'Pay' }).waitFor()
    const session = createCtrlSession(web)

    const first = await session.observe()
    const firstInner = refsIn(web, first.state, 'child')
    const firstPay = button(first.state, 'Pay').ref

    const frame = page.frame({ url: /\/inner-a$/ })!
    await page.evaluate(path => (globalThis as unknown as HostPage).loadInner(path), '/inner-b')
    await frame.waitForURL(/\/inner-b$/)
    await frame.getByRole('button', { name: 'Pay' }).waitFor()
    const second = await session.observe()
    const secondInner = refsIn(web, second.state, 'child')
    const secondPay = button(second.state, 'Pay').ref

    // The iframe node is no element of the state; its native ref is the key of the frame it holds.
    const frameOf = (ref: string | undefined) =>
      ref === undefined ? undefined : sessionRefsOf(web).entryOf(ref)?.frame
    expect(frameOf(firstPay)).toMatch(/^e\d+$/)
    expect(frameOf(secondPay)).toBe(frameOf(firstPay))
    expect(refsIn(web, second.state, 'main')).toEqual(refsIn(web, first.state, 'main'))
    expect(secondInner).toHaveLength(firstInner.length)
    expect(secondInner.length).toBeGreaterThan(0)
    expect(nativeRefOf(web, secondPay)).toBe(nativeRefOf(web, firstPay))
    expect(secondInner.filter(ref => refsOf(first.state).includes(ref))).toEqual([])
  })

  it('a page observed again with nothing changed keeps every ref', async () => {
    const web = await open('')
    await web.getPage()!.goto(pages.url('/a'), { waitUntil: 'load' })
    const session = createCtrlSession(web)

    const first = await session.observe()
    const second = await session.observe()

    expect(refsOf(first.state).length).toBeGreaterThan(0)
    expect(refsOf(second.state)).toEqual(refsOf(first.state))
  })
})
