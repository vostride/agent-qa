import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebPlatformAdapter } from '../adapter.js'
import { readFrame } from '../page/read-frame.js'
import { ARIA_MODAL_PAGE, NATIVE_MODAL_PAGE } from './fixtures/tree-pages.js'

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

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

async function treeOf(html: string): Promise<string> {
  return (await (await openPage(html)).observe()).tree
}

function lineOf(tree: string, role: string, name: string): string {
  const head = `- ${role} ${JSON.stringify(name)}`
  const found = tree
    .split('\n')
    .filter((line) => line.trimStart() === head || line.trimStart().startsWith(`${head} `))
  if (found.length !== 1) {
    throw new Error(`expected one ${role} "${name}" line, found ${String(found.length)}:\n${tree}`)
  }
  return found[0]!
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// The whole line, at any indent: role, name, ref, any bounds, then `[modal]` or nothing.
function wholeLine(role: string, name: string, modal: boolean): RegExp {
  const head = escape(`- ${role} ${JSON.stringify(name)}`)
  return new RegExp(
    `^\\s*${head} \\[ref=[^\\]]+\\]( @\\(-?\\d+,-?\\d+ \\d+x\\d+\\))?${modal ? ' \\[modal\\]' : ''}$`,
  )
}

// A modal dialog that holds a close button placed over it and a dialog-role element that fills it.
const DIALOG_WITH_CLOSE_BUTTON_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}</style></head><body>
  <dialog id="dialog" aria-label="Account" style="padding:0;border:0;width:300px;height:120px">
    <button type="button" aria-label="Close" style="position:absolute;right:4px;top:4px;width:20px;height:20px;padding:0;border:0">x</button>
    <div role="dialog" aria-label="Sign in" style="width:300px;height:120px"><input aria-label="Email"></div>
  </dialog>
  <script>document.getElementById('dialog').showModal()</script>
</body></html>`

// A modal dialog around a dialog with the alertdialog role that fills it, around a dialog-role
// element that fills that.
const NESTED_DIALOGS_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}</style></head><body>
  <dialog id="dialog" aria-label="Account" style="padding:0;border:0;width:300px;height:120px">
    <dialog open role="alertdialog" aria-label="Confirm" style="position:static;margin:0;padding:0;border:0;width:300px;height:120px">
      <div role="dialog" aria-label="Sign in" style="width:300px;height:120px"><input aria-label="Email"></div>
    </dialog>
  </dialog>
  <script>document.getElementById('dialog').showModal()</script>
</body></html>`

describe('a modal dialog in the web tree on a real page', () => {
  it('a dialog the page opened with showModal prints modal', async () => {
    const tree = await treeOf(NATIVE_MODAL_PAGE)

    expect(lineOf(tree, 'dialog', 'Sign in')).toMatch(wholeLine('dialog', 'Sign in', true))
  })

  it('a visible dialog and a visible alert dialog with aria-modal true print modal', async () => {
    const tree = await treeOf(ARIA_MODAL_PAGE)

    expect(lineOf(tree, 'dialog', 'Shipping address')).toMatch(
      wholeLine('dialog', 'Shipping address', true),
    )
    expect(lineOf(tree, 'alertdialog', 'Remove the item?')).toMatch(
      wholeLine('alertdialog', 'Remove the item?', true),
    )
  })

  it('a native dialog opened without showModal prints no modal mark', async () => {
    const tree = await treeOf(ARIA_MODAL_PAGE)

    expect(lineOf(tree, 'dialog', 'Cookie notice')).toMatch(
      wholeLine('dialog', 'Cookie notice', false),
    )
  })

  it('a region that carries aria-modal true prints no modal mark', async () => {
    const tree = await treeOf(ARIA_MODAL_PAGE)

    expect(lineOf(tree, 'region', 'Promotions')).toMatch(wholeLine('region', 'Promotions', false))
  })

  it('two aria-modal dialogs open together each print modal', async () => {
    const tree = await treeOf(ARIA_MODAL_PAGE)

    expect(lineOf(tree, 'dialog', 'Shipping address')).toMatch(
      wholeLine('dialog', 'Shipping address', true),
    )
    expect(lineOf(tree, 'dialog', 'Gift note')).toMatch(wholeLine('dialog', 'Gift note', true))
  })

  it('a modal dialog that holds a close button placed over it and a dialog-role element that fills it still prints modal', async () => {
    const tree = await treeOf(DIALOG_WITH_CLOSE_BUTTON_PAGE)

    expect(lineOf(tree, 'dialog', 'Account')).toMatch(wholeLine('dialog', 'Account', true))
    expect(lineOf(tree, 'dialog', 'Sign in')).toMatch(wholeLine('dialog', 'Sign in', false))
  })

  it('a modal dialog around an alertdialog-role dialog that fills it and a dialog-role element that fills that still prints modal', async () => {
    const tree = await treeOf(NESTED_DIALOGS_PAGE)

    expect(lineOf(tree, 'dialog', 'Account')).toMatch(wholeLine('dialog', 'Account', true))
    expect(lineOf(tree, 'dialog', 'Sign in')).toMatch(wholeLine('dialog', 'Sign in', false))
  })

  it('a modal dialog that holds a paragraph and a field prints the paragraph as a text line under it', async () => {
    const tree = await treeOf(NATIVE_MODAL_PAGE)
    const lines = tree.split('\n')
    const dialog = lines.indexOf(lineOf(tree, 'dialog', 'Sign in'))
    const indent = lines[dialog]!.length - lines[dialog]!.trimStart().length

    expect(lines[dialog + 1]).toBe(`${' '.repeat(indent + 2)}- text "Use your work email."`)
  })

  it('with the page read failing the dialog prints no modal mark and the observation still holds it', async () => {
    const web = await openPage(NATIVE_MODAL_PAGE)
    const page = web.getPage()!
    const evaluate = page.evaluate.bind(page)
    vi.spyOn(page, 'evaluate').mockImplementation((fn, arg) =>
      Object.is(fn, readFrame)
        ? Promise.reject(new Error('Execution context was destroyed'))
        : evaluate(fn, arg),
    )

    const state = await web.observe()

    expect(lineOf(state.tree, 'dialog', 'Sign in')).toMatch(wholeLine('dialog', 'Sign in', false))
    expect(state.elements.filter((el) => el.role === 'dialog' && el.name === 'Sign in'))
      .toHaveLength(1)
  })

  it('an observe of the page makes one page read for its one frame', async () => {
    const web = await openPage(ARIA_MODAL_PAGE)
    const page = web.getPage()!
    const evaluate = vi.spyOn(page, 'evaluate')

    await web.observe()

    expect(evaluate.mock.calls.filter(([fn]) => Object.is(fn, readFrame))).toHaveLength(1)
  })
})
