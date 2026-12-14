import { expect, it } from 'vitest'
import { asRef, type ObservedNode } from '@vostride/agent-qa-schema'
import { boundedTree } from '../reads/bounded-tree.js'
import { loadedOf } from '../reads/coverage.js'
import { read, type CtrlReadRequest } from '../reads/read.js'
import { buildScreenState } from '../screen-builder.js'
import { SecretRedactor, SecretStore } from '../secrets.js'

const below = { x: 0, y: 140, width: 40, height: 20 }
const { state } = buildScreenState({
  platform: 'web',
  viewport: { width: 390, height: 100 },
  scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 320 },
  coordSpace: 'viewport',
  timestamp: 1700000000000,
  nodes: [
    { role: 'main', name: 'Shop' },
    { role: 'region', name: 'Cart', parentIndex: 0, bounds: below },
    { role: 'group', name: 'Items', parentIndex: 1, noRef: 'no-pointer-input' },
    { role: 'button', name: 'Remove', parentIndex: 2, bounds: below },
    { role: 'button', name: 'Pay', parentIndex: 0 },
    { role: 'link', name: 'Help', bounds: below },
  ],
  refs: [asRef('e1'), asRef('e2'), undefined, asRef('e4'), asRef('e5'), asRef('e6')],
  textRuns: [
    { text: 'Start', before: 0 },
    { text: 'Before', before: 1 },
    { text: 'One item', owner: 1, before: 2 },
    { text: 'Between', before: 3 },
    { text: 'Shop notice', owner: 0, before: 3 },
    { text: 'Total', owner: 1, before: 4 },
    { text: 'End', before: 6 },
  ],
})
const fullTree: ObservedNode[] = [
  {
    role: 'main',
    elementIndex: 0,
    read: {},
    children: [
      {
        role: 'region',
        name: 'Cart',
        elementIndex: 1,
        read: {},
        children: [
          {
            role: 'group',
            elementIndex: 2,
            read: {},
            children: [{ role: 'button', elementIndex: 3, read: {} }],
          },
        ],
      },
      { role: 'button', elementIndex: 4, read: { declared: { busy: true } } },
    ],
  },
  { role: 'link', elementIndex: 5, read: {} },
]
const facts = { state, fullTree, frames: [{ key: '', read: 'read' }] as const }
const observation = { ...facts, id: 'o1', capturedAt: state.timestamp, ...loadedOf(facts) }
const observationId = observation.id

function linesOf(target: Omit<CtrlReadRequest, 'observationId'>) {
  const result = read(observation, { observationId, ...target }, true)
  if (result.kind !== 'read') throw new Error(result.sentence)
  expect(result.tree).toBe(result.lines.join('\n'))
  return result
}

const cart = [
  '  - region "Cart" [ref=e2] @(0,140 40x20)',
  '    - text "One item"',
  '    - group "Items" [no ref: no pointer input]',
  '      - button "Remove" [ref=e4] @(0,140 40x20)',
  '    - text "Total"',
]

it('returns a whole subtree through a parent with no ref and scopes loading to it', () => {
  const result = linesOf({ ref: 'e2' })
  expect(result.of).toBe('subtree')
  expect(result.lines).toEqual(cart)
  expect(result.coverage).toStrictEqual({
    observation: { id: observationId, capturedAt: state.timestamp, latest: true },
    searched: { scope: 'element', at: { role: 'region', name: 'Cart', index: 1, ref: 'e2' } },
    notSearched: [],
    loaded: 'loaded',
    notLoaded: [],
  })
})

it('returns just the line for a leaf and reports what its scope did not load', () => {
  const result = linesOf({ ref: 'e5' })
  expect(result.lines).toEqual(['  - button "Pay" [ref=e5]'])
  expect(result.coverage.loaded).toBe('partly-loaded')
  expect(result.coverage.notLoaded).toEqual([
    { kind: 'busy', at: { role: 'button', index: 4, ref: 'e5' } },
  ])
})

it('returns a run with both owned and unowned text and the page loading facts', () => {
  const result = linesOf({ run: 'r1-3' })
  expect(result.of).toBe('run')
  expect(result.lines).toEqual([...cart.slice(0, 3), '- text "Between"', ...cart.slice(3)])
  expect(result.coverage).toStrictEqual({
    observation: { id: observationId, capturedAt: state.timestamp, latest: true },
    searched: { scope: 'run', handle: 'r1-3' },
    notSearched: [],
    loaded: 'partly-loaded',
    notLoaded: observation.notLoaded,
  })
})

it('covers every whole-tree line once across the view and its expanded runs', () => {
  const view = boundedTree(observation, { observationId, boxes: true }, true)
  if (view.kind !== 'tree') throw new Error(view.sentence)
  const visible = view.tree
    .split('\n')
    .slice(1)
    .filter((line) => !line.trimStart().startsWith('- …'))
  const hidden = view.collapsed.flatMap(({ handle }) => linesOf({ run: handle }).lines)
  expect([...visible, ...hidden].sort()).toEqual(state.tree.split('\n').slice(1).sort())
})

it('reads a handle even when the cap left out its summary', () => {
  const view = boundedTree(observation, { observationId, cap: 1 }, true)
  if (view.kind !== 'tree') throw new Error(view.sentence)
  expect(view.cut?.runsLeftOut).toBe(2)
  expect(linesOf({ run: view.collapsed[1].handle }).lines).toEqual([
    '- link "Help" [ref=e6] @(0,140 40x20)',
  ])
})

it('refuses a ref missing from the named observation', () => {
  expect(read(observation, { observationId, ref: 'e3' }, true)).toStrictEqual({
    kind: 'refused',
    reason: 'ref-not-found',
    sentence: 'Ref e3 is not in observation o1. Nothing was read.',
  })
})

it.each(['r1', 'r01-3', 'r1-3\n', 'r-1-2', 'r3-1', 'r1-6', 'r999-999'])(
  'refuses the invalid run handle %j',
  (run) => {
    expect(read(observation, { observationId, run }, true)).toStrictEqual({
      kind: 'refused',
      reason: 'run-not-found',
      sentence: `Run ${run} is not a run of observation o1. Nothing was read.`,
    })
  },
)

it('refuses requests with both a ref and a run or neither', () => {
  for (const target of [{ ref: 'e2', run: 'r1-3' }, {}]) {
    expect(read(observation, { observationId, ...target }, true)).toStrictEqual({
      kind: 'refused',
      reason: 'request-invalid',
      sentence: 'A read takes a ref or a run, not both. Nothing was read.',
    })
  }
})

it('redacts a caller-supplied ref or handle in a refusal', () => {
  const secretRedactor = new SecretRedactor(new SecretStore({ CODE: 'sample' }))
  const request = { observationId, secretRedactor }
  expect(read(observation, { ...request, ref: 'sample' }, true)).toStrictEqual({
    kind: 'refused',
    reason: 'ref-not-found',
    sentence: 'Ref [secret:CODE] is not in observation o1. Nothing was read.',
  })
  expect(read(observation, { ...request, run: 'sample' }, true)).toStrictEqual({
    kind: 'refused',
    reason: 'run-not-found',
    sentence: 'Run [secret:CODE] is not a run of observation o1. Nothing was read.',
  })
})
