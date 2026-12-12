import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebPlatformAdapter } from '../adapter.js'
import { readFrame } from '../page/read-frame.js'
import { BUTTON_INPUTS_PAGE, RANGES_PAGE, VALUES_PAGE } from './fixtures/tree-pages.js'

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function openValuesPage(): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  const page = created.getPage()!
  await page.setContent(VALUES_PAGE)
  await page.fill('#email', 'alex@example.com')
  await page.locator('#email').blur()
  return created
}

// What a line says after its head: the role, the name, the ref and the box.
function afterHead(tree: string, role: string, name: string): string {
  const head = new RegExp(
    `^- ${role} ${JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` +
      '( \\[ref=[^\\]]+\\])?( @\\(-?\\d+,-?\\d+ \\d+x\\d+\\))?(?= |$)',
  )
  const found = tree.split('\n').filter((line) => head.test(line.trimStart()))
  if (found.length !== 1) {
    throw new Error(`expected one ${role} "${name}" line, found ${String(found.length)}:\n${tree}`)
  }
  return found[0]!.trimStart().replace(head, '')
}

describe("what a field's line says it holds on a real page", () => {
  it('a filled text field prints its value and an empty one an empty string', async () => {
    const { tree } = await (await openValuesPage()).observe()

    expect(afterHead(tree, 'textbox', 'Email')).toBe(' value: "alex@example.com"')
    expect(afterHead(tree, 'textbox', 'Nickname')).toBe(' value: ""')
  })

  it('a textarea of two lines prints them in one JSON string with the escape between them', async () => {
    const { tree } = await (await openValuesPage()).observe()

    expect(afterHead(tree, 'textbox', 'Notes')).toBe(' value: "first line\\nsecond line"')
  })

  it('a contenteditable with a line break and a quote prints both as their escapes', async () => {
    const { tree } = await (await openValuesPage()).observe()

    expect(afterHead(tree, 'textbox', 'Bio')).toBe(' value: "Line one\\nHe said \\"hi\\""')
  })

  it("a value of 5 000 characters the page's own script set prints whole", async () => {
    const { tree } = await (await openValuesPage()).observe()

    expect(afterHead(tree, 'textbox', 'Essay')).toBe(` value: "${'x'.repeat(5000)}"`)
  })

  it("a select prints its chosen option's label, the option's value attribute where it differs, and a multiple select every chosen label in order", async () => {
    const { tree } = await (await openValuesPage()).observe()

    expect(afterHead(tree, 'combobox', 'Country')).toBe(' value: "Peru"')
    expect(afterHead(tree, 'combobox', 'Colour')).toBe(' value: "Green" (option value "g")')
    expect(afterHead(tree, 'listbox', 'Toppings')).toBe(' value: "Cheese", "Olives"')
  })

  it('a link prints its address and a field its placeholder', async () => {
    const { tree } = await (await openValuesPage()).observe()

    expect(afterHead(tree, 'link', 'Help')).toBe(' url: "https://example.test/help"')
    expect(afterHead(tree, 'textbox', 'Phone')).toBe(' placeholder: "+1 555 0100" value: ""')
  })

  it("with the frame's page read failing a text field says its value was not read", async () => {
    const web = await openValuesPage()
    const page = web.getPage()!
    const evaluate = page.evaluate.bind(page)
    vi.spyOn(page, 'evaluate').mockImplementation((fn, arg) =>
      Object.is(fn, readFrame)
        ? Promise.reject(new Error('Execution context was destroyed'))
        : evaluate(fn, arg),
    )

    const { tree } = await web.observe()

    expect(afterHead(tree, 'textbox', 'Email')).toBe(' value: not read')
    expect(tree).not.toContain('alex@example.com')
  })
})

describe('what a button input line says on a real page', () => {
  it('a submit, a reset, a button and an image input, and a submit with the heading role, are named by their label and print no value, and a text field prints its value', async () => {
    const created = new WebPlatformAdapter()
    try {
      await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
    } catch (error) {
      throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
        cause: error,
      })
    }
    adapter = created
    await created.getPage()!.setContent(BUTTON_INPUTS_PAGE)

    const { tree } = await created.observe()

    for (const [role, name] of [
      ['button', 'Go'],
      ['button', 'Clear'],
      ['button', 'Press'],
      ['button', 'Pic'],
      ['heading', 'Send'],
    ] as const) {
      expect(afterHead(tree, role, name), name).not.toContain('value:')
    }
    expect(afterHead(tree, 'textbox', 'City')).toBe(' value: "Pune"')
  })
})

describe('what a range line says on a real page', () => {
  async function openRangesPage(): Promise<WebPlatformAdapter> {
    const created = new WebPlatformAdapter()
    try {
      await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
    } catch (error) {
      throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
        cause: error,
      })
    }
    adapter = created
    await created.getPage()!.setContent(RANGES_PAGE)
    return created
  }

  it('an ARIA slider prints its value, its value text and its limits', async () => {
    const { tree } = await (await openRangesPage()).observe()

    expect(afterHead(tree, 'slider', 'Volume')).toBe(
      ' value: "40" valuetext: "40 percent" min: 0 max: 100',
    )
  })

  it('a range input and a number input print their value and their limits', async () => {
    const { tree } = await (await openRangesPage()).observe()

    expect(afterHead(tree, 'slider', 'Level')).toBe(' value: "10" min: 0 max: 10')
    expect(afterHead(tree, 'spinbutton', 'Guests')).toBe(' value: "2" min: 1 max: 5')
  })

  it('a native progress bar prints its value and its limits, and an indeterminate one only its limits', async () => {
    const { tree } = await (await openRangesPage()).observe()

    expect(afterHead(tree, 'progressbar', 'Upload')).toBe(' value: "30" min: 0 max: 100')
    expect(afterHead(tree, 'progressbar', 'Sync')).toBe(' min: 0 max: 1')
  })

  it('a minimum written to read as a ref prints inside a JSON string', async () => {
    const { tree } = await (await openRangesPage()).observe()

    expect(afterHead(tree, 'slider', 'Pan')).toBe(' value: "5" min: "0 [ref=e1]" max: 10')
  })

  it("with the frame's page read failing a slider and a progress bar say their value was not read", async () => {
    const web = await openRangesPage()
    const page = web.getPage()!
    const evaluate = page.evaluate.bind(page)
    vi.spyOn(page, 'evaluate').mockImplementation((fn, arg) =>
      Object.is(fn, readFrame)
        ? Promise.reject(new Error('Execution context was destroyed'))
        : evaluate(fn, arg),
    )

    const { tree } = await web.observe()

    expect(afterHead(tree, 'slider', 'Volume')).toBe(' value: not read')
    expect(afterHead(tree, 'progressbar', 'Upload')).toBe(' value: not read')
  })

  it('an observe of the page makes one page read for its one frame', async () => {
    const web = await openRangesPage()
    const evaluate = vi.spyOn(web.getPage()!, 'evaluate')

    await web.observe()

    expect(evaluate.mock.calls.filter(([fn]) => Object.is(fn, readFrame))).toHaveLength(1)
  })
})
