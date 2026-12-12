// Every password, note and card number in this file is made up.

import { describe, expect, it } from 'vitest'
import type { ObservedNode } from '@vostride/agent-qa-schema'
import type { CleanedStrings, NodeFacts } from '../enrichment.js'
import { listFrameNodes, readSnapshotTree } from '../tree-reader.js'

// The elements of a reading, without the whole tree beside them.
function elementsOf(snapshot: unknown) {
  const { nodes, nativeRefs, frameKeys } = readSnapshotTree(snapshot)
  return { nodes, nativeRefs, frameKeys }
}

// A navigation that folds a paragraph's text, a dropped group's name and a string child.
const NAVIGATION_SNAPSHOT = [
  {
    role: 'navigation',
    name: 'Main',
    ref: 'e1',
    children: [
      {
        role: 'list',
        ref: 'e2',
        children: [
          {
            role: 'listitem',
            ref: 'e3',
            children: [{ role: 'link', name: 'Home', ref: 'e4' }],
          },
        ],
      },
      { role: 'paragraph', ref: 'e5', text: 'Open daily' },
      { role: 'group', name: 'Hours', children: ['Mon to  Fri'] },
      { role: 'link', name: 'About', ref: 'e6' },
    ],
  },
]

describe("the reader of Playwright's JSON aria snapshot", () => {
  it("keeps today's roles and drops the rest, folding a dropped node's name and text into its nearest kept parent in document order", () => {
    expect(elementsOf(NAVIGATION_SNAPSHOT)).toEqual({
      nodes: [
        { role: 'navigation', name: 'Main', text: 'Open daily Hours Mon to Fri' },
        { role: 'listitem', parentIndex: 0 },
        { role: 'link', name: 'Home', parentIndex: 1 },
        { role: 'link', name: 'About', parentIndex: 0 },
      ],
      nativeRefs: ['e1', 'e3', 'e4', 'e6'],
      frameKeys: ['', '', '', ''],
    })
  })

  it("names a role Playwright leaves unnamed from its children, and passes a child frame's content no further than its iframe", () => {
    const snapshot = [
      {
        role: 'row',
        ref: 'e1',
        children: [
          { role: 'cell', ref: 'e2', text: 'Ada' },
          {
            role: 'cell',
            ref: 'e3',
            children: ['Lovelace', { role: 'button', name: 'Edit', ref: 'e4' }],
          },
        ],
      },
      {
        role: 'heading',
        level: 2,
        ref: 'e5',
        children: [
          'Title',
          { role: 'iframe', ref: 'e6', children: [{ role: 'button', name: 'Pay', ref: 'f1e1' }] },
        ],
      },
      { role: 'button', name: 'Back', ref: 'e7' },
    ]

    expect(elementsOf(snapshot)).toEqual({
      nodes: [
        { role: 'row', name: 'Ada Lovelace Edit' },
        { role: 'cell', name: 'Ada', parentIndex: 0, text: 'Ada' },
        { role: 'cell', name: 'Lovelace Edit', parentIndex: 0, text: 'Lovelace' },
        { role: 'button', name: 'Edit', parentIndex: 2 },
        { role: 'heading', name: 'Title', text: 'Title', attributes: { level: '2' } },
        { role: 'button', name: 'Pay', parentIndex: 4 },
        { role: 'button', name: 'Back' },
      ],
      nativeRefs: ['e1', 'e2', 'e3', 'e4', 'e5', 'f1e1', 'e7'],
      frameKeys: ['', '', '', '', '', 'e6', ''],
    })
  })

  it('reads the native ref from the field, so text that looks like a ref binds no ref, and text that holds bracket words marks nothing', () => {
    const snapshot = [
      { role: 'listitem', ref: 'e3', text: 'Item [disabled] [ref=e9] [checked]' },
      { role: 'listitem', text: 'Hidden [ref=e2]' },
    ]

    const read = elementsOf(snapshot)

    expect(read).toEqual({
      nodes: [
        { role: 'listitem', text: 'Item [disabled] [ref=e9] [checked]' },
        { role: 'listitem', text: 'Hidden [ref=e2]', noRef: 'unknown' },
      ],
      nativeRefs: ['e3', undefined],
      frameKeys: ['', ''],
    })
    expect(read.nativeRefs[1]).toBeUndefined()
  })

  it("a field's own text names nothing, no control's own text folds, and a content role keeps its own text", () => {
    const snapshot = [
      { role: 'cell', ref: 'e1', children: [{ role: 'textbox', ref: 'e2', text: 'my s3cret' }] },
      {
        role: 'textbox',
        name: 'Search',
        placeholder: 'Type to search',
        ref: 'e3',
        text: 'running shoes',
      },
      { role: 'listitem', ref: 'e4', text: 'Free  delivery' },
    ]

    const read = elementsOf(snapshot)

    expect(read).toEqual({
      nodes: [
        { role: 'cell' },
        { role: 'textbox', parentIndex: 0, valueStatus: 'not-read' },
        {
          role: 'textbox',
          name: 'Search',
          valueStatus: 'not-read',
          attributes: { placeholder: 'Type to search' },
        },
        { role: 'listitem', text: 'Free delivery' },
      ],
      nativeRefs: ['e1', 'e2', 'e3', 'e4'],
      frameKeys: ['', '', '', ''],
    })
    expect(read.nodes[0]).not.toHaveProperty('name')
    expect(read.nodes[0]).not.toHaveProperty('text')
  })

  it("a field's value is in no text and no name in whichever shape Playwright prints it: its text, a string among its children, or the text of a dropped node under it", () => {
    const pw = 'made-up-owned-pw'
    const card = 'made-up-card-4417'
    const snapshot = [
      {
        role: 'textbox',
        name: 'Password',
        ref: 'e1',
        children: [pw, { role: 'status', ref: 'e2', text: 'Strength: weak' }],
      },
      {
        role: 'row',
        ref: 'e3',
        children: [
          {
            role: 'cell',
            ref: 'e4',
            children: [
              { role: 'textbox', ref: 'e5', children: [pw, { role: 'img', name: 'eye', ref: 'e6' }] },
            ],
          },
        ],
      },
      {
        role: 'combobox',
        name: 'Card',
        expanded: true,
        ref: 'e7',
        children: [
          card,
          { role: 'listbox', ref: 'e8', children: [{ role: 'option', name: 'Visa', ref: 'e9' }] },
        ],
      },
      {
        role: 'row',
        ref: 'e10',
        children: [
          {
            role: 'cell',
            ref: 'e11',
            children: [
              {
                role: 'textbox',
                ref: 'e12',
                children: [
                  { role: 'generic', ref: 'e13', text: 'made-up line one' },
                  { role: 'generic', ref: 'e14', text: 'made-up line two' },
                ],
              },
            ],
          },
        ],
      },
      {
        role: 'textbox',
        name: 'Notes',
        ref: 'e15',
        children: [
          { role: 'paragraph', ref: 'e16', text: 'made-up para one' },
          { role: 'paragraph', ref: 'e17', children: ['made-up', { role: 'text', text: 'para two' }] },
        ],
      },
      {
        role: 'combobox',
        name: 'Pick',
        ref: 'e18',
        children: ['made-up-chosen', { role: 'button', name: 'open', ref: 'e19' }, 'made-up-rest'],
      },
      {
        role: 'combobox',
        name: 'Size',
        ref: 'e20',
        children: [
          { role: 'option', name: 'Small', selected: true, ref: 'e21' },
          { role: 'option', name: 'Large', ref: 'e22' },
        ],
      },
      {
        role: 'row',
        ref: 'e23',
        children: [
          {
            role: 'textbox',
            ref: 'e24',
            children: ['made-up-typed', { role: 'heading', level: 3, ref: 'e25', text: 'Draft' }],
          },
        ],
      },
    ]

    const read = readSnapshotTree(snapshot)

    expect(read.nodes).toEqual([
      { role: 'textbox', name: 'Password', valueStatus: 'not-read' },
      { role: 'row', name: 'eye' },
      { role: 'cell', name: 'eye', parentIndex: 1 },
      { role: 'textbox', parentIndex: 2, valueStatus: 'not-read', text: 'eye' },
      {
        role: 'combobox',
        name: 'Card',
        valueStatus: 'not-read',
        attributes: { expanded: 'true' },
        state: { expanded: true },
      },
      { role: 'listbox', parentIndex: 4, valueStatus: 'not-read' },
      { role: 'option', name: 'Visa', parentIndex: 5 },
      { role: 'row' },
      { role: 'cell', parentIndex: 7 },
      { role: 'textbox', parentIndex: 8, valueStatus: 'not-read' },
      { role: 'textbox', name: 'Notes', valueStatus: 'not-read' },
      { role: 'combobox', name: 'Pick', valueStatus: 'not-read' },
      { role: 'button', name: 'open', parentIndex: 11 },
      { role: 'combobox', name: 'Size', valueStatus: 'not-read' },
      {
        role: 'option',
        name: 'Small',
        parentIndex: 13,
        attributes: { selected: 'true' },
        state: { selected: true },
      },
      { role: 'option', name: 'Large', parentIndex: 13 },
      { role: 'row', name: 'Draft' },
      { role: 'textbox', parentIndex: 16, valueStatus: 'not-read' },
      { role: 'heading', name: 'Draft', parentIndex: 17, text: 'Draft', attributes: { level: '3' } },
    ])
    const elements = JSON.stringify(read.nodes)
    for (const typed of [pw, card, 'Strength', 'made-up']) {
      expect(elements.includes(typed), `found ${typed}`).toBe(false)
    }
    expect(read.fullTree[0]).toEqual({
      role: 'textbox',
      name: 'Password',
      elementIndex: 0,
      children: [{ role: 'status', text: 'Strength: weak' }],
    })
    for (const typed of [pw, card, 'made-up-chosen', 'made-up-rest', 'made-up-typed']) {
      expect(JSON.stringify(read.fullTree).includes(typed), `found ${typed}`).toBe(false)
    }
  })

  it('names an unnamed control whose role is named from content by its own text, and folds that text nowhere', () => {
    const snapshot = [
      { role: 'button', ref: 'e1', ariaHidden: true, text: 'Close' },
      {
        role: 'generic',
        ariaHidden: true,
        children: [{ role: 'link', ref: 'e2', url: '/x', text: 'Behind  the dialog' }],
      },
      { role: 'row', ref: 'e3', children: [{ role: 'gridcell', ref: 'e4', text: 'Paid' }] },
    ]

    const read = readSnapshotTree(snapshot)

    expect(read.nodes).toEqual([
      { role: 'button', name: 'Close', attributes: { ariaHidden: 'true' } },
      { role: 'link', name: 'Behind the dialog', attributes: { url: '/x' } },
      { role: 'row', name: 'Paid' },
      { role: 'gridcell', name: 'Paid', parentIndex: 2 },
    ])
  })

  it('keeps a name with a quote, a backslash or an apostrophe as given, and a name longer than 900 characters whole', () => {
    const long = 'a'.repeat(901)
    const snapshot = [
      { role: 'button', name: 'Say "hi"', ref: 'e1' },
      { role: 'button', name: 'C:\\temp\\new', ref: 'e2' },
      { role: 'button', name: "It's: fine", ref: 'e3' },
      { role: 'button', name: long, ref: 'e4' },
    ]

    const read = readSnapshotTree(snapshot)

    expect(read.nodes).toEqual([
      { role: 'button', name: 'Say "hi"' },
      { role: 'button', name: 'C:\\temp\\new' },
      { role: 'button', name: "It's: fine" },
      { role: 'button', name: long },
    ])
    expect(read.nodes[3].name).toHaveLength(901)
  })

  it('an element whose name holds a colon and a space is an element, with its url in the bag and its children under it', () => {
    const snapshot = [
      { role: 'link', name: 'Sale: 50% off', ref: 'e1', cursor: 'pointer', url: '/sale' },
      {
        role: 'listitem',
        name: 'Total: 5',
        ref: 'e2',
        children: ['five', { role: 'button', name: 'Pay now', ref: 'e3' }],
      },
    ]

    expect(elementsOf(snapshot)).toEqual({
      nodes: [
        { role: 'link', name: 'Sale: 50% off', attributes: { cursor: 'pointer', url: '/sale' } },
        { role: 'listitem', name: 'Total: 5', text: 'five' },
        { role: 'button', name: 'Pay now', parentIndex: 1 },
      ],
      nativeRefs: ['e1', 'e2', 'e3'],
      frameKeys: ['', '', ''],
    })
  })

  it('carries url, placeholder and the aria-hidden mark in the bag, and cursor only on a node with a native ref', () => {
    const snapshot = [
      { role: 'region', name: 'Promo', ariaHidden: true, ref: 'e1' },
      { role: 'button', name: 'Buy', ref: 'e2', cursor: 'pointer' },
      { role: 'button', name: 'Later', cursor: 'pointer' },
      { role: 'button', name: 'Close' },
      { role: 'link', name: 'Home', url: '/' },
      { role: 'textbox', name: 'Email', placeholder: 'you@example.com' },
    ]

    expect(readSnapshotTree(snapshot).nodes).toEqual([
      { role: 'region', name: 'Promo', attributes: { ariaHidden: 'true' } },
      { role: 'button', name: 'Buy', attributes: { cursor: 'pointer' } },
      { role: 'button', name: 'Later', noRef: 'unknown' },
      { role: 'button', name: 'Close', noRef: 'unknown' },
      { role: 'link', name: 'Home', attributes: { url: '/' }, noRef: 'unknown' },
      {
        role: 'textbox',
        name: 'Email',
        valueStatus: 'not-read',
        attributes: { placeholder: 'you@example.com' },
        noRef: 'unknown',
      },
    ])
  })

  it('a node without a native ref stays in its place with no bounds, and a node with one takes its box as bounds', () => {
    const snapshot = [
      { role: 'button', name: 'Visible', ref: 'e1', box: { x: 8, y: 21, width: 120, height: 30 } },
      { role: 'button', name: 'Covered', box: { x: 8, y: 60, width: 120, height: 30 } },
      { role: 'button', name: 'After', ref: 'e3', box: { x: 8, y: 99, width: 64, height: 30 } },
    ]

    expect(elementsOf(snapshot)).toEqual({
      nodes: [
        { role: 'button', name: 'Visible', bounds: { x: 8, y: 21, width: 120, height: 30 } },
        { role: 'button', name: 'Covered', noRef: 'no-pointer-input' },
        { role: 'button', name: 'After', bounds: { x: 8, y: 99, width: 64, height: 30 } },
      ],
      nativeRefs: ['e1', undefined, 'e3'],
      frameKeys: ['', '', ''],
    })
  })

  it('sets checked, selected, disabled and focused only when the tree says so, and leaves a mixed box without a checked state', () => {
    const snapshot = [
      { role: 'checkbox', name: 'Terms', checked: true, ref: 'e1' },
      { role: 'checkbox', name: 'All', checked: 'mixed', ref: 'e2' },
      { role: 'checkbox', name: 'News', ref: 'e3' },
      {
        role: 'listbox',
        ref: 'e4',
        children: [
          { role: 'option', name: 'Red', selected: true, ref: 'e5' },
          { role: 'option', name: 'Blue', ref: 'e6' },
        ],
      },
      { role: 'button', name: 'Send', disabled: true, ref: 'e7' },
      { role: 'textbox', name: 'Query', active: true, ref: 'e8' },
    ]

    expect(readSnapshotTree(snapshot).nodes).toEqual([
      {
        role: 'checkbox',
        name: 'Terms',
        attributes: { checked: 'true' },
        state: { checked: true },
      },
      {
        role: 'checkbox',
        name: 'All',
        attributes: { checked: 'mixed' },
        state: { checkedMixed: true },
      },
      { role: 'checkbox', name: 'News' },
      { role: 'listbox', valueStatus: 'not-read' },
      {
        role: 'option',
        name: 'Red',
        parentIndex: 3,
        attributes: { selected: 'true' },
        state: { selected: true },
      },
      { role: 'option', name: 'Blue', parentIndex: 3 },
      { role: 'button', name: 'Send', attributes: { disabled: 'true' }, state: { enabled: false } },
      {
        role: 'textbox',
        name: 'Query',
        valueStatus: 'not-read',
        attributes: { active: 'true' },
        state: { focused: true },
      },
    ])
  })

  it('skips a malformed child and reads the rest', () => {
    const snapshot = [
      {
        role: 'list',
        children: [42, { name: 'no role' }, null, { role: 'button', name: 'Kept', ref: 'e1' }],
      },
      { role: 7 },
    ]

    expect(elementsOf(snapshot)).toEqual({
      nodes: [{ role: 'button', name: 'Kept' }],
      nativeRefs: ['e1'],
      frameKeys: [''],
    })
  })
})

// What the page gives for an element that carries none of the four ARIA flags.
const NO_ARIA: NodeFacts = {
  ariaChecked: null,
  ariaPressed: null,
  ariaExpanded: null,
  ariaSelected: null,
}

// One node read alone, with the page's facts for it or none.
function stateOf(node: Record<string, unknown>, facts?: NodeFacts) {
  const read = readSnapshotTree([node], facts ? new Map([['0', facts]]) : undefined)
  return read.nodes[0].state
}

describe("the reader with the page's facts", () => {
  it('decides each flag true from the tree or a native open, false only from the page, mixed by its marker, and absent when nothing read it', () => {
    const checkbox = { role: 'checkbox', name: 'Box' }
    expect([
      stateOf({ ...checkbox, checked: true }),
      stateOf({ ...checkbox, checked: true }, { ...NO_ARIA, checked: true, indeterminate: false }),
      stateOf({ ...checkbox, checked: true }, { ...NO_ARIA, ariaChecked: 'true' }),
      stateOf(checkbox, { ...NO_ARIA, checked: false, indeterminate: false }),
      stateOf(checkbox, { ...NO_ARIA, ariaChecked: 'false' }),
      stateOf({ ...checkbox, checked: true }, {
        ...NO_ARIA,
        ariaChecked: 'false',
        checked: true,
        indeterminate: false,
      }),
      stateOf({ ...checkbox, checked: 'mixed' }),
      stateOf({ ...checkbox, checked: 'mixed' }, {
        ...NO_ARIA,
        checked: false,
        indeterminate: true,
      }),
      stateOf({ ...checkbox, checked: 'mixed' }, { ...NO_ARIA, ariaChecked: 'mixed' }),
      stateOf(checkbox),
    ]).toEqual([
      { checked: true },
      { checked: true },
      { checked: true },
      { checked: false },
      { checked: false },
      { checked: true },
      { checkedMixed: true },
      { checkedMixed: true },
      { checkedMixed: true },
      undefined,
    ])

    expect([
      stateOf({ role: 'tab', name: 'One', selected: true }),
      stateOf({ role: 'option', name: 'Two', selected: true }, { ...NO_ARIA, selected: true }),
      stateOf({ role: 'option', name: 'Three' }, { ...NO_ARIA, selected: false }),
      stateOf({ role: 'tab', name: 'Four' }, { ...NO_ARIA, ariaSelected: 'false' }),
      stateOf({ role: 'tab', name: 'Five' }, NO_ARIA),
    ]).toEqual([
      { selected: true },
      { selected: true },
      { selected: false },
      { selected: false },
      undefined,
    ])

    const disclosure = { role: 'button', name: 'More' }
    expect([
      stateOf({ ...disclosure, expanded: true }),
      stateOf({ ...disclosure, expanded: true }, { ...NO_ARIA, ariaExpanded: 'true' }),
      stateOf(disclosure, { ...NO_ARIA, open: true }),
      stateOf(disclosure, { ...NO_ARIA, ariaExpanded: 'false' }),
      stateOf(disclosure, { ...NO_ARIA, open: false }),
      stateOf(disclosure, NO_ARIA),
    ]).toEqual([
      { expanded: true },
      { expanded: true },
      { expanded: true },
      { expanded: false },
      { expanded: false },
      undefined,
    ])

    const toggle = { role: 'button', name: 'Bold' }
    expect([
      stateOf({ ...toggle, pressed: true }),
      stateOf({ ...toggle, pressed: true }, { ...NO_ARIA, ariaPressed: 'true' }),
      stateOf(toggle, { ...NO_ARIA, ariaPressed: 'false' }),
      stateOf({ ...toggle, pressed: 'mixed' }),
      stateOf({ ...toggle, pressed: 'mixed' }, { ...NO_ARIA, ariaPressed: 'mixed' }),
      stateOf(toggle),
      stateOf(toggle, NO_ARIA),
    ]).toEqual([
      { pressed: true },
      { pressed: true },
      { pressed: false },
      { pressedMixed: true },
      { pressedMixed: true },
      undefined,
      undefined,
    ])
  })

  it("a native control's own property decides over a stale ARIA attribute, a native open decides over the tree, and the whole tree's read agrees with its element", () => {
    const both = (node: Record<string, unknown>, facts: NodeFacts) => {
      const read = readSnapshotTree([node], new Map([['0', facts]]))
      return { element: read.nodes[0].state, read: read.fullTree[0].read?.state }
    }
    const agreed = (state: Record<string, unknown>) => ({ element: state, read: state })

    expect([
      both({ role: 'checkbox', name: 'Ticked', checked: true }, {
        ...NO_ARIA,
        ariaChecked: 'false',
        checked: true,
        indeterminate: false,
      }),
      both({ role: 'checkbox', name: 'Unticked' }, {
        ...NO_ARIA,
        ariaChecked: 'true',
        checked: false,
        indeterminate: false,
      }),
      both({ role: 'radio', name: 'Unchosen' }, {
        ...NO_ARIA,
        ariaChecked: 'true',
        checked: false,
        indeterminate: false,
      }),
      both({ role: 'checkbox', name: 'Half', checked: 'mixed' }, {
        ...NO_ARIA,
        ariaChecked: 'false',
        checked: false,
        indeterminate: true,
      }),
      both({ role: 'option', name: 'Unchosen' }, {
        ...NO_ARIA,
        ariaSelected: 'true',
        selected: false,
      }),
      both({ role: 'option', name: 'Chosen', selected: true }, {
        ...NO_ARIA,
        ariaSelected: 'false',
        selected: true,
      }),
      both({ role: 'button', name: 'Open' }, { ...NO_ARIA, ariaExpanded: 'false', open: true }),
      both({ role: 'button', name: 'Closed', expanded: true }, {
        ...NO_ARIA,
        ariaExpanded: 'true',
        open: false,
      }),
      both({ role: 'checkbox', name: 'Custom', checked: true }, {
        ...NO_ARIA,
        ariaChecked: 'true',
      }),
      both({ role: 'tab', name: 'Custom', selected: true }, { ...NO_ARIA, ariaSelected: 'true' }),
      both({ role: 'button', name: 'Custom', expanded: true }, {
        ...NO_ARIA,
        ariaExpanded: 'true',
      }),
      both({ role: 'button', name: 'Custom' }, { ...NO_ARIA, ariaExpanded: 'false' }),
    ]).toEqual([
      agreed({ checked: true }),
      agreed({ checked: false }),
      agreed({ checked: false }),
      agreed({ checkedMixed: true }),
      agreed({ selected: false }),
      agreed({ selected: true }),
      agreed({ expanded: true }),
      agreed({ expanded: false }),
      agreed({ checked: true }),
      agreed({ selected: true }),
      agreed({ expanded: true }),
      agreed({ expanded: false }),
    ])
  })

  it("a node the tree calls disabled reads enabled false in its element and in the whole tree's read, and the page's enabled decides only where the tree says nothing", () => {
    const shown = { ...NO_ARIA, password: false, focused: false, visible: true }
    const snapshot = [
      { role: 'button', name: 'Pay', disabled: true, ref: 'e1' },
      { role: 'button', name: 'Refund', ref: 'e2' },
      { role: 'button', name: 'Go', ref: 'e3' },
      { role: 'button', name: 'Covered', disabled: true },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0', { ...shown, enabled: true }],
      ['1', { ...shown, enabled: false }],
      ['2', { ...shown, enabled: true }],
      ['3', { ...shown, enabled: true }],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes.map((node) => node.state)).toEqual([
      { enabled: false, focused: false, visible: true },
      { enabled: false, focused: false, visible: true },
      { enabled: true, focused: false, visible: true },
      { enabled: false },
    ])
    expect(read.fullTree.map((node) => node.read?.state?.enabled)).toEqual([
      false,
      false,
      true,
      false,
    ])
  })

  it('a custom checkbox with no aria-checked stays unknown: its state has no checked key', () => {
    const snapshot = [{ role: 'checkbox', name: 'Custom', ref: 'e1' }]
    const facts = new Map([
      [
        '0',
        { ...NO_ARIA, tag: 'div', password: false, enabled: true, focused: false, visible: true },
      ],
    ])

    const [node] = readSnapshotTree(snapshot, facts).nodes

    expect(node).toEqual({
      role: 'checkbox',
      name: 'Custom',
      state: { enabled: true, focused: false, visible: true },
    })
    expect(node.state).not.toHaveProperty('checked')
    expect(node.state).not.toHaveProperty('checkedMixed')
  })

  it("gives the page's value whole, the empty string included, marks a field nothing read as not read, and gives an element with nothing to read none of it", () => {
    const long = 'x'.repeat(5000)
    const snapshot = [
      { role: 'textbox', name: 'Plain', text: 'two spaces' },
      { role: 'textbox', name: 'Notes', text: 'first second' },
      { role: 'textbox', name: 'Empty' },
      { role: 'textbox', name: 'Long', text: long },
      { role: 'textbox', name: 'Unmatched', text: 'from the tree' },
      { role: 'slider', name: 'Volume', ref: 'e6' },
      { role: 'spinbutton', name: 'Malformed record' },
      { role: 'button', name: 'Go' },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0', { password: false, value: 'two  spaces' }],
      ['1', { password: false, value: 'first\nsecond' }],
      ['2', { password: false, value: '' }],
      ['3', { password: false, value: long }],
      [
        '5',
        {
          password: false,
          value: '3',
          valuetext: 'Medium',
          limits: { valuenow: '3', valuemin: '0', valuemax: '5' },
        },
      ],
      ['6', {}],
      ['7', { password: false }],
    ])

    const { nodes } = readSnapshotTree(snapshot, facts)

    expect(nodes).toEqual([
      { role: 'textbox', name: 'Plain', value: 'two  spaces', noRef: 'unknown' },
      { role: 'textbox', name: 'Notes', value: 'first\nsecond', noRef: 'unknown' },
      { role: 'textbox', name: 'Empty', value: '', noRef: 'unknown' },
      { role: 'textbox', name: 'Long', value: long, noRef: 'unknown' },
      { role: 'textbox', name: 'Unmatched', valueStatus: 'not-read', noRef: 'unknown' },
      {
        role: 'slider',
        name: 'Volume',
        value: '3',
        attributes: { valuetext: 'Medium', valuenow: '3', valuemin: '0', valuemax: '5' },
      },
      { role: 'spinbutton', name: 'Malformed record', valueStatus: 'not-read', noRef: 'unknown' },
      { role: 'button', name: 'Go', noRef: 'unknown' },
    ])
    expect(nodes[3].value).toHaveLength(5000)
  })

  it("a select with one chosen option gives its label as the value, with two or none it gives only the list", () => {
    const snapshot = [
      { role: 'combobox', name: 'Country' },
      { role: 'listbox', name: 'Letters' },
      { role: 'combobox', name: 'Nothing' },
    ]
    const facts = new Map<string, NodeFacts>([
      [
        '0',
        { password: false, multiple: false, selectedOptions: [{ label: 'India', value: 'in' }] },
      ],
      [
        '1',
        {
          password: false,
          multiple: true,
          selectedOptions: [
            { label: 'Alpha', value: 'a' },
            { label: 'Gamma', value: 'g' },
          ],
        },
      ],
      ['2', { password: false, multiple: false, selectedOptions: [] }],
    ])

    expect(readSnapshotTree(snapshot, facts).nodes).toEqual([
      {
        role: 'combobox',
        name: 'Country',
        value: 'India',
        selectedOptions: [{ label: 'India', value: 'in' }],
        noRef: 'unknown',
      },
      {
        role: 'listbox',
        name: 'Letters',
        selectedOptions: [
          { label: 'Alpha', value: 'a' },
          { label: 'Gamma', value: 'g' },
        ],
        noRef: 'unknown',
      },
      { role: 'combobox', name: 'Nothing', selectedOptions: [], noRef: 'unknown' },
    ])
  })

  it("sets what the page read of enabled, focused, visible, labels and limits only on a node with a native ref, and bounds only from the snapshot's box", () => {
    const box = { x: 8, y: 20, width: 60, height: 24 }
    const facts: NodeFacts = {
      ...NO_ARIA,
      password: false,
      value: '2',
      enabled: true,
      focused: true,
      visible: true,
      labels: { testId: 'qty', title: 'Quantity' },
      limits: { valuenow: '2', valuemin: '1', valuemax: '9' },
    }
    const snapshot = [
      { role: 'spinbutton', name: 'Qty', disabled: true, ref: 'e1', box },
      { role: 'spinbutton', name: 'Covered', disabled: true, box },
    ]

    expect(readSnapshotTree(snapshot, new Map([['0', facts], ['1', facts]])).nodes).toEqual([
      {
        role: 'spinbutton',
        name: 'Qty',
        value: '2',
        attributes: { disabled: 'true', valuenow: '2', valuemin: '1', valuemax: '9' },
        state: { enabled: false, focused: true, visible: true },
        labels: { testId: 'qty', title: 'Quantity' },
        bounds: box,
      },
      {
        role: 'spinbutton',
        name: 'Covered',
        value: '2',
        attributes: { disabled: 'true' },
        state: { enabled: false },
        noRef: 'no-pointer-input',
      },
    ])
  })

  it("gives a dialog the page read found modal the modal key in its bag and in the whole tree's read, with or without a native ref, and gives one whose facts do not say so none", () => {
    const box = { x: 40, y: 60, width: 300, height: 200 }
    const snapshot = [
      { role: 'dialog', name: 'Sign in', ref: 'e1', box },
      { role: 'alertdialog', name: 'Delete the list?', box },
      { role: 'dialog', name: 'Cookie settings', ref: 'e3', box },
      { role: 'dialog', name: 'Help', ref: 'e4', box },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0', { modal: true }],
      ['1', { modal: true }],
      ['2', { modal: false }],
      ['3', {}],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes.map((node) => node.attributes)).toEqual([
      { modal: 'true' },
      { modal: 'true' },
      undefined,
      undefined,
    ])
    expect(read.fullTree.map((node) => node.read?.attributes)).toEqual([
      { modal: 'true' },
      { modal: 'true' },
      undefined,
      undefined,
    ])
  })

  it("gives every node the same role, parent and order with the page's facts and without them, and the same name and text where no native text-entry control carries another role", () => {
    const box = (y: number) => ({ x: 0, y, width: 100, height: 20 })
    const snapshot = [
      {
        role: 'row',
        ref: 'e1',
        box: box(0),
        children: [
          {
            role: 'cell',
            ref: 'e2',
            box: box(0),
            children: [{ role: 'textbox', ref: 'e3', box: box(0), text: 'made-up-secret' }],
          },
          { role: 'cell', ref: 'e4', box: box(0), text: 'Ada' },
          { role: 'button', ref: 'e5', box: box(0), text: 'Edit' },
        ],
      },
      { role: 'checkbox', name: 'Terms', ref: 'e6', box: box(30) },
      { role: 'combobox', name: 'Shade', ref: 'e7', box: box(60), text: 'Teal' },
    ]
    const facts = new Map<string, NodeFacts>(
      listFrameNodes(snapshot)
        .flatMap((frame) => frame.nodes)
        .map((node) => [
          node.key,
          {
            ...NO_ARIA,
            password: node.key === '0.0.0',
            holdsValue: true,
            value: 'Teal',
            checked: false,
          },
        ]),
    )
    const shape = (read: ReturnType<typeof readSnapshotTree>) =>
      read.nodes.map(({ role, name, parentIndex, text }) => ({ role, name, parentIndex, text }))

    const bare = readSnapshotTree(snapshot)
    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes[2].valueStatus).toBe('withheld')
    expect(read.nodes[5].state).toEqual({ checked: false })
    expect(shape(read)).toEqual(shape(bare))
    expect(read.nativeRefs).toEqual(bare.nativeRefs)
    expect(read.frameKeys).toEqual(bare.frameKeys)
  })

  it("holds every node of the snapshot in the whole tree, in order, with a kept node's index and a matched node's read, and no native ref", () => {
    const box = (y: number) => ({ x: 0, y, width: 100, height: 20 })
    const snapshot = [
      {
        role: 'generic',
        ref: 'e1',
        box: box(0),
        children: [
          'Intro',
          { role: 'heading', name: 'Title', level: 1, ref: 'e2', box: box(10) },
          { role: 'text', text: 'loose' },
          { role: 'button', name: 'Go', ref: 'e3', cursor: 'pointer', box: box(40) },
          { role: 'checkbox', name: 'Half', checked: 'mixed', box: box(60) },
        ],
      },
    ]
    const facts = new Map<string, NodeFacts>([
      [
        '0.3',
        {
          ...NO_ARIA,
          tag: 'button',
          autocomplete: [],
          password: false,
          enabled: true,
          focused: false,
          visible: true,
          ariaPressed: 'false',
          labels: { testId: 'go' },
        },
      ],
      [
        '0.4',
        {
          ...NO_ARIA,
          tag: 'input',
          inputType: 'checkbox',
          autocomplete: ['off'],
          password: false,
          checked: false,
          indeterminate: true,
        },
      ],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.fullTree).toEqual([
      {
        role: 'generic',
        box: box(0),
        children: [
          'Intro',
          { role: 'heading', name: 'Title', level: 1, box: box(10), elementIndex: 0 },
          { role: 'text', text: 'loose' },
          {
            role: 'button',
            name: 'Go',
            cursor: 'pointer',
            box: box(40),
            elementIndex: 1,
            read: {
              state: { enabled: true, focused: false, visible: true, pressed: false },
              labels: { testId: 'go' },
              attributes: { tag: 'button' },
            },
          },
          {
            role: 'checkbox',
            name: 'Half',
            checked: 'mixed',
            box: box(60),
            elementIndex: 2,
            read: {
              state: { checkedMixed: true },
              attributes: { tag: 'input', inputType: 'checkbox', autocomplete: 'off' },
            },
          },
        ],
      },
    ])
    expect(JSON.stringify(read.fullTree)).not.toContain('"ref"')
  })

  it("carries no field's own text and no string under a field in the whole tree, whatever the page read said, with a read field's value whole in its read", () => {
    const snapshot = [
      { role: 'textbox', name: 'Shown', text: 'visible words' },
      { role: 'searchbox', name: 'Unread', text: 'unread words' },
      { role: 'combobox', name: 'Pin', text: 'made-up-pin' },
      { role: 'listitem', text: 'Free delivery' },
      { role: 'button', name: 'Odd', text: 'made-up-other' },
      { role: 'slider', name: 'Rating', children: ['3 stars', { role: 'text', text: 'of 5' }] },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0', { password: false, value: 'visible  words' }],
      ['2', { password: true, holdsValue: true }],
      ['4', { password: true, holdsValue: true }],
      ['5', { password: false, value: '3 stars of 5' }],
    ])

    expect(readSnapshotTree(snapshot, facts).fullTree).toEqual([
      {
        role: 'textbox',
        name: 'Shown',
        elementIndex: 0,
        read: { value: 'visible  words' },
      },
      { role: 'searchbox', name: 'Unread', elementIndex: 1 },
      {
        role: 'combobox',
        name: 'Pin',
        elementIndex: 2,
        read: { valueStatus: 'withheld', holdsValue: true },
      },
      { role: 'listitem', text: 'Free delivery', elementIndex: 3 },
      {
        role: 'button',
        name: 'Odd',
        elementIndex: 4,
        read: { valueStatus: 'withheld', holdsValue: true },
      },
      { role: 'slider', name: 'Rating', elementIndex: 5, read: { value: '3 stars of 5' } },
    ])
  })

  it("a password field's value is withheld: its element says only whether it holds one, and the value is in no string of the result", () => {
    const password = 'made-up-secret'
    const snapshot = [
      {
        role: 'row',
        ref: 'e1',
        children: [
          { role: 'cell', ref: 'e2', children: [{ role: 'textbox', ref: 'e3', text: password }] },
        ],
      },
      { role: 'textbox', name: 'Pw', placeholder: 'Password', ref: 'e4', text: password },
      { role: 'combobox', name: 'Pin', ref: 'e5', text: password },
      { role: 'textbox', name: 'Empty', ref: 'e6' },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0.0.0', { tag: 'input', inputType: 'password', password: true, holdsValue: true }],
      [
        '1',
        {
          tag: 'input',
          inputType: 'text',
          autocomplete: ['current-password'],
          password: true,
          holdsValue: true,
        },
      ],
      ['2', { tag: 'input', password: true, holdsValue: true }],
      ['3', { tag: 'input', inputType: 'password', password: true, holdsValue: false }],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes).toEqual([
      { role: 'row' },
      { role: 'cell', parentIndex: 0 },
      { role: 'textbox', parentIndex: 1, valueStatus: 'withheld', holdsValue: true },
      {
        role: 'textbox',
        name: 'Pw',
        valueStatus: 'withheld',
        holdsValue: true,
        attributes: { placeholder: 'Password' },
      },
      { role: 'combobox', name: 'Pin', valueStatus: 'withheld', holdsValue: true },
      { role: 'textbox', name: 'Empty', valueStatus: 'withheld', holdsValue: false },
    ])
    expect(JSON.stringify(read)).not.toContain(password)
  })
})

// What the page gives for an element it read, shown and enabled, beside the four ARIA flags.
const READ: NodeFacts = {
  ...NO_ARIA,
  password: false,
  enabled: true,
  focused: false,
  visible: true,
}

// A node and its record read alone, in its element and in the whole tree.
function bothOf(node: Record<string, unknown>, facts: NodeFacts) {
  const read = readSnapshotTree([{ ref: 'e1', ...node }], new Map([['0', facts]]))
  const { role: _role, name: _name, ...element } = read.nodes[0]
  return { element, read: read.fullTree[0].read }
}

// The same node with no record: what the tree alone gives it.
function unreadOf(node: Record<string, unknown>) {
  const read = readSnapshotTree([{ ref: 'e1', ...node }])
  const { role: _role, name: _name, ...element } = read.nodes[0]
  return { element, read: read.fullTree[0].read }
}

describe('a record checked against what the tree states for its node', () => {
  it("a record that contradicts what the tree states for its node is no node's read: the node is left unread, in its element and in the whole tree", () => {
    const placeholder = [
      {
        role: 'combobox',
        name: 'Country',
        ref: 'e1',
        children: [
          { role: 'option', name: 'India', ref: 'e2' },
          { role: 'option', name: 'United States', ref: 'e3' },
        ],
      },
    ]
    const hiddenOption: NodeFacts = {
      ...READ,
      tag: 'option',
      enabled: false,
      visible: false,
      selected: true,
      labels: { testId: 'placeholder' },
    }
    const select = readSnapshotTree(placeholder, new Map([['0.0', hiddenOption]]))
    expect(select.nodes[1]).toEqual({ role: 'option', name: 'India', parentIndex: 0 })
    const india = select.fullTree[0].children?.[0]
    expect(typeof india === 'object' ? india.read : 'no node').toBeUndefined()

    const tickedBox: NodeFacts = {
      ...READ,
      tag: 'input',
      inputType: 'checkbox',
      checked: true,
      indeterminate: false,
      labels: { testId: 'exp-a' },
    }
    const emailMe = { role: 'checkbox', name: 'Email me' }
    expect(bothOf(emailMe, tickedBox)).toEqual(unreadOf(emailMe))

    const button: NodeFacts = { ...READ, tag: 'button' }
    const box: NodeFacts = { ...READ, tag: 'input', inputType: 'checkbox', indeterminate: false }
    const checkbox = { role: 'checkbox', name: 'Box' }
    const cases: [Record<string, unknown>, NodeFacts][] = [
      [{ role: 'button', name: 'Bold' }, { ...button, ariaPressed: 'true' }],
      [{ role: 'button', name: 'Bold' }, { ...button, ariaPressed: 'mixed' }],
      [{ role: 'button', name: 'Bold', pressed: true }, { ...button, ariaPressed: 'false' }],
      [{ role: 'button', name: 'Bold', pressed: 'mixed' }, { ...button, ariaPressed: 'true' }],
      [{ role: 'button', name: 'Menu' }, { ...button, ariaExpanded: 'true' }],
      [{ role: 'button', name: 'Menu', expanded: true }, { ...button, ariaExpanded: 'false' }],
      [{ role: 'checkbox', name: 'Terms', checked: true }, { ...box, checked: false }],
      [{ role: 'checkbox', name: 'Terms', checked: 'mixed' }, { ...box, checked: true }],
      [{ role: 'checkbox', name: 'Terms' }, { ...box, checked: false, indeterminate: true }],
      [{ role: 'switch', name: 'Wifi', checked: true }, { ...button, ariaChecked: 'false' }],
      [{ role: 'tab', name: 'Overview', selected: true }, { ...button, ariaSelected: 'false' }],
      [
        { role: 'option', name: 'Large', selected: true },
        { ...READ, tag: 'option', selected: false },
      ],
      // A record that gives a flag true or mixed where the tree, which states it, is silent.
      [checkbox, { ...NO_ARIA, checked: true, indeterminate: false }],
      [checkbox, { ...NO_ARIA, ariaChecked: 'true' }],
      [checkbox, { ...NO_ARIA, ariaChecked: 'false', checked: true, indeterminate: false }],
      [checkbox, { ...NO_ARIA, checked: false, indeterminate: true }],
      [checkbox, { ...NO_ARIA, ariaChecked: 'mixed' }],
      [{ role: 'option', name: 'Two' }, { ...NO_ARIA, selected: true }],
      [{ role: 'button', name: 'More' }, { ...NO_ARIA, ariaExpanded: 'true' }],
      [{ role: 'button', name: 'Bold' }, { ...NO_ARIA, ariaPressed: 'true' }],
      [{ role: 'button', name: 'Bold' }, { ...NO_ARIA, ariaPressed: 'mixed' }],
      [{ role: 'option', name: 'Chosen' }, { ...NO_ARIA, ariaSelected: 'false', selected: true }],
      [{ role: 'checkbox', name: 'Custom' }, { ...NO_ARIA, ariaChecked: 'true' }],
      [{ role: 'tab', name: 'Custom' }, { ...NO_ARIA, ariaSelected: 'true' }],
    ]
    expect(cases.map(([node, facts]) => bothOf(node, facts)))
      .toEqual(cases.map(([node]) => unreadOf(node)))

    const email = { role: 'textbox', name: 'Email' }
    expect([
      bothOf(email, { ...READ, tag: 'input', enabled: false }),
      bothOf({ role: 'button', name: 'Pay', disabled: true }, { ...button, enabled: true }),
      bothOf({ role: 'button', name: 'Custom' }, { ...READ, tag: 'div', enabled: false }),
    ]).toEqual([
      unreadOf(email),
      {
        element: {
          attributes: { disabled: 'true' },
          state: { enabled: false, focused: false, visible: true },
        },
        read: {
          state: { enabled: false, focused: false, visible: true },
          attributes: { tag: 'button' },
        },
      },
      {
        element: { state: { enabled: false, focused: false, visible: true } },
        read: {
          state: { enabled: false, focused: false, visible: true },
          attributes: { tag: 'div' },
        },
      },
    ])
  })

  it("a field's record contradicts its node unless its value is the node's printed text or begins it followed by a space, or is its name where it prints no text, and never for a password field", () => {
    const field = (value: string): NodeFacts => ({
      ...READ,
      tag: 'input',
      inputType: 'text',
      value,
      labels: { testId: 'field' },
    })
    const fieldOf = (node: Record<string, unknown>, facts: NodeFacts) => {
      const { element } = bothOf(node, facts)
      return { value: element.value, valueStatus: element.valueStatus, labels: element.labels }
    }
    const taken = (value: string) => ({
      value,
      valueStatus: undefined,
      labels: { testId: 'field' },
    })
    const refused = { value: undefined, valueStatus: 'not-read', labels: undefined }

    expect([
      fieldOf({ role: 'textbox', name: 'Phone', text: '555' }, field('Pune')),
      fieldOf({ role: 'textbox', name: 'Email' }, field('12 Hidden Lane')),
      fieldOf({ role: 'textbox', name: 'Notes', text: 'a value' }, {
        ...READ,
        tag: 'textarea',
        value: 'another value',
      }),
      fieldOf({ role: 'textbox', name: 'Spaced', text: 'two words' }, field('  two   words ')),
      fieldOf({ role: 'textbox', name: 'Unit', text: 'twelve km' }, field('twelve')),
      fieldOf({ role: 'textbox', name: 'Empty', text: 'km' }, field('')),
      fieldOf({ role: 'button', name: 'Go' }, field('Go')),
      fieldOf({ role: 'textbox', name: 'Count', text: '555' }, field('5')),
      fieldOf({ role: 'spinbutton', name: 'Qty', text: '10' }, field('1')),
      fieldOf({ role: 'textbox', name: 'Email address' }, field('Email')),
      fieldOf({ role: 'textbox', name: 'Code', children: ['made upPOST'] }, field('made up')),
      fieldOf({ role: 'textbox', name: 'Code', children: ['made up POST'] }, field('made up')),
      fieldOf(
        { role: 'textbox', name: 'Owned', children: ['made up', { role: 'status', text: 'Weak' }] },
        field('made up'),
      ),
      fieldOf({ role: 'textbox', name: 'Soft', text: 'cobweb' }, field('cob​web­')),
    ]).toEqual([
      refused,
      refused,
      refused,
      taken('  two   words '),
      taken('twelve'),
      taken(''),
      taken('Go'),
      refused,
      refused,
      refused,
      refused,
      taken('made up'),
      taken('made up'),
      taken('cob​web­'),
    ])

    const password: NodeFacts = {
      ...READ,
      tag: 'input',
      inputType: 'password',
      password: true,
      holdsValue: true,
      labels: { ariaLabel: 'Password' },
    }
    const { element } = bothOf({ role: 'textbox', name: 'Password', text: 'other' }, password)
    expect(element).toEqual({
      valueStatus: 'withheld',
      holdsValue: true,
      state: { enabled: true, focused: false, visible: true },
      labels: { ariaLabel: 'Password' },
    })
  })

  it("a field whose display computes inline is taken when its value begins its printed text or its name, since Playwright prints no space after it, and the fact is in no element and no node's read", () => {
    const inline = (tag: string, value: string, computesInline = true): NodeFacts => ({
      ...READ,
      tag,
      value,
      labels: { testId: 'field' },
      ...(computesInline ? { inline: true } : {}),
    })
    const fieldOf = (node: Record<string, unknown>, facts: NodeFacts) => {
      const { element } = bothOf(node, facts)
      return { value: element.value, valueStatus: element.valueStatus, labels: element.labels }
    }
    const taken = (value: string) => ({ value, valueStatus: undefined, labels: { testId: 'field' } })
    const refused = { value: undefined, valueStatus: 'not-read', labels: undefined }

    expect([
      fieldOf({ role: 'textbox', name: 'Weight', text: '5kg' }, inline('input', '5')),
      fieldOf({ role: 'textbox', name: 'Weight', text: '5kg' }, inline('input', '5', false)),
      fieldOf({ role: 'combobox', name: 'Search', text: 'shoesshoes' }, inline('textarea', 'shoes')),
      fieldOf({ role: 'textbox', name: '5kg' }, inline('input', '5')),
      fieldOf({ role: 'textbox', name: 'Weight', text: '5kg' }, inline('input', '7')),
    ]).toEqual([taken('5'), refused, taken('shoes'), taken('5'), refused])

    const both = bothOf({ role: 'textbox', name: 'Weight', text: '5kg' }, inline('input', '5'))
    expect(both.read?.value).toBe('5')
    expect(JSON.stringify(both)).not.toContain('inline')
  })

  it('a record that agrees with its node is taken whole, a native open of false on a summary whose tree says expanded included', () => {
    const summary: NodeFacts = {
      ...READ,
      tag: 'summary',
      ariaExpanded: 'true',
      open: false,
      labels: { testId: 'more' },
    }
    expect(bothOf({ role: 'button', name: 'More', expanded: true }, summary)).toEqual({
      element: {
        attributes: { expanded: 'true' },
        state: { enabled: true, focused: false, visible: true, expanded: false },
        labels: { testId: 'more' },
      },
      read: {
        state: { enabled: true, focused: false, visible: true, expanded: false },
        labels: { testId: 'more' },
        attributes: { tag: 'summary' },
      },
    })

    const box: NodeFacts = {
      ...READ,
      tag: 'input',
      inputType: 'checkbox',
      checked: true,
      indeterminate: false,
      labels: { testId: 'terms' },
    }
    expect(bothOf({ role: 'checkbox', name: 'Terms', checked: true }, box).element).toEqual({
      attributes: { checked: 'true' },
      state: { enabled: true, focused: false, visible: true, checked: true },
      labels: { testId: 'terms' },
    })
  })
})

// Made-up values: none is a real password, note or card number.
const PW = 'made-up-pw-93'
const NOTE = 'made-up note 51'
const CARD = 'made-up-card-4417'

const PASSWORD_INPUT: NodeFacts = {
  ...READ,
  tag: 'input',
  inputType: 'password',
  password: true,
  holdsValue: true,
}
const textareaHolding = (value: string): NodeFacts => ({ ...READ, tag: 'textarea', value })
const inputOf = (inputType: string, value: string): NodeFacts => ({
  ...READ,
  tag: 'input',
  inputType,
  value,
})
const SHOWN_STATE = { enabled: true, focused: false, visible: true }

// The strings of a reading a field's value must never reach: names, texts and text runs.
function namesTextsAndRuns(read: ReturnType<typeof readSnapshotTree>): string {
  return JSON.stringify({
    names: read.nodes.map((node) => node.name),
    texts: read.nodes.map((node) => node.text),
    runs: read.textRuns,
  })
}

// Every node of the whole tree, depth first.
function wholeTreeNodes(nodes: readonly (ObservedNode | string)[]): ObservedNode[] {
  return nodes.flatMap((node) =>
    typeof node === 'string' ? [] : [node, ...wholeTreeNodes(node.children ?? [])])
}

describe('a native text-entry control that carries another role', () => {
  it('a password input or a textarea with a role named from content is not named after its own text, which gives no run', () => {
    const snapshot = [
      { role: 'button', ref: 'e1', text: PW },
      { role: 'heading', level: 2, ref: 'e2', text: PW },
      { role: 'button', ref: 'e3', text: NOTE },
      { role: 'heading', level: 2, ref: 'e4', text: NOTE },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0', PASSWORD_INPUT],
      ['1', PASSWORD_INPUT],
      ['2', textareaHolding(NOTE)],
      ['3', textareaHolding(NOTE)],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes).toEqual([
      { role: 'button', valueStatus: 'withheld', holdsValue: true, state: SHOWN_STATE },
      {
        role: 'heading',
        valueStatus: 'withheld',
        holdsValue: true,
        attributes: { level: '2' },
        state: SHOWN_STATE,
      },
      { role: 'button', value: NOTE, state: SHOWN_STATE },
      { role: 'heading', value: NOTE, attributes: { level: '2' }, state: SHOWN_STATE },
    ])
    expect(read.textRuns).toEqual([])
    expect(read.fullTree.map((node) => node.text)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ])
    expect(JSON.stringify(read)).not.toContain(PW)
    expect(namesTextsAndRuns(read)).not.toContain(NOTE)
  })

  it('a password input or a textarea with a kept content role holds no text and gives no run', () => {
    const snapshot = [
      { role: 'region', name: 'Reg', ref: 'e1', text: PW },
      { role: 'listitem', ref: 'e2', text: PW },
      { role: 'dialog', ref: 'e3', text: NOTE },
      { role: 'article', ref: 'e4', text: NOTE },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0', PASSWORD_INPUT],
      ['1', PASSWORD_INPUT],
      ['2', textareaHolding(NOTE)],
      ['3', textareaHolding(NOTE)],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes).toEqual([
      {
        role: 'region',
        name: 'Reg',
        valueStatus: 'withheld',
        holdsValue: true,
        state: SHOWN_STATE,
      },
      { role: 'listitem', valueStatus: 'withheld', holdsValue: true, state: SHOWN_STATE },
      { role: 'dialog', value: NOTE, state: SHOWN_STATE },
      { role: 'article', value: NOTE, state: SHOWN_STATE },
    ])
    expect(read.textRuns).toEqual([])
    expect(read.fullTree.map((node) => node.text)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ])
    expect(JSON.stringify(read)).not.toContain(PW)
    expect(namesTextsAndRuns(read)).not.toContain(NOTE)
  })

  it('a password input or a textarea with a dropped role gives no text to its kept ancestor and no run, with or without one, and its whole-tree node holds no text', () => {
    const snapshot = [
      {
        role: 'listitem',
        ref: 'e1',
        children: [
          { role: 'generic', ref: 'e2', text: PW },
          { role: 'button', name: 'Go', ref: 'e3' },
        ],
      },
      {
        role: 'region',
        name: 'Notes',
        ref: 'e4',
        children: [{ role: 'status', ref: 'e5', text: NOTE }],
      },
      { role: 'generic', ref: 'e6', text: PW },
      { role: 'generic', ref: 'e7', text: NOTE },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0.0', PASSWORD_INPUT],
      ['1.0', textareaHolding(NOTE)],
      ['2', PASSWORD_INPUT],
      ['3', textareaHolding(NOTE)],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes).toEqual([
      { role: 'listitem' },
      { role: 'button', name: 'Go', parentIndex: 0 },
      { role: 'region', name: 'Notes' },
    ])
    expect(read.textRuns).toEqual([])
    const withheld = {
      role: 'generic',
      read: {
        state: SHOWN_STATE,
        valueStatus: 'withheld',
        holdsValue: true,
        attributes: { tag: 'input', inputType: 'password' },
      },
    }
    const note = (role: string) => ({
      role,
      read: { state: SHOWN_STATE, value: NOTE, attributes: { tag: 'textarea' } },
    })
    const fields = wholeTreeNodes(read.fullTree).filter((node) => node.read !== undefined)
    expect(fields).toEqual([withheld, note('status'), withheld, note('generic')])
    expect(JSON.stringify(read)).not.toContain(PW)
    expect(namesTextsAndRuns(read)).not.toContain(NOTE)
  })

  it('names neither an unnamed cell nor its unnamed row after such a control inside it, a column header in a row included', () => {
    const snapshot = [
      {
        role: 'row',
        ref: 'e1',
        children: [
          { role: 'cell', ref: 'e2', children: [{ role: 'generic', ref: 'e3', text: PW }] },
        ],
      },
      {
        role: 'row',
        ref: 'e4',
        children: [
          { role: 'rowheader', children: [{ role: 'columnheader', ref: 'e5', text: PW }] },
          { role: 'cell', ref: 'e6', text: 'Ada' },
        ],
      },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0.0.0', PASSWORD_INPUT],
      ['1.0.0', PASSWORD_INPUT],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes).toEqual([
      { role: 'row' },
      { role: 'cell', parentIndex: 0 },
      { role: 'row', name: 'Ada' },
      { role: 'cell', name: 'Ada', parentIndex: 2, text: 'Ada' },
    ])
    expect(JSON.stringify(read)).not.toContain(PW)
  })

  it('a string under such a control beside an element child is no text of any element, names nothing and gives no run', () => {
    const snapshot = [
      {
        role: 'heading',
        level: 2,
        ref: 'e1',
        children: [PW, { role: 'status', ref: 'e2', text: 'Strength: weak' }],
      },
      {
        role: 'listitem',
        ref: 'e3',
        children: [
          {
            role: 'generic',
            ref: 'e4',
            children: [NOTE, { role: 'button', name: 'Show', ref: 'e5' }],
          },
        ],
      },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0', PASSWORD_INPUT],
      ['1.0', textareaHolding(NOTE)],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes).toEqual([
      {
        role: 'heading',
        valueStatus: 'withheld',
        holdsValue: true,
        attributes: { level: '2' },
        state: SHOWN_STATE,
      },
      { role: 'listitem' },
      { role: 'button', name: 'Show', parentIndex: 1 },
    ])
    expect(read.textRuns).toEqual([])
    expect(read.fullTree[0].children).toEqual([{ role: 'status', text: 'Strength: weak' }])
    const editor = wholeTreeNodes(read.fullTree).find((node) => node.role === 'generic')
    expect(editor?.children).toEqual([{ role: 'button', name: 'Show', elementIndex: 2 }])
    expect(JSON.stringify(read)).not.toContain(PW)
    expect(namesTextsAndRuns(read)).not.toContain(NOTE)
  })

  it('a text input with the gridcell role is not named after its text, names no row, and keeps its read value', () => {
    const snapshot = [
      {
        role: 'row',
        ref: 'e1',
        children: [
          { role: 'gridcell', ref: 'e2', text: CARD },
          { role: 'button', name: 'Go', ref: 'e3' },
        ],
      },
    ]

    const read = readSnapshotTree(snapshot, new Map([['0.0', inputOf('text', CARD)]]))

    expect(read.nodes).toEqual([
      { role: 'row', name: 'Go' },
      { role: 'gridcell', parentIndex: 0, value: CARD, state: SHOWN_STATE },
      { role: 'button', name: 'Go', parentIndex: 0 },
    ])
    expect(read.fullTree[0].children?.[0]).toEqual({
      role: 'gridcell',
      elementIndex: 1,
      read: { state: SHOWN_STATE, value: CARD, attributes: { tag: 'input', inputType: 'text' } },
    })
    expect(namesTextsAndRuns(read)).not.toContain(CARD)
  })

  it('with no record for the node, a button or a heading is named after its own text as before', () => {
    const snapshot = [
      { role: 'button', ref: 'e1', text: PW },
      { role: 'heading', level: 2, ref: 'e2', text: PW },
    ]
    const before = [
      { role: 'button', name: PW },
      { role: 'heading', name: PW, text: PW, attributes: { level: '2' } },
    ]

    expect(readSnapshotTree(snapshot).nodes).toEqual(before)
    expect(readSnapshotTree(snapshot, new Map([['5', PASSWORD_INPUT]])).nodes).toEqual(before)
  })

  it('a submit, button, reset or image input keeps its label as its name and carries no value, and a text input keeps its value', () => {
    const snapshot = [
      { role: 'button', ref: 'e1', text: 'Go' },
      { role: 'button', ref: 'e2', text: 'Press' },
      { role: 'button', ref: 'e3', text: 'Reset' },
      { role: 'button', ref: 'e4', text: 'Pic' },
      { role: 'heading', level: 2, ref: 'e5', text: 'Send' },
      { role: 'textbox', name: 'City', ref: 'e6', text: 'Pune' },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0', inputOf('submit', 'Go')],
      ['1', inputOf('button', 'Press')],
      ['2', inputOf('reset', 'Reset')],
      ['3', inputOf('image', 'Pic')],
      ['4', inputOf('submit', 'Send')],
      ['5', inputOf('text', 'Pune')],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes.map(({ name, value, valueStatus }) => ({ name, value, valueStatus })))
      .toEqual([
        { name: 'Go', value: undefined, valueStatus: undefined },
        { name: 'Press', value: undefined, valueStatus: undefined },
        { name: 'Reset', value: undefined, valueStatus: undefined },
        { name: 'Pic', value: undefined, valueStatus: undefined },
        { name: 'Send', value: undefined, valueStatus: undefined },
        { name: 'City', value: 'Pune', valueStatus: undefined },
      ])
    expect(read.fullTree.map((node) => node.read?.value)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'Pune',
    ])
  })

  it('a checkbox, a radio and a file input are no text-entry controls: each is named by the string under it', () => {
    const snapshot = [
      { role: 'checkbox', ref: 'e1', children: ['Accept the terms'] },
      { role: 'radio', ref: 'e2', children: ['Monthly billing'] },
      { role: 'button', ref: 'e3', children: ['Upload a photo'] },
    ]
    const toggle = { checked: false, indeterminate: false }
    const facts = new Map<string, NodeFacts>([
      ['0', { ...READ, ...toggle, tag: 'input', inputType: 'checkbox' }],
      ['1', { ...READ, ...toggle, tag: 'input', inputType: 'radio' }],
      ['2', { ...READ, tag: 'input', inputType: 'file' }],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes.map(({ role, name }) => ({ role, name }))).toEqual([
      { role: 'checkbox', name: 'Accept the terms' },
      { role: 'radio', name: 'Monthly billing' },
      { role: 'button', name: 'Upload a photo' },
    ])
  })

  it('the strings under a web-component host that is no password field are text runs', () => {
    const snapshot = [
      {
        role: 'generic',
        ref: 'e1',
        children: [
          'Password',
          { role: 'textbox', name: 'Password', ref: 'e2' },
          'At least 8 characters',
        ],
      },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0', { ...READ, tag: 'x-field' }],
      ['0.1', PASSWORD_INPUT],
    ])

    const read = readSnapshotTree(snapshot, facts)

    expect(read.textRuns.map((run) => run.text)).toEqual(['Password', 'At least 8 characters'])
  })

  it('the reading with the facts and the one without have the same length, roles, parents, native refs and frame keys', () => {
    const snapshot = [
      { role: 'button', ref: 'e1', text: PW },
      { role: 'region', name: 'Reg', ref: 'e2', text: PW },
      {
        role: 'listitem',
        ref: 'e3',
        children: [
          { role: 'generic', ref: 'e4', text: PW },
          { role: 'button', name: 'Go', ref: 'e5' },
        ],
      },
      {
        role: 'row',
        ref: 'e6',
        children: [
          { role: 'rowheader', children: [{ role: 'columnheader', ref: 'e7', text: PW }] },
          { role: 'gridcell', ref: 'e8', text: CARD },
        ],
      },
      {
        role: 'heading',
        level: 2,
        ref: 'e9',
        children: [PW, { role: 'status', ref: 'e10', text: 'Strength: weak' }],
      },
      { role: 'heading', level: 3, ref: 'e11', text: NOTE },
      { role: 'button', ref: 'e12', text: 'Go' },
      { role: 'iframe', ref: 'e13', children: [{ role: 'button', ref: 'f1e1', text: PW }] },
    ]
    const facts = new Map<string, NodeFacts>([
      ['0', PASSWORD_INPUT],
      ['1', PASSWORD_INPUT],
      ['2.0', PASSWORD_INPUT],
      ['3.0.0', PASSWORD_INPUT],
      ['3.1', inputOf('text', CARD)],
      ['4', PASSWORD_INPUT],
      ['5', textareaHolding(NOTE)],
      ['6', inputOf('submit', 'Go')],
      ['7.0', PASSWORD_INPUT],
    ])
    const shape = (read: ReturnType<typeof readSnapshotTree>) =>
      read.nodes.map(({ role, parentIndex }) => ({ role, parentIndex }))

    const bare = readSnapshotTree(snapshot)
    const read = readSnapshotTree(snapshot, facts)

    expect(read.nodes).toHaveLength(bare.nodes.length)
    expect(shape(read)).toEqual(shape(bare))
    expect(read.nativeRefs).toEqual(bare.nativeRefs)
    expect(read.frameKeys).toEqual(bare.frameKeys)
    expect(namesTextsAndRuns(bare)).toContain(PW)
    expect(JSON.stringify(read)).not.toContain(PW)
  })
})

// Each frame's cleaned strings as its page read answers them: raw string to cleaned, by frame key.
function cleanedOf(
  frames: Record<string, { names?: Record<string, string>; texts?: Record<string, string> }>,
): Map<string, CleanedStrings> {
  return new Map(Object.entries(frames).map(([key, { names = {}, texts = {} }]) => [
    key,
    { names: new Map(Object.entries(names)), texts: new Map(Object.entries(texts)) },
  ]))
}

describe("a frame's cleaned strings", () => {
  it("lists each frame's names and text strings, each once, and a string under an iframe node in the child frame's lists", () => {
    const snapshot = [
      {
        role: 'generic',
        ref: 'e1',
        children: [
          'Intro',
          { role: 'button', name: 'Show', ref: 'e2' },
          { role: 'button', name: 'Show', ref: 'e3', text: 'Twice' },
          { role: 'paragraph', text: 'Twice' },
          {
            role: 'iframe',
            name: 'Payments',
            ref: 'e4',
            children: [
              'Inside text',
              { role: 'button', name: 'Pay', ref: 'f1e1' },
              { role: 'text', text: 'Loose' },
            ],
          },
          { role: 'text', text: 'Intro' },
        ],
      },
    ]

    const listed = listFrameNodes(snapshot).map(({ key, names, texts }) => ({ key, names, texts }))

    expect(listed).toEqual([
      { key: '', names: ['Show', 'Payments'], texts: ['Intro', 'Twice'] },
      { key: 'e4', names: ['Pay'], texts: ['Inside text', 'Loose'] },
    ])
  })

  it('puts a cleaned name in place of the raw one in the element, in the naming parts of its parent and in the whole tree', () => {
    const snapshot = [
      {
        role: 'row',
        ref: 'e1',
        children: [
          {
            role: 'cell',
            ref: 'e2',
            children: [{ role: 'button', name: `Show ${PW}`, ref: 'e3' }],
          },
        ],
      },
    ]
    const cleaned = cleanedOf({ '': { names: { [`Show ${PW}`]: 'Show' } } })

    const read = readSnapshotTree(snapshot, undefined, cleaned)

    expect(read.nodes.map(({ role, name }) => ({ role, name }))).toEqual([
      { role: 'row', name: 'Show' },
      { role: 'cell', name: 'Show' },
      { role: 'button', name: 'Show' },
    ])
    expect(wholeTreeNodes(read.fullTree).find((node) => node.role === 'button')?.name).toBe('Show')
    expect(JSON.stringify(read)).not.toContain(PW)
  })

  it('leaves a control named from content whose name is cleaned to nothing named by its own text, and any other element unnamed', () => {
    const snapshot = [
      { role: 'button', name: PW, ref: 'e1', text: 'Go' },
      { role: 'textbox', name: PW, ref: 'e2' },
      { role: 'region', name: PW, ref: 'e3', text: 'Region words' },
    ]
    const cleaned = cleanedOf({ '': { names: { [PW]: '' } } })

    const read = readSnapshotTree(snapshot, undefined, cleaned)

    expect(read.nodes.map(({ role, name, text }) => ({ role, name, text }))).toEqual([
      { role: 'button', name: 'Go', text: undefined },
      { role: 'textbox', name: undefined, text: undefined },
      { role: 'region', name: undefined, text: 'Region words' },
    ])
    expect(JSON.stringify(read)).not.toContain(PW)
  })

  it('gives a text cleaned to nothing no text, no run and no string in the whole tree', () => {
    const snapshot = [
      { role: 'region', name: 'Reg', ref: 'e1', text: PW },
      { role: 'generic', children: ['Before', { role: 'generic', text: PW }] },
      { role: 'text', text: PW },
      { role: 'button', name: 'Go', ref: 'e2' },
    ]
    const cleaned = cleanedOf({ '': { texts: { [PW]: '' } } })

    const read = readSnapshotTree(snapshot, undefined, cleaned)

    expect(read.nodes.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: 'region', text: undefined },
      { role: 'button', text: undefined },
    ])
    expect(read.textRuns).toEqual([{ text: 'Before', before: 1 }])
    expect(JSON.stringify(read.fullTree)).not.toContain(PW)
    expect(JSON.stringify(read)).not.toContain(PW)
  })

  it("folds a cleaned name under a dropped node into its kept ancestor's text and its run as the cleaned name", () => {
    const snapshot = [
      {
        role: 'listitem',
        ref: 'e1',
        children: [
          { role: 'group', name: `Secret ${PW}`, children: ['words'] },
          { role: 'button', name: 'Go', ref: 'e2' },
        ],
      },
    ]
    const cleaned = cleanedOf({ '': { names: { [`Secret ${PW}`]: 'Secret' } } })

    const read = readSnapshotTree(snapshot, undefined, cleaned)

    expect(read.nodes[0].text).toBe('Secret words')
    expect(read.textRuns).toEqual([{ text: 'Secret words', owner: 0, before: 1 }])
    expect(JSON.stringify(read)).not.toContain(PW)
  })

  it('keeps the record of a text field whose printed text is cleaned, since a record is checked against the raw node', () => {
    const shared = 'made-up-shared-73'
    const snapshot = [{ role: 'textbox', name: 'Username', ref: 'e1', text: shared }]
    const facts = new Map([['0', inputOf('text', shared)]])
    const cleaned = cleanedOf({ '': { texts: { [shared]: '' } } })

    const read = readSnapshotTree(snapshot, facts, cleaned)

    expect(read.nodes[0]).toMatchObject({ role: 'textbox', name: 'Username', value: shared })
    expect(read.nodes[0].valueStatus).toBeUndefined()
    expect(read.fullTree[0].read?.value).toBe(shared)
  })

  it('prints the cleaned name of a node whose record contradicts it and is set aside, and of a node with no record, since the cut reads no record', () => {
    const snapshot = [
      { role: 'checkbox', name: `I agree ${PW} here`, ref: 'e1', checked: true },
      { role: 'button', name: `Show ${PW}`, ref: 'e2' },
    ]
    const unticked: NodeFacts = {
      ...READ,
      tag: 'input',
      inputType: 'checkbox',
      checked: false,
      indeterminate: false,
    }
    const cleaned = cleanedOf({
      '': { names: { [`I agree ${PW} here`]: 'I agree here', [`Show ${PW}`]: 'Show' } },
    })

    const read = readSnapshotTree(snapshot, new Map([['0', unticked]]), cleaned)

    expect(read.nodes.map(({ role, name }) => ({ role, name }))).toEqual([
      { role: 'checkbox', name: 'I agree here' },
      { role: 'button', name: 'Show' },
    ])
    expect(read.fullTree[0].read).toBeUndefined()
    expect(JSON.stringify(read)).not.toContain(PW)
  })

  it('cleans a string in its own frame only: the same string in another frame stays', () => {
    const snapshot = [
      { role: 'button', name: `Show ${PW}`, ref: 'e1' },
      {
        role: 'iframe',
        ref: 'e2',
        children: [{ role: 'button', name: `Show ${PW}`, ref: 'f1e1' }],
      },
    ]
    const cleaned = cleanedOf({ '': { names: { [`Show ${PW}`]: 'Show' } } })

    const read = readSnapshotTree(snapshot, undefined, cleaned)

    expect(read.nodes.map((node) => node.name)).toEqual(['Show', `Show ${PW}`])
    expect(read.frameKeys).toEqual(['', 'e2'])
  })

  it('reads as today with no cleaned strings, with none for its frames and with strings no node carries', () => {
    const snapshot = [
      { role: 'button', name: `Show ${PW}`, ref: 'e1', text: 'Show' },
      { role: 'region', name: 'Reg', ref: 'e2', text: PW },
      { role: 'generic', children: ['Before', { role: 'generic', text: PW }] },
      { role: 'textbox', name: 'Pw', ref: 'e3', text: PW },
      { role: 'iframe', ref: 'e4', children: [PW, { role: 'button', name: PW, ref: 'f1e1' }] },
    ]
    const facts = new Map([['3', PASSWORD_INPUT]])
    const today = readSnapshotTree(snapshot, facts)

    expect(readSnapshotTree(snapshot, facts, new Map())).toEqual(today)
    expect(
      readSnapshotTree(snapshot, facts, cleanedOf({ elsewhere: { names: { [PW]: '' } } })),
    ).toEqual(today)
    const absent = cleanedOf({ '': { names: { Other: '' }, texts: { Else: '' } } })
    expect(readSnapshotTree(snapshot, facts, absent)).toEqual(today)
  })

  it('reads the same length, roles, parents, native refs and frame keys with cleaned strings as the reading without facts', () => {
    const snapshot = [
      { role: 'button', name: PW, ref: 'e1', text: 'Go' },
      {
        role: 'row',
        name: `Password Show ${PW}`,
        ref: 'e2',
        children: [
          {
            role: 'cell',
            name: 'Password',
            ref: 'e3',
            children: [{ role: 'textbox', ref: 'e4', text: PW }],
          },
          {
            role: 'cell',
            name: `Show ${PW}`,
            ref: 'e5',
            children: [{ role: 'button', name: `Show ${PW}`, ref: 'e6' }],
          },
        ],
      },
      { role: 'group', name: `Secret ${PW}`, children: ['Before', { role: 'generic', text: PW }] },
      { role: 'textbox', name: PW, ref: 'e7' },
      { role: 'region', name: 'Reg', ref: 'e8', text: PW },
      {
        role: 'iframe',
        ref: 'e9',
        children: [{ role: 'button', name: PW, ref: 'f1e1', text: 'Unlock' }],
      },
    ]
    const facts = new Map([['1.0.0', PASSWORD_INPUT]])
    const cleaned = cleanedOf({
      '': {
        names: {
          [PW]: '',
          [`Password Show ${PW}`]: 'Password Show',
          [`Show ${PW}`]: 'Show',
          [`Secret ${PW}`]: 'Secret',
        },
        texts: { [PW]: '' },
      },
      e9: { names: { [PW]: '' } },
    })
    const shape = (read: ReturnType<typeof readSnapshotTree>) =>
      read.nodes.map(({ role, parentIndex }) => ({ role, parentIndex }))

    const bare = readSnapshotTree(snapshot)
    const read = readSnapshotTree(snapshot, facts, cleaned)

    expect(read.nodes).toHaveLength(bare.nodes.length)
    expect(shape(read)).toEqual(shape(bare))
    expect(read.nativeRefs).toEqual(bare.nativeRefs)
    expect(read.frameKeys).toEqual(bare.frameKeys)
    expect(namesTextsAndRuns(bare)).toContain(PW)
    expect(JSON.stringify(read)).not.toContain(PW)
  })
})

describe("the first pass over Playwright's JSON aria snapshot", () => {
  it("lists each frame's element nodes in snapshot order with role and box, keyed by place, and one native ref of each frame", () => {
    const box = (y: number) => ({ x: 0, y, width: 100, height: 20 })
    const snapshot = [
      {
        role: 'generic',
        ref: 'e1',
        box: box(0),
        children: [
          'Intro',
          { role: 'Heading', name: 'Title', level: 1, ref: 'e2', box: box(10) },
          { role: 'text', text: 'loose' },
          { role: 'paragraph', box: box(20) },
          {
            role: 'iframe',
            ref: 'e3',
            box: box(30),
            children: [
              { role: 'button', name: 'Inside', ref: 'f1e1', box: box(0) },
              {
                role: 'iframe',
                box: box(20),
                children: [{ role: 'button', name: 'Deep', box: box(0) }],
              },
            ],
          },
          { role: 'button', name: 'After', ref: 'e4', box: box(40) },
        ],
      },
    ]

    expect(listFrameNodes(snapshot)).toEqual([
      {
        key: '',
        ref: 'e1',
        nodes: [
          { key: '0', role: 'generic', box: box(0) },
          { key: '0.1', role: 'heading', box: box(10) },
          { key: '0.3', role: 'paragraph', box: box(20) },
          { key: '0.4', role: 'iframe', box: box(30) },
          { key: '0.5', role: 'button', box: box(40) },
        ],
        names: ['Title', 'After'],
        texts: ['Intro', 'loose'],
      },
      {
        key: 'e3',
        ref: 'f1e1',
        nodes: [
          { key: '0.4.0', role: 'button', box: box(0) },
          { key: '0.4.1', role: 'iframe', box: box(20) },
        ],
        names: ['Inside'],
        texts: [],
      },
      {
        key: '~0.4.1',
        nodes: [{ key: '0.4.1.0', role: 'button', box: box(0) }],
        names: ['Deep'],
        texts: [],
      },
    ])
  })

  it('gives a node with a native ref and an all-zero box its own ref and the place of its first located node under it, and a node with no ref neither', () => {
    const zero = { x: 0, y: 0, width: 0, height: 0 }
    const cell = (x: number) => ({ x, y: 0, width: 50, height: 20 })
    const snapshot = {
      role: 'grid',
      ref: 'e1',
      box: { x: 0, y: 0, width: 100, height: 20 },
      children: [
        {
          role: 'row',
          ref: 'e2',
          box: zero,
          children: [
            { role: 'generic', box: zero },
            { role: 'gridcell', name: 'A', ref: 'e3', box: cell(0) },
            { role: 'gridcell', name: 'B', ref: 'e4', box: cell(50) },
          ],
        },
        { role: 'button', name: 'Text only', ref: 'e5', box: zero },
        { role: 'option', name: 'Closed', box: zero },
      ],
    }

    expect(listFrameNodes(snapshot)).toEqual([
      {
        key: '',
        ref: 'e1',
        nodes: [
          { key: '0', role: 'grid', box: { x: 0, y: 0, width: 100, height: 20 } },
          { key: '0.0', role: 'row', box: zero, ref: 'e2', descendant: 3 },
          { key: '0.0.0', role: 'generic', box: zero },
          { key: '0.0.1', role: 'gridcell', box: cell(0) },
          { key: '0.0.2', role: 'gridcell', box: cell(50) },
          { key: '0.1', role: 'button', box: zero, ref: 'e5' },
          { key: '0.2', role: 'option', box: zero },
        ],
        names: ['A', 'B', 'Text only', 'Closed'],
        texts: [],
      },
    ])
  })
})

// Each kept node's name beside its frame's key.
function framesByName(snapshot: unknown) {
  const { nodes, frameKeys } = readSnapshotTree(snapshot)
  return Object.fromEntries(nodes.map((node, i) => [node.name, frameKeys[i]]))
}

describe('the frame each node belongs to, by nesting', () => {
  it('a node under no iframe node belongs to the main frame, whose key is the empty string', () => {
    const snapshot = [
      { role: 'button', name: 'Save', ref: 'e1' },
      { role: 'region', name: 'Side', ref: 'e2', children: [{ role: 'link', name: 'Help' }] },
    ]

    expect(readSnapshotTree(snapshot).frameKeys).toEqual(['', '', ''])
  })

  it('a node whose ref carries a frame prefix belongs to the main frame when no iframe node is above it, and a node under that iframe node to the frame keyed by its ref', () => {
    const snapshot = [
      { role: 'button', name: 'Top', ref: 'f5e3' },
      {
        role: 'iframe',
        ref: 'f5e4',
        children: [{ role: 'button', name: 'Pay', ref: 'f6e3' }],
      },
    ]

    expect(framesByName(snapshot)).toEqual({ Top: '', Pay: 'f5e4' })
    expect(listFrameNodes(snapshot).map((frame) => frame.key)).toEqual(['', 'f5e4'])
  })

  it("a node under an iframe node belongs to the frame keyed by that iframe node's ref", () => {
    const snapshot = [
      { role: 'button', name: 'Before', ref: 'e1' },
      { role: 'iframe', ref: 'e2', children: [{ role: 'button', name: 'Inside', ref: 'f1e1' }] },
      { role: 'button', name: 'After', ref: 'e3' },
    ]

    expect(framesByName(snapshot)).toEqual({ Before: '', Inside: 'e2', After: '' })
  })

  it('a frame nested in a frame is keyed by both iframe refs, outer first', () => {
    const snapshot = [
      { role: 'button', name: 'Top', ref: 'e1' },
      {
        role: 'iframe',
        ref: 'e4',
        children: [
          { role: 'button', name: 'Middle', ref: 'f1e1' },
          {
            role: 'iframe',
            ref: 'f1e3',
            children: [{ role: 'button', name: 'Deep', ref: 'f2e1' }],
          },
        ],
      },
    ]

    expect(framesByName(snapshot)).toEqual({ Top: '', Middle: 'e4', Deep: 'e4/f1e3' })
  })

  it('a node under an iframe node with no ref has a frame key marked as local to the snapshot, and so has a node in a frame nested inside it', () => {
    const snapshot = [
      { role: 'button', name: 'Top', ref: 'e1' },
      {
        role: 'iframe',
        children: [
          { role: 'button', name: 'Inside', ref: 'f1e1' },
          {
            role: 'iframe',
            ref: 'f1e2',
            children: [{ role: 'button', name: 'Deep', ref: 'f2e1' }],
          },
        ],
      },
    ]

    const keys = framesByName(snapshot)

    expect(keys.Top).toBe('')
    expect(keys.Inside.startsWith('~')).toBe(true)
    expect(keys.Deep.startsWith('~')).toBe(true)
    expect(keys.Deep).not.toBe(keys.Inside)
  })

  it('lists the frames for the page read with the same keys, main frame first', () => {
    const snapshot = [
      { role: 'button', name: 'Top', ref: 'e1' },
      {
        role: 'iframe',
        ref: 'e2',
        children: [
          { role: 'button', name: 'Middle', ref: 'f1e1' },
          { role: 'iframe', children: [{ role: 'button', name: 'Deep', ref: 'f2e1' }] },
        ],
      },
    ]

    const listed = listFrameNodes(snapshot).map((frame) => frame.key)
    const read = readSnapshotTree(snapshot).frameKeys

    expect(listed[0]).toBe('')
    expect(listed).toEqual([...new Set(read)])
  })
})

describe('the reason a node has no ref, read from its box', () => {
  const reasonOf = (node: Record<string, unknown>) => readSnapshotTree([node]).nodes[0]

  it('a node with no ref and a box with zero width or zero height has the reason zero-size', () => {
    const gone = { x: 476, y: 47, width: 0, height: 0 }
    const thin = { x: 480, y: 20, width: 0, height: 30 }

    expect(reasonOf({ role: 'button', name: 'Gone', box: gone })).toEqual({
      role: 'button',
      name: 'Gone',
      noRef: 'zero-size',
    })
    expect(reasonOf({ role: 'button', name: 'Thin', box: thin })).toEqual({
      role: 'button',
      name: 'Thin',
      noRef: 'zero-size',
    })
  })

  it('a node with no ref and any other box has the reason no-pointer-input', () => {
    const box = { x: 70, y: 32, width: 120, height: 21 }

    expect(reasonOf({ role: 'button', name: 'Inert', box })).toEqual({
      role: 'button',
      name: 'Inert',
      noRef: 'no-pointer-input',
    })
  })

  it('a node with no ref and no box has the reason unknown', () => {
    expect(reasonOf({ role: 'button', name: 'Unboxed' })).toEqual({
      role: 'button',
      name: 'Unboxed',
      noRef: 'unknown',
    })
  })

  it('a node with a ref has no reason, an all-zero box included', () => {
    const zero = { x: 0, y: 0, width: 0, height: 0 }
    const node = reasonOf({ role: 'button', name: 'Contents', ref: 'e1', box: zero })

    expect(node).toEqual({ role: 'button', name: 'Contents', bounds: zero })
    expect(node).not.toHaveProperty('noRef')
  })
})

describe('text under no kept element', () => {
  it('is a run with no owner, for a string and for a paragraph, before the kept element that follows it', () => {
    const snapshot = [
      {
        role: 'main',
        children: [
          'Welcome  back',
          { role: 'heading', name: 'Account', ref: 'e1', level: 1 },
          { role: 'paragraph', text: 'Plain paragraph text.' },
          { role: 'button', name: 'Save', ref: 'e2' },
          { role: 'paragraph', children: ['All rights reserved.'] },
        ],
      },
    ]

    const { nodes, textRuns } = readSnapshotTree(snapshot)

    expect(nodes.map((node) => node.role)).toEqual(['heading', 'button'])
    expect(textRuns).toEqual([
      { text: 'Welcome back', before: 0 },
      { text: 'Plain paragraph text.', before: 1 },
      { text: 'All rights reserved.', before: 2 },
    ])
  })

  it('gives no run for text under a field', () => {
    const snapshot = [
      {
        role: 'main',
        children: [
          {
            role: 'textbox',
            name: 'Email',
            ref: 'e1',
            text: 'ada@example.com',
            children: ['ada@example.com', { role: 'generic', text: 'typed hint' }],
          },
          { role: 'paragraph', text: 'We never share it.' },
        ],
      },
    ]

    expect(readSnapshotTree(snapshot).textRuns).toEqual([
      { text: 'We never share it.', before: 1 },
    ])
  })
})

// Reads the snapshot and holds that, for every element, the runs it owns joined by one space are
// its text, and that an element with no text owns no run.
function readHoldingRuns(snapshot: unknown) {
  const read = readSnapshotTree(snapshot)
  read.nodes.forEach((node, i) => {
    const owned = read.textRuns.filter((run) => run.owner === i).map((run) => run.text)
    if (node.text === undefined) expect(owned, `element ${String(i)}`).toEqual([])
    else expect(owned.join(' '), `element ${String(i)}`).toBe(node.text)
  })
  return read
}

describe('where each piece of folded text sits', () => {
  it("a navigation's runs, a paragraph's text and a dropped group's name with its string, join to its text", () => {
    const { nodes, textRuns } = readHoldingRuns(NAVIGATION_SNAPSHOT)

    expect(nodes[0].text).toBe('Open daily Hours Mon to Fri')
    expect(textRuns).toEqual([
      { text: 'Open daily', owner: 0, before: 3 },
      { text: 'Hours Mon to Fri', owner: 0, before: 3 },
    ])
  })

  it('a paragraph of a string, a strong node and a string is one run owned by the dialog, before its field', () => {
    const { textRuns } = readHoldingRuns([
      {
        role: 'dialog',
        name: 'Sign in',
        ref: 'e1',
        children: [
          {
            role: 'paragraph',
            children: ['New here?', { role: 'strong', children: ['Create'] }, 'an account below.'],
          },
          { role: 'textbox', name: 'Email', ref: 'e2' },
        ],
      },
    ])

    expect(textRuns).toEqual([{ text: 'New here? Create an account below.', owner: 0, before: 1 }])
  })

  it('a paragraph followed by a string, both before the dialog field, are two runs', () => {
    const { textRuns } = readHoldingRuns([
      {
        role: 'dialog',
        name: 'Sign in',
        ref: 'e1',
        children: [
          { role: 'paragraph', text: 'Use your work email.' },
          'Email',
          { role: 'textbox', name: 'Email', ref: 'e2' },
        ],
      },
    ])

    expect(textRuns).toEqual([
      { text: 'Use your work email.', owner: 0, before: 1 },
      { text: 'Email', owner: 0, before: 1 },
    ])
  })

  it('two strings that follow one another under one node are one run', () => {
    const { textRuns } = readHoldingRuns([
      {
        role: 'dialog',
        name: 'Progress',
        ref: 'e1',
        children: [
          'Step one',
          { role: 'text', text: 'of  two' },
          { role: 'button', name: 'Next', ref: 'e2' },
        ],
      },
    ])

    expect(textRuns).toEqual([{ text: 'Step one of two', owner: 0, before: 1 }])
  })

  it("text after an element's last child element comes before the first element past it, or the element count", () => {
    const { textRuns } = readHoldingRuns([
      {
        role: 'dialog',
        name: 'Done',
        ref: 'e1',
        children: [{ role: 'button', name: 'Close', ref: 'e2' }, 'Thanks.'],
      },
      { role: 'button', name: 'Next', ref: 'e3' },
      {
        role: 'region',
        name: 'Footer',
        ref: 'e4',
        children: [{ role: 'link', name: 'Help', ref: 'e5' }, 'Bye.'],
      },
    ])

    expect(textRuns).toEqual([
      { text: 'Thanks.', owner: 0, before: 2 },
      { text: 'Bye.', owner: 3, before: 5 },
    ])
  })

  it("a heading's own text is a run it owns, before the element after it", () => {
    const { textRuns } = readHoldingRuns([
      { role: 'heading', name: 'Account', level: 1, ref: 'e1', text: 'Your account details' },
      { role: 'button', name: 'Edit', ref: 'e2' },
    ])

    expect(textRuns).toEqual([{ text: 'Your account details', owner: 0, before: 1 }])
  })

  it('a dropped subtree that holds a kept element gives the text before it and the text after it as two runs', () => {
    const { textRuns } = readHoldingRuns([
      {
        role: 'region',
        name: 'Docs',
        ref: 'e1',
        children: [
          {
            role: 'generic',
            children: ['Before the link.', { role: 'link', name: 'Guide', ref: 'e2' }, 'After it.'],
          },
        ],
      },
    ])

    expect(textRuns).toEqual([
      { text: 'Before the link.', owner: 0, before: 1 },
      { text: 'After it.', owner: 0, before: 2 },
    ])
  })

  it("a field's own text and a string under a field give no run", () => {
    const read = readHoldingRuns([
      {
        role: 'region',
        name: 'Form',
        ref: 'e1',
        children: [
          { role: 'textbox', name: 'Email', ref: 'e2', text: 'made-up@example.com' },
          {
            role: 'combobox',
            name: 'Pin',
            ref: 'e3',
            children: ['made-up-pin', { role: 'generic', text: 'made-up hint' }],
          },
        ],
      },
    ])

    expect(read.textRuns).toEqual([])
    expect(JSON.stringify(read.textRuns)).not.toContain('made-up')
  })

  it('a paragraph with an inline node under no kept element is one run with no owner', () => {
    const { textRuns } = readHoldingRuns([
      {
        role: 'main',
        children: [
          {
            role: 'paragraph',
            children: ['Read the', { role: 'emphasis', children: ['full'] }, 'terms.'],
          },
          { role: 'button', name: 'Accept', ref: 'e1' },
        ],
      },
    ])

    expect(textRuns).toEqual([{ text: 'Read the full terms.', before: 0 }])
    expect(textRuns[0]).not.toHaveProperty('owner')
  })
})
