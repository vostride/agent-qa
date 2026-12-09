import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import type { PlannerConfig } from '@vostride/agent-qa-runner'
import { readBindingOutcomeMeta } from '@vostride/agent-qa-schema'
import type { Action, ElementInfo, ScreenState } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import type { SessionRefs } from '../session-refs.js'
import {
  letterPage,
  ROWS_PAGE,
  startRefPages,
  type HostPage,
  type RefPages,
  type RowsPage,
} from './fixtures/ref-pages.js'
import {
  act,
  refFor,
  runScriptedStep,
  scriptedPlanner,
  scriptedVerifier,
} from './fixtures/scripted-loop.js'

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

const LIMITS: PlannerConfig = { maxActions: 30, maxPlanningTurns: 30, previousStepCount: 0 }

function onRows(web: WebPlatformAdapter, change: 'reorderRows' | 'rerenderRows' | 'advance') {
  return web.getPage()!.evaluate((name) => {
    ;(globalThis as unknown as RowsPage)[name]()
  }, change)
}

function rowClicks(web: WebPlatformAdapter): Promise<string[]> {
  return web.getPage()!.evaluate(() => (globalThis as unknown as RowsPage).__clicks)
}

function deleteRefs(state: ScreenState): string[] {
  return state.elements.flatMap(e =>
    e.role === 'button' && e.name === 'Delete' && e.ref !== undefined ? [e.ref] : [])
}

function click(web: WebPlatformAdapter, ref: string) {
  return web.execute({ type: 'click', ref } as never)
}

describe('a held ref while its element lives in its document', () => {
  it('a page observed five times with nothing changed gives every element the same ref each time', async () => {
    const web = await open(ROWS_PAGE)

    const observed: string[][] = []
    for (let i = 0; i < 5; i++) observed.push(refsOf(await web.observe()))

    expect(observed[0]!.length).toBeGreaterThan(0)
    for (const refs of observed) expect(refs).toEqual(observed[0])
  })

  it('an observation that settles over several polls gives every element the ref a single observe gave it', async () => {
    const web = await open(ROWS_PAGE)
    const plain = refsOf(await web.observe())
    const polls = vi.spyOn(web, 'observe')

    const settled = await createCtrlSession(web).observe({ settle: { maxPolls: 5, intervalMs: 0 } })

    expect(polls.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(settled.settled).toBe(true)
    expect(refsOf(settled.state)).toEqual(plain)
  })

  it("the ref a planner takes from the screen the loop's settle polls settled on is the ref held before the step, and its click lands", async () => {
    const web = await open(ROWS_PAGE)
    const held = refFor(await web.observe(), 'button', 'Delete', 1)
    const planner = scriptedPlanner([
      (screen) => act(
        {
          type: 'click',
          ref: refFor(screen, 'button', 'Delete', 1),
          target: { role: 'button', name: 'Delete', row: 'Invoice 2' },
        },
        true,
        'Delete the second invoice',
      ),
    ])

    const run = await runScriptedStep({
      adapter: web,
      instruction: 'Delete the second invoice',
      planner,
      verifier: scriptedVerifier(() => ({ pass: true, reason: 'the click landed' })),
      plannerConfig: LIMITS,
    })

    expect((planner.planned[0]!.action as { ref?: string }).ref).toBe(held)
    expect(run.executed).toHaveLength(1)
    expect(run.result.status).toBe('passed')
    expect(await rowClicks(web)).toEqual(['Invoice 2'])
  }, 90_000)

  it('after same-label rows are reordered each Delete keeps its ref, and a click through a held ref is recorded by the row it was issued for', async () => {
    const web = await open(ROWS_PAGE)
    const before = deleteRefs(await web.observe())
    expect(before).toHaveLength(3)
    const second = before[1]!

    await onRows(web, 'reorderRows')
    const after = deleteRefs(await web.observe())
    const result = await click(web, second)

    expect(after).toEqual([before[1], before[2], before[0]])
    expect(result.success).toBe(true)
    expect(readBindingOutcomeMeta(result)).toBeUndefined()
    expect(await rowClicks(web)).toEqual(['Invoice 2'])
  })

  it('after the rows are re-rendered with the same content a held ref is refused as an element that is gone, and each new Delete has a number never issued before', async () => {
    const web = await open(ROWS_PAGE)
    const first = await web.observe()
    const second = deleteRefs(first)[1]!

    await onRows(web, 'rerenderRows')
    const fresh = deleteRefs(await web.observe())
    const result = await click(web, second)

    expect(fresh).toHaveLength(3)
    for (const ref of fresh) {
      expect(numberOf(ref)).toBeGreaterThan(Math.max(...refsOf(first).map(numberOf)))
    }
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^binding-lost:/)
    expect(readBindingOutcomeMeta(result)).toEqual({
      outcome: 'binding-lost',
      ref: second,
      inputSent: false,
    })
    expect(await rowClicks(web)).toEqual([])
  })

  it('a button whose name was advanced between observation and dispatch is refused with nothing clicked', async () => {
    const web = await open(ROWS_PAGE)
    const refresh = refFor(await web.observe(), 'button', 'Refresh (0)')

    await onRows(web, 'advance')
    const result = await click(web, refresh)

    expect(result.success).toBe(false)
    expect(readBindingOutcomeMeta(result)).toEqual({
      outcome: 'binding-lost',
      ref: refresh,
      inputSent: false,
    })
    expect(await rowClicks(web)).toEqual([])
  })

  it('a button whose name did not move between observation and dispatch is clicked', async () => {
    const web = await open(ROWS_PAGE)
    const refresh = refFor(await web.observe(), 'button', 'Refresh (0)')

    const result = await click(web, refresh)

    expect(result.success).toBe(true)
    expect(readBindingOutcomeMeta(result)).toBeUndefined()
    expect(await rowClicks(web)).toEqual(['Refresh'])
  })

  it('a button with a fixed label over text that was advanced is clicked', async () => {
    const web = await open(ROWS_PAGE)
    const sync = refFor(await web.observe(), 'button', 'Sync now')

    await onRows(web, 'advance')
    const result = await click(web, sync)

    expect(result.success).toBe(true)
    expect(readBindingOutcomeMeta(result)).toBeUndefined()
    expect(await rowClicks(web)).toEqual(['Sync'])
  })

  it('after cleanup, a setup on the same adapter object observes its first screen from e1', async () => {
    const web = await open(ROWS_PAGE)
    const first = refsOf(await web.observe())
    await onRows(web, 'rerenderRows')
    const second = refsOf(await web.observe())
    expect(Math.max(...second.map(numberOf))).toBeGreaterThan(first.length)

    await web.cleanup()
    await web.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
    await web.getPage()!.setContent(ROWS_PAGE)
    const again = refsOf(await web.observe())

    expect(again).toEqual(first)
    expect(again).toEqual(again.map((_, i) => `e${String(i + 1)}`))
  })

  it("after a member's leaks are undone a ref issued before still reaches its element, and a new element takes a higher number", async () => {
    const web = await open(ARCHIVE_PAGE)
    const page = web.getPage()!
    const first = await web.observe()
    const archive = button(first, 'Archive').ref!
    const armed = await web.execute({ type: 'handleDialog', accept: true } as never)
    expect(armed.success).toBe(true)

    expect(await web.undoMemberLeaks()).toEqual({ notUndone: [] })
    await page.evaluate(() => (globalThis as unknown as ArchivePage).addNewAbove())
    const second = await web.observe()
    const result = await click(web, archive)

    expect(button(second, 'Archive').ref).toBe(archive)
    expect(numberOf(button(second, 'New').ref!)).toBeGreaterThan(
      Math.max(...refsOf(first).map(numberOf)),
    )
    expect(result.success).toBe(true)
    expect(await page.evaluate(() => (globalThis as unknown as ArchivePage).__clicks)).toEqual([
      'Archive',
    ])
  })
})
