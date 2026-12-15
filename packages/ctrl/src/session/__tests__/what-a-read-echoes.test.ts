import { expect, it } from 'vitest'
import { buildScreenState } from '../../screen-builder.js'
import { SecretRedactor, SecretStore, type SecretRedactorPort } from '../../secrets.js'
import { createCtrlSession, type CtrlSession } from '../session.js'
import { makeFakeAdapter } from './fake-adapter.js'

const { state } = buildScreenState({
  platform: 'web',
  nodes: [{ role: 'button', name: 'Continue' }],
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
      expect(reply.kind === 'refused' && reply.reason === 'observation-not-retained', name).toBe(true)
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

it('masks a value a redactor declared before its observation was released or forgotten', async () => {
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
})
