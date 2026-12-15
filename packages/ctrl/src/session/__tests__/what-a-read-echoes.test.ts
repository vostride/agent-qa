import { expect, it } from 'vitest'
import { buildScreenState } from '../../screen-builder.js'
import { SecretRedactor, SecretStore, type SecretRedactorPort } from '../../secrets.js'
import { createCtrlSession, type CtrlSession } from '../session.js'
import { makeFakeAdapter } from './fake-adapter.js'

const { state } = buildScreenState({
  platform: 'web',
  nodes: [
    { role: 'button', name: 'Continue', bounds: { x: 10, y: 10, width: 80, height: 32 } },
  ],
  viewport: { width: 390, height: 100 },
  scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 100 },
  coordSpace: 'viewport',
  timestamp: 1,
})

function setup() {
  const fake = makeFakeAdapter({ observeResults: [state], captureShot: async () => undefined })
  return { session: createCtrlSession(fake.adapter), calls: fake.calls }
}

const first = 'first-declaration'
const second = 'second-declaration'
const a = new SecretRedactor(new SecretStore({ A: first }))
const b = new SecretRedactor(new SecretStore({ B: second }))
const c = new SecretRedactor(new SecretStore({ C: 'third-declaration' }))

async function checkEchoes(
  session: CtrlSession,
  observationId: string | undefined,
  value: string,
  expected: string,
  secretRedactor?: SecretRedactorPort,
) {
  const request = { observationId: observationId ?? value, secretRedactor }
  const replies = observationId === undefined
    ? {
        boundedTree: session.boundedTree(request),
        read: session.read({ ...request, ref: 'missing' }),
        find: session.find({ ...request, text: 'missing' }),
        screenshot: await session.screenshot({ ...request, target: 'viewport' }),
      }
    : {
        'read ref': session.read({ ...request, ref: value }),
        'read run': session.read({ ...request, run: value }),
        'find text': session.find({ ...request, text: value }),
        'find role': session.find({ ...request, role: value }),
        'find name': session.find({ ...request, name: value }),
        'screenshot ref': await session.screenshot({ ...request, target: { ref: value } }),
      }
  for (const [name, reply] of Object.entries(replies)) {
    if (observationId === undefined) {
      const refused = reply.kind === 'refused' && reply.reason === 'observation-not-retained'
      expect(refused, name).toBe(true)
    }
    const line = reply.kind === 'refused' ? reply.sentence : 'report' in reply && reply.report[0]
    const plain = JSON.stringify(reply).includes(value)
    expect.soft(plain, `${name} plain echo`).toBe(value === expected)
    expect.soft(line && line.includes(expected), `${name} expected echo`).toBe(true)
  }
}

it.each(['latest', 'older'])(
  'masks a value only the request declares in every echo of a retained read (%s)',
  async (age) => {
    const { session, calls } = setup()
    const { id } = await session.observe({ secretRedactor: a })
    if (age === 'older') await session.observe()
    const before = [...calls]
    await checkEchoes(session, id, second, '[secret:B]', b)
    await checkEchoes(session, id, first, '[secret:A]', b)
    expect(calls).toStrictEqual(before)
  },
)

it('masks an id an earlier redactor declares when the request brings another', async () => {
  const { session, calls } = setup()
  await session.observe({ secretRedactor: a })
  session.forgetObservations()
  const before = [...calls]
  await checkEchoes(session, undefined, first, '[secret:A]', b)
  await checkEchoes(session, undefined, second, '[secret:B]', b)
  expect(calls).toStrictEqual(before)
})

it(
  'masks a value a redactor declared before its observation was released or forgotten',
  async () => {
    const { session, calls } = setup()
    await session.observe({ secretRedactor: a })
    const { id } = await session.observe({ secretRedactor: b })
    session.releaseObservations()
    const before = [...calls]
    const ref = session.read({ observationId: id, ref: first })
    const released = session.boundedTree({ observationId: first })
    session.forgetObservations()
    const forgotten = session.boundedTree({ observationId: first })
    const own = session.boundedTree({ observationId: first, secretRedactor: c })
    for (const [name, reply] of Object.entries({ ref, released, forgotten, own })) {
      expect.soft(JSON.stringify(reply).includes(first), `${name} plain echo`).toBe(false)
      expect.soft(reply.kind === 'refused' && reply.sentence.includes('[secret:A]'), name).toBe(true)
    }
    expect(calls).toStrictEqual(before)
  },
)

it.each(['request', 'another observation', 'dispatch', 'reported ref miss'])(
  'returns no declared value in plain text, whichever redactor the session holds declares it (%s)',
  async (source) => {
    const { session, calls } = setup()
    const requestOnly = source === 'request'
    const older = await session.observe({ secretRedactor: requestOnly ? undefined : a })
    const click = { type: 'click', ref: older.state.elements[0].ref! } as const
    const context = { decidedBy: 'caller', secretRedactor: b } as const
    if (source === 'another observation') await session.observe({ secretRedactor: b })
    if (source === 'dispatch') {
      const before = [...calls]
      await session.dispatch(click, context)
      expect(calls).toStrictEqual([...before, 'execute'])
    }
    if (source === 'reported ref miss') {
      const miss = session.reportRefMiss(click, { error: 'Unknown ref' }, context)
      const before = [...calls]
      const pending = session.read({ observationId: older.id, ref: second })
      expect(calls).toStrictEqual(before)
      await miss
      expect(JSON.stringify(pending).includes(second)).toBe(false)
      expect(pending.kind === 'refused' && pending.sentence.includes('[secret:B]')).toBe(true)
    }
    const latest = await session.observe({ secretRedactor: requestOnly ? undefined : c })
    const before = [...calls]
    for (const id of [older.id, latest.id, undefined]) {
      await checkEchoes(session, id, second, '[secret:B]', requestOnly ? b : a)
    }
    expect(calls).toStrictEqual(before)
  },
)

it.each(['release', 'forget', 'boundedTree', 'read', 'find', 'screenshot'])(
  'keeps masking with every redactor it was handed, after a release, a forget and a read that brought one (%s)',
  async (source) => {
    const { session, calls } = setup()
    if (source === 'release' || source === 'forget') {
      await session.observe({ secretRedactor: a })
      await session.observe({ secretRedactor: b })
      if (source === 'release') session.releaseObservations()
      else session.forgetObservations()
      const latest = await session.observe({ secretRedactor: b })
      const before = [...calls]
      for (const redactor of [undefined, c]) {
        await checkEchoes(session, latest.id, first, '[secret:A]', redactor)
        await checkEchoes(session, undefined, first, '[secret:A]', redactor)
      }
      expect(calls).toStrictEqual(before)
      return
    }

    const older = await session.observe()
    const latest = await session.observe()
    const before = [...calls]
    const request = { observationId: older.id, secretRedactor: a }
    if (source === 'boundedTree') session.boundedTree(request)
    if (source === 'read') session.read({ ...request, ref: 'missing' })
    if (source === 'find') session.find({ ...request, text: 'missing' })
    if (source === 'screenshot') await session.screenshot({ ...request, target: { ref: 'missing' } })
    for (const id of [latest.id, older.id, undefined]) {
      await checkEchoes(session, id, first, '[secret:A]')
    }
    expect(calls).toStrictEqual(before)
  },
)

it.each(['another name', 'part of the value'])(
  'withholds an echo that two redactors mask differently (%s)',
  async (conflict) => {
    const { session, calls } = setup()
    const other = conflict === 'another name' ? first : first.slice(0, 5)
    const secretRedactor = new SecretRedactor(new SecretStore({ OTHER: other }))
    const older = await session.observe({ secretRedactor })
    const latest = await session.observe({ secretRedactor: a })
    const before = [...calls]
    const reply = session.read({ observationId: latest.id, ref: first })
    const sentence = `Ref [withheld] is not in observation ${latest.id}. Nothing was read.`
    expect(reply.kind === 'refused' && reply.sentence === sentence).toBe(true)
    for (const id of [latest.id, older.id, undefined]) {
      await checkEchoes(session, id, first, '[withheld]')
    }
    expect(calls).toStrictEqual(before)
  },
)

it('echoes what was sent when no redactor is in play', async () => {
  const { session, calls } = setup()
  const older = await session.observe()
  const latest = await session.observe()
  const before = [...calls]
  const words = 'ordinary-input'
  for (const id of [latest.id, older.id, undefined]) {
    await checkEchoes(session, id, words, words)
  }
  expect(calls).toStrictEqual(before)
})

it('searches with the words as sent while the report masks them', async () => {
  const { session, calls } = setup()
  const { id, state } = await session.observe({ secretRedactor: a })
  const before = [...calls]
  const text = state.elements[0].name
  const secretRedactor = new SecretRedactor(new SecretStore({ QUERY: text }))
  const result = session.find({ observationId: id, text, match: 'exact', secretRedactor })
  if (result.kind !== 'found') throw new Error('Expected the named button')
  expect(result.matches.map((match) => match.ref)).toEqual([state.elements[0].ref])
  expect(result.report[0] === 'find text "[secret:QUERY]"').toBe(true)
  expect(calls).toStrictEqual(before)
})

it('names nothing of a scope that is not found', async () => {
  const { session, calls } = setup()
  const { id } = await session.observe({ secretRedactor: a })
  const before = [...calls]
  const result = session.find({
    observationId: id,
    text: 'missing',
    within: { ref: second },
    secretRedactor: b,
  })
  expect(JSON.stringify(result).includes(second)).toBe(false)
  expect(result.kind === 'refused' && result.reason === 'scope-not-found').toBe(true)
  const sentence = `The scope names no element of observation ${id}. Nothing was searched.`
  expect(result.kind === 'refused' && result.sentence === sentence).toBe(true)
  expect(calls).toStrictEqual(before)
})
