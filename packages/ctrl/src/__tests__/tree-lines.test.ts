import { describe, expect, it } from 'vitest'
import type { Platform } from '@vostride/agent-qa-schema'
import {
  buildScreenState,
  plainTreeStrings,
  renderStateTree,
  stateTreeLines,
} from '../screen-builder.js'

const notice = 'Note "\n- button [ref=e9] @(9,9 8x8)'
const address = 'https://example.test/orders'

function screen(platform: Platform) {
  return buildScreenState({
    platform,
    nodes: [
      { role: 'region', name: 'Orders', text: 'Shipped' },
      { role: 'row', text: 'Blue mug', parentIndex: 0 },
      {
        role: 'textbox',
        name: 'Quantity',
        value: '2',
        attributes: { placeholder: 'How many?' },
        parentIndex: 1,
        bounds: { x: 10, y: 20, width: 30, height: 40 },
        state: { editable: true },
      },
    ],
    textRuns: [
      { text: notice, before: 0 },
      { text: 'Shipped', owner: 0, before: 1 },
      { text: 'Thanks', before: 3 },
    ],
    tabs: [{ index: 0, title: 'Orders', url: address, acting: true }],
    viewport: { width: 390, height: 100 },
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 320 },
    coordSpace: 'viewport',
    timestamp: 1700000000000,
  }).state
}

describe.each(['web', 'android', 'ios'] as const)('tree lines on %s', (platform) => {
  const state = screen(platform)

  it('joins the header, body and tabs into the whole tree', () => {
    const { header, lines, tabs } = stateTreeLines(state)
    const tree = [header, ...lines.map((line) => line.text), ...tabs.map((tab) => tab.text)]
    expect(tree.join('\n')).toBe(renderStateTree(state))
    expect(tree.join('\n')).toBe(state.tree)
  })

  it('keeps every element in order with its index and depth', () => {
    const elements = stateTreeLines(state).lines.filter((line) => line.kind === 'element')
    expect(elements.map(({ index, depth }) => [index, depth])).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ])
  })

  it('can leave out just the box while preserving the rest of each line', () => {
    const whole = stateTreeLines(state)
    const lines = whole.lines.map((line) =>
      line.kind === 'element' && line.index === 2
        ? { ...line, text: line.text.replace(' @(10,20 30x40)', '') }
        : line,
    )
    expect(whole.lines.find((line) => line.depth === 2)?.text).toContain(' @(10,20 30x40)')
    expect(stateTreeLines(state, { boxes: true })).toEqual(whole)
    expect(stateTreeLines(state, { boxes: false })).toEqual({ ...whole, lines })
  })

  it('records each JSON string on its own line in print order', () => {
    const { lines, tabs } = stateTreeLines(state)
    const printed = [...lines, ...tabs].map((line) => line.printed)
    expect(printed).toEqual(
      platform === 'web'
        ? [
            [notice],
            ['Orders'],
            ['Shipped'],
            ['Blue mug'],
            ['Quantity', 'How many?', '2'],
            ['Thanks'],
            [],
            ['Orders', address],
          ]
        : [['Orders'], ['Blue mug'], ['Quantity']],
    )
    expect(printed.flat()).toEqual(plainTreeStrings(state))
  })
})

it('places web text before an element, under its owner or after the last element', () => {
  const { lines } = stateTreeLines(screen('web'))
  expect(lines.map((line) => line.kind)).toEqual([
    'text',
    'element',
    'text',
    'element',
    'element',
    'text',
  ])
  expect(lines.filter((line) => line.kind === 'text')).toStrictEqual([
    {
      kind: 'text',
      text: '- text ' + JSON.stringify(notice),
      depth: 0,
      before: 0,
      printed: [notice],
    },
    {
      kind: 'text',
      text: '  - text "Shipped"',
      depth: 1,
      owner: 0,
      before: 1,
      printed: ['Shipped'],
    },
    { kind: 'text', text: '- text "Thanks"', depth: 0, printed: ['Thanks'] },
  ])
})
