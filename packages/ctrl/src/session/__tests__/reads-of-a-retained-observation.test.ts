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
