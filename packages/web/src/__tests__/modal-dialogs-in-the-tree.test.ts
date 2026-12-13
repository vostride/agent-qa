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
