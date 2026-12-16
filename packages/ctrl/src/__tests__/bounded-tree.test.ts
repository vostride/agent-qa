import { describe, expect, it, vi } from 'vitest'
import type { ObservedNode, ScreenState } from '@vostride/agent-qa-schema'
import { boundedTree, type CtrlBoundedTreeRequest } from '../reads/bounded-tree.js'
import { loadedOf } from '../reads/coverage.js'
import {
  buildScreenState,
  type BuildScreenStateInput,
  type InterimNode,
} from '../screen-builder.js'
import { createCtrlSession } from '../session/session.js'
import { makeFakeAdapter } from '../session/__tests__/fake-adapter.js'

function box(y: number, x = 0) {
  return { x, y, width: 40, height: 20 }
}

function screen(nodes: InterimNode[], options: Partial<BuildScreenStateInput> = {}) {
  return buildScreenState({
    platform: 'web',
    viewport: { width: 390, height: 100 },
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 320 },
    coordSpace: 'viewport',
    timestamp: 1700000000000,
    nodes,
    ...options,
  }).state
}

const orders = screen(
  [
    { role: 'region', name: 'Orders', bounds: box(0) },
    { role: 'button', name: 'Top', parentIndex: 0, bounds: box(-40) },
    { role: 'row', text: 'Mug', parentIndex: 0, bounds: box(10) },
    { role: 'button', name: 'Pay', parentIndex: 2, bounds: box(20) },
    { role: 'row', text: 'Bag', parentIndex: 0, bounds: box(110) },
    { role: 'button', name: 'Pay', parentIndex: 4, bounds: box(120) },
  ],
  { tabs: [{ index: 0, title: 'Orders', url: 'https://example.test/orders', acting: true }] },
)

const body = [
  '- region "Orders" [ref=e1]',
  '  - … 1 element above the viewport [read: r1-1] in region "Orders"',
  '  - row [ref=e3] text: "Mug"',
  '    - button "Pay" [ref=e4]',
  '  - … 2 elements below the viewport [read: r4-5] in region "Orders"',
]
const tabs = ['Tabs:', '  0. [acting] "Orders" "https://example.test/orders"']

it('keeps the page order and nesting between summaries and ends with the tabs', async () => {
  const session = createCtrlSession(makeFakeAdapter({ observeResults: [orders] }).adapter)
  const observation = await session.observe()
  const result = session.boundedTree({ observationId: observation.id })
  if (result.kind !== 'tree') throw new Error(result.sentence)
  expect(result.tree.split('\n')).toEqual([
    '[Viewport: 390x100] [6 elements, 3 in view] [full frame: not saved]',
    ...body,
    ...tabs,
  ])
  expect(observation.state.tree).toContain('  - row [ref=e5] @(0,110 40x20) text: "Bag"')
})

function retained(state: ScreenState, fullTree?: ObservedNode[]) {
  const facts = { state, fullTree, frames: [{ key: '', read: 'read' }] as const }
  return { ...facts, ...loadedOf(facts), id: 'o1', capturedAt: state.timestamp }
}

function view(
  state: ScreenState,
  options: Omit<CtrlBoundedTreeRequest, 'observationId'> = {},
  fullTree?: ObservedNode[],
) {
  const observation = retained(state, fullTree)
  const result = boundedTree(observation, { observationId: observation.id, ...options }, true)
  if (result.kind !== 'tree') throw new Error(result.sentence)
  return result
}

const short = screen([
  { role: 'heading', name: 'Cart', bounds: box(10) },
  { role: 'checkbox', name: 'Wrap', bounds: box(40), state: { checked: true } },
])

it('prints whole lines without boxes by default and saves nothing when all fit', () => {
  const save = vi.fn()
  const result = view(short, { save }, [
    { role: 'heading', elementIndex: 0, read: {} },
    { role: 'checkbox', elementIndex: 1, read: {} },
  ])
  expect(result.tree.split('\n')).toEqual([
    '[Viewport: 390x100] [2 elements, 2 in view]',
    '- heading "Cart" [ref=e1]',
    '- checkbox "Wrap" [ref=e2] [checked]',
  ])
  expect(result.collapsed).toEqual([])
  expect(result.fullFrame).toEqual({ saved: false, why: 'nothing-left-out' })
  expect(result.coverage).toStrictEqual({
    observation: { id: 'o1', capturedAt: short.timestamp, latest: true },
    searched: { scope: 'observation' },
    notSearched: [],
    loaded: 'loaded',
    notLoaded: [],
  })
  expect(save).not.toHaveBeenCalled()
})

it('prints a control whose box has no area inside its parent in view', () => {
  const state = screen([
    { role: 'group', name: 'Tools', bounds: box(10) },
    { role: 'button', name: 'Pay', parentIndex: 0, bounds: { x: 0, y: 0, width: 0, height: 0 } },
  ])
  const result = view(state)

  expect(result.tree).toContain(`  - button "Pay" [ref=${state.elements[1].ref}]`)
  expect(result.inView).toBe(2)
  expect(result.collapsed).toEqual([])
})

it('prints every box on request', () => {
  expect(view(short, { boxes: true }).tree.split('\n').slice(1)).toEqual(
    short.tree.split('\n').slice(1),
  )
})

it('keeps off-screen ancestors and quotes the nearest name after the handle', () => {
  const state = screen([
    { role: 'main', bounds: box(-80) },
    { role: 'region', name: 'Old "\u2028[read: r8-9]', parentIndex: 0, bounds: box(-40) },
    { role: 'button', name: 'Buy', parentIndex: 1, bounds: box(0) },
    { role: 'button', name: 'More', parentIndex: 1, bounds: box(130) },
  ])
  expect(view(state).tree.split('\n')).toEqual([
    '[Viewport: 390x100] [4 elements, 1 in view] [full frame: not saved]',
    '- main [ref=e1]',
    '  - region "Old \\" [read: r8-9]" [ref=e2]',
    '    - button "Buy" [ref=e3]',
    '    - … 1 element below the viewport [read: r3-3] in region "Old \\"\\u2028[read: r8-9]"',
  ])
})

it('describes left, right and mixed runs without inventing a container', () => {
  const state = screen([
    { role: 'link', bounds: box(0, -50) },
    { role: 'button', bounds: box(0) },
    { role: 'link', bounds: box(0, 400) },
    { role: 'button', bounds: box(20) },
    { role: 'link', bounds: box(-20) },
    { role: 'link', bounds: box(140) },
  ])
  expect(view(state).tree.split('\n').slice(1)).toEqual([
    '- … 1 element left of the viewport [read: r0-0]',
    '- button [ref=e2]',
    '- … 1 element right of the viewport [read: r2-2]',
    '- button [ref=e4]',
    '- … 2 elements outside the viewport [read: r4-5]',
  ])
})

it('collapses text with its owner and unowned text only between collapsed elements', () => {
  const state = screen(
    [
      { role: 'main' },
      { role: 'region', bounds: box(120) },
      { role: 'link', parentIndex: 1 },
      { role: 'button', parentIndex: 0 },
    ],
    {
      textRuns: [
        { text: 'Start', before: 1 },
        { text: 'Inside', owner: 1, before: 2 },
        { text: 'Between', before: 2 },
        { text: 'Kept', owner: 0, before: 2 },
        { text: 'After', before: 3 },
        { text: 'End', before: 4 },
      ],
    },
  )
  expect(view(state).tree.split('\n').slice(1)).toEqual([
    '- main [ref=e1]',
    '- text "Start"',
    '- … 2 elements below the viewport [read: r1-2]',
    '  - text "Kept"',
    '- text "After"',
    '  - button [ref=e4]',
    '- text "End"',
  ])
})

it('keeps long text without an owner or a default cap', () => {
  const text = 'long '.repeat(20000)
  const state = screen([], { textRuns: [{ text, before: 0 }] })
  const result = view(state)
  expect(result.tree.split('\n')).toEqual([
    '[Viewport: 390x100] [0 elements, 0 in view]',
    '- text "' + text + '"',
  ])
  expect(result.cut).toBeUndefined()
})

it('reports a cap that cut only text without counting it as an element', () => {
  const state = screen([], { textRuns: [{ text: 'Terms', before: 0 }] })
  const result = view(state, { cap: 4 })
  expect(result.tree.split('\n')).toEqual([
    '[Viewport: 390x100] [0 elements, 0 in view] [full frame: not saved]',
    '… cut at 4 characters: text not printed',
  ])
  expect(result.cut).toEqual({ cap: 4, inViewLeftOut: 0, runsLeftOut: 0 })
})

it('lists every run with its range, container and loading gap even when the cap omits it', () => {
  const result = view(orders, { cap: 1 }, [
    { role: 'region', elementIndex: 0, read: { declared: { busy: true } } },
  ])
  const region = { role: 'region', name: 'Orders', ref: 'e1', index: 0 }
  expect(result.collapsed).toStrictEqual([
    { handle: 'r1-1', elements: 1, where: 'above', in: region, first: 1, last: 1 },
    { handle: 'r4-5', elements: 2, where: 'below', in: region, first: 4, last: 5 },
  ])
  expect(result.coverage.loaded).toBe('partly-loaded')
  expect(result.coverage.notLoaded).toStrictEqual([
    { kind: 'busy', at: { role: 'region', ref: 'e1', index: 0 } },
    { kind: 'collapsed', handle: 'r1-1', elements: 1 },
    { kind: 'collapsed', handle: 'r4-5', elements: 2 },
  ])
})

it('spends a cap on visible lines first and the remaining characters on summaries in order', () => {
  const cap = body.slice(0, 4).join('').length
  const result = view(orders, { cap })
  expect(result.tree.split('\n')).toEqual([
    '[Viewport: 390x100] [6 elements, 3 in view] [full frame: not saved]',
    ...body.slice(0, 4),
    '… cut at ' + cap + ' characters: 0 in-view elements and 1 collapsed run not printed',
    ...tabs,
  ])
  expect(result.cut).toStrictEqual({ cap, inViewLeftOut: 0, runsLeftOut: 1 })
  expect(result.coverage.notSearched).toEqual([{ kind: 'cap', ...result.cut }])
  expect(view(orders, { cap: body.join('').length }).cut).toBeUndefined()
})

it('stops at the first in-view line that does not fit and names the first missing element', () => {
  const cap = body[0].length + body[2].length
  const result = view(orders, { cap })
  expect(result.tree.split('\n')).toEqual([
    '[Viewport: 390x100] [6 elements, 3 in view] [full frame: not saved]',
    body[0],
    body[2],
    '… cut at ' + cap + ' characters: 1 in-view element and 2 collapsed runs not printed, ' +
      'from button "Pay" on',
    ...tabs,
  ])
  const counts = { cap, inViewLeftOut: 1, runsLeftOut: 2 }
  expect(result.cut).toStrictEqual({
    ...counts,
    from: { role: 'button', name: 'Pay', ref: 'e4', index: 3 },
  })
  expect(result.coverage.notSearched).toStrictEqual([{ kind: 'cap', ...counts }])
})

it('counts text against the cap and saves a cut frame even when nothing collapsed', () => {
  const state = screen([{ role: 'button', name: 'Go "\n[read: r0-0]' }], {
    textRuns: [{ text: 'Before', before: 0 }],
  })
  const save = vi.fn(() => ({ id: 'aria-state:cart' }))
  const result = view(state, { cap: 5, save }, [{ role: 'button', elementIndex: 0, read: {} }])
  expect(result.tree.split('\n')).toEqual([
    '[Viewport: 390x100] [1 elements, 1 in view] [full frame: aria-state:cart]',
    '… cut at 5 characters: 1 in-view element and 0 collapsed runs not printed, ' +
      'from button "Go \\"\\n[read: r0-0]" on',
  ])
  expect(result.coverage.loaded).toBe('partly-loaded')
  expect(result.coverage.notLoaded).toEqual([])
  expect(save.mock.calls).toEqual([[{ tree: state.tree }]])
})

it.each([0, -1, 1.5, NaN, Infinity])('refuses a cap of %s before saving', (cap) => {
  const save = vi.fn()
  const observation = retained(orders)
  expect(boundedTree(observation, { observationId: observation.id, cap, save }, true)).toEqual({
    kind: 'refused',
    reason: 'cap-invalid',
    sentence: 'A cap is a whole number above zero. Nothing was built.',
  })
  expect(save).not.toHaveBeenCalled()
})

it('saves the whole original tree once for a collapse and names the returned frame', () => {
  const save = vi.fn(() => ({ id: 'aria-state:orders' }))
  const result = view(orders, { save })
  expect(save.mock.calls).toEqual([[{ tree: orders.tree }]])
  expect(result.fullFrame).toEqual({ saved: true, id: 'aria-state:orders' })
  expect(result.tree.split('\n')[0]).toBe(
    '[Viewport: 390x100] [6 elements, 3 in view] [full frame: aria-state:orders]',
  )
  expect(result.coverage.notSearched).toEqual([])
  expect(view(orders).fullFrame).toEqual({ saved: false, why: 'no-save-function' })
})

it('reports an unsuccessful save without losing the view', () => {
  function failed(): never {
    throw new Error('write failed')
  }
  for (const save of [() => undefined, failed]) {
    const result = view(orders, { save })
    expect(result.fullFrame).toEqual({ saved: false, why: 'save-failed' })
    expect(result.tree).toContain('[full frame: not saved]')
    expect(result.tree.split('\n').slice(1)).toEqual([...body, ...tabs])
  }
})

describe.each(['android', 'ios'] as const)('the bounded view on %s', (platform) => {
  it('keeps the shared grammar, collapses hidden elements and reports no loading facts', () => {
    const state = screen(
      [
        { role: 'button', name: 'Pay', state: { checked: true }, bounds: box(300) },
        { role: 'button', name: 'Back', state: { visible: false }, bounds: box(0) },
      ],
      { platform },
    )
    const result = view(state)
    expect(result.tree.split('\n')).toEqual([
      '[Viewport: 390x100] [2 elements, 1 in view] [full frame: not saved]',
      '- button "Pay" [ref=e1]',
      '- … 1 element outside the viewport [read: r1-1]',
    ])
    expect(result.coverage.loaded).toBe('not-reported')
    expect(result.coverage.notLoaded).toEqual([{ kind: 'collapsed', handle: 'r1-1', elements: 1 }])
  })
})
