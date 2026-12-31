import { once } from 'node:events'
import { expect, test } from 'vitest'
import { bindings, Recording, type Step } from '@vostride/protocol/cases'
import { Reading, Trace } from '@vostride/protocol/facts'
import { followUps } from './follow-ups.ts'

type Options = Parameters<typeof followUps>[0]
type Look = Parameters<Options['play']>[0]

const editor = { as: 'Cal', tab: 'morning' }
const open = { ...editor, do: 'open', path: '/schedule' } satisfies Step
const send = {
  ...editor, do: 'click', role: 'button', name: 'Save', in: { heading: 'Shifts', record: 'Studio' }, dialog: 'accept',
} satisfies Step
const host = { id: 'saved', reading: 'host', equals: 'Lin' }
const schedule = Recording.parse({
  version: 1, expectation: 'shift', ifBroken: 'A change to the host is lost',
  people: { Cal: { javaScript: false } },
  steps: [
    open,
    { as: 'Rae', do: 'request', method: 'PATCH', path: '/shifts/1', body: { host: 'Lin' } },
    { ...editor, do: 'type', role: 'textbox', name: 'Room', text: 'Hall' },
    { ...send, deciding: true, result: 'sent' },
    { as: 'Rae', do: 'request', method: 'GET', path: '/shifts/1', result: 'stored' },
  ],
  readings: { host: { as: 'Rae', result: 'stored', field: 'body', pointer: '/host' } },
  checks: [host],
  control: { number: 4, step: { ...editor, do: 'press', key: 'Enter' } },
})
const refused = { path: '/schedule', button: 'Save', outcome: 'refused' } as const
const accepted = { ...refused, outcome: 'accepted' } as const

function replay(recording: Recording): Trace {
  return {
    id: 'original', purpose: 'first', build: 'after', expectation: recording.expectation,
    steps: recording.steps.map((_, i) => ({ number: i + 1, result: { outcome: 'done' } })),
    readings: ['original-reading'],
  }
}

function held() {
  const trace = replay(schedule)
  trace.steps[3]!.result = { outcome: 'done', form: refused, after: { path: '/conflict' } }
  return {
    recording: schedule, trace, tried: new Set<string>(), signal: new AbortController().signal,
    compare(check, reading) {
      if (reading.state !== 'read' || !('equals' in check)) return 'unknown'
      return reading.value === JSON.stringify(check.equals) ? 'pass' : 'fail'
    },
  } satisfies Omit<Options, 'play'>
}

function observed({ recording, build, purpose }: Look, id: string, value = 'Lin') {
  const { expectation, steps, checks } = recording
  const readings = checks.map(check => Reading.parse({
    id: id + '-' + check.id, attempt: { id, purpose }, build, expectation, check: check.id,
    person: recording.readings[check.reading]!.as, place: '/shifts/1', record: 'Studio', field: [check.reading],
    kept: ['result.json'], state: 'read', value: JSON.stringify(value),
  }))
  const trace = Trace.parse({
    id, build, purpose, expectation, readings: readings.map(r => r.id),
    steps: steps.map((step, i) => {
      const made = step.do === 'click' && step.makes ? { [step.makes.name]: id } : undefined
      return { number: i + 1, step, result: { outcome: 'done', made } }
    }),
  })
  return { trace, readings }
}

test('after a refusal three fresh visits start together and only Back exposes the lost host', async () => {
  const options = held()
  const calls: Look[] = []
  const ready = Promise.withResolvers<void>()
  const pending = followUps({
    ...options,
    async play(look) {
      const id = 'try' + calls.push(look)
      await ready.promise
      const back = look.recording.steps[4]?.do === 'back'
      return observed(look, id, back ? 'Cal' : 'Lin')
    },
  })
  expect(calls).toHaveLength(3)
  ready.resolve()
  const back: Step[] = [{ ...editor, do: 'back' }, send]
  const extras: Step[][] = [back, [{ ...editor, do: 'reload' }], [send]]
  const { control, ...original } = schedule
  for (const [i, look] of calls.entries()) {
    expect(look).toMatchObject({ build: 'after', purpose: 'look' })
    expect(look.signal).toBe(options.signal)
    expect(Recording.parse(look.recording)).toEqual({
      ...original, steps: original.steps.toSpliced(4, 0, ...extras[i]!),
    })
  }
  expect(await pending).toEqual([{
    afterStep: 4, added: back, check: host, reading: observed(calls[0]!, 'try1', 'Cal').readings[0],
  }])
  expect(schedule.control).toEqual(control)
  expect(schedule.steps).toHaveLength(5)
  expect(await followUps({ ...held(), play: async look => observed(look, crypto.randomUUID()) })).toEqual([])
})

test('a second deliberate creation is a lead and keeps the original receipt and named result', async () => {
  const order = { as: 'Eli', do: 'click', role: 'button', name: 'Order {item.name}' } satisfies Step
  const recording = Recording.parse({
    version: 1, expectation: 'order', ifBroken: 'More than one copy arrives', data: 'empty',
    values: { item: { startData: 'Map' } },
    steps: [
      { as: 'Eli', do: 'open', path: '/shop/{item}' },
      { ...order, result: 'placed', deciding: true, makes: { name: 'receipt', key: 'Number', where: {} } },
      { as: 'Eli', do: 'wait', row: '{receipt}', column: 'State', is: 'Paid' },
    ],
    readings: { total: { as: 'Eli', term: 'Copies' }, notice: { as: 'Eli', role: 'status' } },
    readAfter: { notice: 2, total: 3 },
    checks: [{ id: 'one', reading: 'total', equals: '1' }, { id: 'sent', reading: 'notice', equals: '1' }],
  })
  const trace = replay(recording)
  const form = { path: '/shop/40', button: 'Order Map', outcome: 'accepted' as const }
  trace.steps[1]!.result = { outcome: 'done', form, made: { receipt: 'old' } }
  let attempts = 0
  const leads = await followUps({
    ...held(), recording, trace,
    async play(look) {
      const id = 'order' + ++attempts
      const variant = Recording.parse(look.recording)
      const params = bindings(variant, { Map: '40' })
      const steps = variant.steps.map(step => {
        const action = params.step(step)
        if (action.do === 'click' && action.makes) params.record(action, { outcome: 'done', made: { receipt: id } })
        return action
      })
      expect(steps.at(-1)).toMatchObject({ do: 'wait', row: id })
      expect(variant.readAfter?.total).toBe(steps.length)
      expect(variant.readAfter?.notice).toBe(steps.length - 1)
      const twice = steps[2]?.do === 'click'
      if (twice) expect(steps[2]).toEqual({ ...order, name: 'Order Map' })
      return observed(look, id, twice ? '2' : '1')
    },
  })
  expect(attempts).toBe(3)
  expect(leads.map(lead => lead.check.reading)).toEqual(['total', 'notice'])
  expect(leads[0]).toMatchObject({
    afterStep: 2, added: [order], check: recording.checks[0],
    reading: { id: 'order3-one', value: '"2"', attempt: { id: 'order3', purpose: 'look' } },
  })
  expect(leads[0]).not.toHaveProperty('answer')
})

test('one run tries each source page, button and outcome once across concurrent cases', async () => {
  const enter = { ...editor, do: 'press', key: 'Enter', result: 'sent', dialog: 'accept' } satisfies Step
  const other = { ...send, name: 'Send' }
  const recording = Recording.parse({
    ...schedule, control: undefined,
    steps: [open, send, send, enter, other, { ...open, path: '/week' }, send, schedule.steps.at(-1)],
  })
  const trace = replay(recording)
  trace.steps[1]!.result = { outcome: 'done', form: refused, after: { path: '/conflict' } }
  trace.steps[2]!.result = { outcome: 'done', form: refused, after: { path: '/another-conflict' } }
  trace.steps[3]!.result = { outcome: 'done', form: accepted }
  trace.steps[4]!.result = { outcome: 'done', form: { ...accepted, button: 'Send' } }
  trace.steps[6]!.result = { outcome: 'done', form: { ...accepted, path: '/week' } }
  const played: Step[][] = []
  const options = {
    ...held(), recording, trace,
    async play(look: Look) {
      const id = 'visit' + played.push(Recording.parse(look.recording).steps)
      return observed(look, id, 'Kit')
    },
  }
  const [leads, sameRun] = await Promise.all([followUps(options), followUps({ ...options, trace: { ...trace, id: 'another' } })])
  expect(sameRun).toEqual([])
  expect(leads.map(l => l.afterStep)).toEqual([2, 2, 2, 4, 4, 4, 5, 5, 5, 7, 7, 7])
  const submit = { ...editor, do: 'click', role: 'button', name: 'Save', dialog: 'accept' } satisfies Step
  expect(played[3]).toEqual(recording.steps.toSpliced(4, 0, { ...editor, do: 'back' }, submit))
  expect(played[5]).toEqual(recording.steps.toSpliced(4, 0, submit))
  expect(played).toHaveLength(12)
  await followUps({ ...options, tried: new Set() })
  expect(played).toHaveLength(24)
})

test('after Enter, a name read from the page is never expanded a second time', async () => {
  const recording = Recording.parse({
    ...schedule, control: undefined, values: { room: { startData: 'Studio' } },
    steps: [open, { ...editor, do: 'press', key: 'Enter' }, schedule.steps.at(-1)],
  })
  for (const button of ['Save {room}', 'Save {guest.name}', '{button.literal} {room}']) {
    const trace = replay(recording)
    trace.steps[1]!.result = { outcome: 'done', form: { ...refused, button } }
    const clicked: string[] = []
    await followUps({
      ...held(), recording, trace,
      async play(look) {
        const variant = Recording.parse(look.recording)
        const params = bindings(variant, { Studio: '17' })
        for (const step of variant.steps) {
          const action = params.step(step)
          if (action.do === 'click') clicked.push(action.name)
        }
        return observed(look, crypto.randomUUID())
      },
    })
    expect(clicked).toEqual([button, button])
  }
})

test('only completed submissions in a held candidate can trigger follow-ups', async () => {
  const options = held()
  const seen = options.trace
  const noForm = replay(schedule)
  noForm.steps[3]!.result = { outcome: 'done', loaded: true, status: 409 }
  const uncertain = structuredClone(seen)
  uncertain.steps[4]!.result = { outcome: 'unknown', because: 'No response' }
  const missing = structuredClone(seen)
  missing.steps[3]!.result = { outcome: 'not sent', because: 'Covered' }
  const skip: Trace[] = [
    noForm, uncertain, missing, { ...seen, steps: seen.steps.slice(0, 4) }, { ...seen, eligible: false },
    { ...seen, purpose: 'before', build: 'before' }, { ...seen, purpose: 'control', control: 'with another step' },
    { ...seen, purpose: 'look' }, { ...seen, expectation: 'somewhere-else' },
  ]
  for (const trace of skip) {
    expect(await followUps({ ...options, trace, async play() { throw new Error('Unexpected visit') } })).toEqual([])
  }
  expect(options.tried.size).toBe(0)
})

test('a lead requires a completed visit and a failed comparison against its own reading', async () => {
  const options = held()
  const recording = Recording.parse({
    ...schedule, checks: [host, ...['unread', 'another-attempt', 'another-person', 'twice'].map(id => ({ ...host, id }))],
  })
  let attempts = 0
  const leads = await followUps({
    ...options, recording,
    async play(look) {
      const { trace, readings } = observed(look, 'look' + ++attempts, 'Kit')
      if (attempts === 1) trace.steps.at(-1)!.result = { outcome: 'unknown', because: 'Lost connection' }
      const ambiguous = readings[1]!
      if (ambiguous.state === 'read') {
        const { value, ...rest } = ambiguous
        readings[1] = { ...rest, state: 'more than one' }
      }
      readings[2]!.attempt.id = 'another'
      readings[3]!.person = 'Cal'
      readings.push({ ...readings[4]!, id: trace.id + '-duplicate' })
      trace.readings.push(readings.at(-1)!.id)
      if (attempts === 2) trace.readings = []
      return { trace, readings }
    },
  })
  expect(leads).toHaveLength(1)
  expect(leads[0]).toMatchObject({ check: host, reading: { id: 'look3-saved', value: '"Kit"', kept: ['result.json'] } })
})

test('an error response without a form answer gives no lead', async () => {
  type Read = Extract<Reading, { state: 'read' }>
  const refusals: ((reading: Read) => Reading)[] = [
    ({ value, ...rest }) => ({ ...rest, state: 'not there', reason: 'The page answered with HTTP 404.' }),
    reading => ({ ...reading, after: { path: '/schedule', status: 409 } }),
  ]
  for (const refuse of refusals) {
    const leads = await followUps({
      ...held(), compare: () => 'fail',
      async play(look) {
        const { trace, readings } = observed(look, 'visit' + look.recording.steps.length)
        return { trace, readings: readings.map(reading => refuse(reading as Read)) }
      },
    })
    expect(leads).toEqual([])
  }
})

test('another explanation is a lead only if the form was refused before', async () => {
  const recording = Recording.parse({
    version: 1, expectation: 'shift', ifBroken: 'The conflict is not explained', steps: [open, send],
    readings: { heading: { ...editor, role: 'heading' } },
    checks: [{ id: 'reason', reading: 'heading', equals: 'Shift taken' }],
  })
  for (const form of [refused, accepted]) {
    const trace = replay(recording)
    trace.steps[1]!.result = { outcome: 'done', form }
    const leads = await followUps({
      ...held(), recording, trace,
      async play(look) {
        const visit = observed(look, crypto.randomUUID(), look.recording.steps[2]?.do === 'back' ? 'Unknown shift' : 'Shift taken')
        visit.readings[0]!.after = {
          path: '/schedule', status: 422, documentNumber: 4, notLoaded: [{ kind: 'refused', path: '/schedule', status: 422, document: true }],
        }
        visit.trace.steps.at(-1)!.result.after = visit.readings[0]!.after
        return visit
      },
    })
    expect(leads.map(lead => lead.added[0]!.do)).toEqual(form === refused ? ['back'] : [])
  }
})

test('adding twice can change the quantity on a later payment refusal', async () => {
  const add = { ...editor, do: 'click', role: 'button', name: 'Add' } as const
  const recording = Recording.parse({
    version: 1, expectation: 'cart', ifBroken: 'The quantity is wrong',
    steps: [{ ...open, path: '/shop' }, add, { ...add, name: 'Pay' }],
    readings: { quantity: { ...editor, role: 'heading' } },
    checks: [{ id: 'count', reading: 'quantity', equals: '1 item' }],
  })
  const trace = replay(recording)
  trace.steps[1]!.result = { outcome: 'done', form: { path: '/shop', button: 'Add', outcome: 'accepted' } }
  trace.steps[2]!.result = { outcome: 'done', form: { path: '/shop', button: 'Pay', outcome: 'refused' } }
  const leads = await followUps({
    ...held(), recording, trace,
    async play(look) {
      const third = look.recording.steps[2]!
      const twice = third.do === 'click' && third.name === 'Add'
      const visit = observed(look, crypto.randomUUID(), twice ? '2 items' : '1 item')
      if (twice) {
        visit.trace.steps[2]!.result.after = { path: '/shop', status: 200, documentNumber: 3 }
        visit.readings[0]!.after = {
          path: '/pay', status: 422, documentNumber: 4, notLoaded: [{ kind: 'refused', path: '/pay', status: 422, document: true }],
        }
      }
      return visit
    },
  })
  expect(leads.map(lead => lead.afterStep)).toEqual([2])
})

test('cancellation prevents new work and lets each in-flight visit close', async () => {
  const controller = new AbortController()
  const closed: string[] = []
  let started = 0
  const options = {
    ...held(), signal: controller.signal,
    async play(look: Look) {
      const id = 'visit' + ++started
      await once(look.signal, 'abort')
      closed.push(id)
      look.signal.throwIfAborted()
      return observed(look, id)
    },
  }
  const pending = followUps(options)
  expect(started).toBe(3)
  controller.abort()
  await expect(pending).rejects.toBe(controller.signal.reason)
  expect(closed).toHaveLength(3)
  await expect(followUps({ ...options, tried: new Set() })).rejects.toBe(controller.signal.reason)
  expect(started).toBe(3)
})
