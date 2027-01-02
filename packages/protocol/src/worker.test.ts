import { expect, test } from 'vitest'
import { explain } from './base.ts'
import { acting, begin, end, look, prepare, read, step, StepResult, type Begin, type Reading } from './worker.ts'

const start = {
  attempt: { id: 't3', purpose: 'again' }, build: 'after', address: 'http://127.0.0.1:8080',
  people: {
    Rae: { proxy: 'socks5://127.0.0.1:4401', signIn: '/sign-in/8', javaScript: false },
    visitor: { proxy: 'socks5://127.0.0.1:4402' },
  },
  folder: '/tmp/photos/files/t3',
} satisfies Begin
const shot = { attempt: 't3', as: 'Rae', tab: 'basket', picture: true }
const identity = { id: 'v6', expectation: 'printer', check: 'copies' }
const result = {
  ...identity, attempt: start.attempt, build: 'after', person: 'Rae', place: '/basket',
  record: 'Dunes', field: ['Copies'], kept: ['basket.png'],
} satisfies Omit<Reading, 'state'>

function onWire(payload: unknown): unknown {
  const line = JSON.stringify(payload) + '\n'
  return JSON.parse(line)
}

test('the worker and the runner agree on the calls, including the evidence left after end', () => {
  const scan = { as: 'Rae', path: '/basket', state: 'complete', violations: [] }
  const calls = [
    [begin, start, {}],
    [prepare, { attempt: 't3', people: ['Rae', 'visitor'] }, {}],
    [acting, { attempt: 't3', as: 'Rae' }, {}],
    [step, { attempt: 't3', step: { as: 'Rae', tab: 'basket', do: 'open', path: '/basket' } },
      { outcome: 'done', after: { path: '/basket' }, loaded: true, scan }],
    [look, shot, { path: '/basket', text: 'Dunes', notLoaded: [{ kind: 'response', status: 404, path: '/dunes.jpg' }], kept: ['basket.png'] }],
    [read, { attempt: 't3', ...identity, reading: { as: 'Rae', tab: 'basket', term: 'Copies' } },
      { ...result, state: 'read', value: '2' }],
    [end, { attempt: 't3' }, {}],
  ] as const
  expect(calls.map(([call]) => call.method)).toEqual(['begin', 'prepare', 'acting', 'step', 'look', 'read', 'end'])
  for (const [call, params, reply] of calls) {
    expect(call.params.parse(onWire(params))).toEqual(params)
    expect(call.result.parse(onWire(reply))).toEqual(reply)
    expect(() => call.result.parse({ ...reply, extra: 1 })).toThrow('extra')
  }
})

test('only the runner receives the transient traffic of a timed input', () => {
  const attempt = 't3'
  for (const people of [['Rae'], ['Rae', 'Rae'], ['Rae', 'visitor', 'Lou']]) {
    expect(prepare.params.safeParse({ attempt, people }).success).toBe(false)
  }
  const timed = { attempt, timed: true, step: { do: 'open', as: 'Rae', path: '/' } }
  expect(step.params.parse(onWire(timed))).toEqual(timed)
  for (const action of [
    { do: 'wait', as: 'Rae', is: 'Ready', row: '2', column: 'State' },
    { do: 'run', command: 'true' }, { do: 'alarm ring', as: 'Rae' },
  ]) expect(step.params.safeParse({ ...timed, step: action }).success).toBe(false)
  const sent = { method: 'PATCH', path: '/basket?item=4', kind: 'write' }
  for (const outcome of ['done', 'unknown', 'not sent']) {
    const result = { outcome, ...(outcome !== 'done' && { because: 'The page changed.' }) }
    // The page chose the second address, and no case could open it.
    const reply = { ...result, sent: [sent, { ...sent, path: String.raw`//basket?like=\d` }], live: true }
    expect(step.result.parse(onWire(reply))).toEqual(reply)
    for (const extra of [{ sent: [sent] }, { live: true }]) expect(StepResult.safeParse({ ...result, ...extra }).success).toBe(false)
    for (const extra of [{ body: 'data' }, { headers: {} }, { path: 'https://other.test' }]) {
      expect(step.result.safeParse({ ...reply, sent: [{ ...sent, ...extra }] }).success).toBe(false)
    }
  }
})

test('only a timed click can be a double click, and what the first one did stays out of saved steps', () => {
  const click = { attempt: 't3', timed: true, twice: true, step: { do: 'click', as: 'Rae', role: 'button', name: 'Buy' } }
  expect(step.params.parse(onWire(click))).toEqual(click)
  for (const change of [{ timed: undefined }, { step: { do: 'open', as: 'Rae', path: '/' } }]) {
    expect(step.params.safeParse({ ...click, ...change }).success).toBe(false)
  }
  const sent = [{ method: 'POST', path: '/basket', kind: 'document', givenUp: true }]
  const first = { outcome: 'done', dialog: { text: 'Buy it now?', answer: 'accept' } }
  for (const last of [{ outcome: 'done' }, { outcome: 'unknown', because: 'The shop did not answer.' }]) {
    const reply = { ...last, sent, first, unproven: 'one form' }
    expect(step.result.parse(onWire(reply))).toEqual(reply)
    expect(step.result.safeParse({ ...reply, first: { outcome: 'not sent', because: 'The button is off.' } }).success).toBe(false)
    for (const extra of [{ first }, { unproven: 'one form' }]) expect(StepResult.safeParse({ ...last, ...extra }).success).toBe(false)
  }
})

test('only a successful reading carries a JSON value and its exact spelling survives', () => {
  for (const value of ['[]', '""', 'null', 'false', '9007199254740993', '{ "exposure": 1.2300e-33 }', '"x\\r\\ny\\r"']) {
    const reading = { ...result, kept: [], state: 'read', value } satisfies Reading
    expect(read.result.parse(onWire(reading))).toEqual(reading)
  }
  for (const state of [{ state: 'not there', anchor: 'Dunes' }, { state: 'more than one' }, { state: 'not read', reason: 'The tab closed.' }]) {
    expect(read.result.parse({ ...result, ...state })).not.toHaveProperty('value')
    expect(() => read.result.parse({ ...result, ...state, value: '[]' })).toThrow('value')
  }
  for (const value of ['', 'unfinished', '["one",]', '1 2', 0, null, undefined]) {
    expect(() => read.result.parse({ ...result, state: 'read', value })).toThrow('value')
  }
  expect(() => read.result.parse({ ...result, state: 'not read' })).toThrow('reason')
})

test('a visit can precede a case, an ordinary replay cannot', () => {
  const { expectation, check, ...other } = result
  const input = { ...other, state: 'read', value: '3' }
  expect(() => read.result.parse(input)).toThrow('check')
  const visit = { ...input, attempt: { id: 't4', purpose: 'look' } }
  expect(read.result.parse(visit)).toEqual(visit)
  expect(() => read.result.parse({ ...visit, expectation })).toThrow('check')
  expect(() => read.result.parse({ ...visit, check })).toThrow('check')
})

test('a start probe or a different control cannot stand in for the requested attempt', () => {
  for (const attempt of [
    { id: 't3', purpose: 'start' }, { id: 't3', purpose: 'before' }, { id: 't3', purpose: 'control' },
    { id: 't3', purpose: 'control', control: 'on the failing build' },
    { id: 't3', purpose: 'control', control: 'on an empty reading' },
    { id: 't3', purpose: 'again', control: 'with another step' },
  ]) expect(begin.params.safeParse({ ...start, attempt }).success).toBe(false)
  const attempt = { id: 't3', purpose: 'control', control: 'on the failing build' }
  expect(begin.params.parse({ ...start, attempt, build: 'failing' }).attempt).toEqual(attempt)
  const other = { ...attempt, control: 'without the deciding step' }
  for (const build of ['before', 'after', 'failing']) {
    expect(begin.params.safeParse({ ...start, attempt, build }).success).toBe(build === 'failing')
    expect(begin.params.safeParse({ ...start, attempt: other, build }).success).toBe(build !== 'failing')
  }
})

test('the worker uses distinct local proxies and only takes actions for a person', () => {
  const { Rae, visitor } = start.people
  for (const people of [
    { Rae, visitor: { ...visitor, proxy: Rae.proxy } }, { visitor: Rae }, { Rae: visitor },
    { visitor: { proxy: 'http://127.0.0.1:4402' } }, { visitor: { proxy: 'socks5://127.0.0.1:65536' } },
    { Rae: { ...Rae, signIn: '//elsewhere.test' } }, { Rae: { ...Rae, proxy: 'socks5://example.test:80' } },
  ]) expect(begin.params.safeParse({ ...start, people }).success).toBe(false)
  expect(() => begin.params.parse({ ...start, folder: '/tmp/../t3' })).toThrow('folder')
  expect(() => step.params.parse({ attempt: 't3', step: { do: 'restart' } })).toThrow('runner')
  expect(() => step.params.parse({ attempt: 't3', step: { do: 'update' } })).toThrow('runner')
  const typo = step.params.safeParse({ attempt: 't3', step: { do: 'open', as: 'Rae', path: '/', tabel: 'prints' } })
  expect(explain(typo.error!)).toContain('tabel')
})

test('a page can choose an address that no case may open', () => {
  const act = { as: 'Rae', do: 'open', path: '/basket' }
  expect(step.params.safeParse({ attempt: 't3', step: act }).success).toBe(true)
  for (const path of ['//basket', String.raw`/basket?like=\d`]) {
    expect(step.params.safeParse({ attempt: 't3', step: { ...act, path } }).success).toBe(false)
    const notLoaded = [{ kind: 'response', status: 404, path }, { kind: 'refused', status: 409, path }, { kind: 'request', path }]
    const scan = { as: 'Rae', path, state: 'complete', violations: [] }
    const reply = { outcome: 'done', after: { path, notLoaded }, form: { path, button: 'Print', outcome: 'accepted' }, scan }
    expect(step.result.parse(onWire(reply))).toEqual(reply)
    const page = { path, text: 'Dunes', notLoaded, scan }
    expect(look.result.parse(onWire(page))).toEqual(page)
  }
  expect(step.result.safeParse({ outcome: 'done', after: { path: 'https://other.test/' } }).success).toBe(false)
})

test('only a completed action can supply a key, and an uncertain action keeps its reason', () => {
  const made = { job: '16' }
  expect(step.result.parse({ outcome: 'done', made })).toEqual({ outcome: 'done', made })
  for (const outcome of ['unknown', 'not sent']) {
    expect(() => step.result.parse({ outcome })).toThrow('because')
    const reply = { outcome, because: 'The form disappeared.' }
    expect(step.result.parse(reply)).toEqual(reply)
    expect(() => step.result.parse({ ...reply, made })).toThrow('made')
  }
  expect(() => step.result.parse({ outcome: 'done', made: { job: '1', other: '2' } })).toThrow('made')
  expect(() => step.result.parse({ outcome: 'done', kept: ['../x.png'] })).toThrow('kept')
})

test('a completed submission records the form and whether the app accepted it', () => {
  const form = { path: '/basket', button: 'Print', outcome: 'refused' }
  const reply = { outcome: 'done', form, after: { path: '/limit' } }
  expect(step.result.parse(onWire(reply))).toEqual(reply)
  expect(() => step.result.parse({ outcome: 'unknown', because: 'Disconnected', form })).toThrow('form')
  expect(() => step.result.parse({ ...reply, form: { ...form, outcome: 'pending' } })).toThrow('outcome')
})
