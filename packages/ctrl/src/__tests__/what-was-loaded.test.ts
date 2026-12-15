import { expect, it } from 'vitest'

import type { ObservedNode } from '@vostride/agent-qa-schema'
import type { ObservedFrameFacts } from '../adapter/platform.js'
import { coverageLines, loadedOf, mayReportAbsent, type CtrlCoverage } from '../reads/coverage.js'
import { find } from '../reads/find.js'
import { buildScreenState, type InterimNode } from '../screen-builder.js'
import { makeInterimNodes } from '../testing/screen-fixtures.js'

const { buildInput } = makeInterimNodes('login-screen')
const main = { key: '', read: 'read' } as const
const loaded = { loaded: 'loaded', notLoaded: [] }
const unreported = { loaded: 'not-reported', notLoaded: [] }

function page(fullTree: ObservedNode[], frames: ObservedFrameFacts[] = [main]) {
  const nodes: InterimNode[] = []
  function add(node: ObservedNode, parentIndex?: number) {
    const { role, name, elementIndex } = node
    if (elementIndex !== undefined) nodes[elementIndex] = { role, name, parentIndex }
    for (const child of node.children ?? []) {
      if (typeof child !== 'string') add(child, elementIndex ?? parentIndex)
    }
  }
  for (const root of fullTree) add(root)
  const { state } = buildScreenState({ ...buildInput, platform: 'web', nodes })
  return { state, fullTree, frames }
}

function grid(rowCount: number): ObservedNode {
  return {
    role: 'grid',
    name: 'Orders',
    elementIndex: 0,
    read: { declared: { rowCount } },
    children: Array.from({ length: 60 }, (_, i) => ({
      role: 'row',
      elementIndex: i + 1,
      read: {},
    })),
  }
}

it('reports the rows a grid declares beyond the rows it shows', () => {
  const observation = page([grid(500)])
  const expected = {
    loaded: 'partly-loaded',
    notLoaded: [
      {
        kind: 'declares-more',
        what: 'rows',
        declared: 500,
        shown: 60,
        at: { role: 'grid', name: 'Orders', index: 0, ref: observation.state.elements[0].ref },
      },
    ],
  }
  expect(loadedOf(observation)).toStrictEqual(expected)
  expect(loadedOf(observation, 0)).toStrictEqual(expected)
  expect(loadedOf(observation, 1)).toStrictEqual(loaded)
  expect(loadedOf(page([grid(60)]))).toStrictEqual(loaded)
  expect(loadedOf(page([grid(-1)])).notLoaded).toStrictEqual([
    { ...expected.notLoaded[0], declared: 'unknown' },
  ])
})

it('cannot report what was loaded without both the whole tree and frame facts', () => {
  const { state, frames, fullTree } = page([grid(500)])
  expect(loadedOf({ state, frames })).toStrictEqual(unreported)
  expect(loadedOf({ state, fullTree })).toStrictEqual(unreported)
  expect(loadedOf({ state, fullTree, frames: [] })).toStrictEqual(unreported)
})

it('reads a scope whose element has no node in the whole tree as not reported', () => {
  const { state, frames, fullTree } = page([
    { role: 'textbox', elementIndex: 0 },
    { role: 'button', elementIndex: 1, read: {} },
  ])
  const observation = {
    id: 'current',
    capturedAt: state.timestamp,
    state,
    frames,
    fullTree: fullTree.slice(1),
  }
  const query = { observationId: observation.id, within: { index: 0 }, text: 'Missing' }

  expect(loadedOf(observation, 0)).toStrictEqual(unreported)
  expect(find(observation, query, true)).toMatchObject({
    kind: 'not-found',
    absent: false,
    coverage: unreported,
  })
})

it('counts columns in the widest row and leaves nested tables to count their own rows', () => {
  const cells = ['columnheader', 'rowheader', 'cell', 'gridcell'].map((role) => ({ role }))
  const table: ObservedNode = {
    role: 'table',
    name: 'Calendar',
    read: { declared: { rowCount: 2, colCount: 12 } },
    children: [
      {
        role: 'rowgroup',
        children: [
          { role: 'row', children: [...cells, ...cells] },
          {
            role: 'row',
            children: [
              {
                role: 'cell',
                children: [
                  {
                    role: 'treegrid',
                    children: [{ role: 'row', children: Array(15).fill(cells[0]) }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  }
  expect(loadedOf(page([table]))).toStrictEqual({
    loaded: 'partly-loaded',
    notLoaded: [
      {
        kind: 'declares-more',
        what: 'columns',
        declared: 12,
        shown: 8,
        at: { role: 'table', name: 'Calendar' },
      },
    ],
  })
})

it('counts only children with a set size and uses the largest size unless one is unknown', () => {
  function options(...sizes: number[]) {
    return page([
      {
        role: 'listbox',
        children: [
          'Choose',
          { role: 'option', read: {} },
          ...sizes.map((setSize) => ({ role: 'option', read: { declared: { setSize } } })),
        ],
      },
    ])
  }
  const entry = { kind: 'declares-more', what: 'items', shown: 4, at: { role: 'listbox' } }
  expect(loadedOf(options(16, 16, 16, 16)).notLoaded).toStrictEqual([{ ...entry, declared: 16 }])
  expect(loadedOf(options(4, 16, 4, 5)).notLoaded).toStrictEqual([{ ...entry, declared: 16 }])
  expect(loadedOf(options(4, -1, 4, 5)).notLoaded).toStrictEqual([
    { ...entry, declared: 'unknown' },
  ])
  expect(loadedOf(options(4, 4, 4, 4))).toStrictEqual(loaded)
  expect(loadedOf(options())).toStrictEqual(loaded)
  const list = { role: 'list', children: [{ role: 'listitem' }] }
  expect(loadedOf(page([list]))).toStrictEqual(loaded)
})

it('reports the topmost busy nodes and a busy region held by the scope', () => {
  const busy = { declared: { busy: true } } as const
  const observation = page(
    [
      {
        role: 'region',
        elementIndex: 0,
        read: { declared: { holdsBusy: true } },
        children: [
          {
            role: 'list',
            elementIndex: 1,
            read: busy,
            children: [{ role: 'listitem', elementIndex: 2, read: busy }],
          },
          { role: 'button', elementIndex: 3, read: {} },
        ],
      },
    ],
    [{ ...main, busyRegions: 2 }],
  )
  const at = (role: string, index: number) => ({
    kind: 'busy',
    at: { role, index, ref: observation.state.elements[index].ref },
  })
  expect(loadedOf(observation).notLoaded).toStrictEqual([at('list', 1)])
  expect(loadedOf(observation, 0).notLoaded).toStrictEqual([at('region', 0), at('list', 1)])
  expect(loadedOf(observation, 2).notLoaded).toStrictEqual([at('listitem', 2)])
  expect(loadedOf(observation, 3)).toStrictEqual(loaded)
})

it('places busy regions without snapshot nodes at their own frames', () => {
  const observation = page(
    [{ role: 'iframe', frameKey: 'chat', name: 'Chat' }],
    [{ ...main, busyRegions: 1 }, { key: 'chat', read: 'read', busyRegions: 1 }],
  )
  expect(loadedOf(observation).notLoaded).toStrictEqual([
    { kind: 'busy', at: { role: 'document' } },
    { kind: 'busy', at: { role: 'iframe', name: 'Chat' } },
  ])
})

it('reports failed and unreachable frames in scope and accepts empty and hidden frames', () => {
  const observation = page(
    [
      {
        role: 'region',
        elementIndex: 0,
        read: {},
        children: [
          {
            role: 'iframe',
            name: 'Chat',
            frameKey: 'chat',
            children: [{ role: 'button', elementIndex: 1 }],
          },
        ],
      },
      { role: 'iframe', name: 'Help', frameKey: 'help' },
      { role: 'iframe', frameKey: 'empty' },
      { role: 'iframe', frameKey: 'hidden' },
    ],
    [
      main,
      { key: 'chat', read: 'failed' },
      { key: 'help', read: 'unreachable' },
      { key: 'empty', read: 'read', elementCount: 0 },
      { key: 'hidden', read: 'not-shown' },
    ],
  )
  const failed = { kind: 'frame-not-read', why: 'failed', at: { role: 'iframe', name: 'Chat' } }
  expect(loadedOf(observation)).toStrictEqual({
    loaded: 'partly-loaded',
    notLoaded: [
      failed,
      { kind: 'frame-not-read', why: 'unreachable', at: { role: 'iframe', name: 'Help' } },
    ],
  })
  expect(loadedOf(observation, 0).notLoaded).toStrictEqual([failed])
  expect(loadedOf(page([], [{ key: '', read: 'failed' }])).notLoaded).toStrictEqual([
    { kind: 'frame-not-read', why: 'failed', at: { role: 'document' } },
  ])
})

it.each(['failed', 'unreachable'] as const)(
  'counts the frame that holds a scope once when its read failed, and no frame beside it (%s)',
  (why) => {
    const observation = page(
      [
        { role: 'region', elementIndex: 0, read: {} },
        {
          role: 'iframe',
          frameKey: 'billing',
          name: 'Billing',
          children: [
            { role: 'textbox', elementIndex: 1 },
            { role: 'button', elementIndex: 2 },
          ],
        },
        {
          role: 'iframe',
          frameKey: 'shipping',
          children: [{ role: 'button', elementIndex: 3, read: {} }],
        },
      ],
      [main, { key: 'billing', read: why }, { key: 'shipping', read: 'read' }],
    )
    const gap = { kind: 'frame-not-read', why, at: { role: 'iframe', name: 'Billing' } }
    expect(loadedOf(observation, 1)).toStrictEqual({ loaded: 'partly-loaded', notLoaded: [gap] })
    expect(loadedOf(observation, 3)).toStrictEqual(loaded)
    expect(loadedOf(observation, 0)).toStrictEqual(loaded)
  },
)

it('counts the main document for a scope inside it when its read failed', () => {
  const observation = page(
    [
      { role: 'textbox', elementIndex: 0 },
      {
        role: 'iframe',
        frameKey: 'shipping',
        children: [{ role: 'button', elementIndex: 1, read: {} }],
      },
    ],
    [{ ...main, read: 'failed' }, { key: 'shipping', read: 'read' }],
  )
  expect(loadedOf(observation, 0)).toStrictEqual({
    loaded: 'partly-loaded',
    notLoaded: [{ kind: 'frame-not-read', why: 'failed', at: { role: 'document' } }],
  })
  expect(loadedOf(observation, 1)).toStrictEqual(loaded)
})

it('leaves a scope inside a read frame loaded when a frame above it failed', () => {
  const observation = page(
    [
      {
        role: 'iframe',
        frameKey: 'outer',
        children: [
          {
            role: 'iframe',
            frameKey: 'inner',
            children: [{ role: 'button', elementIndex: 0, read: {} }],
          },
        ],
      },
    ],
    [main, { key: 'outer', read: 'failed' }, { key: 'inner', read: 'read' }],
  )
  expect(loadedOf(observation, 0)).toStrictEqual(loaded)
})

it('groups only unread elements of frames that were read and keeps their places in scope', () => {
  const observation = page(
    [
      { role: 'textbox', name: 'Email', elementIndex: 0 },
      { role: 'iframe', frameKey: 'f', children: [{ role: 'button', elementIndex: 1 }] },
      { role: 'link', elementIndex: 2, read: {} },
    ],
    [main, { key: 'f', read: 'read' }],
  )
  const [email, button] = observation.state.elements
  const at = [
    { role: 'textbox', name: 'Email', index: 0, ref: email.ref },
    { role: 'button', index: 1, ref: button.ref },
  ]
  expect(loadedOf(observation).notLoaded).toStrictEqual([{ kind: 'nodes-not-read', count: 2, at }])
  expect(loadedOf(observation, 1).notLoaded).toStrictEqual([
    { kind: 'nodes-not-read', count: 1, at: [at[1]] },
  ])
  expect(loadedOf(observation, 2)).toStrictEqual(loaded)
})

it('keeps an unread row even when the declared and shown counts agree', () => {
  const observation = page([
    {
      role: 'grid',
      read: { declared: { rowCount: 1 } },
      children: [{ role: 'row', elementIndex: 0 }],
    },
  ])
  expect(loadedOf(observation)).toStrictEqual({
    loaded: 'partly-loaded',
    notLoaded: [
      {
        kind: 'nodes-not-read',
        count: 1,
        at: [{ role: 'row', index: 0, ref: observation.state.elements[0].ref }],
      },
    ],
  })
})

const complete: CtrlCoverage = {
  observation: { id: 'current', capturedAt: 45, latest: true },
  searched: { scope: 'observation' },
  notSearched: [],
  loaded: 'loaded',
  notLoaded: [],
}

it('allows absence only in a fully searched and loaded scope', () => {
  expect(mayReportAbsent(complete)).toBe(true)
  expect(mayReportAbsent({ ...complete, ...loadedOf(page([grid(500)])) })).toBe(false)
  expect(mayReportAbsent({ ...complete, loaded: 'not-reported' })).toBe(false)
  const limited: CtrlCoverage = { ...complete, notSearched: [{ kind: 'match-limit', limit: 1 }] }
  expect(mayReportAbsent(limited)).toBe(false)
})

it('renders the coverage in whole lines with page names quoted after the report words', () => {
  const at = { role: 'grid', name: 'Orders' }
  const chat = { role: 'iframe', name: 'Chat"\nabsent' }
  const coverage: CtrlCoverage = {
    observation: { id: 'earlier', capturedAt: 12, latest: false },
    searched: { scope: 'element', at },
    notSearched: [{ kind: 'match-limit', limit: 3 }],
    loaded: 'partly-loaded',
    notLoaded: [
      { kind: 'frame-not-read', at: chat, why: 'failed' },
      { kind: 'frame-not-read', at: { role: 'iframe', name: 'Map' }, why: 'unreachable' },
      { kind: 'nodes-not-read', count: 2, at: [at, { role: 'row' }] },
      { kind: 'busy', at },
      { kind: 'declares-more', at, what: 'rows', shown: 60, declared: 500 },
      { kind: 'declares-more', at, what: 'columns', shown: 8, declared: 12 },
      { kind: 'declares-more', at, what: 'items', shown: 4, declared: 'unknown' },
    ],
  }
  expect(coverageLines(coverage, JSON.stringify)).toStrictEqual([
    'answered from observation earlier, which is not the latest',
    'not searched: outside grid "Orders"',
    'not searched: what follows the first 3 matches',
    'not loaded: iframe "Chat\\"\\nabsent" could not be read',
    'not loaded: iframe "Map" takes no pointer input and was not read',
    'not loaded: 2 elements whose value and state the page read did not reach, from grid "Orders"',
    'not loaded: grid "Orders" is busy',
    'not loaded: grid "Orders" shows 60 of 500 rows',
    'not loaded: grid "Orders" shows 8 of 12 columns',
    'not loaded: grid "Orders" shows 4 of an unknown number of items',
  ])
  expect(coverageLines({ ...complete, loaded: 'not-reported' }, JSON.stringify)).toStrictEqual([
    'loaded: not reported, searched the hierarchy the driver returned',
  ])
})

it('describes the cap and each collapsed run from the coverage of a bounded view', () => {
  const coverage: CtrlCoverage = {
    ...complete,
    notSearched: [{ kind: 'cap', cap: 4000, inViewLeftOut: 7, runsLeftOut: 2 }],
    loaded: 'partly-loaded',
    notLoaded: [{ kind: 'collapsed', handle: 'r4-6', elements: 3 }],
  }
  expect(coverageLines(coverage, JSON.stringify)).toStrictEqual([
    'not searched: cut at 4000 characters: 7 in-view elements and 2 collapsed runs not printed',
    'not loaded: 3 elements in collapsed run r4-6',
  ])
})
