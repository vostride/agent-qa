import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCtrlSession, type CtrlSession } from '@vostride/agent-qa-ctrl'
import { WebPlatformAdapter } from '../adapter.js'
import {
  IFRAME_BELOW_FOLD_PAGE,
  LONG_PAGE,
  PLAIN_LIST_PAGE,
  TALL_IFRAME_PAGE,
} from './fixtures/observation-pages.js'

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

function view(session: CtrlSession, request: Parameters<CtrlSession['boundedTree']>[0]) {
  const result = session.boundedTree(request)
  if (result.kind !== 'tree') throw new Error(result.sentence)
  return result
}

function body(tree: string) {
  return tree.split('\nTabs:')[0].split('\n').slice(1)
}

function lineOf(tree: string, role: string, name: string) {
  const head = `- ${role} "${name}" `
  const lines = body(tree).filter((line) => line.trimStart().startsWith(head))
  if (lines.length !== 1) throw new Error(`expected one ${head}line in:\n${tree}`)
  return lines[0]
}

describe('the bounded view of a real page', () => {
  it('collapses a visible button below the viewport after the orders in view', async () => {
    const session = createCtrlSession(await openPage(LONG_PAGE))
    const { id: observationId, state, viewport } = await session.observe()
    const whole = state.tree
    const far = state.elements.find((element) => element.name === 'Far action')
    expect(far?.state.visible).toBe(true)
    expect(far?.bounds?.y).toBeGreaterThan(viewport.height)
    expect(lineOf(whole, 'button', 'Far action')).not.toContain('[offscreen]')

    const result = view(session, { observationId })

    expect(result.collapsed).toMatchObject([{ where: 'below' }])
    const lines = body(result.tree)
    expect(lines[0]).toContain('- heading "Order history"')
    expect(result.tree).toContain('- listitem ')
    expect(result.tree).toContain('- button "Open order 1"')
    expect(lines.at(-1)).toContain(`below the viewport [read: ${result.collapsed[0].handle}]`)
    expect(result.tree).not.toContain('Far action')
    expect(session.retained(observationId)?.state.tree).toBe(whole)
  })

  it('reads the omitted lines and the Orders subtree without another adapter call', async () => {
    const web = await openPage(LONG_PAGE)
    const session = createCtrlSession(web)
    const { id: observationId, state } = await session.observe()
    const observe = vi.spyOn(web, 'observe')
    const execute = vi.spyOn(web, 'execute')
    const screenshot = vi.spyOn(web, 'screenshot')
    const result = view(session, { observationId, boxes: true })
    const shown = body(result.tree)
    const handle = shown.at(-1)?.match(/\[read: (r\d+-\d+)\]/)?.[1]
    const ref = state.elements.find((element) => element.role === 'region')?.ref
    if (!handle || !ref) throw new Error(`expected a run and a region ref in:\n${result.tree}`)

    const run = session.read({ observationId, run: handle })
    const orders = session.read({ observationId, ref })

    const whole = body(state.tree)
    const start = whole.indexOf(lineOf(state.tree, 'region', 'Orders'))
    const far = lineOf(state.tree, 'button', 'Far action')
    expect(run).toMatchObject({ kind: 'read', of: 'run', lines: whole.slice(shown.length - 1) })
    expect(run).toMatchObject({ lines: expect.arrayContaining([far]) })
    expect(orders).toMatchObject({
      kind: 'read',
      of: 'subtree',
      lines: whole.slice(start, whole.indexOf(far)),
    })
    expect(observe).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(screenshot).not.toHaveBeenCalled()
  })

  it('puts the summary above the last orders and shows the far button after a scroll', async () => {
    const web = await openPage(LONG_PAGE)
    const session = createCtrlSession(web)
    const first = await session.observe()
    const scroll = await web.execute({
      type: 'scroll',
      mode: 'direction',
      direction: 'down',
      amount: 'toEnd',
      retryOpposite: false,
    })
    expect(scroll.success).toBe(true)
    const last = await session.observe()
    const lines = body(view(session, { observationId: last.id }).tree)

    expect(lines[0]).toContain('above the viewport [read: ')
    expect(lines.at(-1)).toContain('- button "Far action"')
    expect(body(view(session, { observationId: first.id }).tree).at(-1)).toContain(
      'below the viewport',
    )
  })

  it('collapses a button near the top of an iframe below the fold', async () => {
    const session = createCtrlSession(await openPage(IFRAME_BELOW_FOLD_PAGE))
    const { id: observationId, state, viewport } = await session.observe()
    const button = state.elements.find((element) => element.name === 'Preview')
    expect(button?.bounds?.y).toBeLessThan(viewport.height)
    const result = view(session, { observationId })

    expect(result.tree).not.toContain('Preview')
    expect(body(result.tree).at(-1)).toContain('below the viewport')
    expect(session.read({ observationId, run: result.collapsed[0].handle })).toMatchObject({
      kind: 'read',
      lines: expect.arrayContaining([lineOf(state.tree, 'button', 'Preview')]),
    })
  })

  it('shows the near button and collapses the one clipped by its own iframe', async () => {
    const session = createCtrlSession(await openPage(TALL_IFRAME_PAGE))
    const { id: observationId, state } = await session.observe()
    const result = view(session, { observationId })

    expect(result.tree).toContain('- button "Near"')
    expect(result.tree).not.toContain('Clipped')
    expect(body(result.tree).at(-1)).toContain('outside the viewport')
    expect(session.read({ observationId, run: result.collapsed[0].handle })).toMatchObject({
      kind: 'read',
      lines: [lineOf(state.tree, 'button', 'Clipped')],
    })
  })

  it('prints the original boxes on request and omits them by default', async () => {
    const session = createCtrlSession(await openPage(LONG_PAGE))
    const { id: observationId, state } = await session.observe()
    const plain = view(session, { observationId })
    const boxed = view(session, { observationId, boxes: true })

    expect(plain.tree).not.toContain(' @(')
    expect(lineOf(boxed.tree, 'button', 'Open order 1')).toContain(' @(')
    const shown = body(boxed.tree).slice(0, -1)
    expect(shown).toEqual(body(state.tree).slice(0, shown.length))
    expect(shown).toContain(lineOf(state.tree, 'button', 'Open order 1'))
    expect(boxed.tree.replace(/ @\([^)]+\)/g, '')).toBe(plain.tree)
  })

  it('saves the whole tree once and names the saved frame when a run collapses', async () => {
    const session = createCtrlSession(await openPage(LONG_PAGE))
    const { id: observationId, state } = await session.observe()
    const save = vi.fn(() => ({ id: 'aria-state:orders' }))
    const result = view(session, { observationId, save })

    expect(save.mock.calls).toEqual([[{ tree: state.tree }]])
    expect(result.tree.split('\n')[0]).toContain('[full frame: aria-state:orders]')
    expect(result.fullFrame).toEqual({ saved: true, id: 'aria-state:orders' })
  })

  it('keeps the entire short list without saving a frame', async () => {
    const session = createCtrlSession(await openPage(PLAIN_LIST_PAGE))
    const { id: observationId, state } = await session.observe()
    const save = vi.fn()
    const result = view(session, { observationId, boxes: true, save })

    expect(body(result.tree)).toEqual(body(state.tree))
    expect(result.fullFrame).toEqual({ saved: false, why: 'nothing-left-out' })
    expect(save).not.toHaveBeenCalled()
  })

  it('names the first omitted element and reports the cut just before the tabs', async () => {
    const session = createCtrlSession(await openPage(LONG_PAGE))
    const { id: observationId } = await session.observe()
    const result = view(session, { observationId, cap: 10 })

    expect(result.cut).toMatchObject({ cap: 10, inViewLeftOut: result.inView, runsLeftOut: 1 })
    expect(result.tree).toContain(
      `… cut at 10 characters: ${result.inView} in-view elements and 1 collapsed run ` +
        'not printed, from heading "Order history" on\nTabs:',
    )
  })

  it('finds both the heading in view and the far button outside it', async () => {
    const session = createCtrlSession(await openPage(LONG_PAGE))
    const { id: observationId } = await session.observe()

    expect(session.find({ observationId, role: 'heading', name: 'Order history' })).toMatchObject({
      kind: 'found',
      matches: [{ inViewport: true }],
    })
    expect(session.find({ observationId, role: 'button', name: 'Far action' })).toMatchObject({
      kind: 'found',
      matches: [{ inViewport: false }],
    })
  })
})
