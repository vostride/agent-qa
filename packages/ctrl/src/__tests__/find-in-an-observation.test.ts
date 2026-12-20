import { describe, expect, it } from 'vitest'
import { asRef } from '@vostride/agent-qa-schema'
import { matchDescriptor } from '../grounding/matcher.js'
import { find, type CtrlFindQuery } from '../reads/find.js'
import { buildScreenState, type BuildScreenStateInput } from '../screen-builder.js'

function screen(input: Pick<BuildScreenStateInput, 'nodes'> & Partial<BuildScreenStateInput>) {
  const { state } = buildScreenState({
    platform: 'web',
    viewport: { width: 390, height: 100 },
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 320 },
    coordSpace: 'viewport',
    timestamp: 100,
    ...input,
  })
  return { id: 'o1', capturedAt: state.timestamp, state }
}

const cart = screen({
  nodes: [
    { role: 'grid', name: 'Cart' },
    { role: 'row', name: 'Tea', parentIndex: 0 },
    { role: 'button', name: 'Remove', parentIndex: 1 },
    {
      role: 'row',
      name: 'Coffee',
      parentIndex: 0,
      bounds: { x: 0, y: 120, width: 90, height: 30 },
    },
    { role: 'button', name: 'Remove', parentIndex: 3, noRef: 'no-pointer-input' },
    { role: 'link', name: 'Remove' },
    { role: 'button', name: 'Remove all' },
  ],
  refs: [
    asRef('e1'),
    asRef('e2'),
    asRef('e3'),
    asRef('e4'),
    undefined,
    asRef('e6'),
    asRef('e7'),
  ],
})

function search(
  observation: ReturnType<typeof screen>,
  query: Omit<CtrlFindQuery, 'observationId'>,
) {
  return find(observation, { observationId: observation.id, ...query }, true)
}

it('returns every button on the first matching rung with its own row and viewport placement', () => {
  const [, grid, tea, first, coffee, second] = cart.state.tree.split('\n')
  const result = search(cart, { role: 'button', name: '  REMOVE  ' })
  expect(result).toMatchObject({ kind: 'found', form: 'role-and-name' })
  if (result.kind !== 'found') throw new Error('Expected both buttons')
  expect(result.matches).toStrictEqual([
    {
      index: 2,
      ref: 'e3',
      matchedIn: 'name',
      line: first,
      containers: [grid, tea],
      inViewport: true,
    },
    {
      index: 4,
      noRef: 'no-pointer-input',
      matchedIn: 'name',
      line: second,
      containers: [grid, coffee],
      inViewport: false,
    },
  ])
})

it('says a match whose box has no area is in view when its parent is', () => {
  const button = { role: 'button', name: 'Pay', bounds: { x: 0, y: 0, width: 0, height: 0 } }
  const observation = screen({
    nodes: [
      { role: 'group', bounds: { x: 0, y: 10, width: 90, height: 30 } },
      { ...button, parentIndex: 0 },
      { role: 'group', bounds: { x: 0, y: 120, width: 90, height: 30 } },
      { ...button, parentIndex: 2 },
    ],
  })

  expect(search(observation, { name: 'Pay' })).toMatchObject({
    kind: 'found',
    matches: [
      { index: 1, inViewport: true },
      { index: 3, inViewport: false },
    ],
  })
})

it('prefers exact names across roles and falls back to a substring in the requested scope', () => {
  expect(search(cart, { name: 'remove' })).toMatchObject({
    kind: 'found',
    form: 'role-and-name',
    matches: [{ index: 2 }, { index: 4 }, { index: 5 }],
  })
  expect(search(cart, { name: 'move all' })).toMatchObject({ matches: [{ ref: 'e7' }] })
  expect(search(cart, { name: 'Remove', within: { index: 6 } })).toMatchObject({
    matches: [{ ref: 'e7' }],
  })
})

it('finds a path as the page shows it or as the tree prints it and echoes each query', () => {
  const AS_THE_PAGE_SHOWS_IT = 'C:\\temp\\new'
  const AS_THE_TREE_PRINTS_IT = JSON.stringify(AS_THE_PAGE_SHOWS_IT).slice(1, -1)
  const observation = screen({
    nodes: [
      { role: 'button', name: AS_THE_PAGE_SHOWS_IT },
      { role: 'button', name: 'C:\temp\new' },
    ],
  })

  for (const name of [AS_THE_PAGE_SHOWS_IT, AS_THE_TREE_PRINTS_IT]) {
    const result = search(observation, { role: 'button', name })
    expect(result).toMatchObject({
      kind: 'found',
      matches: [{ index: 0, ref: 'e1', matchedIn: 'name' }],
    })
    if (result.kind !== 'found') throw new Error('Expected the path button')
    expect(result.report[0]).toBe('find button ' + JSON.stringify(name))
  }
})

it('finds each name as the caller showed it and echoes the stated query', () => {
  const nameAsShown = (name: string) =>
    name.replaceAll('<start>', '<start, shown>').replaceAll('<end>', '<end, shown>')
  const observation = screen({
    nodes: [
      { role: 'button', name: 'Go <start>' },
      { role: 'button', name: 'Go <end>' },
    ],
  })

  for (const [name, ref] of [
    ['Go <start, shown>', 'e1'],
    ['Go <end, shown>', 'e2'],
  ]) {
    const query = { role: 'button', name }
    const result = search(observation, { ...query, nameAsShown })
    expect(result.kind).toBe('found')
    if (result.kind !== 'found') throw new Error('Expected the named button')
    expect(result.matches).toMatchObject([{ ref, matchedIn: 'name' }])
    expect(result.report[0]).toBe('find button ' + JSON.stringify(name))
    expect(search(observation, query).kind).toBe('not-found')
  }
})

it.each([
  ['the tab escape', '\\t'],
  ['white space', '   '],
])('finds no named button when %s leaves nothing to compare', (_, name) => {
  const observation = screen({ nodes: [{ role: 'button', name: 'Continue' }] })
  expect(search(observation, { role: 'button', name }).kind).toBe('not-found')
})

it.each([
  ['parentheses', '(\\t5)'],
  ['square brackets', '[\\t5]'],
])('finds no button for a number in %s when the decoded key is empty', (_, name) => {
  const observation = screen({ nodes: [{ role: 'button', name: 'Delete 5' }] })
  expect(search(observation, { role: 'button', name }).kind).toBe('not-found')
})

it('finds a button with a tab between words when the name states its escape', () => {
  const observation = screen({ nodes: [{ role: 'button', name: 'Save\tchanges' }] })
  expect(search(observation, { role: 'button', name: 'Save\\tchanges' })).toMatchObject({
    kind: 'found',
    matches: [{ ref: 'e1', matchedIn: 'name' }],
  })
})

it('filters by role alone while a descriptor still needs a name', () => {
  const descriptor = { role: 'button' }
  expect(matchDescriptor({ descriptor, elements: cart.state.elements })).toStrictEqual({
    kind: 'rejected',
    reason: 'name-missing',
  })
  expect(search(cart, descriptor)).toMatchObject({
    kind: 'found',
    form: 'role',
    matches: [{ index: 2 }, { index: 4 }, { index: 6 }],
  })
})

const form = screen({
  nodes: [
    { role: 'region', name: 'Delivery' },
    { role: 'textbox', name: 'Street', value: 'Red\t  Square', parentIndex: 0 },
    { role: 'note', text: 'Leave "outside"', parentIndex: 0 },
    {
      role: 'combobox',
      selectedOptions: [{ label: 'Express', value: 'priority' }],
      parentIndex: 0,
    },
    { role: 'slider', attributes: { valuetext: 'Heavy', valuenow: '41' }, parentIndex: 0 },
    { role: 'button', name: 'Submit' },
  ],
  textRuns: [
    { text: 'Delivery notice', before: 1 },
    { text: 'Delivery "free"\nnow', before: 2, owner: 0 },
  ],
  tabs: [{ index: 0, title: 'Shipping desk', acting: true, url: 'https://example.com' }],
})

it.each([
  ['Street', 'name', 1],
  ['Leave "outside"', 'text', 2],
  ['Red\t  Square', 'value', 1],
  ['Express', 'value', 3],
  ['priority', 'value', 3],
  ['Heavy', 'value', 4],
  ['41', 'value', 4],
] as const)('matches %j in the plain %s of its element', (text, matchedIn, index) => {
  expect(search(form, { text, match: 'exact' })).toMatchObject({
    kind: 'found',
    form: 'text',
    matches: [{ index, matchedIn }],
  })
})

it('keeps page text in document order and includes its owner as a container', () => {
  const [, region, notice, , free] = form.state.tree.split('\n')
  const result = search(form, { text: 'delivery' })
  if (result.kind !== 'found') throw new Error('Expected the region and both lines')
  expect(result.matches).toStrictEqual([
    { index: 0, ref: 'e1', line: region, containers: [], inViewport: true, matchedIn: 'name' },
    { line: notice, containers: [], inViewport: true, matchedIn: 'text' },
    { line: free, containers: [region], inViewport: true, matchedIn: 'text' },
  ])
  expect(search(form, { text: 'Delivery "free"\nnow', match: 'exact' })).toMatchObject({
    matches: [{ line: free }],
  })
})

it('includes the scope itself and its text lines but leaves out unowned and sibling lines', () => {
  for (const within of [{ ref: 'e1' }, { index: 0 }]) {
    expect(search(form, { within, text: 'delivery' })).toMatchObject({
      matches: [{ index: 0 }, { matchedIn: 'text', containers: [form.state.tree.split('\n')[1]] }],
    })
    expect(search(form, { within, text: 'Submit' })).toMatchObject({ kind: 'not-found' })
  }
  expect(search(cart, { within: { index: 4 }, role: 'button' })).toMatchObject({
    matches: [{ index: 4, noRef: 'no-pointer-input' }],
  })
})

it('folds case and whitespace on both sides only for a contains search', () => {
  const text = '  ed   \nSQu  '
  expect(search(form, { text })).toMatchObject({ matches: [{ index: 1, matchedIn: 'value' }] })
  for (const exact of [text, 'Red Square', 'RED\t  SQUARE', 'Square']) {
    expect(search(form, { text: exact, match: 'exact' })).toMatchObject({ kind: 'not-found' })
  }
})

it('treats pattern characters literally', () => {
  const page = screen({ nodes: [{ role: 'note', text: '(a+)+$[' }, { role: 'note', text: 'aa' }] })
  expect(search(page, { text: '(a+)+$[' })).toMatchObject({ matches: [{ index: 0 }] })
  expect(search(page, { text: '.*' })).toMatchObject({ kind: 'not-found' })
})

it('searches the page without including a tab title or the tree grammar', () => {
  for (const text of ['Shipping desk', 'value:', '[ref=e1]']) {
    expect(search(form, { text })).toMatchObject({ kind: 'not-found' })
  }
})

it('reports a limit only when something remains in the scope after the last match', () => {
  const query = { role: 'button', limit: 2 }
  expect(search(cart, query)).toMatchObject({
    matches: [{ index: 2 }, { index: 4 }],
    coverage: { notSearched: [{ kind: 'match-limit', limit: 2 }] },
  })
  expect(search(cart, { ...query, within: { ref: 'e1' } })).toMatchObject({
    matches: [{ index: 2 }, { index: 4 }],
    coverage: { notSearched: [] },
  })
  expect(search(form, { text: 'Street', limit: 1 })).toMatchObject({
    coverage: { notSearched: [{ kind: 'match-limit', limit: 1 }] },
  })
})

it('refuses a scope that names no element', () => {
  for (const within of [{ ref: 'e5' }, { index: -1 }, { index: 7 }, { index: 1.5 }]) {
    expect(search(cart, { within, role: 'row' })).toStrictEqual({
      kind: 'refused',
      reason: 'scope-not-found',
      sentence: 'The scope names no element of observation o1. Nothing was searched.',
    })
  }
})

it('refuses an empty query or text combined with a name or role', () => {
  for (const query of [{}, { text: 'a', role: 'row' }, { text: 'a', name: 'Tea' }]) {
    expect(search(cart, query)).toStrictEqual({
      kind: 'refused',
      reason: 'query-invalid',
      sentence:
        'A find takes a name, a role or a text, and a text takes neither of the others. ' +
        'Nothing was searched.',
    })
  }
})

it.each([0, -1, 1.5, Infinity, NaN])('refuses a limit of %s', (limit) => {
  expect(search(cart, { role: 'button', limit })).toStrictEqual({
    kind: 'refused',
    reason: 'limit-invalid',
    sentence: "A find's limit is a whole number above zero. Nothing was searched.",
  })
})

describe.each(['android', 'ios'] as const)('on %s', (platform) => {
  it('searches names, text and values on the elements of the driver hierarchy', () => {
    const page = screen({
      platform,
      nodes: [{ role: 'textbox', name: 'Town', text: 'Enter city', value: 'Paris' }],
    })
    for (const [text, matchedIn] of [
      ['Town', 'name'],
      ['Enter city', 'text'],
      ['Paris', 'value'],
    ]) {
      expect(search(page, { text })).toMatchObject({ matches: [{ index: 0, matchedIn }] })
    }
  })
})

const main = { key: '', read: 'read' } as const

function orders(rowCount: number) {
  const grid = { role: 'grid', name: 'Orders' }
  const rows = Array.from({ length: 60 }, (_, i) => ({
    role: 'row',
    name: `Order ${i + 1}`,
    parentIndex: 0,
  }))
  return {
    ...screen({ nodes: [grid, ...rows] }),
    frames: [main],
    fullTree: [
      {
        ...grid,
        elementIndex: 0,
        read: { declared: { rowCount } },
        children: rows.map(({ role, name }, i) => ({ role, name, elementIndex: i + 1, read: {} })),
      },
    ],
  }
}

it('reports absence after searching a fully loaded observation', () => {
  expect(search(orders(60), { text: 'Order 2400' })).toMatchObject({
    kind: 'not-found',
    absent: true,
    coverage: {
      searched: { scope: 'observation' },
      loaded: 'loaded',
      notSearched: [],
      notLoaded: [],
    },
    report: ['find text "Order 2400"', 'absent: its whole scope was searched and loaded'],
  })
})

it('reports the same missing rows for a hit and a miss in a partly loaded grid', () => {
  const page = orders(500)
  const miss = search(page, { text: 'Order 2400' })
  expect(miss).toMatchObject({
    kind: 'not-found',
    absent: false,
    coverage: {
      loaded: 'partly-loaded',
      notLoaded: [
        {
          kind: 'declares-more',
          what: 'rows',
          declared: 500,
          shown: 60,
          at: { role: 'grid', name: 'Orders', index: 0, ref: 'e1' },
        },
      ],
    },
    report: [
      'find text "Order 2400"',
      'not found in what was searched',
      'not loaded: grid "Orders" shows 60 of 500 rows',
    ],
  })
  if (miss.kind !== 'not-found') throw new Error('Expected a miss')
  const hit = search(page, { text: 'Order 12', match: 'exact' })
  if (hit.kind !== 'found') throw new Error('Expected a match')
  expect(hit.coverage).toStrictEqual(miss.coverage)
  expect(hit.report).toEqual([
    'find text "Order 12"',
    'found 1',
    'not loaded: grid "Orders" shows 60 of 500 rows',
  ])
})

it('can report absence inside one loaded row of a partly loaded grid', () => {
  const page = orders(500)
  expect(search(page, { name: 'Pay', within: { ref: 'e2' } })).toMatchObject({
    kind: 'not-found',
    absent: true,
    coverage: {
      searched: { scope: 'element', at: { role: 'row', name: 'Order 1', index: 1, ref: 'e2' } },
      loaded: 'loaded',
      notLoaded: [],
      notSearched: [],
    },
    report: [
      'find "Pay", inside row "Order 1"',
      'absent: its whole scope was searched and loaded',
      'not searched: outside row "Order 1"',
    ],
  })
})

it('quotes the query and the busy scope so they cannot add report lines', () => {
  const region = { role: 'region', name: 'Orders"\nfound 8' }
  const page = {
    ...screen({ nodes: [region] }),
    frames: [main],
    fullTree: [{ ...region, elementIndex: 0, read: { declared: { busy: true } } }],
  }
  expect(search(page, { text: 'Next\u2028found 9', within: { index: 0 } })).toMatchObject({
    kind: 'not-found',
    absent: false,
    report: [
      'find text "Next\\u2028found 9", inside region "Orders\\"\\nfound 8"',
      'not found in what was searched',
      'not searched: outside region "Orders\\"\\nfound 8"',
      'not loaded: region "Orders\\"\\nfound 8" is busy',
    ],
  })
})

it('reports an unread iframe without treating its snapshot node as a searchable element', () => {
  const page = {
    ...screen({ nodes: [] }),
    frames: [main, { key: 'pay', read: 'failed' } as const],
    fullTree: [{ role: 'iframe', name: 'Payment', frameKey: 'pay' }],
  }
  expect(search(page, { text: 'Payment' })).toMatchObject({
    kind: 'not-found',
    absent: false,
    report: [
      'find text "Payment"',
      'not found in what was searched',
      'not loaded: iframe "Payment" could not be read',
    ],
  })
})

it('identifies the unsearched tail when a match limit cuts a role search', () => {
  expect(search(orders(60), { role: 'row', limit: 2 })).toMatchObject({
    kind: 'found',
    report: ['find role row', 'found 2', 'not searched: what follows the first 2 matches'],
  })
})

it.each(['android', 'ios'] as const)('reports a miss in the returned %s hierarchy', (platform) => {
  const page = screen({ platform, nodes: [{ role: 'button', name: 'Cancel' }] })
  expect(search(page, { role: 'button', name: 'Save' })).toMatchObject({
    kind: 'not-found',
    absent: false,
    coverage: { loaded: 'not-reported', notLoaded: [] },
    report: [
      'find button "Save"',
      'not found in what was searched',
      'loaded: not reported, searched the hierarchy the driver returned',
    ],
  })
})
