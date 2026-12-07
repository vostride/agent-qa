import { afterEach, describe, expect, it } from 'vitest'
import { WebPlatformAdapter } from '../adapter.js'

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function treeOf(body: string): Promise<string> {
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
  const state = await created.observe()
  return state.tree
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
