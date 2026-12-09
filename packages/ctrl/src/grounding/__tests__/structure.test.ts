import { describe, expect, it } from 'vitest'
import {
  asRef,
  type ElementHierarchy,
  type ElementInfo,
  type ScreenStateMetadata,
} from '@vostride/agent-qa-schema'
import { renderScreenTree } from '../../screen-builder.js'
import { rowTextOf } from '../row-text.js'
import { structureOf } from '../structure.js'

function element(ref: string, role: string, name: string, hierarchy?: ElementHierarchy): ElementInfo {
  return {
    ref: asRef(ref),
    role,
    name,
    nameNormalized: name.toLowerCase(),
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
    ...(hierarchy === undefined ? {} : { hierarchy }),
  }
}

function elementWithNoRef(role: string, name: string, hierarchy?: ElementHierarchy): ElementInfo {
  return {
    noRef: 'zero-size',
    role,
    name,
    nameNormalized: name.toLowerCase(),
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
    ...(hierarchy === undefined ? {} : { hierarchy }),
  }
}

const metadata: ScreenStateMetadata = {
  captureMode: 'textOnly',
  coordSpace: 'viewport',
  viewportWidth: 400,
  viewportHeight: 800,
  scroll: { offsetX: 0, offsetY: 0, contentWidth: 400, contentHeight: 800 },
}

// A cart list with two rows, each holding a Remove button.
function cartWithRefLinks(): ElementInfo[] {
  return [
    element('e1', 'list', 'Cart', { childRefs: [asRef('e2'), asRef('e4')] }),
    element('e2', 'row', 'Green mug', { parentRef: asRef('e1'), childRefs: [asRef('e3')] }),
    element('e3', 'button', 'Remove', { parentRef: asRef('e2') }),
    element('e4', 'row', 'Blue mug', { parentRef: asRef('e1'), childRefs: [asRef('e5')] }),
    element('e5', 'button', 'Remove', { parentRef: asRef('e4') }),
  ]
}

function cartWithIndexLinks(): ElementInfo[] {
  return [
    element('e1', 'list', 'Cart', { childIndices: [1, 3] }),
    element('e2', 'row', 'Green mug', { parentIndex: 0, childIndices: [2] }),
    element('e3', 'button', 'Remove', { parentIndex: 1 }),
    element('e4', 'row', 'Blue mug', { parentIndex: 0, childIndices: [4] }),
    element('e5', 'button', 'Remove', { parentIndex: 3 }),
  ]
}

const CART_TREE = [
  '[Viewport: 400x800] [5 elements]',
  '- list "Cart" [ref=e1]',
  '  - row "Green mug" [ref=e2]',
  '    - button "Remove" [ref=e3]',
  '  - row "Blue mug" [ref=e4]',
  '    - button "Remove" [ref=e5]',
].join('\n')

describe('the structure of a list of elements', () => {
  it('finds a parent at the parent index when the element has one, over its parent ref', () => {
    const elements = [
      element('e1', 'group', 'First'),
      element('e2', 'group', 'Second'),
      element('e3', 'button', 'Go', { parentIndex: 0, parentRef: asRef('e2') }),
    ]

    expect(structureOf(elements).parentOf(elements[2])).toBe(elements[0])
  })

  it('finds a parent by its parent ref when the element has no parent index', () => {
    const elements = [
      element('e1', 'group', 'First'),
      element('e2', 'group', 'Second'),
      element('e3', 'button', 'Go', { parentRef: asRef('e2') }),
    ]

    expect(structureOf(elements).parentOf(elements[2])).toBe(elements[1])
  })

  it('identifies an element by its place in the list', () => {
    const elements = cartWithIndexLinks()
    const structure = structureOf(elements)

    expect(elements.map((each) => structure.indexOf(each))).toEqual([0, 1, 2, 3, 4])
    expect(structure.indexOf(element('e3', 'button', 'Remove', { parentIndex: 1 }))).toBe(-1)
  })

  it('walks the ancestors to the top', () => {
    const elements = cartWithIndexLinks()

    expect(structureOf(elements).ancestorsOf(elements[4])).toEqual([elements[3], elements[0]])
  })

  it('ends the walk at a link that loops or leads out of the list', () => {
    const looping = [
      element('e1', 'group', 'Outer', { parentIndex: 2 }),
      element('e2', 'group', 'Inner', { parentIndex: 0 }),
      element('e3', 'button', 'Go', { parentIndex: 1 }),
    ]
    const leaving = [
      element('e1', 'group', 'Outer', { parentIndex: 7 }),
      element('e2', 'button', 'Go', { parentIndex: 0 }),
    ]
    const leavingByRef = [element('e1', 'button', 'Go', { parentRef: asRef('e9') })]

    expect(structureOf(looping).ancestorsOf(looping[2])).toEqual([looping[1], looping[0]])
    expect(structureOf(leaving).ancestorsOf(leaving[1])).toEqual([leaving[0]])
    expect(structureOf(leavingByRef).ancestorsOf(leavingByRef[0])).toEqual([])
  })

  it('a state with ref links only gives the parents, ancestors, row text and tree depth it gave', () => {
    const elements = cartWithRefLinks()
    const structure = structureOf(elements)

    expect(structure.parentOf(elements[2])).toBe(elements[1])
    expect(structure.ancestorsOf(elements[4])).toEqual([elements[3], elements[0]])
    expect(rowTextOf(elements[2], elements)).toBe('Green mug Remove')
    expect(rowTextOf(elements[4], elements)).toBe('Blue mug Remove')
    expect(renderScreenTree(elements, metadata)).toBe(CART_TREE)
  })

  it('a state with index links gives the row text and tree depth of the same state with ref links', () => {
    const byIndex = cartWithIndexLinks()
    const byRef = cartWithRefLinks()

    for (const [index, each] of byIndex.entries()) {
      expect(rowTextOf(each, byIndex)).toBe(rowTextOf(byRef[index], byRef))
    }
    expect(renderScreenTree(byIndex, metadata)).toBe(renderScreenTree(byRef, metadata))
  })

  it('finds a parent with no ref by its index, and walks on through it', () => {
    const elements = [
      element('e1', 'list', 'Cart'),
      elementWithNoRef('group', 'Row', { parentIndex: 0 }),
      element('e3', 'button', 'Remove', { parentIndex: 1 }),
    ]
    const structure = structureOf(elements)

    expect(structure.parentOf(elements[2])).toBe(elements[1])
    expect(structure.ancestorsOf(elements[2])).toEqual([elements[1], elements[0]])
    expect(structure.indexOf(elements[1])).toBe(1)
  })

  it('a walk by ref links passes over an element with no ref', () => {
    const elements = [
      elementWithNoRef('group', 'Spacer'),
      element('e2', 'group', 'Second'),
      element('e3', 'button', 'Go', { parentRef: asRef('e2') }),
    ]

    expect(structureOf(elements).parentOf(elements[2])).toBe(elements[1])
    expect(structureOf(elements).ancestorsOf(elements[2])).toEqual([elements[1]])
  })
})
