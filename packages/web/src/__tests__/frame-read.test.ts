import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { chromium } from 'playwright-core'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { generationCandidate } from '../generation-candidate.js'
import { takeSnapshot } from '../observation.js'
import { hideAgentQaElements, restoreAgentQaElements } from '../page/overlays.js'
import { readFrame } from '../page/read-frame.js'
import type { FrameRecord } from '../page/read-frame.js'
import { listFrameNodes } from '../tree-reader.js'
import type { FrameNode } from '../tree-reader.js'
import { READER_PAGES } from './fixtures/reader-pages.js'

const page = (head: string, body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}${head}</style></head><body>${body}</body></html>`

const SAME_BOX = '.same{position:absolute;left:0;top:0;width:50px;height:20px;margin:0;border:0;padding:0}'
const ZERO = '.zero{width:0;height:0;overflow:hidden;padding:0;border:0;display:block}'

const MATCH = page(SAME_BOX + ZERO, `
  <div style="position:relative;height:30px"><a class="same" data-testid="Wrapper" href="/w"><button class="same" data-testid="Wrapped">Wrapped</button></a></div>
  <button class="zero" data-testid="Zero one">Zero one</button><button class="zero" data-testid="Zero two">Zero two</button>
  <div id="host"><button slot="s" data-testid="Slotted">Slotted</button><button data-testid="Unslotted">Unslotted</button></div>
  <ul><li aria-owns="owned" data-testid="Owner">Owner</li></ul>
  <button data-testid="Between">Between</button>
  <button id="owned" data-testid="Owned">Owned</button>
  <script>
    const r = document.getElementById('host').attachShadow({ mode: 'open' })
    r.innerHTML = '<button data-testid="Shadow first">Shadow first</button><slot name="s"></slot><button data-testid="Shadow last">Shadow last</button>'
  </script>`)

// Every password and every value a field holds in this file is made up.
const PASSWORDS = page('', `
  <label>Plain <input type="password" value="made-up-one"></label>
  <label>Shown <input type="text" autocomplete="current-password" value="made-up-two"></label>
  <label>Signup <input type="text" autocomplete="section-signup new-password" value="made-up-three"></label>
  <label>Empty <input type="password"></label>
  <label>Login <input type="text" autocomplete="username" value="ada"></label>`)

// Elements that carry a password token and can hold no value: a wrapper, a web-component host, a
// section and a list item.
const TOKEN_HOLDERS = page('', `
  <div data-testid="Token wrapper" autocomplete="new-password"><label for="wrapped-pw">Wrapped</label> <input id="wrapped-pw" type="password"> <span>At least 8 characters</span></div>
  <x-field data-testid="Token host" autocomplete="current-password"></x-field>
  <section data-testid="Token section" aria-label="Account" autocomplete="new-password"><p>Section words</p></section>
  <ul><li data-testid="Token item" autocomplete="current-password">Item words <button type="button">Go</button></li></ul>
  <script>
    customElements.define('x-field', class extends HTMLElement {
      connectedCallback() {
        const root = this.attachShadow({ mode: 'open' })
        root.innerHTML = '<style>:host{display:block}</style><label for="inner">Hosted</label><div><input id="inner" type="password"></div><div>Help line</div><div role="alert">Error line</div>'
      }
    })
  </script>`)

const TOKEN_EDITABLE = page('', `
  <p>Before</p>
  <div id="token-editable" data-testid="Token editable" contenteditable autocomplete="current-password" style="min-height:20px"></div>`)

// A textarea, a select and a field built from another element, each with a password token.
const TOKEN_FIELDS = page('', `
  <textarea id="token-area" aria-label="Token area" autocomplete="current-password"></textarea>
  <select id="token-select" aria-label="Token select" autocomplete="new-password"><option>made-up first choice</option><option>made-up second choice</option></select>
  <div role="textbox" aria-label="Token textbox" autocomplete="current-password">made-up-built-field-text</div>`)

// An input of each type that holds nothing typed, each with a password token.
const UNTYPED_WITH_TOKEN = page('', `
  <label><input type="checkbox" data-testid="Token checkbox" autocomplete="new-password"> Remember me</label>
  <label><input type="radio" data-testid="Token radio" autocomplete="current-password"> Pick me</label>
  <input type="file" data-testid="Token file" aria-label="Upload" autocomplete="new-password">
  <input type="submit" data-testid="Token submit" value="Send" autocomplete="current-password">
  <input type="button" data-testid="Token button" value="Press" autocomplete="new-password">
  <input type="reset" data-testid="Token reset" value="Clear" autocomplete="current-password">
  <input type="image" data-testid="Token image" alt="Go" autocomplete="new-password" style="width:40px;height:20px">`)

const FLAGS = page('', `
  <label><input type="checkbox" checked> Native on</label>
  <label><input type="checkbox" id="mixed"> Native mixed</label>
  <div role="checkbox" tabindex="0" aria-checked="false">Custom off</div>
  <div role="checkbox" tabindex="0">Custom bare</div>
  <button aria-pressed="false">Bold</button>
  <button aria-expanded="false">Menu</button>
  <details open><summary role="button">Open section</summary><p>body</p></details>
  <details><summary role="button">Closed section</summary><p>body</p></details>
  <select aria-label="Pick" size="2"><option>One</option><option selected>Two</option></select>
  <script>document.getElementById('mixed').indeterminate = true</script>`)

// Playwright leaves out the body, a generic that holds one node; the app's root has its box.
const UNWRAPPED_ROOT = page('', `
  <div id="root" data-testid="Root"><div style="height:30px"><a href="/home" data-testid="Home">Home</a></div><main data-testid="Main"><button data-testid="Go">Go</button></main></div>`)

// Each tab sits alone in a wrapper with its box, which Playwright leaves out.
const WRAPPED_TABS = page('', `
  <div style="display:flex;padding:4px">
    <div data-testid="Wrapper one"><div role="tab" aria-selected="true" data-testid="Tab one">One</div></div>
    <div data-testid="Wrapper two"><div role="tab" aria-selected="false" data-testid="Tab two">Two</div></div>
  </div>`)

// Each password input fills a wrapper whose tag gives the input's role and which has no node of
// its own in Playwright's tree.
const WRAPPED_PASSWORDS = page('', `
  <table role="presentation" style="border-collapse:collapse"><tr><td style="padding:0"><input id="in-cell" type="password" role="gridcell" style="display:block"></td></tr></table>
  <section style="display:flex"><input id="in-section" type="password" role="region" aria-label="Reg" style="flex:1"></section>
  <a style="display:inline-flex"><input id="in-link" type="password" role="link"></a>
  <summary style="display:flex"><input id="in-summary" type="password" role="button" style="flex:1"></summary>`)

const WRAPPED_TYPED = {
  '#in-cell': 'made-up-wrapped-cell-pw',
  '#in-section': 'made-up-wrapped-section-pw',
  '#in-link': 'made-up-wrapped-link-pw',
  '#in-summary': 'made-up-wrapped-summary-pw',
}

// A named image holding an image of its box that has no name, which Playwright leaves out of its
// tree.
const IMAGE_IN_IMAGE = page('', `
  <svg aria-label="Logo" data-testid="Outer image" width="40" height="40" style="display:block"><g role="img" data-testid="Inner image"><rect width="40" height="40"></rect></g></svg>`)

// Each wrapper and the element inside it share one box, and each has a node of its own.
const PAIRS_WITH_NODES = page('', `
  <table style="border-collapse:collapse"><tr><td style="padding:0" data-testid="Outer cell"><div role="cell" data-testid="Inner cell" style="display:block">in</div></td></tr></table>
  <ul style="list-style:none;padding:0"><li style="padding:0" data-testid="Outer item"><div role="listitem" data-testid="Inner item">in</div></li></ul>
  <button type="button" style="padding:0;border:0" data-testid="Outer button"><span role="button" data-testid="Inner button" style="display:block">in</span></button>`)

// A wrapper and the element inside it that share a box and each have a node, with another node
// between the two: a close button placed over a modal dialog, and a status-role text input placed
// over a table cell.
const DIALOG_WITH_CLOSE_BUTTON = page('', `
  <dialog id="dialog" data-testid="Outer dialog" style="padding:0;border:0;width:300px;height:120px">
    <button type="button" data-testid="Close" style="position:absolute;right:4px;top:4px;width:20px;height:20px;padding:0;border:0">x</button>
    <div role="dialog" aria-label="Sign in" data-testid="Inner dialog" style="width:300px;height:120px"><input aria-label="Email" data-testid="Email"></div>
  </dialog>
  <script>document.getElementById('dialog').showModal()</script>`)

const CELL_WITH_STATUS_INPUT = page('', `
  <table style="border-collapse:collapse"><tr><td style="position:relative;padding:0" data-testid="Outer cell"><input id="note" type="text" role="status" data-testid="Note" style="position:absolute;right:0;top:0;width:80px;height:12px;margin:0;padding:0;border:0"><div role="cell" data-testid="Inner cell" style="width:240px;height:40px">Ada</div></td></tr></table>`)

const NOTE = 'made-up-note-in-a-cell'

// A text input with the gridcell role drawn tightly inside a cell of a presentation table, which
// has no node of its own, then a button, then another element with the gridcell role laid exactly
// over the cell.
const OVERLAID_WRAPPER = page('', `
  <table role="presentation" style="position:absolute;left:0;top:0;border-collapse:collapse"><tr><td style="padding:0" data-testid="Wrapper cell"><input type="text" role="gridcell" data-testid="Wrapped input" style="display:block;width:120px;height:20px;margin:0;padding:0;border:0"></td></tr></table>
  <button type="button" data-testid="Between" style="position:absolute;left:0;top:40px">Between</button>
  <div role="gridcell" data-testid="Laid over" style="position:absolute;left:0;top:0;width:120px;height:20px">Laid over</div>`)

// A list item and the element that fills it, whose role attribute lists another role before the
// list item's: Playwright gives that element the first role its attribute lists.
const ITEM_WITH_ANOTHER_ROLE_FIRST = page('', `
  <ul style="list-style:none;padding:0"><li style="padding:0" data-testid="Outer item"><div role="button listitem" data-testid="Inner element" style="height:40px">Row words</div></li></ul>`)

// A modal dialog, a dialog with the alertdialog role that fills it, and an element with the dialog
// role that fills that.
const NESTED_DIALOGS = page('', `
  <dialog id="dialog" data-testid="Outer dialog" style="padding:0;border:0;width:300px;height:120px">
    <dialog open role="alertdialog" data-testid="Middle dialog" style="position:static;margin:0;padding:0;border:0;width:300px;height:120px">
      <div role="dialog" data-testid="Inner dialog" style="width:300px;height:120px"><input aria-label="Email" data-testid="Email"></div>
    </dialog>
  </dialog>
  <script>document.getElementById('dialog').showModal()</script>`)

// A list item and the element that fills it, whose role attribute lists the none role before the
// list item's, holding a button.
const ITEM_WITH_NONE_FIRST = page('', `
  <ul style="list-style:none;padding:0"><li style="padding:0" data-testid="Outer item"><div role="none listitem" data-testid="Inner element" style="height:40px"><button type="button" data-testid="Inner button">Go</button></div></li></ul>`)

// An input whose role attribute starts with a word that is no role, drawn tightly inside a cell of
// a presentation table, which has no node of its own.
const INPUT_WITH_NO_ROLE_FIRST = page('', `
  <table role="presentation" style="border-collapse:collapse"><tr><td style="padding:0" data-testid="Wrapper cell"><input type="text" role="foo gridcell" data-testid="Wrapped input" style="display:block"></td></tr></table>`)

// A list item and the element that fills it, whose role attribute starts with a word that is no
// role.
const ITEM_WITH_NO_ROLE_FIRST = page('', `
  <ul style="list-style:none;padding:0"><li style="padding:0" data-testid="Outer item"><div role="foo listitem" data-testid="Inner item" style="height:40px">Row words</div></li></ul>`)

// A heading with the presentation role around a heading-role element around a focusable heading
// with the none role, all of one box. Playwright gives a focusable element with the none role its
// tag's role, so the inner heading has a node.
const HEADINGS_WITH_NONE_INSIDE = page('', `
  <h1 role="presentation" data-testid="Outer heading" style="margin:0;font-size:16px;font-weight:normal"><div role="heading" aria-level="2" data-testid="Middle heading"><h2 role="none" tabindex="0" data-testid="Inner heading" style="margin:0;font-size:16px;font-weight:normal">Title words</h2></div></h1>`)

// A presentation table's cell around a cell-role element around a table whose one cell has the
// presentation role and a label, all of one box. Playwright gives a labelled element with the
// presentation role its tag's role, so the inner cell has a node.
const CELLS_WITH_PRESENTATION_INSIDE = page('', `
  <table role="presentation" style="border-collapse:collapse"><tr><td style="padding:0" data-testid="Wrapper cell"><div role="cell" data-testid="Middle cell"><table style="border-collapse:collapse"><tr><td role="presentation" aria-label="x" style="padding:0" data-testid="Inner cell">Cell words</td></tr></table></div></td></tr></table>`)

// A heading with the presentation role, which has no node of its own, around the heading-role
// element that carries its role, around a focusable heading with the button role, all of one box,
// then another heading-role element laid exactly over them later in the frame.
const LAID_OVER_WITH_ANOTHER_ROLE_INSIDE = page('', `
  <h1 role="presentation" data-testid="Wrapper heading" style="margin:0;height:20px;line-height:20px;font-size:16px;font-weight:normal"><div role="heading" aria-level="2" data-testid="Carrier" style="height:20px"><h2 role="button" tabindex="0" data-testid="Inner button" style="margin:0;height:20px;line-height:20px;font-size:16px;font-weight:normal">Title words</h2></div></h1>
  <div role="heading" aria-level="2" data-testid="Laid over" style="position:absolute;left:0;top:0;width:100%;height:20px"></div>`)

const BUTTON = 'position:absolute;left:0;width:50px;height:20px;margin:0;padding:0;border:0'

const OVERLAY_AND_MOVE = page('', `
  <div data-agent-qa-internal="true" style="position:absolute;left:0;top:0"><button data-testid="Overlay" style="display:block;width:50px;height:20px;margin:0;padding:0;border:0">Overlay</button></div>
  <button data-testid="Real" style="${BUTTON};top:0">Real</button>
  <button id="mover" data-testid="Mover" style="${BUTTON};top:40px">Mover</button>
  <button data-testid="Stays" style="${BUTTON};top:80px">Stays</button>`)

// Pages for the search the read makes for a frame's password values in the strings it is handed.
const ONE_PASSWORD = page('', `
  <label>Secret <input id="pw" type="password"></label>
  <button type="button">Go</button>`)

const NO_FILLED_PASSWORD = page('', `
  <label>Empty <input type="password"></label>
  <label>Login <input id="login" type="text"></label>`)

// A field whose display computes inline, around whose value Playwright puts no space, and one whose
// ::after has content, whose own text Playwright prints as its value, a space and that content.
const TIGHT_FIELDS = page('.starred::after{content:"*"}', `
  <label for="agree">I agree<input id="tight" type="password" style="all: unset; display: inline">here</label>
  <input id="agree" type="checkbox">
  <input id="starred" type="password" class="starred">`)

// A password field on a page whose own script makes getComputedStyle answer an empty content for
// a pseudo-element and the real style otherwise, as an engine that reports no pseudo-element as
// the empty string would.
const EMPTY_PSEUDO_CONTENT = page('', `
  <label>Secret <input id="pw" type="password"></label>
  <script>
    const real = window.getComputedStyle
    window.getComputedStyle = (el, pseudo) => {
      const style = real.call(window, el, pseudo)
      if (!pseudo) return style
      return new Proxy(style, {
        get: (target, key) => {
          if (key === 'content') return ''
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
  </script>`)

const VALUE_ATTRIBUTE = page('', `
  <input id="pw" type="password" value="made-up-attribute-pw">`)

const TWO_PASSWORDS = page('', `
  <input id="short" type="password">
  <input id="long" type="password">`)

const TOKEN_AND_SHADOW_FIELDS = page('', `
  <div id="host"></div>
  <input id="token-text" type="text" autocomplete="current-password">
  <textarea id="token-area" autocomplete="new-password"></textarea>
  <script>
    document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
      '<input id="shadow-pw" type="password">'
  </script>`)

const srcdoc = (html: string): string => html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')

// A child frame whose script appends a password input to its document element, outside its body.
const OUTSIDE_BODY_FRAME = page('', `
  <p>Unlock the vault</p>
  <button type="button" id="show" aria-labelledby="show pw">Show</button>
  <script>
    const field = document.createElement('input')
    field.type = 'password'
    field.id = 'pw'
    document.documentElement.appendChild(field)
  </script>`)

// A same-origin child frame into which the host page, once the frame's document has loaded,
// appends a password input it made with its own document. The host keeps the field it made, as a
// page's own code does: a script object nothing holds can be collected and made again in the
// frame, as an instance of the frame's own classes.
const MOVED_INTO_FRAME = page('', `
  <iframe title="Moved" srcdoc="${srcdoc(page('', '<p>Inside</p>'))}"></iframe>
  <script>
    const made = []
    document.querySelector('iframe').addEventListener('load', (event) => {
      const inner = event.target.contentDocument
      if (inner.querySelector('p') === null || inner.getElementById('pw') !== null) return
      const field = document.createElement('input')
      field.type = 'password'
      field.id = 'pw'
      field.setAttribute('aria-label', 'PIN')
      made.push(field)
      inner.body.appendChild(field)
    })
  </script>`)

const OWNING_PASSWORD = page('', `
  <input id="pw" type="password" aria-owns="hint">
  <span id="hint">Owned words</span>`)

// A password input whose script appended a text node to it, which Playwright prints after its
// value in the field's own text under a role other than textbox.
const PASSWORD_WITH_TEXT_NODE = page('', `
  <input id="pw" type="password">
  <script>document.getElementById('pw').append('Hint words')</script>`)

interface Listed {
  snapshot: unknown
  nodes: FrameNode[]
}

interface Strings {
  names?: string[]
  texts?: string[]
}

type Answer = ReturnType<typeof readFrame>

interface Read extends Listed {
  records: (FrameRecord | null)[]
  cleaned?: Answer['cleaned']
}

let browser: Browser
let context: BrowserContext | undefined

beforeAll(async () => {
  try {
    browser = await chromium.launch({ headless: true })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
}, 60_000)

afterAll(async () => {
  await browser?.close()
}, 60_000)

afterEach(async () => {
  await context?.close()
  context = undefined
}, 60_000)

async function open(html: string): Promise<Page> {
  context = await browser.newContext({ viewport: { width: 800, height: 600 } })
  const tab = await context.newPage()
  await tab.setContent(html)
  return tab
}

async function nodesOf(tab: Page): Promise<Listed> {
  const { snapshot } = await takeSnapshot(tab, { boxes: true })
  const [main] = listFrameNodes(snapshot)
  return { snapshot, nodes: main.nodes }
}

async function readMain(
  tab: Page,
  { snapshot, nodes }: Listed,
  strings: Strings = {},
): Promise<Read> {
  const payload = {
    nodes: nodes.map((node) => ({ role: node.role, box: node.box ?? null })),
    documentRoot: true,
    ...strings,
  }
  const { records, cleaned } = await tab.evaluate(readFrame, payload)
  return { snapshot, nodes, records, cleaned }
}

async function childFrameNodes(tab: Page): Promise<FrameNode[]> {
  const { snapshot } = await takeSnapshot(tab, { boxes: true })
  const [, child] = listFrameNodes(snapshot)
  expect(child, 'the child frame in the listing').toBeDefined()
  return child.nodes
}

// The page read's whole answer for the main frame, handed the strings to search.
async function searchMain(tab: Page, strings: Strings): Promise<Answer> {
  const { nodes } = await nodesOf(tab)
  return tab.evaluate(readFrame, {
    nodes: nodes.map((node) => ({ role: node.role, box: node.box ?? null })),
    documentRoot: true,
    ...strings,
  })
}

// The snapshot's node at a first-pass key: its index in each list of children on the way down.
function nameAt(snapshot: unknown, key: string): unknown {
  const [first, ...path] = key.split('.').map(Number)
  let node: unknown = (Array.isArray(snapshot) ? snapshot : [snapshot])[first]
  for (const i of path) {
    const children: unknown = Reflect.get(Object(node), 'children')
    node = Array.isArray(children) ? children[i] : undefined
  }
  return Reflect.get(Object(node), 'name')
}

function recordOf(read: Read, role: string, name: string): FrameRecord | null {
  const at = read.nodes.findIndex(
    (node) => node.role === role && nameAt(read.snapshot, node.key) === name,
  )
  expect(at, `${role} "${name}"`).toBeGreaterThanOrEqual(0)
  return read.records[at]
}

function onlyRecordOf(read: Read, role: string): FrameRecord | null {
  const at = read.nodes.flatMap((node, i) => (node.role === role ? [i] : []))
  expect(at, role).toHaveLength(1)
  return read.records[at[0]]
}

function recordWithTestId(read: Read, testId: string): FrameRecord {
  const found = read.records.filter((record): record is FrameRecord => record?.testId === testId)
  expect(found, testId).toHaveLength(1)
  return found[0]
}

function testIdsOf(read: Read, role: string): (string | null)[] {
  return read.nodes.flatMap((node, i) =>
    node.role === role ? [read.records[i]?.testId ?? null] : [],
  )
}

const VALUE_KEYS = [
  'value', 'selectedOptions', 'multiple', 'valuetext', 'password', 'holdsValue',
] as const
const FLAG_KEYS = [
  'ariaChecked', 'ariaPressed', 'ariaExpanded', 'ariaSelected',
  'checked', 'indeterminate', 'selected', 'open',
] as const

function pick(record: FrameRecord | null, keys: readonly (keyof FrameRecord)[]): object | null {
  if (record === null) return null
  return Object.fromEntries(keys.filter((key) => key in record).map((key) => [key, record[key]]))
}

describe('the page read of one frame', () => {
  it('matches every node of a page with a same-box wrapper and child, zero-size nodes, a slot and an aria-owns pair to its own element', async () => {
    const tab = await open(MATCH)

    const read = await readMain(tab, await nodesOf(tab))

    expect(read.records.map((record) => record && [record.tag, record.testId])).toEqual([
      ['html', null],
      ['body', null],
      ['a', 'Wrapper'],
      ['button', 'Wrapped'],
      ['button', 'Zero one'],
      ['button', 'Zero two'],
      ['div', null],
      ['button', 'Shadow first'],
      ['button', 'Slotted'],
      ['button', 'Shadow last'],
      ['ul', null],
      ['li', 'Owner'],
      ['button', 'Owned'],
      ['button', 'Between'],
    ])
  })

  it('leaves a node unread when an element left out of the tree before it has its box and fits its role, and reads the nodes after it', async () => {
    const tab = await open(UNWRAPPED_ROOT)

    const read = await readMain(tab, await nodesOf(tab))

    expect(read.nodes.map((node) => node.role)).toEqual([
      'document', 'generic', 'link', 'main', 'button',
    ])
    expect(read.records.map((record) => record && [record.tag, record.testId])).toEqual([
      ['html', null],
      null,
      ['a', 'Home'],
      ['main', 'Main'],
      ['button', 'Go'],
    ])
  })

  it('reads a role given by its attribute from that element, not from a wrapper with its box', async () => {
    const tab = await open(WRAPPED_TABS)

    const read = await readMain(tab, await nodesOf(tab))

    expect(recordOf(read, 'tab', 'One')).toMatchObject({ testId: 'Tab one', ariaSelected: 'true' })
    expect(recordOf(read, 'tab', 'Two')).toMatchObject({ testId: 'Tab two', ariaSelected: 'false' })
  })

  it('gives a password input that fills a wrapper with no node of its own, whose tag gives the same role, the record of the input', async () => {
    const tab = await open(WRAPPED_PASSWORDS)
    for (const [selector, typed] of Object.entries(WRAPPED_TYPED)) await tab.fill(selector, typed)

    const read = await readMain(tab, await nodesOf(tab))

    for (const role of ['gridcell', 'region', 'link', 'button']) {
      expect(pick(onlyRecordOf(read, role), ['tag', ...VALUE_KEYS]), role).toEqual({
        tag: 'input',
        password: true,
        holdsValue: true,
      })
    }
    expect(JSON.stringify(read.records)).not.toContain('made-up')
  })

  it('keeps a wrapper and the element inside it on their own elements when the two share a box and their nodes follow one another', async () => {
    const tab = await open(PAIRS_WITH_NODES)

    const read = await readMain(tab, await nodesOf(tab))

    const testIds = (role: string): (string | null)[] =>
      read.nodes.flatMap((node, i) => (node.role === role ? [read.records[i]?.testId ?? null] : []))
    expect(testIds('cell')).toEqual(['Outer cell', 'Inner cell'])
    expect(testIds('listitem')).toEqual(['Outer item', 'Inner item'])
    expect(testIds('button')).toEqual(['Outer button', 'Inner button'])
  })

  it("keeps a modal dialog, a close button placed over it and the dialog-role element that fills it each on its own element, and the dialog's record still says modal", async () => {
    const tab = await open(DIALOG_WITH_CLOSE_BUTTON)

    const read = await readMain(tab, await nodesOf(tab))

    expect(testIdsOf(read, 'dialog')).toEqual(['Outer dialog', 'Inner dialog'])
    expect(testIdsOf(read, 'button')).toEqual(['Close'])
    expect(testIdsOf(read, 'textbox')).toEqual(['Email'])
    expect(recordWithTestId(read, 'Outer dialog').modal).toBe(true)
  })

  it("keeps a table cell, a status-role text input placed over it and the cell-role element that fills it each on its own element, and the input's record holds its value", async () => {
    const tab = await open(CELL_WITH_STATUS_INPUT)
    await tab.fill('#note', NOTE)

    const read = await readMain(tab, await nodesOf(tab))

    expect(testIdsOf(read, 'cell')).toEqual(['Outer cell', 'Inner cell'])
    expect(testIdsOf(read, 'status')).toEqual(['Note'])
    expect(recordWithTestId(read, 'Note').value).toBe(NOTE)
  })

  it("with a wrapper that has no node of its own and another element of its role laid exactly over it later in the frame, gives the input's node the wrapper's record", async () => {
    const tab = await open(OVERLAID_WRAPPER)

    const read = await readMain(tab, await nodesOf(tab))

    expect(testIdsOf(read, 'gridcell')).toEqual(['Wrapper cell', 'Laid over'])
    expect(testIdsOf(read, 'button')).toEqual(['Between'])
  })

  it('keeps a named image on its own element when an image inside it with its box has no name and so no node', async () => {
    const tab = await open(IMAGE_IN_IMAGE)

    const read = await readMain(tab, await nodesOf(tab))

    expect(onlyRecordOf(read, 'img')?.testId).toBe('Outer image')
  })

  it("keeps a list item and the element inside it whose role attribute lists another role before the list item's each on its own element", async () => {
    const tab = await open(ITEM_WITH_ANOTHER_ROLE_FIRST)

    const read = await readMain(tab, await nodesOf(tab))

    expect(testIdsOf(read, 'listitem')).toEqual(['Outer item'])
    expect(testIdsOf(read, 'button')).toEqual(['Inner element'])
  })

  it("keeps a modal dialog, the alertdialog-role dialog that fills it and the dialog-role element that fills that each on its own element, and the outer dialog's record still says modal", async () => {
    const tab = await open(NESTED_DIALOGS)

    const read = await readMain(tab, await nodesOf(tab))

    expect(testIdsOf(read, 'dialog')).toEqual(['Outer dialog', 'Inner dialog'])
    expect(testIdsOf(read, 'alertdialog')).toEqual(['Middle dialog'])
    expect(recordWithTestId(read, 'Outer dialog').modal).toBe(true)
  })

  it("keeps a list item on its own element when the element that fills it lists the none role before the list item's, and the button inside it on its own", async () => {
    const tab = await open(ITEM_WITH_NONE_FIRST)

    const read = await readMain(tab, await nodesOf(tab))

    expect(testIdsOf(read, 'listitem')).toEqual(['Outer item'])
    expect(testIdsOf(read, 'button')).toEqual(['Inner button'])
  })

  it("gives an input whose role attribute starts with a word that is no role its own record when it fills a presentation table's cell", async () => {
    const tab = await open(INPUT_WITH_NO_ROLE_FIRST)

    const read = await readMain(tab, await nodesOf(tab))

    expect(onlyRecordOf(read, 'gridcell')?.testId).toBe('Wrapped input')
  })

  it('keeps a list item and the element inside it whose role attribute starts with a word that is no role each on its own element', async () => {
    const tab = await open(ITEM_WITH_NO_ROLE_FIRST)

    const read = await readMain(tab, await nodesOf(tab))

    expect(testIdsOf(read, 'listitem')).toEqual(['Outer item', 'Inner item'])
  })

  it('keeps a heading-role element and the focusable none-role heading inside it each on its own element under a presentation-role heading of the same box', async () => {
    const tab = await open(HEADINGS_WITH_NONE_INSIDE)

    const read = await readMain(tab, await nodesOf(tab))

    expect(testIdsOf(read, 'heading')).toEqual(['Middle heading', 'Inner heading'])
  })

  it("keeps a cell-role element and the labelled presentation-role table cell inside it each on its own element under a presentation table's cell of the same box", async () => {
    const tab = await open(CELLS_WITH_PRESENTATION_INSIDE)

    const read = await readMain(tab, await nodesOf(tab))

    expect(testIdsOf(read, 'cell')).toEqual(['Middle cell', 'Inner cell'])
  })

  it("with a wrapper that has no node of its own, an element of another role inside the element that carries the wrapper's role, and another element of that role laid exactly over them, gives the carrier's node the wrapper's record", async () => {
    const tab = await open(LAID_OVER_WITH_ANOTHER_ROLE_INSIDE)

    const read = await readMain(tab, await nodesOf(tab))

    expect(testIdsOf(read, 'heading')).toEqual(['Wrapper heading', 'Laid over'])
    expect(testIdsOf(read, 'button')).toEqual(['Inner button'])
  })

  it('gives the exact value of a field, a textarea, a single and a multiple select, a contenteditable and an ARIA slider', async () => {
    const tab = await open(READER_PAGES.milestone)

    const read = await readMain(tab, await nodesOf(tab))

    expect(pick(recordOf(read, 'textbox', 'Text field'), VALUE_KEYS)).toEqual({
      value: 'hello   world ',
      password: false,
    })
    expect(pick(recordOf(read, 'textbox', 'Area field'), VALUE_KEYS)).toEqual({
      value: 'line one\nline   two',
      password: false,
    })
    expect(pick(recordOf(read, 'combobox', 'Colour'), VALUE_KEYS)).toEqual({
      selectedOptions: [{ label: 'Blue', value: 'Blue' }],
      multiple: false,
      password: false,
    })
    expect(pick(recordOf(read, 'listbox', 'Sizes'), VALUE_KEYS)).toEqual({
      selectedOptions: [{ label: 'S', value: 'S' }, { label: 'L', value: 'L' }],
      multiple: true,
      password: false,
    })
    expect(pick(recordOf(read, 'textbox', 'Editable textbox'), VALUE_KEYS)).toEqual({
      value: 'typed text',
      password: false,
    })
    expect(pick(recordOf(read, 'slider', 'Aria slider'), VALUE_KEYS)).toEqual({
      value: '3',
      valuetext: 'Medium',
      password: false,
    })
  })

  it("a password field's record holds no value: it says only whether the field holds one", async () => {
    const tab = await open(PASSWORDS)

    const read = await readMain(tab, await nodesOf(tab))

    const withheld = { password: true, holdsValue: true }
    expect(pick(recordOf(read, 'textbox', 'Plain'), VALUE_KEYS)).toEqual(withheld)
    expect(pick(recordOf(read, 'textbox', 'Shown'), VALUE_KEYS)).toEqual(withheld)
    expect(pick(recordOf(read, 'textbox', 'Signup'), VALUE_KEYS)).toEqual(withheld)
    expect(pick(recordOf(read, 'textbox', 'Empty'), VALUE_KEYS)).toEqual({
      password: true,
      holdsValue: false,
    })
    expect(recordOf(read, 'textbox', 'Signup')?.autocomplete).toEqual([
      'section-signup',
      'new-password',
    ])
    expect(pick(recordOf(read, 'textbox', 'Login'), VALUE_KEYS)).toEqual({
      value: 'ada',
      password: false,
    })
    expect(JSON.stringify(read.records)).not.toContain('made-up')
  })

  it('makes no password field of a wrapper, a web-component host, a section or a list item that carries a password token, since none can hold a value', async () => {
    const tab = await open(TOKEN_HOLDERS)

    const read = await readMain(tab, await nodesOf(tab))

    for (const testId of ['Token wrapper', 'Token host', 'Token section', 'Token item']) {
      expect(pick(recordWithTestId(read, testId), VALUE_KEYS), testId).toEqual({ password: false })
    }
  })

  it('keeps an editable element that carries a password token a password field: its record says only that it holds what was typed', async () => {
    const tab = await open(TOKEN_EDITABLE)
    await tab.fill('#token-editable', 'made-up-editable-pw')

    const read = await readMain(tab, await nodesOf(tab))

    expect(pick(recordWithTestId(read, 'Token editable'), VALUE_KEYS)).toEqual({
      password: true,
      holdsValue: true,
    })
    expect(JSON.stringify(read.records)).not.toContain('made-up')
  })

  it('keeps a textarea, a select and a field built from another element that carry a password token password fields, whose records give neither a value nor a chosen option', async () => {
    const tab = await open(TOKEN_FIELDS)
    await tab.fill('#token-area', 'made-up-area-pw')
    await tab.selectOption('#token-select', 'made-up second choice')

    const read = await readMain(tab, await nodesOf(tab))

    const withheld = { password: true, holdsValue: true }
    expect(pick(recordOf(read, 'textbox', 'Token area'), VALUE_KEYS)).toEqual(withheld)
    expect(pick(recordOf(read, 'combobox', 'Token select'), VALUE_KEYS)).toEqual(withheld)
    expect(pick(recordOf(read, 'textbox', 'Token textbox'), VALUE_KEYS)).toEqual(withheld)
    expect(JSON.stringify(read.records)).not.toContain('made-up')
  })

  it('makes no password field of an input that holds nothing typed, whatever password token it carries, and looks for no value of one', async () => {
    const tab = await open(UNTYPED_WITH_TOKEN)

    const read = await readMain(tab, await nodesOf(tab), {
      names: ['Turn on', 'Send', 'Press', 'Clear'],
      texts: ['on', 'Send', 'Press', 'Clear'],
    })

    for (const type of ['checkbox', 'radio', 'file', 'submit', 'button', 'reset', 'image']) {
      const record = recordWithTestId(read, `Token ${type}`)
      expect(pick(record, ['password', 'holdsValue']), type).toEqual({ password: false })
    }
    expect(read.cleaned).toBeUndefined()
  })

  it('gives the flags as the page has them: native checkbox, ARIA attributes as written or null, an option and a summary of a details', async () => {
    const tab = await open(FLAGS)

    const read = await readMain(tab, await nodesOf(tab))

    const none = { ariaChecked: null, ariaPressed: null, ariaExpanded: null, ariaSelected: null }
    expect(pick(recordOf(read, 'checkbox', 'Native on'), FLAG_KEYS)).toEqual({
      ...none,
      checked: true,
      indeterminate: false,
    })
    expect(pick(recordOf(read, 'checkbox', 'Native mixed'), FLAG_KEYS)).toEqual({
      ...none,
      checked: false,
      indeterminate: true,
    })
    expect(pick(recordOf(read, 'checkbox', 'Custom off'), FLAG_KEYS)).toEqual({
      ...none,
      ariaChecked: 'false',
    })
    expect(pick(recordOf(read, 'checkbox', 'Custom bare'), FLAG_KEYS)).toEqual(none)
    expect(pick(recordOf(read, 'button', 'Bold'), FLAG_KEYS)).toEqual({
      ...none,
      ariaPressed: 'false',
    })
    expect(pick(recordOf(read, 'button', 'Menu'), FLAG_KEYS)).toEqual({
      ...none,
      ariaExpanded: 'false',
    })
    expect(pick(recordOf(read, 'button', 'Open section'), FLAG_KEYS)).toEqual({
      ...none,
      open: true,
    })
    expect(pick(recordOf(read, 'button', 'Closed section'), FLAG_KEYS)).toEqual({
      ...none,
      open: false,
    })
    expect(pick(recordOf(read, 'option', 'One'), FLAG_KEYS)).toEqual({ ...none, selected: false })
    expect(pick(recordOf(read, 'option', 'Two'), FLAG_KEYS)).toEqual({ ...none, selected: true })
  })

  it("does not walk agent-qa's own overlay, and leaves an element that moved after the snapshot unmatched", async () => {
    const tab = await open(OVERLAY_AND_MOVE)
    const nodes = await nodesOf(tab)
    await tab.evaluate("document.getElementById('mover').style.top = '200px'")

    const read = await readMain(tab, nodes)

    expect(recordOf(read, 'button', 'Real')?.testId).toBe('Real')
    expect(recordOf(read, 'button', 'Mover')).toBeNull()
    expect(recordOf(read, 'button', 'Stays')?.testId).toBe('Stays')
  })

  it('sets no attribute and changes no style on the page it reads', async () => {
    const tab = await open(READER_PAGES.milestone)
    const nodes = await nodesOf(tab)
    const html = (): Promise<string> => tab.evaluate('document.documentElement.outerHTML')
    const before = await html()

    const read = await readMain(tab, nodes, {
      names: ['Password field', 'Show s3cret'],
      texts: ['s3cret', 'hello world'],
    })

    expect(recordOf(read, 'textbox', 'Text field')?.value).toBe('hello   world ')
    expect(read.cleaned).toEqual({ names: [[1, 'Show']], texts: [[0, '']] })
    expect(await html()).toBe(before)
  })
})

describe("the page read's search for a frame's password values in the strings it is handed", () => {
  it("answers a name that holds a password field's value between two words with the name without it, and a name and a text that are the value with the empty string", async () => {
    const tab = await open(ONE_PASSWORD)
    await tab.fill('#pw', 'made-up-search-pw')

    const answer = await searchMain(tab, {
      names: ['Show made-up-search-pw here', 'made-up-search-pw', 'Go'],
      texts: ['Before', 'made-up-search-pw'],
    })

    expect(answer.cleaned).toEqual({ names: [[0, 'Show here'], [1, '']], texts: [[1, '']] })
    expect(JSON.stringify(answer)).not.toContain('made-up')
  })

  it('answers nothing on a page whose password fields hold no value, whatever the strings hold', async () => {
    const tab = await open(NO_FILLED_PASSWORD)
    await tab.fill('#login', 'made-up-login-text')

    const answer = await searchMain(tab, {
      names: ['Show made-up-login-text', 'made-up-login-text'],
      texts: ['made-up-login-text'],
    })

    expect(answer).not.toHaveProperty('cleaned')
  })

  it('leaves a text that holds the value among other words, and a name where the value is part of a longer word', async () => {
    const tab = await open(ONE_PASSWORD)
    await tab.fill('#pw', 'made-up-word-pw')

    const answer = await searchMain(tab, {
      names: ['Show made-up-word-pwd', 'Show premade-up-word-pw'],
      texts: ['Your password made-up-word-pw is set'],
    })

    expect(answer).not.toHaveProperty('cleaned')
  })

  it('cuts the value of a field whose display computes inline, and of one whose ::after has content, wherever it occurs, in a name and in a text', async () => {
    const tab = await open(TIGHT_FIELDS)
    await tab.fill('#tight', 'made-up-tight-pw')
    await tab.fill('#starred', 'made-up-starred-pw')

    const answer = await searchMain(tab, {
      names: ['I agreemade-up-tight-pwhere', 'Amade-up-starred-pwB'],
      texts: ['Beforemade-up-tight-pw', 'made-up-starred-pw *'],
    })

    expect(answer.cleaned).toEqual({
      names: [[0, 'I agreehere'], [1, 'AB']],
      texts: [[0, 'Before'], [1, '*']],
    })
    expect(JSON.stringify(answer)).not.toContain('made-up')
  })

  it("counts an empty content string before or after a field as no content, so the field's value is cut only where it stands as a word", async () => {
    const tab = await open(EMPTY_PSEUDO_CONTENT)
    await tab.fill('#pw', 'made-up-empty-content-pw')

    const answer = await searchMain(tab, {
      names: ['Show made-up-empty-content-pw', 'Show premade-up-empty-content-pw'],
      texts: ['Your password made-up-empty-content-pw is set'],
    })

    expect(answer.cleaned).toEqual({ names: [[0, 'Show']], texts: [] })
  })

  it('cuts both what a field holds and its value attribute where the two differ', async () => {
    const tab = await open(VALUE_ATTRIBUTE)
    await tab.fill('#pw', 'made-up-typed-pw')

    const answer = await searchMain(tab, {
      names: ['Show made-up-attribute-pw', 'Show made-up-typed-pw'],
      texts: ['made-up-attribute-pw', 'made-up-typed-pw'],
    })

    expect(answer.cleaned).toEqual({
      names: [[0, 'Show'], [1, 'Show']],
      texts: [[0, ''], [1, '']],
    })
    expect(JSON.stringify(answer)).not.toContain('made-up')
  })

  it('cuts the longer of two values first, so no fragment of it is left where the shorter is inside it', async () => {
    const tab = await open(TWO_PASSWORDS)
    await tab.fill('#short', 'made-up-inner')
    await tab.fill('#long', 'made-up-inner made-up-outer')

    const answer = await searchMain(tab, {
      names: ['Show made-up-inner made-up-outer', 'Show made-up-inner'],
      texts: ['made-up-inner made-up-outer'],
    })

    expect(answer.cleaned).toEqual({ names: [[0, 'Show'], [1, 'Show']], texts: [[0, '']] })
    expect(JSON.stringify(answer)).not.toContain('made-up')
  })

  it('finds a value typed with spaces around it, a run of spaces, a tab, a zero-width space, a soft hyphen and a no-break space in its normalised form: trimmed, each run of whitespace one space, the zero-width space and the soft hyphen removed', async () => {
    const tab = await open(ONE_PASSWORD)
    await tab.fill('#pw', '  made-up\u00a0spaced   value\twith\u200bzero\u00adsoft  ')

    const answer = await searchMain(tab, {
      names: ['Show made-up spaced value withzerosoft'],
      texts: ['made-up spaced value withzerosoft'],
    })

    expect(answer.cleaned).toEqual({ names: [[0, 'Show']], texts: [[0, '']] })
    expect(JSON.stringify(answer)).not.toContain('made-up')
  })

  it('finds the value of a password input in an open shadow root, and looks for no value of a text input or a textarea that is a password field by its token alone', async () => {
    const tab = await open(TOKEN_AND_SHADOW_FIELDS)
    await tab.fill('#shadow-pw', 'made-up-shadow-pw')
    await tab.fill('#token-text', 'made-up-token-text')
    await tab.fill('#token-area', 'made-up-token-area')

    const answer = await searchMain(tab, {
      names: ['Go made-up-shadow-pw', 'Go made-up-token-text', 'Go made-up-token-area'],
      texts: ['made-up-shadow-pw', 'made-up-token-text', 'made-up-token-area'],
    })

    expect(answer.cleaned).toEqual({ names: [[0, 'Go']], texts: [[0, '']] })
    expect(JSON.stringify(answer)).not.toContain('made-up')
  })

  it('finds a password input a script put outside the body of a child frame', async () => {
    const tab = await open(
      page('', `<iframe title="Vault" srcdoc="${srcdoc(OUTSIDE_BODY_FRAME)}"></iframe>`),
    )
    const inner = tab.frameLocator('iframe')
    await inner.locator('#pw').fill('made-up-outside-pw')
    const nodes = await childFrameNodes(tab)

    const answer = await inner.locator('body').evaluate(readFrame, {
      nodes: nodes.map((node) => ({ role: node.role, box: node.box ?? null })),
      names: ['Show made-up-outside-pw'],
    })

    expect(answer.cleaned).toEqual({ names: [[0, 'Show']], texts: [] })
    expect(JSON.stringify(answer)).not.toContain('made-up')
  })

  it('reads an input made in another document and moved into the frame as an input: its record says it is a password field, and its value is looked for', async () => {
    const tab = await open(MOVED_INTO_FRAME)
    const inner = tab.frameLocator('iframe')
    await inner.locator('#pw').fill('made-up-moved-pw')
    const nodes = await childFrameNodes(tab)

    const answer = await inner.locator('body').evaluate(readFrame, {
      nodes: nodes.map((node) => ({ role: node.role, box: node.box ?? null })),
      names: ['Show made-up-moved-pw'],
    })

    const fields = nodes.flatMap((node, i) => (node.role === 'textbox' ? [i] : []))
    expect(fields).toHaveLength(1)
    expect(pick(answer.records[fields[0]], ['tag', ...VALUE_KEYS])).toEqual({
      tag: 'input',
      password: true,
      holdsValue: true,
    })
    expect(answer.cleaned).toEqual({ names: [[0, 'Show']], texts: [] })
    expect(JSON.stringify(answer)).not.toContain('made-up')
  })

  it('cuts the value of a password input that owns text through aria-owns wherever it occurs, in a name and in a text that holds it before other words', async () => {
    const tab = await open(OWNING_PASSWORD)
    await tab.fill('#pw', 'made-up-owning-pw')

    const answer = await searchMain(tab, {
      names: ['made-up-owning-pw Owned words'],
      texts: ['made-up-owning-pw Owned words'],
    })

    expect(answer.cleaned).toEqual({ names: [[0, 'Owned words']], texts: [[0, 'Owned words']] })
    expect(JSON.stringify(answer)).not.toContain('made-up')
  })

  it("cuts the value of a password input that holds a text node wherever it occurs, in a text that holds it before the node's words and in a name where it is part of a longer word", async () => {
    const tab = await open(PASSWORD_WITH_TEXT_NODE)
    await tab.fill('#pw', 'made-up-node-pw')

    const answer = await searchMain(tab, {
      names: ['Amade-up-node-pwB'],
      texts: ['made-up-node-pw Hint words'],
    })

    expect(answer.cleaned).toEqual({ names: [[0, 'AB']], texts: [[0, 'Hint words']] })
    expect(JSON.stringify(answer)).not.toContain('made-up')
  })

  it('cuts a one-character password from a name where it stands as a word, and from no longer word', async () => {
    const tab = await open(ONE_PASSWORD)
    await tab.fill('#pw', 'q')

    const answer = await searchMain(tab, {
      names: ['Show q', 'Quick quiz', 'q', 'q and q'],
      texts: ['q', 'q is set'],
    })

    expect(answer.cleaned).toEqual({
      names: [[0, 'Show'], [2, ''], [3, 'and']],
      texts: [[0, '']],
    })
  })

  it('answers nothing for a lookup by a handed element', async () => {
    const tab = await open(ONE_PASSWORD)
    await tab.fill('#pw', 'made-up-handed-pw')

    const answer = await tab.locator('#pw').evaluate(readFrame, {
      nodes: [],
      handed: true,
      names: ['Show made-up-handed-pw'],
      texts: ['made-up-handed-pw'],
    })

    expect(answer.records.map((record) => record?.tag)).toEqual(['input'])
    expect(answer).not.toHaveProperty('cleaned')
    expect(JSON.stringify(answer)).not.toContain('made-up')
  })
})

const SERVED = 'http://frame-read.test/'

// Serves one page at every path under SERVED, so a reload and a second visit load a new document.
async function openServed(html: string): Promise<Page> {
  context = await browser.newContext({ viewport: { width: 800, height: 600 } })
  await context.route(`${SERVED}**`, (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }))
  const tab = await context.newPage()
  await tab.goto(SERVED)
  return tab
}

async function generationOf(tab: Page): Promise<number | null> {
  return (await tab.evaluate(readFrame, { nodes: [], documentRoot: true })).generation
}

const SHADOWING = page('', `
  <script>Object.defineProperty(performance, 'timeOrigin', { value: 1000, configurable: true })</script>
  <button>Pay</button>`)

const WITH_FRAME = page('', `
  <button data-testid="Outside">Outside</button>
  <iframe title="Inner" srcdoc="<button>Inside</button>"></iframe>`)

describe("the frame's document generation, read by the page read and the overlay pair", () => {
  it("returns the frame's records and its generation, a finite number", async () => {
    const tab = await open(MATCH)
    const { nodes } = await nodesOf(tab)

    const read = await tab.evaluate(readFrame, {
      nodes: nodes.map((node) => ({ role: node.role, box: node.box ?? null })),
      documentRoot: true,
    })

    expect(read.records).toHaveLength(nodes.length)
    expect(Number.isFinite(read.generation)).toBe(true)
  })

  it('gives the same generation for two reads of one document', async () => {
    const tab = await openServed(MATCH)

    const first = await generationOf(tab)
    const second = await generationOf(tab)

    expect(Number.isFinite(first)).toBe(true)
    expect(second).toBe(first)
  })

  it('gives a different generation after the page reloaded', async () => {
    const tab = await openServed(MATCH)
    const before = await generationOf(tab)

    await tab.reload()

    const after = await generationOf(tab)
    expect(Number.isFinite(after)).toBe(true)
    expect(after).not.toBe(before)
  })

  it('gives the same generation after pushState, which keeps the document', async () => {
    const tab = await openServed(MATCH)
    const before = await generationOf(tab)
    expect(Number.isFinite(before)).toBe(true)

    await tab.evaluate("history.pushState({}, '', '/next')")

    expect(tab.url()).toBe(`${SERVED}next`)
    expect(await generationOf(tab)).toBe(before)
  })

  it('tells two documents apart on a page that shadows performance.timeOrigin with a fixed value', async () => {
    const tab = await openServed(SHADOWING)
    const first = await generationOf(tab)
    const shadowedFirst: unknown = await tab.evaluate('performance.timeOrigin')

    await tab.goto(`${SERVED}second`)

    const second = await generationOf(tab)
    const shadowedSecond: unknown = await tab.evaluate('performance.timeOrigin')
    expect([shadowedFirst, shadowedSecond]).toEqual([1000, 1000])
    expect(Number.isFinite(first)).toBe(true)
    expect(Number.isFinite(second)).toBe(true)
    expect(second).not.toBe(first)
  })

  it("reads the element a locator hands it, with the generation of that element's own frame", async () => {
    const tab = await open(WITH_FRAME)
    const inner = tab.frameLocator('iframe')
    await inner.getByRole('button', { name: 'Inside' }).waitFor()

    const outside = await tab.getByTestId('Outside')
      .evaluate(readFrame, { nodes: [], handed: true })
    const inside = await inner.getByRole('button', { name: 'Inside' })
      .evaluate(readFrame, { nodes: [], handed: true })
    const innerFrame = await inner.locator('body').evaluate(readFrame, { nodes: [] })

    expect(outside.records.map((record) => record?.testId)).toEqual(['Outside'])
    expect(outside.generation).toBe(await generationOf(tab))
    expect(inside.records.map((record) => record?.tag)).toEqual(['button'])
    expect(Number.isFinite(inside.generation)).toBe(true)
    expect(inside.generation).toBe(innerFrame.generation)
  })

  it("returns the main frame's generation from both functions of the overlay pair", async () => {
    const tab = await openServed(OVERLAY_AND_MOVE)
    const read = await generationOf(tab)

    const hidden = await tab.evaluate(hideAgentQaElements, generationCandidate())
    const restored = await tab.evaluate(restoreAgentQaElements, generationCandidate())

    expect(Number.isFinite(hidden)).toBe(true)
    expect(hidden).toBe(read)
    expect(restored).toBe(read)
  })

  it('hands the hide and the restore of one snapshot two different candidates, each a negative safe integer', async () => {
    const handed: { fn: unknown; arg: unknown }[] = []
    const double = {
      evaluate: async (fn: unknown, arg: unknown) => {
        handed.push({ fn, arg })
        return null
      },
      locator: () => ({ ariaSnapshotJSON: async () => ({ role: 'document' }) }),
    } as unknown as Page

    await takeSnapshot(double)

    expect(handed.map(({ fn }) => fn)).toEqual([hideAgentQaElements, restoreAgentQaElements])
    const [hide, restore] = handed.map(({ arg }) => arg)
    for (const candidate of [hide, restore]) {
      expect(Number.isSafeInteger(candidate)).toBe(true)
      expect(candidate).toBeLessThan(0)
    }
    expect(restore).not.toBe(hide)
  })
})
