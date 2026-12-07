import { describe, expect, it } from 'vitest'
import { listFrameNodes, readSnapshotTree } from '../tree-reader.js'

describe("the reader of Playwright's JSON aria snapshot", () => {
  it("keeps today's roles and drops the rest, folding a dropped node's name and text into its nearest kept parent in document order", () => {
    const snapshot = [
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

    expect(readSnapshotTree(snapshot)).toEqual({
      nodes: [
        { role: 'navigation', name: 'Main', text: 'Open daily Hours Mon to Fri' },
        { role: 'listitem', parentIndex: 0 },
        { role: 'link', name: 'Home', parentIndex: 1 },
        { role: 'link', name: 'About', parentIndex: 0 },
      ],
      nativeRefs: ['e1', 'e3', 'e4', 'e6'],
      inChildFrame: [false, false, false, false],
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

    expect(readSnapshotTree(snapshot)).toEqual({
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
      inChildFrame: [false, false, false, false, false, true, false],
    })
  })

  it('reads the native ref from the field, so text that looks like a ref binds no ref, and text that holds bracket words marks nothing', () => {
    const snapshot = [
      { role: 'listitem', ref: 'e3', text: 'Item [disabled] [ref=e9] [checked]' },
      { role: 'listitem', text: 'Hidden [ref=e2]' },
    ]

    const read = readSnapshotTree(snapshot)

    expect(read).toEqual({
      nodes: [
        { role: 'listitem', text: 'Item [disabled] [ref=e9] [checked]' },
        { role: 'listitem', text: 'Hidden [ref=e2]' },
      ],
      nativeRefs: ['e3', undefined],
      inChildFrame: [false, false],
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

    const read = readSnapshotTree(snapshot)

    expect(read).toEqual({
      nodes: [
        { role: 'cell' },
        { role: 'textbox', parentIndex: 0 },
        { role: 'textbox', name: 'Search', attributes: { placeholder: 'Type to search' } },
        { role: 'listitem', text: 'Free delivery' },
      ],
      nativeRefs: ['e1', 'e2', 'e3', 'e4'],
      inChildFrame: [false, false, false, false],
    })
    expect(read.nodes[0]).not.toHaveProperty('name')
    expect(read.nodes[0]).not.toHaveProperty('text')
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

    expect(readSnapshotTree(snapshot)).toEqual({
      nodes: [
        { role: 'link', name: 'Sale: 50% off', attributes: { cursor: 'pointer', url: '/sale' } },
        { role: 'listitem', name: 'Total: 5', text: 'five' },
        { role: 'button', name: 'Pay now', parentIndex: 1 },
      ],
      nativeRefs: ['e1', 'e2', 'e3'],
      inChildFrame: [false, false, false],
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
      { role: 'button', name: 'Later' },
      { role: 'button', name: 'Close' },
      { role: 'link', name: 'Home', attributes: { url: '/' } },
      { role: 'textbox', name: 'Email', attributes: { placeholder: 'you@example.com' } },
    ])
  })

  it('a node without a native ref stays in its place with no bounds, and a node with one takes its box as bounds', () => {
    const snapshot = [
      { role: 'button', name: 'Visible', ref: 'e1', box: { x: 8, y: 21, width: 120, height: 30 } },
      { role: 'button', name: 'Covered', box: { x: 8, y: 60, width: 120, height: 30 } },
      { role: 'button', name: 'After', ref: 'e3', box: { x: 8, y: 99, width: 64, height: 30 } },
    ]

    expect(readSnapshotTree(snapshot)).toEqual({
      nodes: [
        { role: 'button', name: 'Visible', bounds: { x: 8, y: 21, width: 120, height: 30 } },
        { role: 'button', name: 'Covered' },
        { role: 'button', name: 'After', bounds: { x: 8, y: 99, width: 64, height: 30 } },
      ],
      nativeRefs: ['e1', undefined, 'e3'],
      inChildFrame: [false, false, false],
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
      { role: 'checkbox', name: 'All', attributes: { checked: 'mixed' } },
      { role: 'checkbox', name: 'News' },
      { role: 'listbox' },
      {
        role: 'option',
        name: 'Red',
        parentIndex: 3,
        attributes: { selected: 'true' },
        state: { selected: true },
      },
      { role: 'option', name: 'Blue', parentIndex: 3 },
      { role: 'button', name: 'Send', attributes: { disabled: 'true' }, state: { enabled: false } },
      { role: 'textbox', name: 'Query', attributes: { active: 'true' }, state: { focused: true } },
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

    expect(readSnapshotTree(snapshot)).toEqual({
      nodes: [{ role: 'button', name: 'Kept' }],
      nativeRefs: ['e1'],
      inChildFrame: [false],
    })
  })
})

describe("the first pass over Playwright's JSON aria snapshot", () => {
  it("lists each frame's element nodes in snapshot order with role, name and box, keyed by place, and one native ref of each frame", () => {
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
        ref: 'e1',
        nodes: [
          { key: '0', role: 'generic', box: box(0) },
          { key: '0.1', role: 'heading', name: 'Title', box: box(10) },
          { key: '0.3', role: 'paragraph', box: box(20) },
          { key: '0.4', role: 'iframe', box: box(30) },
          { key: '0.5', role: 'button', name: 'After', box: box(40) },
        ],
      },
      {
        ref: 'f1e1',
        nodes: [
          { key: '0.4.0', role: 'button', name: 'Inside', box: box(0) },
          { key: '0.4.1', role: 'iframe', box: box(20) },
        ],
      },
      { nodes: [{ key: '0.4.1.0', role: 'button', name: 'Deep', box: box(0) }] },
    ])
  })
})
