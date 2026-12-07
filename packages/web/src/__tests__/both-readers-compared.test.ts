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

function rolesAndNames(reading: Reading): { role: string; name?: string }[] {
  return reading.nodes.map(({ role, name }) => (name === undefined ? { role } : { role, name }))
}

describe('where the regex reader misreads the YAML, the JSON reader gives the true tree', () => {
  it('a name with a double quote: the regex reader cuts it at the quote, the JSON reader gives the whole name', async () => {
    const { old, next } = await compared('quote')

    expect(rolesAndNames(old)).toEqual([
      { role: 'button', name: 'Say \\' },
      { role: 'button', name: 'after' },
    ])
    expect(rolesAndNames(next)).toEqual([
      { role: 'button', name: 'Say "hi"' },
      { role: 'button', name: 'after' },
    ])
  }, 60_000)

  it('a name with a backslash: the regex reader keeps the escapes, the JSON reader gives the name', async () => {
    const { old, next } = await compared('backslash')

    expect(old.nodes[0].name).toBe('C:\\\\temp\\\\new')
    expect(next.nodes[0].name).toBe('C:\\temp\\new')
  }, 60_000)

  it('an apostrophe on a line Playwright wraps in single quotes: the regex reader keeps it doubled, the JSON reader gives one', async () => {
    const { old, next } = await compared('apostrophe-colon')

    expect(rolesAndNames(old)).toEqual([
      { role: 'button', name: "It''s: fine" },
      { role: 'button', name: "It's fine" },
    ])
    expect(rolesAndNames(next)).toEqual([
      { role: 'button', name: "It's: fine" },
      { role: 'button', name: "It's fine" },
    ])
  }, 60_000)

  it('a quoted line with text, a property line or children: the regex reader misses the button, misses the link and misses the list item, the JSON reader has each', async () => {
    const withText = await compared('colon-with-text')
    expect(rolesAndNames(withText.old)).toEqual([{ role: 'button', name: 'after' }])
    expect(rolesAndNames(withText.next)).toEqual([
      { role: 'button', name: 'Language: Any' },
      { role: 'button', name: 'after' },
    ])
    await context?.close()

    const link = await compared('colon-link')
    expect(rolesAndNames(link.old)).toEqual([
      { role: 'button', name: 'before' },
      { role: 'button', name: 'after' },
    ])
    expect(rolesAndNames(link.next)).toEqual([
      { role: 'button', name: 'before' },
      { role: 'link', name: 'Sale: 50% off' },
      { role: 'button', name: 'after' },
    ])
    expect(link.next.nodes[1].attributes).toEqual({ url: '/sale', cursor: 'pointer' })
    await context?.close()

    const withChildren = await compared('colon-with-children')
    expect(rolesAndNames(withChildren.old)).toEqual([
      { role: 'button', name: 'before' },
      { role: 'button', name: 'Pay' },
      { role: 'button', name: 'after' },
    ])
    expect(withChildren.old.nodes[1].parentIndex).toBeUndefined()
    expect(rolesAndNames(withChildren.next)).toEqual([
      { role: 'button', name: 'before' },
      { role: 'listitem', name: 'Total: 5' },
      { role: 'button', name: 'Pay' },
      { role: 'button', name: 'after' },
    ])
    expect(withChildren.next.nodes[1].text).toBe('five')
    expect(withChildren.next.nodes[2].parentIndex).toBe(1)
  }, 60_000)

  it('text with bracket words after a kept content role: the regex reader marks the node and binds a node without a ref to another ref, the JSON reader does neither', async () => {
    const { old, next } = await compared('bracket-text')

    expect(old.nodes[0].attributes).toEqual({ disabled: 'true', checked: 'true' })
    expect(old.nodes[0].state).toEqual({ enabled: false })
    expect(old.nativeRefs[1]).toBe('e2')
    expect(old.nodes[2].attributes).toEqual({ x: 'true' })

    expect(next.nodes.map((node) => node.role)).toEqual(['listitem', 'listitem', 'listitem'])
    expect(next.nodes[0].text).toBe('Item [disabled] [ref=e9] [checked]')
    expect(next.nodes[0].attributes).toBeUndefined()
    expect(next.nodes[0].state).toBeUndefined()
    expect(next.nativeRefs[1]).toBeUndefined()
    expect(next.nodes[2].attributes).toBeUndefined()
  }, 60_000)

  it('a name longer than 900 characters: the regex reader names the node from its content, the JSON reader gives the true name', async () => {
    const { old, next } = await compared('long-name')
    const long = 'L'.repeat(901)

    expect(rolesAndNames(old)).toEqual([
      { role: 'button', name: 'short' },
      { role: 'link', name: 'link text' },
    ])
    expect(rolesAndNames(next)).toEqual([
      { role: 'button', name: long },
      { role: 'link', name: long },
    ])
  }, 60_000)

  it("an unnamed cell around an unnamed field: the regex reader names it after the field's value, the JSON reader leaves it unnamed", async () => {
    const { old, next } = await compared('value-in-repaired-name')

    expect(rolesAndNames(old)).toEqual([
      { role: 'row', name: 'cell value s3cret' },
      { role: 'cell', name: 'cell value' },
      { role: 'textbox' },
      { role: 'cell', name: 's3cret' },
      { role: 'textbox' },
      { role: 'textbox', name: 'Pw' },
      { role: 'textbox', name: 'Named' },
    ])
    expect(old.nodes[5].text).toBe('hunter2')
    expect(rolesAndNames(next)).toEqual([
      { role: 'row' },
      { role: 'cell' },
      { role: 'textbox' },
      { role: 'cell' },
      { role: 'textbox' },
      { role: 'textbox', name: 'Pw' },
      { role: 'textbox', name: 'Named' },
    ])
    const carried = next.nodes.flatMap((node) => [node.name ?? '', node.text ?? ''])
    for (const password of ['s3cret', 'hunter2']) {
      expect(carried.filter((value) => value.includes(password))).toEqual([])
    }
  }, 60_000)

  it("the milestone fixture's quote button: the regex reader gives it another element's ref, the JSON reader its own", async () => {
    const { tab, old, next, oldState, nextState } = await compared('milestone')
    const quote = next.nodes.findIndex((node) => node.name === MILESTONE_QUOTE_NAME)
    expect(quote).toBeGreaterThanOrEqual(0)

    expect(old.nodes[quote].name).toBe('Say \\')
    expect(old.nodes[quote].attributes).toEqual({ checked: 'true' })
    expect(old.nativeRefs[quote]).toBe('e99')
    const atOldRef = tab.locator('aria-ref=e99')
    expect(await atOldRef.count()).toBe(1)
    expect(await atOldRef.getAttribute('aria-label')).not.toBe(MILESTONE_QUOTE_NAME)
    expect(oldState.elements[quote].bounds).not.toEqual(nextState.elements[quote].bounds)

    const ref = next.nativeRefs[quote]
    expect(ref).toBeDefined()
    expect(ref).not.toBe('e99')
    expect(await tab.locator(`aria-ref=${ref!}`).getAttribute('aria-label')).toBe(
      MILESTONE_QUOTE_NAME,
    )
    expect(next.nodes[quote].attributes).toBeUndefined()
  }, 60_000)
})
