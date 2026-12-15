import { describe, expect, it } from 'vitest'
import type { ObservedNode, Platform } from '@vostride/agent-qa-schema'
import { maskObservedTree } from '../mask-observation.js'
import { viewportPlacement } from '../reads/in-view.js'
import { buildScreenState, type InterimNode } from '../screen-builder.js'
import { SecretRedactor, SecretStore } from '../secrets.js'

function screen(nodes: InterimNode[], platform: Platform = 'web') {
  return buildScreenState({
    platform,
    nodes,
    viewport: { width: 390, height: 100 },
    scroll: { offsetX: 0, offsetY: 200, contentWidth: 390, contentHeight: 6000 },
    coordSpace: 'viewport',
    timestamp: 1700000000000,
  }).state
}

function box(x: number, y: number) {
  return { x, y, width: 10, height: 10 }
}

function button(x: number, y: number) {
  return { role: 'button', bounds: box(x, y) }
}

describe('web viewport placement', () => {
  it('includes a box inside the viewport or crossing any edge, even on a scrolled page', () => {
    const state = screen([
      button(5, 5),
      button(5, -9),
      button(5, 99),
      button(-9, 5),
      button(389, 5),
    ])
    expect(viewportPlacement({ state })).toEqual(['in', 'in', 'in', 'in', 'in'])
  })

  it('places boxes touching the outside edges in element order, vertical edges first', () => {
    const state = screen([
      button(390, 5),
      button(-10, -10),
      button(-10, 5),
      button(390, 100),
    ])
    expect(viewportPlacement({ state })).toEqual(['right', 'above', 'left', 'below'])
  })

  it('places a visible button far down the page below the viewport without a whole tree', () => {
    const state = screen([
      { ...button(0, 5000), state: { visible: true } },
      { ...button(0, 0), state: { visible: false } },
    ])
    expect(viewportPlacement({ state })).toEqual(['below', 'in'])
  })

  it('inherits the nearest ancestor with a box and keeps an element in view without one', () => {
    const state = screen([
      { role: 'group' },
      { role: 'button', parentIndex: 0 },
      { role: 'region', bounds: box(0, -50) },
      { role: 'list', bounds: box(0, 300), parentIndex: 2 },
      { role: 'listitem', parentIndex: 3 },
      { role: 'link', parentIndex: 4 },
    ])
    expect(viewportPlacement({ state })).toEqual(['in', 'in', 'above', 'below', 'below', 'below'])
  })

  it('gives a box with no area the answer of its nearest ancestor that has one, and keeps it in view when none has', () => {
    const empty = { x: 0, y: 0, width: 0, height: 0 }
    for (const bounds of [empty, { ...empty, width: 100 }, { ...empty, height: 30 }]) {
      const control = { role: 'button', bounds }
      const state = screen([
        control,
        { role: 'group', bounds: box(5, 5) },
        { ...control, parentIndex: 1 },
        { role: 'region', bounds: box(0, 300) },
        { ...control, parentIndex: 3 },
        { role: 'group', bounds, parentIndex: 3 },
        { ...control, parentIndex: 5 },
      ])
      expect(viewportPlacement({ state })).toEqual([
        'in',
        'in',
        'in',
        'below',
        'below',
        'below',
        'below',
      ])
    }
  })
})

describe('web boxes in child frames', () => {
  it('places only the descendants of a far iframe below the viewport', () => {
    const state = screen([
      button(5, 5),
      { role: 'group', bounds: box(5, 5) },
      { role: 'link', parentIndex: 1 },
      button(5, 5),
    ])
    const fullTree: ObservedNode[] = [
      {
        role: 'iframe',
        box: { x: 10, y: 200, width: 100, height: 80 },
        read: { inset: { x: 2, y: 2 } },
        children: [
          {
            role: 'document',
            children: [
              'Intro',
              { role: 'group', elementIndex: 1, children: [{ role: 'link', elementIndex: 2 }] },
            ],
          },
        ],
      },
      { role: 'button', elementIndex: 3 },
    ]
    expect(viewportPlacement({ state, fullTree })).toEqual(['in', 'below', 'below', 'in'])
  })

  it('keeps content in view when the enclosing frame has no known origin', () => {
    const state = screen([button(0, 200)])
    const fullTree: ObservedNode[] = [
      { role: 'iframe', children: [{ role: 'button', elementIndex: 0 }] },
    ]
    expect(viewportPlacement({ state, fullTree })).toEqual(['in'])
  })

  it('adds the inset and clips each edge to the iframe box', () => {
    const state = screen([
      button(0, 0),
      button(35, 20),
      button(36, 0),
      button(0, 60),
      button(-14, 0),
      button(0, -19),
    ])
    const fullTree: ObservedNode[] = [
      {
        role: 'iframe',
        box: { x: 40, y: 10, width: 40, height: 30 },
        read: { inset: { x: 4, y: 9 } },
        children: state.elements.map(({ role }, elementIndex) => ({ role, elementIndex })),
      },
    ]
    expect(viewportPlacement({ state, fullTree })).toEqual([
      'in',
      'in',
      'outside',
      'outside',
      'outside',
      'outside',
    ])
  })

  it.each([
    { name: 'a zero inset', facts: { read: { inset: { x: 0, y: 0 } } } },
    { name: 'an unread iframe', facts: {} },
  ])('uses the origin alone for $name', ({ facts }) => {
    const state = screen([button(0, 0), button(0, 1)])
    const fullTree: ObservedNode[] = [
      {
        role: 'iframe',
        box: { x: 10, y: 99, width: 100, height: 80 },
        ...facts,
        children: state.elements.map(({ role }, elementIndex) => ({ role, elementIndex })),
      },
    ]
    expect(viewportPlacement({ state, fullTree })).toEqual(['in', 'below'])
  })

  it('moves a box through both frame insets and clips it at the outer frame', () => {
    const state = screen([button(0, 0), button(0, 1), button(0, 11)])
    const fullTree: ObservedNode[] = [
      {
        role: 'iframe',
        box: { x: 10, y: 80, width: 100, height: 30 },
        read: { inset: { x: 1, y: 4 } },
        children: [
          {
            role: 'iframe',
            box: { x: 10, y: 10, width: 60, height: 40 },
            read: { inset: { x: 2, y: 5 } },
            children: state.elements.map(({ role }, elementIndex) => ({ role, elementIndex })),
          },
        ],
      },
    ]
    expect(viewportPlacement({ state, fullTree })).toEqual(['in', 'below', 'outside'])
  })

  it('keeps the inset when masking the observed tree', () => {
    const inset = { x: 4, y: 7 }
    const redactor = new SecretRedactor(new SecretStore({ LABEL: 'sample value' }))
    const [frame] = maskObservedTree(
      [{ role: 'iframe', read: { inset, value: 'sample value' } }],
      redactor,
    )
    expect(frame.read).toEqual({ inset, value: '[secret:LABEL]' })
  })
})

describe.each(['android', 'ios'] as const)('viewport placement on %s', (platform) => {
  it('uses the observed visibility even when the box suggests otherwise', () => {
    const state = screen(
      [
        { ...button(0, 5000), state: { visible: true } },
        { ...button(0, 0), state: { visible: false } },
        { role: 'group' },
      ],
      platform,
    )
    expect(viewportPlacement({ state })).toEqual(['in', 'outside', 'in'])
  })
})
