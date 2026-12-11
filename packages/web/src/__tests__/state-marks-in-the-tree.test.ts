import { afterEach, describe, expect, it } from 'vitest'
import { desiredStateSatisfied } from '@vostride/agent-qa-ctrl'
import type { ScreenState } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function treeOf(body: string): Promise<string> {
  return (await observe(body)).tree
}

async function observe(body: string): Promise<ScreenState> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`
  await created.getPage()!.setContent(html)
  return created.observe()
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

// The whole line: role, name, ref, any bounds, and exactly the marks asked for, in that order.
function wholeLine(role: string, name: string, ...marks: Mark[]): RegExp {
  const head = escape(`- ${role} ${JSON.stringify(name)}`)
  const tail = marks.map((mark) => ` \\[${escape(mark)}\\]`).join('')
  return new RegExp(`^${head} \\[ref=[^\\]]+\\]( @\\(-?\\d+,-?\\d+ \\d+x\\d+\\))?${tail}$`)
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
