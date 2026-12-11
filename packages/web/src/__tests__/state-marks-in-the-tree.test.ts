import { afterEach, describe, expect, it, vi } from 'vitest'
import { desiredStateSatisfied } from '@vostride/agent-qa-ctrl'
import type { ScreenState } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import { readFrame } from '../page/read-frame.js'
import { FOCUS_AND_VALIDITY_PAGE, STATE_MARKS_PAGE } from './fixtures/tree-pages.js'

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function treeOf(body: string): Promise<string> {
  return (await observe(body)).tree
}

async function observe(body: string): Promise<ScreenState> {
  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`
  return (await openPage(html)).observe()
}

async function openPage(html: string): Promise<WebPlatformAdapter> {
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

function lineOf(tree: string, role: string, name: string): string {
  const head = `- ${role} ${JSON.stringify(name)}`
  const found = tree
    .split('\n')
    .filter((line) => line.trimStart() === head || line.trimStart().startsWith(`${head} `))
  if (found.length !== 1) {
    throw new Error(`expected one ${role} "${name}" line, found ${String(found.length)}:\n${tree}`)
  }
  return found[0]!.trimStart()
}

type Mark =
  | 'checked'
  | 'unchecked'
  | 'checked=mixed'
  | 'selected'
  | 'unselected'
  | 'expanded'
  | 'collapsed'
  | 'pressed'
  | 'unpressed'
  | 'pressed=mixed'
  | 'focused'
  | 'invalid'
  | 'level=2'

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const marksOf = (marks: Mark[]): string => marks.map((mark) => ` \\[${escape(mark)}\\]`).join('')

const headOf = (role: string, name: string): string =>
  `^${escape(`- ${role} ${JSON.stringify(name)}`)} \\[ref=[^\\]]+\\]( @\\(-?\\d+,-?\\d+ \\d+x\\d+\\))?`

// The whole line: role, name, ref, any bounds, and exactly the marks asked for, in that order.
function wholeLine(role: string, name: string, ...marks: Mark[]): RegExp {
  return new RegExp(`${headOf(role, name)}${marksOf(marks)}$`)
}

// A field's line up to its marks: exactly the marks asked for, and no other mark after them.
function fieldMarks(role: string, name: string, ...marks: Mark[]): RegExp {
  return new RegExp(`${headOf(role, name)}${marksOf(marks)}(?! \\[)`)
}

describe('the state marks the web planner tree prints', () => {
  it('a ticked checkbox, a chosen radio and an on switch print checked, and the same controls not ticked print unchecked', async () => {
    const tree = await treeOf(`
      <label><input type="checkbox" checked> Terms</label>
      <label><input type="checkbox"> News</label>
      <label><input type="radio" name="size" checked> Large</label>
      <label><input type="radio" name="size"> Small</label>
      <button role="switch" aria-checked="true">Wifi</button>
      <button role="switch" aria-checked="false">Bluetooth</button>`)

    expect(lineOf(tree, 'checkbox', 'Terms')).toMatch(wholeLine('checkbox', 'Terms', 'checked'))
    expect(lineOf(tree, 'radio', 'Large')).toMatch(wholeLine('radio', 'Large', 'checked'))
    expect(lineOf(tree, 'switch', 'Wifi')).toMatch(wholeLine('switch', 'Wifi', 'checked'))
    expect(lineOf(tree, 'checkbox', 'News')).toMatch(wholeLine('checkbox', 'News', 'unchecked'))
    expect(lineOf(tree, 'radio', 'Small')).toMatch(wholeLine('radio', 'Small', 'unchecked'))
    expect(lineOf(tree, 'switch', 'Bluetooth')).toMatch(
      wholeLine('switch', 'Bluetooth', 'unchecked'),
    )
  })

  it("a selected tab and a closed select's chosen option print selected, the other tab prints unselected, and the options say why they have no ref", async () => {
    const tree = await treeOf(`
      <div role="tablist">
        <button role="tab" aria-selected="true">Overview</button>
        <button role="tab" aria-selected="false">Details</button>
      </div>
      <select aria-label="Size"><option>Small</option><option selected>Large</option></select>`)

    expect(lineOf(tree, 'tab', 'Overview')).toMatch(wholeLine('tab', 'Overview', 'selected'))
    expect(lineOf(tree, 'option', 'Large')).toBe('- option "Large" [selected] [no ref: zero size]')
    expect(lineOf(tree, 'tab', 'Details')).toMatch(wholeLine('tab', 'Details', 'unselected'))
    expect(lineOf(tree, 'option', 'Small')).toBe('- option "Small" [no ref: zero size]')
  })

  it('the options of a closed select after a hidden placeholder print no selected mark and the reason they have no ref', async () => {
    const tree = await treeOf(`
      <select aria-label="Country">
        <option value="" disabled selected hidden>Select a country</option>
        <option value="in">India</option>
        <option value="us">United States</option>
      </select>`)

    expect(lineOf(tree, 'option', 'India')).toBe('- option "India" [no ref: zero size]')
    expect(lineOf(tree, 'option', 'United States')).toBe(
      '- option "United States" [no ref: zero size]',
    )
  })

  it('a box after ticked ones inside a closed details prints unchecked on a second observation, and a click that asks for checked on it is not skipped', async () => {
    await observe(`
      <style>.row{display:flex;gap:8px;height:28px;align-items:center}</style>
      <details><summary>Experimental</summary>
        <div class="row"><input type="checkbox" id="a" checked><label for="a">Fast mode</label></div>
        <div class="row"><input type="checkbox" id="b" checked><label for="b">Beta sync</label></div>
      </details>
      <div class="row"><input type="checkbox" id="c"><label for="c">Email me</label></div>
      <div class="row"><input type="checkbox" id="d"><label for="d">Text me</label></div>`)
    const state = await adapter!.observe()
    const box = state.elements.find((el) => el.role === 'checkbox' && el.name === 'Email me')
    if (!box) throw new Error('no checkbox "Email me" in the observation')

    expect(lineOf(state.tree, 'checkbox', 'Email me')).toMatch(
      wholeLine('checkbox', 'Email me', 'unchecked'),
    )
    expect(
      desiredStateSatisfied({ type: 'click', ref: box.ref, desiredState: 'checked' }, state),
    ).toBeUndefined()
  })

  it('an expanded button prints expanded and a pressed button prints pressed', async () => {
    const tree = await treeOf(`
      <button aria-expanded="true">Menu</button>
      <button aria-pressed="true">Bold</button>`)

    expect(lineOf(tree, 'button', 'Menu')).toMatch(wholeLine('button', 'Menu', 'expanded'))
    expect(lineOf(tree, 'button', 'Bold')).toMatch(wholeLine('button', 'Bold', 'pressed'))
  })
})

describe('both values of each flag on a real page', () => {
  async function marksTree(): Promise<string> {
    return (await (await openPage(STATE_MARKS_PAGE)).observe()).tree
  }

  it('a ticked checkbox prints checked, an unticked one unchecked, an indeterminate one checked=mixed, and a checkbox role with no aria-checked prints no checked mark', async () => {
    const tree = await marksTree()

    expect(lineOf(tree, 'checkbox', 'Ticked')).toMatch(wholeLine('checkbox', 'Ticked', 'checked'))
    expect(lineOf(tree, 'checkbox', 'Unticked')).toMatch(
      wholeLine('checkbox', 'Unticked', 'unchecked'),
    )
    expect(lineOf(tree, 'checkbox', 'Partly')).toMatch(
      wholeLine('checkbox', 'Partly', 'checked=mixed'),
    )
    expect(lineOf(tree, 'checkbox', 'Unstated box')).toMatch(wholeLine('checkbox', 'Unstated box'))
  })

  it('a tab with aria-selected true prints selected, one with false prints unselected, and one with neither prints no selected mark', async () => {
    const tree = await marksTree()

    expect(lineOf(tree, 'tab', 'Overview')).toMatch(wholeLine('tab', 'Overview', 'selected'))
    expect(lineOf(tree, 'tab', 'Specs')).toMatch(wholeLine('tab', 'Specs', 'unselected'))
    expect(lineOf(tree, 'tab', 'Reviews')).toMatch(wholeLine('tab', 'Reviews'))
  })

  it('in an open multiple select a chosen option prints selected and one not chosen unselected, and in a closed select only the chosen option prints selected', async () => {
    const tree = await marksTree()

    expect(lineOf(tree, 'option', 'Small')).toMatch(wholeLine('option', 'Small', 'selected'))
    expect(lineOf(tree, 'option', 'Medium')).toMatch(wholeLine('option', 'Medium', 'unselected'))
    expect(lineOf(tree, 'option', 'Large')).toMatch(wholeLine('option', 'Large', 'selected'))
    expect(lineOf(tree, 'option', 'Green')).toBe('- option "Green" [selected] [no ref: zero size]')
    expect(lineOf(tree, 'option', 'Red')).toBe('- option "Red" [no ref: zero size]')
    expect(lineOf(tree, 'option', 'Blue')).toBe('- option "Blue" [no ref: zero size]')
  })

  it('aria-expanded true prints expanded and false collapsed, the summary of an open details prints expanded and of a closed one collapsed, and a button with neither prints no expanded mark', async () => {
    const tree = await marksTree()

    expect(lineOf(tree, 'button', 'Menu')).toMatch(wholeLine('button', 'Menu', 'expanded'))
    expect(lineOf(tree, 'button', 'Filters')).toMatch(wholeLine('button', 'Filters', 'collapsed'))
    expect(lineOf(tree, 'button', 'Shipping')).toMatch(wholeLine('button', 'Shipping', 'expanded'))
    expect(lineOf(tree, 'button', 'Returns')).toMatch(wholeLine('button', 'Returns', 'collapsed'))
    expect(lineOf(tree, 'button', 'Save')).toMatch(wholeLine('button', 'Save'))
  })

  it('aria-pressed true, false and mixed print pressed, unpressed and pressed=mixed, and a plain button prints no pressed mark', async () => {
    const tree = await marksTree()

    expect(lineOf(tree, 'button', 'Bold')).toMatch(wholeLine('button', 'Bold', 'pressed'))
    expect(lineOf(tree, 'button', 'Italic')).toMatch(wholeLine('button', 'Italic', 'unpressed'))
    expect(lineOf(tree, 'button', 'Underline')).toMatch(
      wholeLine('button', 'Underline', 'pressed=mixed'),
    )
    expect(lineOf(tree, 'button', 'Clear')).toMatch(wholeLine('button', 'Clear'))
  })

  it('with the page read failing no flag prints a false mark, and a ticked checkbox still prints checked', async () => {
    const web = await openPage(STATE_MARKS_PAGE)
    const page = web.getPage()!
    const evaluate = page.evaluate.bind(page)
    vi.spyOn(page, 'evaluate').mockImplementation((fn, arg) =>
      Object.is(fn, readFrame)
        ? Promise.reject(new Error('Execution context was destroyed'))
        : evaluate(fn, arg),
    )

    const { tree } = await web.observe()

    for (const mark of ['[unchecked]', '[unselected]', '[collapsed]', '[unpressed]']) {
      expect(tree).not.toContain(mark)
    }
    expect(lineOf(tree, 'checkbox', 'Ticked')).toMatch(wholeLine('checkbox', 'Ticked', 'checked'))
    expect(lineOf(tree, 'checkbox', 'Unticked')).toMatch(wholeLine('checkbox', 'Unticked'))
  })
})

describe('focus, validity and level on a real page', () => {
  it('the field that has focus prints focused, a field marked invalid prints invalid, and an h2 prints level=2', async () => {
    const { tree } = await (await openPage(FOCUS_AND_VALIDITY_PAGE)).observe()

    expect(lineOf(tree, 'textbox', 'Name')).toMatch(fieldMarks('textbox', 'Name', 'focused'))
    expect(lineOf(tree, 'textbox', 'Email')).toMatch(fieldMarks('textbox', 'Email', 'invalid'))
    expect(lineOf(tree, 'heading', 'Delivery')).toMatch(wholeLine('heading', 'Delivery', 'level=2'))
  })
})
