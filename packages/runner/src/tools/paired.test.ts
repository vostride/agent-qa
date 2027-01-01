import { expect, test, vi } from 'vitest'
import { Recording } from '@vostride/protocol/cases'
import type { Reading, SavedExpectation, Trace } from '@vostride/protocol/facts'
import type { Job } from '@vostride/protocol/session'
import type { Sources } from '../sources.ts'
import { submitCase, type AssessCase } from './cases.ts'
import type { Facts } from './evidence.ts'
import { validate } from './proof.ts'
import { visits, type VisitOptions } from './visits.ts'

const recording = Recording.parse({
  version: 1, expectation: 'badge', ifBroken: 'Both profiles show the badge',
  steps: [
    { as: 'Fran', do: 'open', path: '/profile' },
    { as: 'Lee', do: 'open', path: '/profile' },
    { as: 'Fran', do: 'click', role: 'button', name: 'Apply' },
    { as: 'Lee', do: 'click', role: 'button', name: 'Apply', deciding: true },
  ],
  readings: {
    a: { as: 'Fran', role: 'status' }, b: { as: 'Lee', role: 'status' },
    x: { as: 'Fran', role: 'alert', all: true }, y: { as: 'Lee', role: 'alert', all: true },
  },
  checks: [
    { id: 'setup', reading: 'a', or: 'b', says: 'Eligible', given: true },
    { id: 'one', reading: 'x', or: 'y', says: 'Awarded' },
  ],
})
const expectation: SavedExpectation = {
  version: 1, id: 'badge', says: 'One profile keeps the badge.', basis: 'existing', writtenBy: 'session',
  as: 'Lee', surface: 'page', sources: [],
}

function reader(loss = false) {
  const { ifBroken, ...asked } = recording
  const steps = recording.steps.map((step, i) => ({ number: i + 1, step, result: { outcome: 'done' as const } }))
  const job: Extract<Job, { mode: 'challenge' }> = {
    mode: 'challenge', seconds: 30, people: ['Fran', 'Lee'], messages: [{ from: 'message', words: 'Refresh profiles' }],
    readme: [], diff: '', expectation, recording: { ...asked, readAfter: { a: 1, b: 2 } }, check: 'one',
    attempts: [{ id: 'original', purpose: 'first', build: 'after', steps, readings: [] }],
  }
  const entry: SavedExpectation = loss ? { ...expectation, basis: 'idea', loss: true } : expectation
  const saved: Facts = { expectations: [entry], cases: [], decisions: [], gaps: [], recordings: [], attempts: [], readings: [] }
  const run = { add: vi.fn(), asked: { recipe: { people: { Fran: '/fran', Lee: '/lee' } } } } as unknown as VisitOptions['run']
  const options = { run, job, saved } as VisitOptions
  const visit = visits(options)
  function observe(id: string, build: 'before' | 'after' = 'after', left = ['Awarded'], right = ['Awarded'], saved = false) {
    const trace: Trace = { id, build, purpose: 'look', steps, readings: [] }
    visit.traces.set(id, trace)
    function take(key: string, at: number, value: unknown) {
      const selector = recording.readings[key]!
      const reading: Reading = {
        id: id + '-' + key + at, attempt: { id, purpose: 'look' }, build, person: selector.as, step: at, state: 'read',
        record: '', place: '/profile', field: [key], value: JSON.stringify(value),
      }
      trace.readings.push(reading.id)
      visit.measured.set(reading.id, { at, selector, reading })
      visit.shown.add(reading.id)
      return reading.id
    }
    const a = take('a', 1, 'Eligible')
    const b = take('b', 2, 'Pending')
    const early = loss ? [take('x', 2, []), take('y', 2, ['Awarded'])] : []
    if (saved) early.push(take('x', 3, ['Awarded']))
    const x = take('x', 4, left)
    const y = take('y', 4, right)
    return { a, b, x, y, early, ids: trace.readings }
  }
  function claim(readings: string[], old = false, word: 'real' | 'explained' = 'real') {
    return validate(job, options, visit, {} as Sources, {
      word, old, because: 'Checked the badge on both profiles.', proof: { readings },
    })
  }
  async function submit(attempt: string, readings: Record<string, string>) {
    const assessCase = vi.fn<AssessCase>(async () => ({ cases: [] }))
    const { text } = await submitCase({ ...options, assessCase }, visit, entry, new Set(), {
      recording, seen: { attempt, readings },
    }, new AbortController().signal)
    return { text, seen: assessCase.mock.calls[0]![0].seen }
  }
  return { observe, claim, submit, visit, job }
}

function blocked(visit: ReturnType<typeof visits>, id: string) {
  const item = visit.measured.get(id)!
  const { value, ...base } = item.reading as Extract<Reading, { state: 'read' }>
  item.reading = {
    ...base, state: 'not read', notFound: true, reason: 'The page did not load completely.', emptyList: true,
    after: { path: '/profile', notLoaded: [{ kind: 'blocked', origin: 'https://fonts.example.org' }] },
  }
}

test('a visit beside a blocked font can show one award and an empty list', async () => {
  const { observe, submit, visit, claim } = reader()
  const { a, b, x, y, ids } = observe('now', 'after', [], ['Awarded'])
  blocked(visit, x)
  const sent = await submit('now', { a, b, x, y })
  expect(sent.text).not.toContain('Your visit does not fit')
  expect(sent.seen?.observations.map(r => r.id)).toEqual([a, b, x, y])
  await expect(claim(ids, false, 'explained')).resolves.toMatchObject({ word: 'explained' })
  expect((await submit('now', { a, b, x })).seen).toBeUndefined()
  blocked(visit, y)
  expect((await submit('now', { a, b, x, y })).seen).toBeUndefined()
  await expect(claim(ids, false, 'explained')).rejects.toThrow('inconclusive')
})

test('a saved award beside a blocked font needs the other person’s list too', async () => {
  const { observe, claim, visit, job } = reader(true)
  const { early, ids } = observe('now', 'after', [], [])
  blocked(visit, early[0]!)
  await expect(claim(ids)).resolves.toMatchObject({ word: 'real' })
  job.recording.checks = [{ id: 'one', reading: 'x', equals: [] }]
  await expect(claim(ids)).rejects.toThrow('inconclusive')
})

test('a challenge needs both setup and effect observations from a single visit on each build', async () => {
  const { observe, claim, visit } = reader()
  const { a, b, x, y, ids } = observe('now')
  const other = observe('other')
  const earlier = observe('old', 'before')
  for (const missing of ids) {
    await expect(claim([...ids.filter(id => id !== missing), ...other.ids.filter(id => id.endsWith(missing.slice(-2)))]))
      .rejects.toThrow('Read “')
  }
  await expect(claim([...ids, ...earlier.ids.filter(id => id !== earlier.y)], true)).rejects.toThrow('old build')
  await expect(claim([...ids, ...earlier.ids], true)).resolves.toMatchObject({ word: 'real', old: true })
  const second = visit.measured.get(b)!
  second.at = 4
  await expect(claim(ids)).rejects.toThrow('Read “b”')
  second.at = 2
  second.reading = { ...second.reading, state: 'read', value: '"Eligible"' }
  await expect(claim([a, b, x, y])).rejects.toThrow('passing reading for the setup')
})

test('a saved loss needs a passing pair before the action and a failing pair afterwards', async () => {
  const { observe, claim } = reader(true)
  const { a, b, x, y, early, ids } = observe('now', 'after', [], [])
  await expect(claim([a, b, x, y, early[0]!])).rejects.toThrow('Nobody promised')
  await expect(claim([a, b, x, y, early[1]!])).rejects.toThrow('before the action')
  await expect(claim([a, b, x, ...early])).rejects.toThrow('Read “y”')
  await expect(claim(ids.toReversed())).resolves.toMatchObject({ word: 'real' })
  await expect(claim(observe('still-one', 'after', ['Awarded'], []).ids)).rejects.toThrow('challenged failure')
})

test('a single saved result can appear after an earlier empty observation', async () => {
  const { job, observe, claim } = reader(true)
  job.recording.checks = [{ id: 'one', reading: 'x', says: 'Awarded' }]
  const { x, early } = observe('now', 'after', [], [], true)
  await expect(claim([early[0]!, early[2]!, x])).resolves.toMatchObject({ word: 'real' })
})

test('the same wrong replies and the associated refusal can change hands on the old build', async () => {
  const { observe, claim, visit } = reader()
  const after = observe('now', 'after', ['Listed'], ['Unavailable'])
  const before = observe('old', 'before', ['Unavailable'], ['Listed'])
  const steps = visit.traces.get('now')!.steps
  steps[3]!.result = { outcome: 'done', status: 409 }
  const old = structuredClone(steps)
  old[2]!.result = { outcome: 'done', status: 409 }
  old[3]!.result = { outcome: 'done' }
  visit.traces.get('old')!.steps = old
  const ids = [...after.ids, ...before.ids]
  await expect(claim(ids, true)).resolves.toMatchObject({ old: true })
  const different = visit.measured.get(before.y)!
  different.reading = { ...different.reading, state: 'read', value: '["Missing"]' }
  await expect(claim(ids, true)).rejects.toThrow('same failure')
})

test('seen needs each exact reading under its own name, with its own recorded step', async () => {
  const { observe, submit } = reader()
  const { a, b, x, y } = observe('now')
  const other = observe('another')
  const incomplete: Record<string, string>[] = [{ a, b, x }, { a, x, y }, { a, b, x: y, y: x }, { a, b, x, y: other.y }]
  for (const wrong of incomplete) {
    expect((await submit('now', wrong)).text).toContain('Your visit does not fit')
  }
  const { seen } = await submit('now', { a, b, x, y })
  expect(seen?.recording.readAfter).toEqual({ a: 1, b: 2, x: 4, y: 4 })
  expect(seen?.observations.map(r => r.id)).toEqual([a, b, x, y])
})
