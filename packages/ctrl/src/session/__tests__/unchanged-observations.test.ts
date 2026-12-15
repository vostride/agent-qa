import { describe, expect, it } from 'vitest'

import { asRef, type Action, type ScreenState } from '@vostride/agent-qa-schema'

import type { WindowMeasurements } from '../../adapter/platform.js'
import {
  buildScreenState,
  type BuildScreenStateInput,
  type InterimNode,
} from '../../screen-builder.js'
import { SecretRedactor, SecretStore } from '../../secrets.js'
import { makeInterimNodes } from '../../testing/screen-fixtures.js'
import { createCtrlSession } from '../session.js'
import { makeFakeAdapter } from './fake-adapter.js'

const { buildInput } = makeInterimNodes('login-screen')
const field = { role: 'textbox', name: 'City' }
const tab = { index: 0, title: 'Orders', url: 'https://example.test/orders', acting: true }
const scroll = { ...buildInput.scroll, contentHeight: 2000 }
const button = { role: 'button', name: 'Save', bounds: { x: 10, y: 60, width: 80, height: 20 } }

function screen(node: InterimNode, options: Partial<BuildScreenStateInput> = {}) {
  return buildScreenState({ ...buildInput, platform: 'web', nodes: [node], ...options }).state
}

async function observePair(
  before: ScreenState,
  after: ScreenState,
  measured?: [WindowMeasurements, WindowMeasurements],
) {
  const { adapter } = makeFakeAdapter({ observeResults: [before, after] })
  adapter.platform = before.platform
  if (measured) {
    adapter.observationFactsOf = (state) => ({
      reader: 'aria-snapshot',
      frames: [],
      measured: state === before ? measured[0] : measured[1],
    })
  }
  const session = createCtrlSession(adapter)
  return { first: await session.observe(), second: await session.observe() }
}

it('returns a complete unchanged observation with a new id and the id it matches', async () => {
  const before = screen(field, { textRuns: [{ text: 'Address', before: 0 }], tabs: [tab] })
  const after = screen(field, {
    textRuns: [{ before: 0, text: 'Address' }],
    tabs: [{ acting: true, url: tab.url, title: tab.title, index: 0 }],
  })
  const image = Buffer.from('second image')
  const images = [Buffer.from('first image'), image]
  const fake = makeFakeAdapter({
    observeResults: [before, after],
    screenshot: async () => images.shift(),
  })
  const tree = [{ ...field }]
  fake.adapter.fullTreeOf = (state) => (state === after ? tree : [{ ...field }])
  const session = createCtrlSession(fake.adapter)

  const first = await session.observe({ screenshot: true })
  const second = await session.observe({ screenshot: true })

  expect(first.unchanged).toBe(false)
  expect('sameAs' in first).toBe(false)
  expect(second.unchanged).toBe(true)
  expect(second.sameAs).toBe(first.id)
  expect(Number(second.id.slice(1))).toBe(Number(first.id.slice(1)) + 1)
  expect(second.state).toBe(after)
  expect(second.state.tree).toBe(before.tree)
  expect(second.fullTree).toBe(tree)
  expect(second.screenshot).toBe(image)
  expect(session.retained(second.id)).toBe(second)
  expect(fake.calls).toStrictEqual(['observe', 'screenshot', 'observe', 'screenshot'])
})

it.each([
  {
    change: 'a field value changes',
    before: screen({ ...field, value: 'Paris' }),
    after: screen({ ...field, value: 'Lyon' }),
  },
  {
    change: 'an element changes its text',
    before: screen({ ...button, text: 'Draft' }),
    after: screen({ ...button, text: 'Final' }),
  },
  {
    change: 'a line of page text changes',
    before: screen(field, { textRuns: [{ text: 'Billing', before: 0 }] }),
    after: screen(field, { textRuns: [{ text: 'Shipping', before: 0 }] }),
  },
  {
    change: 'a checkbox flips',
    before: screen({ role: 'checkbox', state: { checked: false } }),
    after: screen({ role: 'checkbox', state: { checked: true } }),
  },
  {
    change: 'another tab opens',
    before: screen(field, { tabs: [tab] }),
    after: screen(field, {
      tabs: [tab, { index: 1, url: 'https://example.test/new', acting: false }],
    }),
  },
  {
    change: 'a scroll moves the box within the viewport',
    before: screen(button, { scroll }),
    after: screen(
      { ...button, bounds: { ...button.bounds, y: 50 } },
      { scroll: { ...scroll, offsetY: 10 } },
    ),
  },
  {
    change: 'a re-render gives the button a different ref',
    before: screen(button),
    after: screen(button, { refs: [asRef('e2')] }),
  },
])('reports a different web screen when only $change', async ({ before, after }) => {
  const { first, second } = await observePair(before, after)
  expect(second.hash).toBe(first.hash)
  expect(second.state.tree).not.toBe(first.state.tree)
  expect(second.unchanged).toBe(false)
  expect('sameAs' in second).toBe(false)
})

it('detects a different identity region even when a fixed button prints the same', async () => {
  const { first, second } = await observePair(
    screen(button, { scroll }),
    screen(button, { scroll: { ...scroll, offsetY: 100 } }),
  )
  expect(second.hash).not.toBe(first.hash)
  expect(second.state.tree).toBe(first.state.tree)
  expect(second.unchanged).toBe(false)
})

it('detects a one-pixel scroll when the region, the tree and the hash stay the same', async () => {
  const { first, second } = await observePair(
    screen(button, { scroll }),
    screen(button, { scroll: { ...scroll, offsetY: 1 } }),
  )
  expect(second.hash).toBe(first.hash)
  expect(second.state.tree).toBe(first.state.tree)
  expect(second.unchanged).toBe(false)
  expect('sameAs' in second).toBe(false)
})

const origin = { scrollX: 0, scrollY: 0 }

it('marks equal measured scroll offsets unchanged', async () => {
  const { first, second } = await observePair(screen(button), screen(button), [
    origin,
    { ...origin },
  ])
  expect(second.unchanged).toBe(true)
  expect(second.sameAs).toBe(first.id)
})

it.each([
  { side: 'previous', before: { scrollX: 0 }, after: origin },
  { side: 'new', before: origin, after: { scrollY: 0 } },
  { side: 'both', before: {}, after: {} },
])(
  'never marks unchanged an observation whose scroll was not read ($side)',
  async ({ before, after }) => {
    const { second } = await observePair(screen(button), screen(button), [before, after])
    expect(second.unchanged).toBe(false)
    expect('sameAs' in second).toBe(false)
  },
)

it.each([
  { scrollX: 0, scrollY: 1 },
  { scrollX: 1, scrollY: 0 },
])('compares the scroll the adapter measured ($scrollX, $scrollY)', async (measured) => {
  const { first, second } = await observePair(screen(button), screen(button), [origin, measured])
  expect(second.state.metadata.scroll).toStrictEqual(first.state.metadata.scroll)
  expect(second.unchanged).toBe(false)
  expect('sameAs' in second).toBe(false)
})

describe.each(['android', 'ios'] as const)('comparing two %s observations', (platform) => {
  it('marks equal states as unchanged', async () => {
    const node = { ...field, value: 'Paris', text: 'Billing' }
    const { first, second } = await observePair(
      screen(node, { platform }),
      screen(node, { platform }),
    )
    expect(second.unchanged).toBe(true)
    expect(second.sameAs).toBe(first.id)
  })

  it('detects a different scroll offset that the tree omits', async () => {
    const { first, second } = await observePair(
      screen(button, { platform, scroll }),
      screen(button, { platform, scroll: { ...scroll, offsetX: 1 } }),
    )
    expect(second.hash).toBe(first.hash)
    expect(second.state.tree).toBe(first.state.tree)
    expect(second.unchanged).toBe(false)
    expect('sameAs' in second).toBe(false)
  })

  const pairs: [string, InterimNode, InterimNode][] = [
    ['field value', { ...field, value: 'Paris' }, { ...field, value: 'Lyon' }],
    ['element text', { ...button, text: 'Draft' }, { ...button, text: 'Final' }],
    ['value status', { ...field, valueStatus: 'not-read' }, { ...field, valueStatus: 'withheld' }],
    [
      'chosen option value',
      { role: 'combobox', selectedOptions: [{ label: 'Home', value: 'a' }] },
      { role: 'combobox', selectedOptions: [{ label: 'Home', value: 'b' }] },
    ],
    [
      'range value',
      { role: 'slider', attributes: { valuenow: '30' } },
      { role: 'slider', attributes: { valuenow: '40' } },
    ],
    [
      'range text',
      { role: 'slider', attributes: { valuetext: 'Low' } },
      { role: 'slider', attributes: { valuetext: 'High' } },
    ],
  ]
  it.each(pairs)('detects a change in %s that the tree omits', async (_, before, after) => {
    const { first, second } = await observePair(
      screen(before, { platform }),
      screen(after, { platform }),
    )
    expect(second.hash).toBe(first.hash)
    expect(second.state.tree).toBe(first.state.tree)
    expect(second.unchanged).toBe(false)
    expect('sameAs' in second).toBe(false)
  })
})

it('ignores a change in the capture time alone', async () => {
  const { first, second } = await observePair(
    screen(field),
    screen(field, { timestamp: buildInput.timestamp + 1 }),
  )
  expect(second.capturedAt).not.toBe(first.capturedAt)
  expect(second.unchanged).toBe(true)
  expect(second.sameAs).toBe(first.id)
})

it('compares with the fresh observation a stale binding returned', async () => {
  const { adapter } = makeFakeAdapter({ observeResults: [screen(field), screen(button)] })
  const session = createCtrlSession(adapter)
  const first = await session.observe()
  const refusal = await session.dispatch({ type: 'click', ref: asRef('e9') } as Action, {
    decidedBy: 'caller',
    screen: first.state,
  })
  if (!('staleBinding' in refusal)) throw new Error('expected a stale binding')

  const latest = await session.observe()
  expect(refusal.staleBinding.observation.unchanged).toBe(false)
  expect(latest.unchanged).toBe(true)
  expect(latest.sameAs).toBe(refusal.staleBinding.observation.id)
})

it('compares with the latest after release and starts afresh after forgetting', async () => {
  const { adapter } = makeFakeAdapter({ observeResults: [screen(field), screen(button)] })
  const session = createCtrlSession(adapter)
  await session.observe()
  const kept = await session.observe()
  session.releaseObservations()

  const next = await session.observe()
  expect(next.unchanged).toBe(true)
  expect(next.sameAs).toBe(kept.id)

  session.forgetObservations()
  const fresh = await session.observe()
  expect(fresh.unchanged).toBe(false)
  expect('sameAs' in fresh).toBe(false)
})

it('compares two secret values by the mask the session retains', async () => {
  const { adapter } = makeFakeAdapter({
    observeResults: ['first sample', 'second sample'].map((value) => screen({ ...field, value })),
  })
  const session = createCtrlSession(adapter)
  const secretRedactor = new SecretRedactor(new SecretStore({ CODE: 'first sample' }), [
    ['CODE', 'second sample'],
  ])
  const first = await session.observe({ secretRedactor })
  const second = await session.observe({ secretRedactor })

  for (const observation of [first, second]) {
    expect(observation.state.elements[0].value).toBe('[secret:CODE]')
    expect(observation.state.tree).toContain('[secret:CODE]')
  }
  expect(second.unchanged).toBe(true)
  expect(second.sameAs).toBe(first.id)
})

it('compares text runs even when their owner prints the same combined text', async () => {
  const owner = { ...button, text: 'Save draft' }
  const { first, second } = await observePair(
    screen(owner, { textRuns: [{ text: 'Save draft', owner: 0, before: 1 }] }),
    screen(owner, {
      textRuns: [
        { text: 'Save', owner: 0, before: 1 },
        { text: 'draft', owner: 0, before: 1 },
      ],
    }),
  )
  expect(second.hash).toBe(first.hash)
  expect(second.state.tree).toBe(first.state.tree)
  expect(second.unchanged).toBe(false)
})
