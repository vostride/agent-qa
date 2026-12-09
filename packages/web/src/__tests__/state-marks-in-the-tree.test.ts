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
  const head = `- ${role} ${JSON.stringify(name)} [ref=`
  const found = tree.split('\n').filter((line) => line.trimStart().startsWith(head))
  if (found.length !== 1) {
    throw new Error(`expected one ${role} "${name}" line, found ${String(found.length)}:\n${tree}`)
  }
  return found[0]!.trimStart()
}

// The whole line: role, name, ref, any bounds, and the one mark asked for or none.
function wholeLine(role: string, name: string, mark?: 'checked' | 'selected'): RegExp {
  const escaped = `- ${role} ${JSON.stringify(name)}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const tail = mark === undefined ? '' : ` \\[${mark}\\]`
  return new RegExp(`^${escaped} \\[ref=[^\\]]+\\]( @\\(-?\\d+,-?\\d+ \\d+x\\d+\\))?${tail}$`)
}

describe('the state marks the web planner tree prints', () => {
  it('a ticked checkbox, a chosen radio and an on switch print checked, and the same controls not ticked print none', async () => {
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
    expect(lineOf(tree, 'checkbox', 'News')).toMatch(wholeLine('checkbox', 'News'))
    expect(lineOf(tree, 'radio', 'Small')).toMatch(wholeLine('radio', 'Small'))
    expect(lineOf(tree, 'switch', 'Bluetooth')).toMatch(wholeLine('switch', 'Bluetooth'))
  })

  it("a selected tab and a select's chosen option print selected", async () => {
    const tree = await treeOf(`
      <div role="tablist">
        <button role="tab" aria-selected="true">Overview</button>
        <button role="tab" aria-selected="false">Details</button>
      </div>
      <select aria-label="Size"><option>Small</option><option selected>Large</option></select>`)

    expect(lineOf(tree, 'tab', 'Overview')).toMatch(wholeLine('tab', 'Overview', 'selected'))
    expect(lineOf(tree, 'option', 'Large')).toMatch(wholeLine('option', 'Large', 'selected'))
    expect(lineOf(tree, 'tab', 'Details')).toMatch(wholeLine('tab', 'Details'))
    expect(lineOf(tree, 'option', 'Small')).toMatch(wholeLine('option', 'Small'))
  })

  it('the options after a hidden placeholder print no selected, and no click on them is skipped', async () => {
    const state = await observe(`
      <select aria-label="Country">
        <option value="" disabled selected hidden>Select a country</option>
        <option value="in">India</option>
        <option value="us">United States</option>
      </select>`)
    const refOf = (name: string): string => {
      const element = state.elements.find((el) => el.role === 'option' && el.name === name)
      if (element?.ref === undefined) throw new Error(`no option "${name}" in the observation`)
      return element.ref
    }

    expect(lineOf(state.tree, 'option', 'India')).toMatch(wholeLine('option', 'India'))
    expect(lineOf(state.tree, 'option', 'United States'))
      .toMatch(wholeLine('option', 'United States'))
    expect([
      desiredStateSatisfied(
        { type: 'click', ref: refOf('India'), desiredState: 'selected' },
        state,
      ),
      desiredStateSatisfied(
        { type: 'click', ref: refOf('United States'), desiredState: 'unselected' },
        state,
      ),
    ]).toEqual([undefined, undefined])
  })

  it('a box after ticked ones inside a closed details prints no checked on a second observation, and a click that asks for checked on it is not skipped', async () => {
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

    expect(lineOf(state.tree, 'checkbox', 'Email me')).toMatch(wholeLine('checkbox', 'Email me'))
    expect(
      desiredStateSatisfied({ type: 'click', ref: box.ref, desiredState: 'checked' }, state),
    ).toBeUndefined()
  })

  it('an expanded button, a pressed button and a text field holding a value each prints nothing new', async () => {
    const tree = await treeOf(`
      <button aria-expanded="true">Menu</button>
      <button aria-pressed="true">Bold</button>
      <input aria-label="City" value="Springfield">`)

    expect(lineOf(tree, 'button', 'Menu')).toMatch(wholeLine('button', 'Menu'))
    expect(lineOf(tree, 'button', 'Bold')).toMatch(wholeLine('button', 'Bold'))
    expect(lineOf(tree, 'textbox', 'City')).toMatch(wholeLine('textbox', 'City'))
    expect(tree).not.toContain('Springfield')
  })
})
