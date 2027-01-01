import { expect, test } from 'vitest'
import { Asked, Example, groups, needsTiming, parseAsked, Read, Recording, recordingFor, Step } from './cases.ts'
import { ToolCall } from './session.ts'
import { controlCount } from './timing.ts'
import { step } from './worker.ts'

const together = 'at the same moment'
const early = 'before the answer'
const open = { as: 'Ivo', do: 'open', path: '/prints' } satisfies Step
const click = { as: 'Ivo', do: 'click', role: 'button', name: 'Print' } satisfies Step
const request = { as: 'Ivo', do: 'request', method: 'POST', path: '/print', result: 'job' } satisfies Step
const other = { ...request, as: 'Mei', result: 'copy', when: together } satisfies Step
const pages = [open, { ...open, as: 'Mei', when: together }] satisfies Step[]
const print = [click, { ...click, as: 'Mei', when: together }] satisfies Step[]
const double = [click, { ...click, tab: 'main', when: together }] satisfies Step[]
const search = [
  { ...click, name: 'Red' }, { ...click, name: 'Blue', tab: 'main', when: early }, { ...click, name: 'Green', when: early },
] satisfies Step[]
const makes = { name: 'batch', key: 'ID', where: {} }
const expectation = { version: 1, id: 'queue', says: 'A single job is queued.', sources: [] }
const input = {
  version: 1, before: 'old', after: 'new', message: 'Print in colour',
  recipe: { image: 'node:24', start: ['node', 'print.mjs'], ready: 'Ready', people: { Ivo: '/i', Mei: '/m' } },
}
const recipe = Asked.parse(input).recipe
const recording: Recording = {
  version: 1, expectation: 'queue', ifBroken: 'Too many jobs',
  steps: [...pages, click, { ...click, as: 'Mei', when: together, deciding: true }],
  readings: {
    left: { as: 'Ivo', role: 'alert', all: true }, right: { as: 'Mei', role: 'alert', all: true },
    count: { as: 'Ivo', path: '/queue', role: 'status' },
  },
  checks: [{ id: 'duplicate', reading: 'left', or: 'right', says: 'Already queued' }, { id: 'one', reading: 'count', equals: '1' }],
}
const act = (steps: unknown[]) => ToolCall.parse({ id: 'play', name: 'act', input: { steps } })

test.each([
  { name: 'two people with two fresh pages', steps: recording.steps },
  { name: 'a second click with its own result', steps: [...pages, click, { ...click, when: together, makes, result: 'last' }] },
  { name: 'several choices before the first answer', steps: [...pages, ...search] },
  { name: 'independent requests beside an extension', steps: [
    ...pages, { as: 'Ivo', do: 'device start' }, request, other, { as: 'Mei', do: 'device stop' },
  ] },
  { name: 'a page action beside a request', steps: [...pages, click, other] },
  { name: 'inputs bound earlier', steps: [...pages, { ...click, makes }, request, { ...other, body: { batch: '{batch}' } }] },
])('keeps $name in the file, recording and session', ({ steps }) => {
  const entry = { ...recording, steps }
  const text = JSON.stringify({ ...input, cases: [{ expectation, recording: entry }] })
  expect(parseAsked(text).cases[0]!.recording).toEqual(entry)
  expect(Recording.parse(entry)).toEqual(entry)
  expect(recordingFor(recipe).parse(entry)).toEqual(entry)
  expect(Example.parse({ steps, readings: entry.readings, checks: entry.checks }).steps).toEqual(steps)
  expect(act(steps).input).toEqual({ steps })
  expect(ToolCall.parse({ name: 'expect', id: 'case', input: { recording: entry } }).input).toEqual({ recording: entry })
})

test('another recording has to show an error that came once on every try, also if a different one came too', () => {
  const previous = { run: '1', answer: 'broken', failed: 2, tried: 5, crash: true, inherited: true } as const
  expect(controlCount(recording.steps, previous)).toBe(2)
  for (const once of [{ failed: 1 }, { seen: 1 }]) expect(controlCount(recording.steps, { ...previous, ...once })).toBe(5)
})

test('reads and the worker’s individual steps take no timing instructions', () => {
  expect(Read.safeParse({ ...recording.readings.left, when: together }).success).toBe(false)
  for (const action of [other, double[1], search[1]]) {
    expect(step.params.safeParse({ attempt: 'a', step: action }).success).toBe(false)
  }
})

test.each([
  { steps: [other], error: 'later step' },
  { steps: [search[1]], error: 'later step' },
  { steps: [...pages, other], error: 'Only two' },
  { steps: [...pages, search[1]], error: 'Only two' },
  { steps: [open, ...search, other], error: 'another pair' },
  { steps: [request, search[1]], error: 'page actions' },
  { steps: [open, { ...request, when: early }], error: 'request' },
  { steps: [open, { ...click, as: 'Mei', when: early }], error: 'same person' },
  { steps: [open, { ...click, tab: 'proof', when: early }], error: 'same tab' },
  { steps: [open, { ...open, when: together }], error: 'different people' },
  { steps: [request, { ...other, result: 'job' }], error: 'Duplicate result' },
  { steps: [{ ...click, makes }, { ...other, body: [{ nested: '{batch}' }] }], error: '{batch}' },
  { steps: [{ ...click, name: '{batch}' }, { ...click, as: 'Mei', when: together, makes }], error: '{batch}' },
  { steps: [{ ...click, makes }, ...search.slice(1), { ...click, name: '{batch}', when: early }], error: '{batch}' },
  { steps: [{ ...click, makes }, { ...click, as: 'Mei', when: together, makes }], error: 'Duplicate binding' },
])('refuses invalid timing before a visit acts or a recording plays ($#)', ({ steps, error }) => {
  expect(() => act(steps)).toThrow(error)
  expect(() => Recording.parse({ ...recording, steps })).toThrow(error)
})

test.each([
  { as: 'Ivo', do: 'device start' }, { do: 'run', command: 'start' }, { do: 'restart' }, { do: 'update' },
  { as: 'Ivo', do: 'wait', row: 'Paper', column: 'Stock', is: 'Ready' },
])('keeps $do outside either end of a timed group', action => {
  for (const when of [together, early]) {
    expect(() => act([action, { ...click, as: 'Mei', when }])).toThrow('page action')
    expect(() => act([click, { ...action, when }])).toThrow('Leave out when')
    for (const [number, step] of [[3, action], [4, { ...action, when }]]) {
      expect(() => Recording.parse({ ...recording, control: { number, step } })).toThrow('control')
    }
  }
})

test('names every mistake of a step that cannot be timed', () => {
  const wait = { as: 'Ivo', do: 'wait', row: 'Paper', column: 'Stock', is: 5, when: together }
  expect(() => act([click, wait])).toThrow(/is: .*string.*Leave out when/)
  expect(() => act([click, { do: 'restart', when: together, soon: true }])).toThrow('Leave out when and soon')
})

test('only a repeat of the very same click is a double click', () => {
  const first = { ...click, in: { heading: 'Posters', record: 'Sky' }, dialog: 'dismiss' }
  const second = { ...first, tab: 'main', in: { record: 'Sky', heading: 'Posters' }, when: together }
  expect(act([first, second]).input).toEqual({ steps: [first, second] })
  for (const change of [{ role: 'link' }, { name: 'Poster' }, { tab: 'second' }, { in: { heading: 'Posters' } },
    { in: { record: 'Sky' } }, { dialog: 'accept' }, { dialog: undefined }]) {
    expect(() => act([first, { ...second, ...change }])).toThrow('same click')
  }
  for (const change of [{ result: 'job' }, { makes }, { deciding: true }]) {
    expect(() => act([{ ...first, ...change }, second])).toThrow(Object.keys(change)[0]!)
  }
  expect(() => act([first, { ...second, deciding: true }])).toThrow('deciding')
})

test('checks the effective pair and every reading boundary in the original and its control', () => {
  expect(() => Recording.parse({ ...recording, control: { as: { Mei: 'Ivo' } } })).toThrow('different people')
  expect(() => Recording.parse({ ...recording, control: { number: 3, step: { ...click, as: 'Mei', name: 'Stop' } } })).toThrow('same click')
  expect(() => Recording.parse({ ...recording, control: { number: 2, step: { ...open, tab: 'proof', as: 'Mei' } } })).toThrow('Open tab')
  const steps = [...pages, request, { ...other, body: { batch: '{batch}' } }]
  expect(() => Recording.parse({ ...recording, steps, control: { number: 3, step: { ...click, makes } } })).toThrow('{batch}')
  const readAfter = { left: 3 }
  expect(() => Recording.parse({ ...recording, readAfter })).toThrow('timed actions')
  const plain = [...pages, click, { ...click, as: 'Mei' }]
  expect(() => Recording.parse({ ...recording, steps: plain, readAfter, control: { number: 4, step: print[1] } })).toThrow('timed actions')
  expect(Recording.parse({ ...recording, readAfter: { left: 2, right: 4 } }).readAfter).toEqual({ left: 2, right: 4 })
})

test('an omission cuts the group, leaves no orphan marker and keeps the next pair together', () => {
  const steps = [...pages, ...print]
  expect([...groups(steps, 1)]).toEqual([[{ ...open, as: 'Mei' }], print])
  expect([...groups(steps, 2)]).toEqual([[open], print])
  expect([...groups(steps, 3)]).toEqual([pages, [{ ...click, as: 'Mei' }]])
  expect([...groups(steps, 4)]).toEqual([pages, [click]])
  expect([...groups(search, 1)]).toEqual([[{ ...click, name: 'Blue', tab: 'main' }, search[2]]])
  expect([...groups(search, 2)]).toEqual([[search[0]], [{ ...click, name: 'Green' }]])
  expect([...groups(search, 3)]).toEqual([search.slice(0, 2)])
  expect([...groups(steps)]).toEqual([pages, print])
})

test('opening two pages only prepares a later timed action', () => {
  const needed = (steps: Step[]) => steps.map((_, i) => needsTiming(steps, i + 1))
  expect(needed([...pages, click])).toEqual([true, true, false])
  expect(needed([...pages, ...print])).toEqual([false, false, true, true])
  expect(needed([...pages, ...search, ...double])).toEqual([false, false, true, true, true, true, true])
})
