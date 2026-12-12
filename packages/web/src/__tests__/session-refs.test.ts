import { describe, expect, it } from 'vitest'
import type { Page } from 'playwright-core'
import { buildScreenState, type InterimNode } from '@vostride/agent-qa-ctrl'
import { createSessionRefs, type SessionRefs } from '../session-refs.js'

// The module keys on a page by identity only, so any object stands for one.
function fakePage(): Page {
  return {} as unknown as Page
}

const MAIN = new Map([['', 100]])

const ROW_NODES: InterimNode[] = [
  { role: 'row', name: 'Alice' },
  { role: 'button', name: 'Pay', parentIndex: 0, bounds: { x: 10, y: 20, width: 30, height: 40 } },
]

// Issues the nodes' refs and remembers their entries, as the adapter's observe does: `nodes` is
// the reading made without the page's facts, and `shownNodes`, when given, the one the state shows.
function observe(
  refs: SessionRefs,
  page: Page,
  nativeRefs: readonly (string | undefined)[],
  options: {
    frameKeys?: readonly string[]
    generations?: ReadonlyMap<string, number>
    nodes?: InterimNode[]
    shownNodes?: InterimNode[]
  } = {},
) {
  const nodes = options.nodes ?? nativeRefs.map(() => ({ role: 'button', name: 'Go' }))
  const issued = refs.issue({
    page,
    nativeRefs,
    frameKeys: options.frameKeys ?? nativeRefs.map(() => ''),
    generations: options.generations ?? MAIN,
  })
  const build = (from: InterimNode[], withRefs: boolean) => buildScreenState({
    platform: 'web',
    nodes: from,
    ...(withRefs ? { refs: issued } : {}),
    viewport: { width: 800, height: 600 },
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 800, contentHeight: 600 },
    coordSpace: 'viewport',
    timestamp: 0,
  }).state.elements
  refs.remember(nodes, build(nodes, false), build(options.shownNodes ?? nodes, true))
  return issued
}

describe('the session refs: a ref for a page, an attempt, a frame, a generation and a native ref', () => {
  it('gives the same ref on every observation for the same page, attempt, frame, generation and native ref', () => {
    const refs = createSessionRefs()
    const page = fakePage()
    const first = observe(refs, page, ['e1', 'e2'])
    const second = observe(refs, page, ['e2', 'e1'])
    expect(second).toEqual([first[1], first[0]])
  })

  it('gives a new ref to the same native ref in another generation of the same frame', () => {
    const refs = createSessionRefs()
    const page = fakePage()
    const [first] = observe(refs, page, ['e1'], { generations: new Map([['', 100]]) })
    const [second] = observe(refs, page, ['e1'], { generations: new Map([['', 200]]) })
    expect(second).not.toBe(first)
  })

  it('gives a new ref to the same native ref in another frame, on another page and in another attempt', () => {
    const refs = createSessionRefs()
    const page = fakePage()
    const generations = new Map([['', 100], ['f1', 100]])
    const [main, inFrame] = observe(refs, page, ['e1', 'e1'], { frameKeys: ['', 'f1'], generations })
    const [onOtherPage] = observe(refs, fakePage(), ['e1'])
    refs.retire()
    const [inNextAttempt] = observe(refs, page, ['e1'])
    expect(new Set([main, inFrame, onOtherPage, inNextAttempt]).size).toBe(4)
  })

  it('gives the nodes of a frame with no generation in the observation refs the next observation does not repeat', () => {
    const refs = createSessionRefs()
    const page = fakePage()
    const first = observe(refs, page, ['e1', 'e2'], { generations: new Map() })
    const second = observe(refs, page, ['e1', 'e2'], { generations: new Map() })
    expect(second.filter((ref) => first.includes(ref))).toEqual([])
  })

  it('gives the nodes of a frame whose key is local to its snapshot refs the next observation does not repeat', () => {
    const refs = createSessionRefs()
    const page = fakePage()
    const options = { frameKeys: ['', '~0.1'], generations: new Map([['', 100], ['~0.1', 300]]) }
    const first = observe(refs, page, ['e1', 'e1'], options)
    const second = observe(refs, page, ['e1', 'e1'], options)
    expect(second[0]).toBe(first[0])
    expect(second[1]).not.toBe(first[1])
  })

  it('remembers a frame key local to its snapshot with the observation that issued it, and a later observation of the page becomes its latest', () => {
    const refs = createSessionRefs()
    const page = fakePage()
    const options = { frameKeys: ['~0.1'], generations: new Map([['', 100], ['~0.1', 300]]) }
    const [ref] = observe(refs, page, ['e1'], options)
    const issuedIn = refs.latestObservationOf(page)
    expect(refs.entryOf(ref!)).toMatchObject({ frame: '~0.1', generation: 300, observation: issuedIn })

    observe(refs, page, ['e1'], options)

    expect(refs.entryOf(ref!)?.observation).toBe(issuedIn)
    expect(refs.latestObservationOf(page)).toBeGreaterThan(issuedIn!)
  })

  it('gives a node with no native ref no ref', () => {
    const refs = createSessionRefs()
    const issued = observe(refs, fakePage(), ['e1', undefined, 'e3'])
    expect(issued[1]).toBeUndefined()
    expect(issued.filter((ref) => ref !== undefined)).toHaveLength(2)
  })

  it('gives a node with no frame key no ref and no entry, and the next new node takes the number after the last one issued', () => {
    const refs = createSessionRefs()
    const page = fakePage()
    const [first, keyless] = observe(refs, page, ['e1', 'e2'], { frameKeys: [''] })
    expect(keyless).toBeUndefined()

    const [, next] = observe(refs, page, ['e1', 'e3'])

    expect(next).toBe(`e${Number(first!.slice(1)) + 1}`)
    expect(refs.entryOf(next!)).toMatchObject({ frame: '', nativeRef: 'e3' })
  })

  it('remembers for an issued ref its page, attempt, frame, generation, observation, native ref, role, name, row and shown row', () => {
    const refs = createSessionRefs()
    const page = fakePage()
    refs.retire()
    const [, pay] = observe(refs, page, ['e1', 'e2'], { nodes: ROW_NODES })
    expect(refs.entryOf(pay!)).toEqual({
      page: refs.pageNumberOf(page),
      attempt: 1,
      frame: '',
      generation: 100,
      observation: refs.latestObservationOf(page),
      nativeRef: 'e2',
      role: 'button',
      name: 'Pay',
      rowText: 'Alice Pay',
      shownRowText: 'Alice Pay',
    })
  })

  it('keeps the name and the row of the reading made without the page facts, and the row the state shows', () => {
    const refs = createSessionRefs()
    const page = fakePage()
    const compared: InterimNode[] = [
      { role: 'row', name: 'Alice' },
      { role: 'cell', name: 'made-up-row-value', parentIndex: 0 },
      { role: 'button', name: 'Pay', parentIndex: 0 },
    ]
    const shown: InterimNode[] = [
      { role: 'row', name: 'Alice' },
      { role: 'cell', name: '', parentIndex: 0 },
      { role: 'button', name: 'Pay', parentIndex: 0 },
    ]
    const [, cell, pay] = observe(refs, page, ['e1', 'e2', 'e3'], {
      nodes: compared,
      shownNodes: shown,
    })
    expect(refs.entryOf(cell!)).toMatchObject({ name: 'made-up-row-value' })
    expect(refs.entryOf(pay!)).toMatchObject({
      name: 'Pay',
      rowText: 'Alice made-up-row-value Pay',
      shownRowText: 'Alice Pay',
    })
  })

  it('keeps neither a row nor a shown row for an element with no row', () => {
    const refs = createSessionRefs()
    const [go] = observe(refs, fakePage(), ['e1'])
    const entry = refs.entryOf(go!)
    expect(entry).toMatchObject({ role: 'button', name: 'Go' })
    expect(entry).not.toHaveProperty('rowText')
    expect(entry).not.toHaveProperty('shownRowText')
  })

  it('stores no generation in the entry of a frame the observation could not confirm', () => {
    const refs = createSessionRefs()
    const [ref] = observe(refs, fakePage(), ['e1'], { generations: new Map() })
    expect(refs.entryOf(ref!)).not.toHaveProperty('generation')
  })

  it('refreshes an entry from a later observation that lists its element, and keeps it readable when none does', () => {
    const refs = createSessionRefs()
    const page = fakePage()
    const [ref] = observe(refs, page, ['e1'], { nodes: [{ role: 'button', name: 'Save' }] })
    const firstSerial = refs.latestObservationOf(page)
    observe(refs, page, ['e1'], { nodes: [{ role: 'button', name: 'Save' }] })
    const secondSerial = refs.latestObservationOf(page)
    expect(secondSerial).toBeGreaterThan(firstSerial!)
    expect(refs.entryOf(ref!)?.observation).toBe(secondSerial)

    observe(refs, page, ['e7'])
    expect(refs.latestObservationOf(page)).toBeGreaterThan(secondSerial!)
    expect(refs.entryOf(ref!)).toMatchObject({ observation: secondSerial, name: 'Save' })
  })

  it('has no entry for a ref the session never issued', () => {
    const refs = createSessionRefs()
    observe(refs, fakePage(), ['e1'])
    expect(refs.entryOf('e99')).toBeUndefined()
    expect(refs.latestObservationOf(fakePage())).toBeUndefined()
  })

  it('goes on counting after retire, and every earlier entry keeps the attempt it was issued in', () => {
    const refs = createSessionRefs()
    const page = fakePage()
    const [before] = observe(refs, page, ['e1'])
    expect(refs.attempt).toBe(0)
    refs.retire()
    expect(refs.attempt).toBe(1)
    const [after] = observe(refs, page, ['e1'])
    expect(Number(after!.slice(1))).toBe(Number(before!.slice(1)) + 1)
    expect(refs.entryOf(before!)?.attempt).toBe(0)
    expect(refs.entryOf(after!)?.attempt).toBe(1)
  })
})
