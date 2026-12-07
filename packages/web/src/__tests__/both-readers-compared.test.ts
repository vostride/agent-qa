import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { chromium } from 'playwright-core'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { buildScreenState } from '@vostride/agent-qa-ctrl'
import type { InterimNode } from '@vostride/agent-qa-ctrl'
import { screenIdentityHash } from '@vostride/agent-qa-schema'
import type { ScreenState } from '@vostride/agent-qa-schema'
import { snapshotRoot } from '../binding.js'
import { takeSnapshot } from '../observation.js'
import { captureWebScroll, enrichWebNodes, parseAriaSnapshot } from '../observer.js'
import { readSnapshotTree } from '../tree-reader.js'
import { startReaderPages } from './fixtures/reader-pages.js'
import type { ReaderPageName, ReaderPages } from './fixtures/reader-pages.js'

// The reader's interactive roles: a control's own text is its value, which the JSON reader drops.
const CONTROL_ROLES = new Set([
  'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox',
  'menuitem', 'menuitemradio', 'menuitemcheckbox', 'option',
  'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'treeitem',
  'gridcell', 'scrollbar', 'separator',
  'grid', 'menu', 'menubar', 'tree', 'treegrid',
])

// Bag keys the regex reader never filled, because the YAML prints them as lines or with a hyphen.
const NEW_BAG_KEYS = ['url', 'placeholder', 'ariaHidden']

const MILESTONE_QUOTE_NAME = 'Say "hi" [ref=e99] [checked]'

interface Reading {
  nodes: InterimNode[]
  nativeRefs: (string | undefined)[]
  inChildFrame: boolean[]
}

interface Compared {
  tab: Page
  // The regex reader's nodes as parsed, before the page read fills them.
  old: Reading
  next: Reading
  oldState: ScreenState
  nextState: ScreenState
}

let browser: Browser
let pages: ReaderPages
let context: BrowserContext | undefined

beforeAll(async () => {
  try {
    browser = await chromium.launch({ headless: true })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  pages = await startReaderPages()
}, 60_000)

afterAll(async () => {
  await browser?.close()
  await pages?.close()
}, 60_000)

afterEach(async () => {
  await context?.close()
  context = undefined
}, 60_000)

async function open(name: ReaderPageName): Promise<Page> {
  context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const tab = await context.newPage()
  await tab.goto(pages.url(name), { waitUntil: 'load' })
  if (name === 'milestone') {
    await tab.frameLocator('iframe').frameLocator('iframe').getByRole('button').waitFor()
  }
  if (name === 'iframe-served') await tab.frameLocator('iframe').getByRole('button').waitFor()
  return tab
}

async function readBoth(tab: Page): Promise<Omit<Compared, 'tab'>> {
  const parsed = parseAriaSnapshot(await snapshotRoot(tab))
  const old = structuredClone(parsed)
  await enrichWebNodes(tab, parsed.nodes, parsed.nativeRefs)
  const next = readSnapshotTree(await takeSnapshot(tab, { boxes: true }))
  const { viewport, scroll } = await captureWebScroll(tab)
  const build = (nodes: InterimNode[]): ScreenState =>
    buildScreenState({
      platform: 'web',
      nodes,
      viewport,
      scroll,
      coordSpace: 'viewport',
      timestamp: 0,
      url: tab.url(),
    }).state
  return { old, next, oldState: build(parsed.nodes), nextState: build(next.nodes) }
}

async function compared(name: ReaderPageName): Promise<Compared> {
  const tab = await open(name)
  return { tab, ...(await readBoth(tab)) }
}

function bagOf(node: InterimNode, without: readonly string[] = []): string {
  const entries = Object.entries(node.attributes ?? {}).filter(([key]) => !without.includes(key))
  return JSON.stringify(entries.sort(([a], [b]) => a.localeCompare(b)))
}

// Every way the two readers differ, node by node, beyond the two differences the JSON reader
// makes on purpose: a control's own text, and the bag keys the regex reader never filled.
function differences(old: Reading, next: Reading, skip = new Set<number>()): string[] {
  const found: string[] = []
  if (old.nodes.length !== next.nodes.length) {
    found.push(`node count: ${String(old.nodes.length)} != ${String(next.nodes.length)}`)
  }
  const count = Math.min(old.nodes.length, next.nodes.length)
  for (let i = 0; i < count; i++) {
    if (skip.has(i)) continue
    const a = old.nodes[i]
    const b = next.nodes[i]
    const at = `node ${String(i)} (${b.role} ${JSON.stringify(b.name ?? '')})`
    const fields: [string, unknown, unknown][] = [
      ['role', a.role, b.role],
      ['name', a.name, b.name],
      ['parentIndex', a.parentIndex, b.parentIndex],
      ['native ref', old.nativeRefs[i], next.nativeRefs[i]],
      ['child frame', old.inChildFrame[i], next.inChildFrame[i]],
      ['enabled', a.state?.enabled, b.state?.enabled],
      ['bag', bagOf(a), bagOf(b, NEW_BAG_KEYS)],
    ]
    if (!(CONTROL_ROLES.has(b.role) && b.text === undefined)) fields.push(['text', a.text, b.text])
    for (const [field, before, after] of fields) {
      if (before !== after) {
        found.push(`${at} ${field}: ${JSON.stringify(before)} != ${JSON.stringify(after)}`)
      }
    }
  }
  return found
}

function withoutElements(state: ScreenState, skip: Set<number>): ScreenState {
  return { ...state, elements: state.elements.filter((_, i) => !skip.has(i)) }
}

const ORDINARY: ReaderPageName[] = [
  'milestone',
  'names-and-rows',
  'shadow-and-slots',
  'iframe-served',
  'colon-leaf',
  'hash-brace-backtick',
  'newline-name',
]

describe('the regex reader and the JSON reader on ordinary pages', () => {
  it.each(ORDINARY)(
    'on the %s page they give the same nodes and the same screen identity',
    async (name) => {
      const { old, next, oldState, nextState } = await compared(name)
      const skip = new Set<number>()
      if (name === 'milestone') {
        // The quote button's name is garbled by the regex reader; its own cell holds it.
        const quote = next.nodes.findIndex((node) => node.name === MILESTONE_QUOTE_NAME)
        expect(quote).toBeGreaterThanOrEqual(0)
        skip.add(quote)
      }

      expect(next.nodes.length).toBeGreaterThan(0)
      expect(differences(old, next, skip)).toEqual([])
      expect(screenIdentityHash(withoutElements(nextState, skip))).toBe(
        screenIdentityHash(withoutElements(oldState, skip)),
      )
    },
    60_000,
  )

  it('on a tall page with fractional rows the screen identity is the same, scrolled and not', async () => {
    const tab = await open('tall')
    for (const top of [0, 137, 411, 1000]) {
      await tab.evaluate(`window.scrollTo(0, ${String(top)})`)
      const { old, next, oldState, nextState } = await readBoth(tab)

      expect(oldState.metadata.scroll.offsetY).toBe(top)
      expect(
        oldState.elements.some((element) => element.bounds && !Number.isInteger(element.bounds.y)),
      ).toBe(true)
      expect(differences(old, next)).toEqual([])
      expect(screenIdentityHash(nextState), `scrolled to ${String(top)}`).toBe(
        screenIdentityHash(oldState),
      )
    }
  }, 120_000)
})
