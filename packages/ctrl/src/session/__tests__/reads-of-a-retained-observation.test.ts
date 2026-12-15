import { expect, it, vi } from 'vitest'
import { buildScreenState } from '../../screen-builder.js'
import { SecretRedactor, SecretStore } from '../../secrets.js'
import { createCtrlSession } from '../session.js'
import { makeFakeAdapter } from './fake-adapter.js'

function screen(name: string, timestamp: number) {
  return buildScreenState({
    platform: 'web',
    viewport: { width: 390, height: 100 },
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 320 },
    coordSpace: 'viewport',
    timestamp,
    nodes: [
      { role: 'textbox', name, value: 'sample' },
      { role: 'link', name: 'More', bounds: { x: 0, y: 130, width: 40, height: 20 } },
    ],
  }).state
}

const earlier = screen('Code', 100)
const later = screen('Message', 200)

it('reads a subtree from the requested observation even after a newer one arrives', async () => {
  const fake = makeFakeAdapter({ observeResults: [earlier, later] })
  const session = createCtrlSession(fake.adapter)
  const first = await session.observe()
  const last = await session.observe()
  const before = [...fake.calls]

  for (const observation of [first, last]) {
    const { id, capturedAt, state } = observation
    const identity = { id, capturedAt, latest: observation === last }
    const line = state.tree.split('\n')[1]
    const view = session.boundedTree({ observationId: id })
    if (view.kind !== 'tree') throw new Error(view.sentence)
    expect(view.tree.split('\n')[1]).toBe(line)
    expect(view.coverage.observation).toEqual(identity)
    const result = session.read({ observationId: id, ref: 'e1' })
    expect(result).toMatchObject({
      kind: 'read',
      of: 'subtree',
      lines: [line],
      coverage: { observation: identity },
    })
  }
  expect(fake.calls).toEqual(before)
})

it('keeps the mask in the view, saved frame and subtree without recapturing', async () => {
  const fake = makeFakeAdapter({ observeResults: [earlier], screenshot: async () => undefined })
  const session = createCtrlSession(fake.adapter)
  const secretRedactor = new SecretRedactor(new SecretStore({ CODE: 'sample' }))
  const observation = await session.observe({ secretRedactor })
  const observationId = observation.id
  const before = [...fake.calls]
  const save = vi.fn(() => ({ id: 'aria-state:order' }))
  const view = session.boundedTree({ observationId, save })
  if (view.kind !== 'tree') throw new Error(view.sentence)
  const masked = '- textbox "Code" [ref=e1] value: "[secret:CODE]"'
  const whole = observation.state.tree.split('\n')
  expect(whole[1]).toBe(masked)
  expect(view.tree.split('\n')[1]).toBe(masked)
  expect(save.mock.calls).toEqual([[{ tree: observation.state.tree }]])
  expect(session.read({ observationId, ref: 'e1' })).toMatchObject({
    kind: 'read',
    tree: masked,
    coverage: { loaded: 'not-reported' },
  })
  expect(session.read({ observationId, run: view.collapsed[0].handle })).toMatchObject({
    kind: 'read',
    of: 'run',
    tree: whole[2],
    coverage: { loaded: 'not-reported', notLoaded: [] },
  })
  expect(fake.calls).toEqual(before)
})

it('refuses released, forgotten and never-issued ids without reading a newer screen', async () => {
  const fake = makeFakeAdapter({ observeResults: [earlier, later] })
  const session = createCtrlSession(fake.adapter)
  const first = await session.observe()
  const last = await session.observe()
  const save = vi.fn()
  function refused(observationId: string) {
    const before = [...fake.calls]
    const expected = {
      kind: 'refused',
      reason: 'observation-not-retained',
      sentence:
        `Observation ${observationId} is not retained by this session: observe again and name ` +
        'the new one. Nothing was read.',
    }
    expect(session.boundedTree({ observationId, save })).toStrictEqual(expected)
    expect(session.read({ observationId, ref: 'e1' })).toStrictEqual(expected)
    expect(session.read({ observationId, run: 'r1-1' })).toStrictEqual(expected)
    expect(fake.calls).toEqual(before)
    expect(save).not.toHaveBeenCalled()
  }
  session.releaseObservations()
  refused(first.id)
  refused('unissued')
  session.forgetObservations()
  await session.observe()
  refused(last.id)
})

it('masks a caller-supplied id in both refusals', () => {
  const session = createCtrlSession(makeFakeAdapter().adapter)
  const secretRedactor = new SecretRedactor(new SecretStore({ CODE: 'sample' }))
  const request = { observationId: 'sample', secretRedactor }
  const expected = {
    kind: 'refused',
    reason: 'observation-not-retained',
    sentence:
      'Observation [secret:CODE] is not retained by this session: observe again and name ' +
      'the new one. Nothing was read.',
  }
  expect(session.boundedTree(request)).toStrictEqual(expected)
  expect(session.read({ ...request, ref: 'e1' })).toStrictEqual(expected)
})

it.each(['latest', 'older'])(
  'masks an unknown ref and an unknown run that one redactor declares, and withholds them once a second names the value differently (%s)',
  async (age) => {
    const fake = makeFakeAdapter({ observeResults: [earlier, later] })
    const session = createCtrlSession(fake.adapter)
    const secretRedactor = new SecretRedactor(new SecretStore({ CODE: 'sample' }))
    const { id } = await session.observe({ secretRedactor })
    if (age === 'older') {
      const other = new SecretRedactor(new SecretStore({ OTHER: 'sample' }))
      await session.observe({ secretRedactor: other })
    }
    const before = [...fake.calls]
    const refusals = [
      session.read({ observationId: id, ref: 'sample' }),
      session.read({ observationId: id, run: 'sample' }),
    ]
    const mask = age === 'older' ? '[withheld]' : '[secret:CODE]'
    expect(JSON.stringify(refusals).includes('sample')).toBe(false)
    expect(refusals).toStrictEqual([
      {
        kind: 'refused',
        reason: 'ref-not-found',
        sentence: `Ref ${mask} is not in observation ${id}. Nothing was read.`,
      },
      {
        kind: 'refused',
        reason: 'run-not-found',
        sentence: `Run ${mask} is not a run of observation ${id}. Nothing was read.`,
      },
    ])
    expect(fake.calls).toStrictEqual(before)
  },
)

it(
  'masks an unknown ref with a redactor only a request brings, on that read and on every read after it',
  async () => {
    const session = createCtrlSession(makeFakeAdapter({ observeResults: [earlier] }).adapter)
    const { id: observationId } = await session.observe()
    const secretRedactor = new SecretRedactor(new SecretStore({ CODE: 'sample' }))
    const request = { observationId, ref: 'sample' }

    expect(session.read(request)).toStrictEqual({
      kind: 'refused',
      reason: 'ref-not-found',
      sentence: `Ref ${request.ref} is not in observation ${observationId}. Nothing was read.`,
    })
    const masked = session.read({ ...request, secretRedactor })
    const next = session.read(request)
    expect(JSON.stringify([masked, next]).includes(request.ref)).toBe(false)
    expect(masked).toStrictEqual({
      kind: 'refused',
      reason: 'ref-not-found',
      sentence: `Ref [secret:CODE] is not in observation ${observationId}. Nothing was read.`,
    })
    expect(next).toStrictEqual(masked)
  },
)

function unknownId(mask: string) {
  return {
    kind: 'refused',
    reason: 'observation-not-retained',
    sentence:
      `Observation ${mask} is not retained by this session: observe again and name ` +
      'the new one. Nothing was read.',
  }
}

it(
  'masks an id the session does not hold with a redactor it was handed before it forgot its observations',
  async () => {
    const fake = makeFakeAdapter({ observeResults: [earlier, later] })
    const session = createCtrlSession(fake.adapter)
    const secretRedactor = new SecretRedactor(new SecretStore({ CODE: 'sample' }))
    await session.observe({ secretRedactor })
    await session.observe()
    session.forgetObservations()
    const before = [...fake.calls]
    const observationId = 'sample'
    const refusals = [
      session.boundedTree({ observationId }),
      session.read({ observationId, ref: 'e1' }),
      session.find({ observationId, text: 'Code' }),
      await session.screenshot({ observationId, target: 'viewport' }),
    ]
    const expected = unknownId('[secret:CODE]')
    for (const refusal of refusals) expect(refusal).toStrictEqual(expected)
    expect(JSON.stringify(refusals)).not.toContain('sample')
    expect(fake.calls).toStrictEqual(before)
  },
)

it(
  'masks an unknown id with a redactor a dispatch handed, and withholds it once a ref miss hands a second name for the value',
  async () => {
    const session = createCtrlSession(makeFakeAdapter({ observeResults: [earlier] }).adapter)
    const click = { type: 'click', ref: earlier.elements[1].ref! } as const
    const observationId = 'sample'
    const dispatch = new SecretRedactor(new SecretStore({ ACTION: observationId }))
    const miss = new SecretRedactor(new SecretStore({ MISS: observationId }))

    await session.dispatch(click, { decidedBy: 'caller', secretRedactor: dispatch })
    const afterDispatch = session.boundedTree({ observationId })
    await session.reportRefMiss(
      click,
      { error: 'Unknown ref' },
      { decidedBy: 'caller', secretRedactor: miss },
    )
    const afterMiss = session.boundedTree({ observationId })
    const own = session.boundedTree({ observationId, secretRedactor: dispatch })

    expect(JSON.stringify([afterDispatch, afterMiss, own]).includes(observationId)).toBe(false)
    expect(afterDispatch).toStrictEqual(unknownId('[secret:ACTION]'))
    expect(afterMiss).toStrictEqual(unknownId('[withheld]'))
    expect(own).toStrictEqual(afterMiss)
  },
)

it('finds in the named observation and reports whether a newer one exists', async () => {
  const fake = makeFakeAdapter({
    observeResults: [earlier, later],
    screenshot: async () => undefined,
  })
  const session = createCtrlSession(fake.adapter)
  const first = await session.observe()
  const last = await session.observe()
  const before = [...fake.calls]

  const query = { observationId: first.id, name: 'Code' }
  expect(session.find(query)).toMatchObject({
    kind: 'found',
    matches: [{ line: earlier.tree.split('\n')[1] }],
    coverage: { observation: { id: first.id, capturedAt: 100, latest: false } },
    report: [
      'find "Code"',
      'found 1',
      `answered from observation ${first.id}, which is not the latest`,
      'loaded: not reported, searched the hierarchy the driver returned',
    ],
  })
  expect(session.find({ ...query, observationId: last.id })).toMatchObject({
    kind: 'not-found',
    coverage: { observation: { id: last.id, capturedAt: 200, latest: true } },
  })
  session.releaseObservations()
  expect(session.find(query)).toStrictEqual({
    kind: 'refused',
    reason: 'observation-not-retained',
    sentence:
      `Observation ${first.id} is not retained by this session: observe again and name the new ` +
      'one. Nothing was read.',
  })
  expect(fake.calls).toEqual(before)
})

it('cannot say absent, on a hit, a miss or a read, inside a frame whose read failed', async () => {
  const fake = makeFakeAdapter({ observeResults: [earlier] })
  fake.adapter.fullTreeOf = () => [
    {
      role: 'iframe',
      name: 'Billing',
      frameKey: 'billing',
      children: [{ role: 'textbox', name: 'Code', elementIndex: 0 }],
    },
    { role: 'link', name: 'More', elementIndex: 1, read: {} },
  ]
  fake.adapter.observationFactsOf = () => ({
    reader: 'aria-snapshot',
    frames: [{ key: '', read: 'read' }, { key: 'billing', read: 'failed' }],
  })
  const session = createCtrlSession(fake.adapter)
  const { id: observationId, state } = await session.observe()
  const before = [...fake.calls]
  const within = { index: 0 }
  const miss = session.find({ observationId, within, text: 'More' })
  const hit = session.find({ observationId, within, text: 'Code' })
  const read = session.read({ observationId, ref: state.elements[0].ref })

  const coverage = {
    loaded: 'partly-loaded',
    notLoaded: [
      { kind: 'frame-not-read', why: 'failed', at: { role: 'iframe', name: 'Billing' } },
    ],
  }
  expect(miss).toMatchObject({ kind: 'not-found', absent: false, coverage })
  expect(hit).toMatchObject({ kind: 'found', coverage })
  expect(read).toMatchObject({ kind: 'read', coverage })
  expect(fake.calls).toStrictEqual(before)
})

it('searches a run left out of a bounded view without capturing it again', async () => {
  const fake = makeFakeAdapter({ observeResults: [earlier] })
  const session = createCtrlSession(fake.adapter)
  const { id: observationId } = await session.observe()
  const view = session.boundedTree({ observationId, cap: 1 })
  if (view.kind !== 'tree') throw new Error(view.sentence)
  expect(view.tree).not.toContain('More')
  const before = [...fake.calls]
  expect(session.find({ observationId, text: 'More' })).toMatchObject({
    kind: 'found',
    matches: [{ line: earlier.tree.split('\n')[2], inViewport: false }],
    coverage: { notSearched: [], notLoaded: [] },
  })
  expect(fake.calls).toEqual(before)
})

it('matches the mask and protects the query in an earlier report', async () => {
  const fake = makeFakeAdapter({ observeResults: [earlier, later] })
  const session = createCtrlSession(fake.adapter)
  const secretRedactor = new SecretRedactor(new SecretStore({ CODE: 'sample' }))
  const { id: observationId } = await session.observe({ secretRedactor })
  await session.observe()
  const before = [...fake.calls]
  const plain = session.find({ observationId, text: 'sample' })
  expect(plain).toMatchObject({ kind: 'not-found' })
  expect(JSON.stringify(plain)).not.toContain('sample')
  expect(session.find({ observationId, text: '[secret:CODE]' })).toMatchObject({
    kind: 'found',
    matches: [
      { line: '- textbox "Code" [ref=e1] value: "[secret:CODE]"', ref: 'e1', matchedIn: 'value' },
    ],
  })
  expect(session.find({ observationId: 'sample', text: 'Code', secretRedactor })).toStrictEqual({
    kind: 'refused',
    reason: 'observation-not-retained',
    sentence:
      'Observation [secret:CODE] is not retained by this session: observe again and name ' +
      'the new one. Nothing was read.',
  })
  expect(fake.calls).toEqual(before)
})
