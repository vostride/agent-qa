import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { chromium } from 'playwright-core'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { buildScreenState } from '@vostride/agent-qa-ctrl'
import type { InterimNode } from '@vostride/agent-qa-ctrl'
import type { ObservedNode } from '@vostride/agent-qa-schema'
import { observeTree } from '../observation.js'
import { readFrame } from '../page/read-frame.js'

const BOUNDS = { timeoutMs: 5_000, retryTimeoutMs: 30_000 }

const SHOWN = { enabled: true, focused: false, visible: true }

const CHECKOUT = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
  body{margin:0} .at{position:absolute;margin:0;box-sizing:border-box;font-size:14px}
</style></head><body>
  <h1 class="at" style="left:0;top:0;width:300px;height:40px">Checkout</h1>
  <button type="button" class="at" data-testid="pay" style="left:10px;top:60px;width:120px;height:40px">Pay</button>
  <button type="button" class="at" disabled style="left:140px;top:60px;width:120px;height:40px">Refund</button>
  <input class="at" aria-label="Coupon" placeholder="Code" style="left:10px;top:110px;width:200px;height:30px">
  <input class="at" type="range" aria-label="Tip" min="0" max="20" value="5" style="left:10px;top:150px;width:200px;height:20px">
  <a class="at" href="#help" title="Help page" style="left:10px;top:180px;width:80px;height:20px">Help</a>
  <div id="toast" class="at" role="dialog" aria-label="Added to bag" style="left:10px;top:210px;width:200px;height:50px">Added</div>
</body></html>`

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
  vi.restoreAllMocks()
  await context?.close()
  context = undefined
}, 60_000)

async function open(body: string): Promise<Page> {
  context = await browser.newContext({ viewport: { width: 1000, height: 800 } })
  const tab = await context.newPage()
  await tab.setContent(
    `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`,
  )
  return tab
}

// A node as the reader gave it, its bounds left out: they are the snapshot's box.
function find(nodes: InterimNode[], role: string, name: string): Omit<InterimNode, 'bounds'> {
  const found = nodes.find((node) => node.role === role && node.name === name)
  if (!found) throw new Error(`no ${role} "${name}" in the observation`)
  const { bounds: _bounds, ...node } = found
  return node
}

describe('values and flags read in the page', () => {
  it('a text input keeps its inner spaces, a textarea keeps its line break, and a value of five thousand characters comes back whole', async () => {
    const tab = await open(`
      <input aria-label="Spaced" value="two  spaces">
      <textarea aria-label="Notes">first
second</textarea>
      <input aria-label="Long">
      <script>document.querySelector('[aria-label=Long]').value = 'x'.repeat(5000)</script>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect(find(nodes, 'textbox', 'Spaced')).toEqual({
      role: 'textbox',
      name: 'Spaced',
      value: 'two  spaces',
      state: SHOWN,
      labels: { ariaLabel: 'Spaced' },
    })
    expect(find(nodes, 'textbox', 'Notes')).toEqual({
      role: 'textbox',
      name: 'Notes',
      value: 'first\nsecond',
      state: SHOWN,
      labels: { ariaLabel: 'Notes' },
    })
    expect(find(nodes, 'textbox', 'Long')).toEqual({
      role: 'textbox',
      name: 'Long',
      value: 'x'.repeat(5000),
      state: SHOWN,
      labels: { ariaLabel: 'Long' },
    })
    expect(find(nodes, 'textbox', 'Long').value).toHaveLength(5000)
  })

  it("a single select gives its chosen option's label as the value and one entry in its list, a multiple select two entries and no value", async () => {
    const tab = await open(`
      <select aria-label="Country">
        <option value="in" selected>India</option><option value="us">United States</option>
      </select>
      <select multiple aria-label="Letters">
        <option value="a" selected>Alpha</option><option value="b">Beta</option>
        <option value="g" selected>Gamma</option>
      </select>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect(find(nodes, 'combobox', 'Country')).toEqual({
      role: 'combobox',
      name: 'Country',
      value: 'India',
      selectedOptions: [{ label: 'India', value: 'in' }],
      state: SHOWN,
      labels: { ariaLabel: 'Country' },
    })
    expect(find(nodes, 'listbox', 'Letters')).toEqual({
      role: 'listbox',
      name: 'Letters',
      selectedOptions: [
        { label: 'Alpha', value: 'a' },
        { label: 'Gamma', value: 'g' },
      ],
      state: SHOWN,
      labels: { ariaLabel: 'Letters' },
    })
  })

  it('a contenteditable gives its text, and an ARIA slider its value, with the value text in the bag and the three limits where they were', async () => {
    const tab = await open(`
      <div contenteditable="true" role="textbox" aria-label="Editor">typed <b>bold</b></div>
      <div role="slider" tabindex="0" aria-label="Volume" aria-valuenow="3" aria-valuemin="0"
        aria-valuemax="5" aria-valuetext="Medium" style="width:100px;height:10px"></div>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect(find(nodes, 'textbox', 'Editor')).toEqual({
      role: 'textbox',
      name: 'Editor',
      value: 'typed bold',
      state: SHOWN,
      labels: { ariaLabel: 'Editor' },
    })
    expect(find(nodes, 'slider', 'Volume')).toEqual({
      role: 'slider',
      name: 'Volume',
      value: '3',
      attributes: { valuetext: 'Medium', valuenow: '3', valuemin: '0', valuemax: '5' },
      state: SHOWN,
      labels: { ariaLabel: 'Volume' },
    })
  })

  it('a select-only combobox and a textbox and a searchbox built from a div give the text they show whole as their value, beside a password input that gives none and native fields that read as before', async () => {
    // The password is made up.
    const tab = await open(`
      <div role="combobox" tabindex="0" aria-label="Fruit" aria-expanded="false">Apple  pie</div>
      <div role="textbox" aria-label="Draft">first<br>second</div>
      <div role="searchbox" aria-label="Find">shoes</div>
      <input aria-label="Secret" type="password" value="made-up-five">
      <input aria-label="City" value="Pune">
      <select aria-label="Size"><option selected>Small</option></select>
      <div contenteditable="true" role="textbox" aria-label="Editor">typed</div>`)

    const read = await observeTree(tab, BOUNDS)

    expect([
      find(read.nodes, 'combobox', 'Fruit'),
      find(read.nodes, 'textbox', 'Draft'),
      find(read.nodes, 'searchbox', 'Find'),
    ]).toEqual([
      {
        role: 'combobox',
        name: 'Fruit',
        value: 'Apple pie',
        state: { ...SHOWN, expanded: false },
        labels: { ariaLabel: 'Fruit' },
      },
      {
        role: 'textbox',
        name: 'Draft',
        value: 'first\nsecond',
        state: SHOWN,
        labels: { ariaLabel: 'Draft' },
      },
      {
        role: 'searchbox',
        name: 'Find',
        value: 'shoes',
        state: SHOWN,
        labels: { ariaLabel: 'Find' },
      },
    ])
    const fields = [
      ...observedOf(read.fullTree, 'combobox'),
      ...observedOf(read.fullTree, 'textbox'),
      ...observedOf(read.fullTree, 'searchbox'),
    ]
    const custom = (name: string) => fields.find((node) => node.name === name)
    expect(['Fruit', 'Draft', 'Find'].map((name) => custom(name)?.read?.value)).toEqual([
      'Apple pie',
      'first\nsecond',
      'shoes',
    ])
    const ownText = (node: ObservedNode) => [
      node.text,
      ...(node.children ?? []).filter(
        (child) => typeof child === 'string' || child.role === 'text',
      ),
    ]
    expect(fields.map((node) => [node.name, ...ownText(node)])).toEqual(
      fields.map((node) => [node.name, undefined]),
    )
    expect(find(read.nodes, 'textbox', 'Secret')).toEqual({
      role: 'textbox',
      name: 'Secret',
      valueStatus: 'withheld',
      holdsValue: true,
      state: SHOWN,
      labels: { ariaLabel: 'Secret' },
    })
    expect(find(read.nodes, 'textbox', 'City').value).toBe('Pune')
    expect(find(read.nodes, 'combobox', 'Size').value).toBe('Small')
    expect(find(read.nodes, 'textbox', 'Editor').value).toBe('typed')
    expect(JSON.stringify({ nodes: read.nodes, fullTree: read.fullTree })).not.toContain(
      'made-up-five',
    )
  })

  it('a custom slider with neither aria-valuenow nor aria-valuetext gives the text it shows as its value, and one with aria-valuenow gives that, with its value text beside it', async () => {
    const tab = await open(`
      <div role="slider" tabindex="0" aria-label="Rating">3 stars</div>
      <div role="spinbutton" tabindex="0" aria-label="Guests">4</div>
      <div role="slider" tabindex="0" aria-label="Volume" aria-valuenow="7" aria-valuetext="Loud"
        style="width:100px;height:10px"></div>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect([
      find(nodes, 'slider', 'Rating'),
      find(nodes, 'spinbutton', 'Guests'),
      find(nodes, 'slider', 'Volume'),
    ]).toEqual([
      {
        role: 'slider',
        name: 'Rating',
        value: '3 stars',
        state: SHOWN,
        labels: { ariaLabel: 'Rating' },
      },
      {
        role: 'spinbutton',
        name: 'Guests',
        value: '4',
        state: SHOWN,
        labels: { ariaLabel: 'Guests' },
      },
      {
        role: 'slider',
        name: 'Volume',
        value: '7',
        attributes: { valuetext: 'Loud', valuenow: '7' },
        state: SHOWN,
        labels: { ariaLabel: 'Volume' },
      },
    ])
  })

  it('a native box not ticked reads checked false, a role=checkbox with no aria-checked stays unknown, and an indeterminate box has the mixed marker', async () => {
    const tab = await open(`
      <label><input type="checkbox"> Off</label>
      <div role="checkbox" tabindex="0">Custom bare</div>
      <label><input type="checkbox" id="half"> Half</label>
      <script>document.getElementById('half').indeterminate = true</script>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect(find(nodes, 'checkbox', 'Off')).toEqual({
      role: 'checkbox',
      name: 'Off',
      state: { ...SHOWN, checked: false },
    })
    expect(find(nodes, 'checkbox', 'Custom bare')).toEqual({
      role: 'checkbox',
      name: 'Custom bare',
      state: SHOWN,
    })
    expect(find(nodes, 'checkbox', 'Half')).toEqual({
      role: 'checkbox',
      name: 'Half',
      attributes: { checked: 'mixed' },
      state: { ...SHOWN, checkedMixed: true },
    })
  })

  it("aria-expanded false reads expanded false, a control with none has no expanded, and the summary of an open and of a closed details reads true and false", async () => {
    const tab = await open(`
      <button aria-expanded="false">Menu</button><button>Plain</button>
      <details open><summary role="button">Open section</summary><p>body</p></details>
      <details><summary role="button">Closed section</summary><p>body</p></details>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect([
      find(nodes, 'button', 'Menu'),
      find(nodes, 'button', 'Plain'),
      find(nodes, 'button', 'Open section'),
      find(nodes, 'button', 'Closed section'),
    ]).toEqual([
      { role: 'button', name: 'Menu', state: { ...SHOWN, expanded: false } },
      { role: 'button', name: 'Plain', state: SHOWN },
      { role: 'button', name: 'Open section', state: { ...SHOWN, expanded: true } },
      { role: 'button', name: 'Closed section', state: { ...SHOWN, expanded: false } },
    ])
  })

  it('a button inside a disabled fieldset reads enabled false and prints disabled, in its element and in the whole tree', async () => {
    const tab = await open(`
      <fieldset disabled><legend>Payment</legend><button type="button">Pay</button></fieldset>
      <button type="button">Back</button>`)

    const read = await observeTree(tab, BOUNDS)

    expect(find(read.nodes, 'button', 'Pay').state).toEqual({ ...SHOWN, enabled: false })
    expect(find(read.nodes, 'button', 'Back').state).toEqual(SHOWN)
    const pay = observedOf(read.fullTree, 'button').find((node) => node.name === 'Pay')
    expect(pay?.disabled).toBe(true)
    expect(pay?.read?.state?.enabled).toBe(false)
    const { state } = buildScreenState({
      platform: 'web',
      nodes: read.nodes,
      viewport: { width: 1000, height: 800 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 1000, contentHeight: 800 },
      coordSpace: 'viewport',
      timestamp: 0,
    })
    const lines = state.tree.split('\n')
    expect(lines.find((line) => line.includes('"Pay"'))).toContain('[disabled]')
    expect(lines.find((line) => line.includes('"Back"'))).not.toContain('[disabled]')
  })

  it('aria-pressed true, false and mixed read as written, and a button with none has no pressed', async () => {
    const tab = await open(`
      <button aria-pressed="true">Bold</button><button aria-pressed="false">Italic</button>
      <button aria-pressed="mixed">Underline</button><button>Plain</button>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect([
      find(nodes, 'button', 'Bold'),
      find(nodes, 'button', 'Italic'),
      find(nodes, 'button', 'Underline'),
      find(nodes, 'button', 'Plain'),
    ]).toEqual([
      {
        role: 'button',
        name: 'Bold',
        attributes: { pressed: 'true' },
        state: { ...SHOWN, pressed: true },
      },
      { role: 'button', name: 'Italic', state: { ...SHOWN, pressed: false } },
      {
        role: 'button',
        name: 'Underline',
        attributes: { pressed: 'mixed' },
        state: { ...SHOWN, pressedMixed: true },
      },
      { role: 'button', name: 'Plain', state: SHOWN },
    ])
  })

  it('returns the observation when the page read fails: every field is not read and every flag the page would have given is absent', async () => {
    const tab = await open(`
      <input aria-label="Name" value="Ada">
      <select aria-label="Size"><option selected>Small</option></select>
      <label><input type="checkbox"> Off</label>
      <button aria-pressed="false">Bold</button>`)
    const working = await observeTree(tab, BOUNDS)
    const evaluate = tab.evaluate.bind(tab)
    vi.spyOn(tab, 'evaluate').mockImplementation((fn, arg) =>
      Object.is(fn, readFrame)
        ? Promise.reject(new Error('Execution context was destroyed'))
        : evaluate(fn, arg),
    )

    const failed = await observeTree(tab, BOUNDS)

    const shape = ({ nodes }: { nodes: InterimNode[] }) =>
      nodes.map(({ role, name, parentIndex }) => ({ role, name, parentIndex }))
    expect(shape(failed)).toEqual(shape(working))
    expect(failed.frames).toEqual([
      { nodes: working.frames[0].nodes, matched: 0, reached: true, failed: true },
    ])
    expect([
      find(failed.nodes, 'textbox', 'Name'),
      find(failed.nodes, 'combobox', 'Size'),
      find(failed.nodes, 'option', 'Small'),
      find(failed.nodes, 'checkbox', 'Off'),
      find(failed.nodes, 'button', 'Bold'),
    ]).toEqual([
      { role: 'textbox', name: 'Name', valueStatus: 'not-read' },
      { role: 'combobox', name: 'Size', valueStatus: 'not-read' },
      {
        role: 'option',
        name: 'Small',
        parentIndex: 1,
        attributes: { selected: 'true' },
        state: { selected: true },
        noRef: 'zero-size',
      },
      { role: 'checkbox', name: 'Off' },
      { role: 'button', name: 'Bold' },
    ])
  })

  it('every node of a checkout page has its box in whole pixels, its state, its labels, its value and the limits where they were', async () => {
    context = await browser.newContext({ viewport: { width: 800, height: 600 } })
    const tab = await context.newPage()
    await tab.setContent(CHECKOUT)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect(nodes).toEqual([
      {
        role: 'heading',
        name: 'Checkout',
        attributes: { level: '1' },
        bounds: { x: 0, y: 0, width: 300, height: 40 },
        state: SHOWN,
      },
      {
        role: 'button',
        name: 'Pay',
        bounds: { x: 10, y: 60, width: 120, height: 40 },
        state: SHOWN,
        labels: { testId: 'pay' },
      },
      {
        role: 'button',
        name: 'Refund',
        attributes: { disabled: 'true' },
        bounds: { x: 140, y: 60, width: 120, height: 40 },
        state: { enabled: false, focused: false, visible: true },
      },
      {
        role: 'textbox',
        name: 'Coupon',
        value: '',
        attributes: { placeholder: 'Code' },
        bounds: { x: 10, y: 110, width: 200, height: 30 },
        state: SHOWN,
        labels: { ariaLabel: 'Coupon', placeholder: 'Code' },
      },
      {
        role: 'slider',
        name: 'Tip',
        value: '5',
        attributes: { valuenow: '5', valuemin: '0', valuemax: '20' },
        bounds: { x: 10, y: 150, width: 200, height: 20 },
        state: SHOWN,
        labels: { ariaLabel: 'Tip' },
      },
      {
        role: 'link',
        name: 'Help',
        attributes: { url: '#help', cursor: 'pointer' },
        bounds: { x: 10, y: 180, width: 80, height: 20 },
        state: SHOWN,
        labels: { title: 'Help page' },
      },
      {
        role: 'dialog',
        name: 'Added to bag',
        text: 'Added',
        bounds: { x: 10, y: 210, width: 200, height: 50 },
        state: SHOWN,
        labels: { ariaLabel: 'Added to bag' },
      },
    ])
  })

  it("a password field is withheld with whether it holds a value, and its value is in no string of the nodes or of the whole tree", async () => {
    // The passwords are made up.
    const tab = await open(`
      <label>Plain <input type="password" value="made-up-one"></label>
      <input aria-label="Shown" type="text" autocomplete="current-password" value="made-up-two">
      <table><tr><td><input type="password" value="made-up-three"></td></tr></table>
      <input aria-label="Empty" type="password">`)

    const read = await observeTree(tab, BOUNDS)

    expect([
      find(read.nodes, 'textbox', 'Plain'),
      find(read.nodes, 'textbox', 'Shown'),
      find(read.nodes, 'textbox', 'Empty'),
    ]).toEqual([
      { role: 'textbox', name: 'Plain', valueStatus: 'withheld', holdsValue: true, state: SHOWN },
      {
        role: 'textbox',
        name: 'Shown',
        valueStatus: 'withheld',
        holdsValue: true,
        state: SHOWN,
        labels: { ariaLabel: 'Shown' },
      },
      {
        role: 'textbox',
        name: 'Empty',
        valueStatus: 'withheld',
        holdsValue: false,
        state: SHOWN,
        labels: { ariaLabel: 'Empty' },
      },
    ])
    const unnamed = read.nodes.filter((node) => node.role === 'textbox' && node.name === undefined)
    expect(unnamed.map(({ valueStatus, holdsValue }) => ({ valueStatus, holdsValue }))).toEqual([
      { valueStatus: 'withheld', holdsValue: true },
    ])
    const serialized = JSON.stringify({ nodes: read.nodes, fullTree: read.fullTree })
    for (const password of ['made-up-one', 'made-up-two', 'made-up-three']) {
      expect(serialized).not.toContain(password)
    }
  })

  it("the options of a closed select after a hidden placeholder read nothing of the page: no selected, no label and no state", async () => {
    const tab = await open(`
      <select aria-label="Country">
        <option value="" disabled selected hidden>Select a country</option>
        <option value="in" data-testid="india">India</option>
        <option value="us" data-testid="states">United States</option>
      </select>`)

    const read = await observeTree(tab, BOUNDS)

    expect(find(read.nodes, 'combobox', 'Country')).toEqual({
      role: 'combobox',
      name: 'Country',
      value: 'Select a country',
      selectedOptions: [{ label: 'Select a country', value: '' }],
      state: SHOWN,
      labels: { ariaLabel: 'Country' },
    })
    expect([
      find(read.nodes, 'option', 'India'),
      find(read.nodes, 'option', 'United States'),
    ]).toEqual([
      { role: 'option', name: 'India', parentIndex: 0, noRef: 'zero-size' },
      { role: 'option', name: 'United States', parentIndex: 0, noRef: 'zero-size' },
    ])
    const options = observedOf(read.fullTree, 'option')
    expect(options.map(({ name, selected, read: facts }) => ({ name, selected, facts }))).toEqual([
      { name: 'India', selected: undefined, facts: undefined },
      { name: 'United States', selected: undefined, facts: undefined },
    ])
  })

  it('a hidden placeholder before an open list leaves each option its own box and its own selected', async () => {
    const tab = await open(`
      <select aria-label="Pick" size="3">
        <option value="" hidden>Choose</option>
        <option>One</option><option selected>Two</option><option>Three</option>
      </select>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect([
      find(nodes, 'option', 'One'),
      find(nodes, 'option', 'Two'),
      find(nodes, 'option', 'Three'),
    ].map(({ name, state }) => ({ name, selected: state?.selected }))).toEqual([
      { name: 'One', selected: false },
      { name: 'Two', selected: true },
      { name: 'Three', selected: false },
    ])
  })

  it('a hidden twin stacked on a password field gives it neither its value, nor its label, nor its visibility', async () => {
    // The passwords are made up.
    const at = 'position:absolute;left:0;top:0;width:200px;height:30px;margin:0;border:0;padding:0'
    const tab = await open(`
      <div style="position:relative;height:40px">
        <input aria-label="Shown" type="text" value="plain-twin" style="${at};visibility:hidden">
        <input aria-label="Password" type="password" value="made-up-four" style="${at}">
      </div>`)

    const read = await observeTree(tab, BOUNDS)

    expect(find(read.nodes, 'textbox', 'Password')).toEqual({
      role: 'textbox',
      name: 'Password',
      valueStatus: 'withheld',
      holdsValue: true,
      state: SHOWN,
      labels: { ariaLabel: 'Password' },
    })
    const serialized = JSON.stringify({ nodes: read.nodes, fullTree: read.fullTree })
    expect(serialized).not.toContain('plain-twin')
    expect(serialized).not.toContain('made-up-four')
  })

  it('a field whose display computes inline, with content printed right after its value, reads its value, its labels and its state, twice running', async () => {
    const pages = [
      {
        body: `<style>.k{all:unset}.k::after{content:"kg"}</style>
          <input class="k" aria-label="Weight" value="5" data-testid="w">`,
        role: 'textbox',
        name: 'Weight',
        field: { value: '5', labels: { testId: 'w', ariaLabel: 'Weight' }, state: SHOWN },
      },
      {
        body: `<textarea style="all:unset" role="combobox" aria-label="Search" data-testid="q">shoes</textarea>`,
        role: 'combobox',
        name: 'Search',
        field: { value: 'shoes', labels: { testId: 'q', ariaLabel: 'Search' }, state: SHOWN },
      },
    ]

    const tab = await open('')
    const seen = []
    const expected = []
    for (const { body, role, name, field } of pages) {
      await tab.setContent(
        `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`,
      )
      for (const observation of ['first', 'second']) {
        const read = await observeTree(tab, BOUNDS)
        const { value, labels, state } = find(read.nodes, role, name)
        seen.push({ observation, name, field: { value, labels, state } })
        expected.push({ observation, name, field })
        expect(JSON.stringify({ nodes: read.nodes, fullTree: read.fullTree }))
          .not.toContain('"inline"')
      }
    }
    expect(seen).toEqual(expected)
  })
})

describe('an element Playwright leaves out of its tree gives a node nothing, on every observation', () => {
  it('the boxes after ticked ones inside a closed details read their own checked and data-testid, twice running', async () => {
    const tab = await open(`
      <style>.row{display:flex;gap:8px;height:28px;align-items:center}</style>
      <details><summary>Experimental</summary>
        <div class="row"><input type="checkbox" id="a" data-testid="exp-a" checked><label for="a">Fast mode</label></div>
        <div class="row"><input type="checkbox" id="b" data-testid="exp-b" checked><label for="b">Beta sync</label></div>
      </details>
      <div class="row"><input type="checkbox" id="c" data-testid="email-me"><label for="c">Email me</label></div>
      <div class="row"><input type="checkbox" id="d" data-testid="sms-me"><label for="d">Text me</label></div>`)

    for (const observation of ['first', 'second']) {
      const { nodes } = await observeTree(tab, BOUNDS)
      const boxes = [find(nodes, 'checkbox', 'Email me'), find(nodes, 'checkbox', 'Text me')]
      expect({
        observation,
        boxes: boxes.map(({ state, labels }) => ({
          checked: state?.checked,
          testId: labels?.testId,
        })),
      }).toEqual({
        observation,
        boxes: [{ checked: false, testId: 'email-me' }, { checked: false, testId: 'sms-me' }],
      })
    }
  })

  it('the fields after filled ones inside a closed details read their own value and data-testid, twice running', async () => {
    const tab = await open(`
      <style>.field{margin:0 0 12px} .field label{display:block} .field input{width:240px}</style>
      <form>
        <details><summary>Billing address (optional)</summary>
          <div class="field"><label for="street">Street</label><input type="text" id="street" data-testid="street" value="12 Hidden Lane"></div>
          <div class="field"><label for="city">City</label><input type="text" id="city" data-testid="city" value="Pune"></div>
        </details>
        <div class="field"><label for="email">Email</label><input type="text" id="email" data-testid="email"></div>
        <div class="field"><label for="phone">Phone</label><input type="text" id="phone" data-testid="phone" value="555"></div>
      </form>`)

    for (const observation of ['first', 'second']) {
      const { nodes } = await observeTree(tab, BOUNDS)
      const fields = [find(nodes, 'textbox', 'Email'), find(nodes, 'textbox', 'Phone')]
      expect({
        observation,
        fields: fields.map(({ value, labels }) => ({ value, testId: labels?.testId })),
      }).toEqual({
        observation,
        fields: [{ value: '', testId: 'email' }, { value: '555', testId: 'phone' }],
      })
    }
  })

  it('a button after an expanded one hidden until-found reads its own expanded, twice running', async () => {
    const tab = await open(`
      <div hidden="until-found"><button aria-expanded="true" data-testid="hidden-menu">Menu</button></div>
      <button aria-expanded="false" data-testid="menu">Menu</button>`)

    for (const observation of ['first', 'second']) {
      const { nodes } = await observeTree(tab, BOUNDS)
      const { state, labels } = find(nodes, 'button', 'Menu')
      expect({ observation, expanded: state?.expanded, testId: labels?.testId }).toEqual({
        observation,
        expanded: false,
        testId: 'menu',
      })
    }
  })

  it('a collapse twin stacked on a password field gives it neither its value nor its label, twice running', async () => {
    // The password is made up.
    const at = 'position:absolute;left:0;top:0;width:200px;height:30px;margin:0;border:0;padding:0'
    const tab = await open(`
      <div style="position:relative;height:40px">
        <input aria-label="Shown" type="text" value="plain-twin" style="${at};visibility:collapse">
        <input aria-label="Password" type="password" value="made-up-five" style="${at}">
      </div>`)

    for (const observation of ['first', 'second']) {
      const read = await observeTree(tab, BOUNDS)
      expect({ observation, field: find(read.nodes, 'textbox', 'Password') }).toEqual({
        observation,
        field: {
          role: 'textbox',
          name: 'Password',
          valueStatus: 'withheld',
          holdsValue: true,
          state: SHOWN,
          labels: { ariaLabel: 'Password' },
        },
      })
      const serialized = JSON.stringify({ nodes: read.nodes, fullTree: read.fullTree })
      expect(serialized).not.toContain('plain-twin')
      expect(serialized).not.toContain('made-up-five')
    }
  })

  it('a display:contents button after the same button inside a closed details reads its own data-testid and pressed, twice running', async () => {
    const tab = await open(`
      <details><summary>More</summary>
        <button style="display:contents" data-testid="hidden-go" aria-pressed="true"><svg width="16" height="16" role="img" aria-label="Go"></svg></button>
      </details>
      <button style="display:contents" data-testid="go" aria-pressed="false"><svg width="16" height="16" role="img" aria-label="Go"></svg></button>`)

    for (const observation of ['first', 'second']) {
      const { nodes } = await observeTree(tab, BOUNDS)
      const { state, labels } = find(nodes, 'button', 'Go')
      expect({ observation, pressed: state?.pressed, testId: labels?.testId }).toEqual({
        observation,
        pressed: false,
        testId: 'go',
      })
    }
  })
})

describe('a node with a native ref and no box of its own', () => {
  it('a display:contents control whose content is text only reads its own labels, its enabled and the visible of an element with no box', async () => {
    const tab = await open(`
      <button type="button" style="display:contents" data-testid="contents-pay" title="Pay now">Pay</button>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect(find(nodes, 'button', 'Pay')).toEqual({
      role: 'button',
      name: 'Pay',
      state: { enabled: true, focused: false, visible: false },
      labels: { testId: 'contents-pay', title: 'Pay now' },
    })
  })

  it('a display:contents button after a hidden one reads its own pressed, never the hidden one\'s', async () => {
    const tab = await open(`
      <button type="button" hidden aria-pressed="true">First</button>
      <button type="button" style="display:contents" aria-pressed="false">Second</button>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect(find(nodes, 'button', 'Second').state).toEqual({
      enabled: true,
      focused: false,
      visible: false,
      pressed: false,
    })
  })

  it('each display:contents row of a grid reads its own data-testid through its cells', async () => {
    const tab = await open(`
      <div role="grid" aria-label="Orders" style="display:grid;grid-template-columns:100px 100px">
        <div role="row" style="display:contents" data-testid="row-one">
          <div role="gridcell">A1</div><div role="gridcell">B1</div>
        </div>
        <div role="row" style="display:contents" data-testid="row-two">
          <div role="gridcell">A2</div><div role="gridcell">B2</div>
        </div>
      </div>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    const rows = nodes.filter((node) => node.role === 'row')
    expect(rows.map(({ labels, state }) => ({ labels, state }))).toEqual([
      { labels: { testId: 'row-one' }, state: { enabled: true, focused: false, visible: false } },
      { labels: { testId: 'row-two' }, state: { enabled: true, focused: false, visible: false } },
    ])
  })

  it('a display:contents tab in a shadow root, inside a display:contents host, reads its own data-testid and never its host\'s', async () => {
    const tab = await open(`
      <div id="host" style="display:contents" data-testid="tab-host"><span role="img" aria-label="star" style="display:inline-block;width:10px;height:10px"></span></div>
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
          '<div role="tab" style="display:contents" data-testid="shadow-tab">Starred <slot></slot></div>'
      </script>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    const tabs = nodes.filter((node) => node.role === 'tab')
    expect(tabs.map((node) => node.labels)).toEqual([{ testId: 'shadow-tab' }])
  })

  it("a closed select's options carry no label and no state the page gave, beside a display:contents control that carries its own", async () => {
    const tab = await open(`
      <select aria-label="Size"><option>Small</option><option selected>Large</option></select>
      <a href="#more" style="display:contents" data-testid="contents-more">More</a>`)

    const { nodes } = await observeTree(tab, BOUNDS)

    expect([find(nodes, 'option', 'Small'), find(nodes, 'option', 'Large')]).toEqual([
      { role: 'option', name: 'Small', parentIndex: 0, noRef: 'zero-size' },
      {
        role: 'option',
        name: 'Large',
        parentIndex: 0,
        attributes: { selected: 'true' },
        state: { selected: true },
        noRef: 'zero-size',
      },
    ])
    expect(find(nodes, 'link', 'More').labels).toEqual({ testId: 'contents-more' })
  })
})

const srcdoc = (html: string) => html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')

// A document whose body takes no pointer input, so none of its nodes has a native ref: a text field
// holding a value, a ticked checkbox and one not ticked. Playwright's tree states a ticked box
// whether or not the page read reaches it; a box not ticked reads false only in the page.
const NO_POINTER_INPUT_DOCUMENT = `<!doctype html><html><head><meta charset="utf-8"></head><body style="pointer-events: none">
  <input aria-label="Name" value="Ada Lovelace">
  <label><input type="checkbox" checked> Agree</label>
  <label><input type="checkbox"> Subscribe</label>
</body></html>`

async function expectFrameFieldsRead(tab: Page) {
  const read = await observeTree(tab, BOUNDS)

  const name = find(read.nodes, 'textbox', 'Name')
  expect(name.value).toBe('Ada Lovelace')
  expect(name.valueStatus).toBeUndefined()
  expect(find(read.nodes, 'checkbox', 'Agree').state?.checked).toBe(true)
  expect(find(read.nodes, 'checkbox', 'Subscribe').state?.checked).toBe(false)
  const { state } = buildScreenState({
    platform: 'web',
    nodes: read.nodes,
    viewport: { width: 1000, height: 800 },
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 1000, contentHeight: 800 },
    coordSpace: 'viewport',
    timestamp: 0,
  })
  const lines = state.tree.split('\n')
  expect(lines.find((line) => line.includes('textbox "Name"'))).toContain('value: "Ada Lovelace"')
  expect(lines.find((line) => line.includes('checkbox "Agree"'))).toContain('[checked]')
  expect(lines.find((line) => line.includes('checkbox "Subscribe"'))).toContain('[unchecked]')
}

describe('a child frame none of whose nodes has a native ref', () => {
  it("reads a field's value, a ticked checkbox and one not ticked in an iframe whose body takes no pointer input, through the iframe's ref", async () => {
    const tab = await open(`<iframe srcdoc="${srcdoc(NO_POINTER_INPUT_DOCUMENT)}"></iframe>`)
    await tab.frameLocator('iframe').getByRole('checkbox', { name: 'Subscribe' }).waitFor()

    await expectFrameFieldsRead(tab)
  })

  it("reads them in such a frame two levels down, through its own iframe's ref", async () => {
    const outer = `<!doctype html><html><head><meta charset="utf-8"></head><body>
      <p>Outer frame</p><iframe srcdoc="${srcdoc(NO_POINTER_INPUT_DOCUMENT)}"></iframe>
    </body></html>`
    const tab = await open(`<iframe srcdoc="${srcdoc(outer)}"></iframe>`)
    const inner = tab.frameLocator('iframe').frameLocator('iframe')
    await inner.getByRole('checkbox', { name: 'Subscribe' }).waitFor()

    await expectFrameFieldsRead(tab)
  })
})

// The nodes of the whole tree with this role, in order.
function observedOf(nodes: readonly (ObservedNode | string)[], role: string): ObservedNode[] {
  return nodes.flatMap((node) => {
    if (typeof node === 'string') return []
    const own = node.role === role ? [node] : []
    return [...own, ...observedOf(node.children ?? [], role)]
  })
}
