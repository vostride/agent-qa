import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Page } from 'playwright-core'
import { createCtrlSession, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import type { PlannerConfig } from '@vostride/agent-qa-runner'
import type { ScreenState, ScreenTab } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import { startRefPages, type RefPages } from './fixtures/ref-pages.js'
import {
  act,
  giveUp,
  refFor,
  runScriptedStep,
  scriptedPlanner,
  scriptedVerifier,
} from './fixtures/scripted-loop.js'

const LIMITS: PlannerConfig = { maxActions: 30, maxPlanningTurns: 30, previousStepCount: 0 }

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

function tabsOf(web: WebPlatformAdapter): Page[] {
  return web.getPage()!.context().pages()
}

async function openTab(web: WebPlatformAdapter, path: string): Promise<Page> {
  const result = await web.execute({ type: 'tab', action: 'new', url: pages.url(path) })
  expect(result.success).toBe(true)
  return web.getPage()!
}

// Clicks the opener's control through its ref and waits, on the context, for the page it opens.
async function openThrough(web: WebPlatformAdapter, ref: string): Promise<Page> {
  const [popup, result] = await Promise.all([
    web.getPage()!.context().waitForEvent('page'),
    web.execute({ type: 'click', ref: ref as never }),
  ])
  expect(result.success).toBe(true)
  return popup
}

// The tree's lines from `Tabs:` to its end.
function tabBlock(state: ScreenState): string[] {
  const lines = state.tree.split('\n')
  const at = lines.indexOf('Tabs:')
  if (at === -1) throw new Error(`the tree has no tab block:\n${state.tree}`)
  return lines.slice(at)
}

// The index an entry prints, read back from its line.
function printedIndexOf(state: ScreenState, title: string): number {
  const line = tabBlock(state).find((entry) => entry.includes(` ${JSON.stringify(title)} `))
  const index = line?.match(/^ {2}(\d+)\./)?.[1]
  if (index === undefined) throw new Error(`no tab entry titled ${title}:\n${state.tree}`)
  return Number(index)
}

function setTitle(page: Page, title: string): Promise<void> {
  return page.evaluate((next) => {
    ;(globalThis as unknown as { document: { title: string } }).document.title = next
  }, title)
}

describe('the tabs a web observation lists', () => {
  it("lists the one tab as the tree's last block, acting, with its title and address, and carries the same facts", async () => {
    const web = await open('/a')
    const state = await web.observe()
    const url = pages.url('/a')

    expect(state.tree.split('\n').slice(-2)).toEqual(['Tabs:', `  0. [acting] "a" "${url}"`])
    expect(state.tabs).toEqual<ScreenTab[]>([{ index: 0, title: 'a', url, acting: true }])
  }, 60_000)

  it('lists a second tab the tab tool opened, and marks it acting', async () => {
    const web = await open('/a')
    await openTab(web, '/b')
    const state = await web.observe()

    expect(tabBlock(state)).toEqual([
      'Tabs:',
      `  0. "a" "${pages.url('/a')}"`,
      `  1. [acting] "b" "${pages.url('/b')}"`,
    ])
    expect(state.tabs?.map(({ index, acting }) => ({ index, acting }))).toEqual([
      { index: 0, acting: false },
      { index: 1, acting: true },
    ])
  }, 60_000)

  it('makes the entry acting that the tab tool switches to by the index its line prints', async () => {
    const web = await open('/a')
    await openTab(web, '/b')
    const index = printedIndexOf(await web.observe(), 'a')

    const switched = await web.execute({ type: 'tab', action: 'switch', index })
    expect(switched.success).toBe(true)
    const state = await web.observe()

    expect(index).toBe(0)
    expect(tabBlock(state)).toEqual([
      'Tabs:',
      `  0. [acting] "a" "${pages.url('/a')}"`,
      `  1. "b" "${pages.url('/b')}"`,
    ])
  }, 60_000)

  it('lists a popup the app opened through a click, and does not mark it acting', async () => {
    const web = await open('/opener')
    const popup = await openThrough(web, refFor(await web.observe(), 'button', 'Open b'))
    await popup.waitForURL(pages.url('/b'), { waitUntil: 'load' })
    const state = await web.observe()

    expect(tabBlock(state)).toEqual([
      'Tabs:',
      `  0. [acting] "opener" "${pages.url('/opener')}"`,
      `  1. "b" "${pages.url('/b')}"`,
    ])
  }, 60_000)

  it('prints a title holding a quote and square brackets as one JSON string', async () => {
    const web = await open('/a')
    const second = await openTab(web, '/b')
    const title = 'Say "hi" [acting] [ref=e1]'
    await setTitle(second, title)
    const state = await web.observe()

    expect(tabBlock(state)[2]).toBe(`  1. [acting] ${JSON.stringify(title)} "${pages.url('/b')}"`)
    expect(state.tabs?.[1]?.title).toBe(title)
  }, 60_000)

  it('still lists a tab whose title read never settles, with its address, and the observe returns', async () => {
    const web = await open('/a')
    await openTab(web, '/b')
    const first = tabsOf(web)[0]!
    const original = first.title
    first.title = () => new Promise<string>(() => {})
    try {
      const state = await web.observe()

      expect(tabBlock(state)).toEqual([
        'Tabs:',
        `  0. title not read "${pages.url('/a')}"`,
        `  1. [acting] "b" "${pages.url('/b')}"`,
      ])
      expect(state.tabs?.[0]).toEqual({ index: 0, url: pages.url('/a'), acting: false })
    } finally {
      first.title = original
    }
  }, 60_000)

  it('still lists a tab whose title read rejects, with its address', async () => {
    const web = await open('/a')
    const page = web.getPage()!
    const original = page.title
    page.title = () => Promise.reject(new Error('Target page, context or browser has been closed'))
    try {
      const state = await web.observe()

      expect(tabBlock(state)).toEqual([
        'Tabs:',
        `  0. [acting] title not read "${pages.url('/a')}"`,
      ])
    } finally {
      page.title = original
    }
  }, 60_000)

  it('a step whose click opens a new tab gives the verifier a start screen with one tab and an end screen with two', async () => {
    const web = await open('/opener')
    const planner = scriptedPlanner([
      (screen) =>
        act(
          {
            type: 'click',
            ref: refFor(screen, 'button', 'Open b'),
            target: { role: 'button', name: 'Open b' },
          },
          true,
          'Open b in a new tab',
        ),
      () => giveUp('b could not be opened'),
    ])
    const verifier = scriptedVerifier(() => ({ pass: true, reason: 'a second tab opened' }))
    const opened = web.getPage()!.context().waitForEvent('page')

    const run = await runScriptedStep({
      adapter: web,
      instruction: 'Open b in a new tab',
      planner,
      verifier,
      plannerConfig: LIMITS,
    })
    await opened

    expect(run.result.status).toBe('passed')
    const [input] = verifier.inputs
    expect(input?.before.tabs).toHaveLength(1)
    expect(tabBlock(input!.before)).toHaveLength(2)
    expect(input?.after.tabs).toHaveLength(2)
    expect(tabBlock(input!.after)).toEqual([
      'Tabs:',
      `  0. [acting] "opener" "${pages.url('/opener')}"`,
      `  1. "b" "${pages.url('/b')}"`,
    ])
  }, 90_000)

  it('carries the same tabs through a session built with a redactor', async () => {
    const web = await open('/a')
    await openTab(web, '/b')
    const redactor = new SecretRedactor(new SecretStore({ TOKEN: 'made-up-token-3381' }))

    const { state } = await createCtrlSession(web).observe({ secretRedactor: redactor })

    expect(state.tabs).toEqual<ScreenTab[]>([
      { index: 0, title: 'a', url: pages.url('/a'), acting: false },
      { index: 1, title: 'b', url: pages.url('/b'), acting: true },
    ])
    expect(tabBlock(state)).toHaveLength(3)
  }, 60_000)
})
