import { crashId, type Recording } from '@vostride/protocol/cases'
import type { Case, SavedExpectation, Trace } from '@vostride/protocol/facts'
import { Remaining } from '@vostride/protocol/session'
import { expect, test } from 'vitest'
import { remainingWork } from './remaining.ts'

const says = 'Borrow shows how many copies are left.'
const status = { as: 'Ida', role: 'status' } as const
const own: Recording = {
  version: 1, expectation: 'left', ifBroken: 'The number of copies is wrong', values: { book: { startData: 'Tides' } },
  steps: [
    { as: 'Ida', do: 'open', path: '/books/{book}' },
    { as: 'Ida', do: 'type', role: 'textbox', name: 'PIN', text: '4711' },
    { as: 'Ida', do: 'click', role: 'button', name: 'Borrow', deciding: true },
  ],
  readings: { copies: status }, checks: [{ id: 'copies', reading: 'copies', equals: '2 left' }],
}
const better: Recording = { ...own, checks: [{ ...own.checks[0]!, id: 'c1', replaces: 'copies' }] }
const action = '1. Use “Tides” for {book} 2. Ida opens /books/{book} 3. Ida types “[private]” into textbox “PIN” ' +
  '4. Ida clicks button “Borrow” 5. Ida reads status'
const described = { as: 'Ida', surface: 'page', setup: '', action } as const
const builds = { before: { folder: 'builds/before', hash: 'a'.repeat(64) }, after: { folder: 'builds/after', hash: 'b'.repeat(64) } } as const
const sometimes = { run: '1', answer: 'broken', failing: 'd'.repeat(64), failed: 2, tried: 5 } as const
const busy = { ...sometimes, crash: true, crashTitle: '/books answered with status 503' } as const

function library() {
  const expectation: SavedExpectation = {
    version: 1, id: 'left', says, sources: [{ from: 'request', words: says }], writtenBy: 'hand', basis: 'current',
  }
  const attempt: Trace = {
    id: 'a1', purpose: 'first', build: 'after', expectation: 'left', check: 'copies', readings: ['r1'], eligible: true,
    steps: own.steps.map((_, i) => ({ number: i + 1, result: { outcome: 'done' } })),
  }
  // A control leaves out what decides.
  const control: Trace = { ...attempt, id: 'c1', purpose: 'control', control: 'without the deciding step', steps: attempt.steps.slice(0, -1) }
  const saved = { expectations: [expectation], recordings: [own, better], attempts: [attempt, control], builds }
  function left(...open: Partial<Case>[]) {
    const problem = { expectation: 'left', reason: 'never failed', details: 'It held there too.' } as const
    const cases = open.map(item => ({
      ...problem, check: 'copies', answer: 'could not check', restsOn: ['r1'], failed: 0, tried: 1, next: [{ ask: 'another recording' }], ...item,
    }) as Case)
    const gaps = [{ ...problem, remedy: 'Try another case.', untried: [says] }]
    return remainingWork({ cases, gaps }, { saved, environment: {}, stated: [] })
  }
  return { saved, expectation, left }
}

test.each([
  ['a wrong value', { previous: sometimes }, 'copies', own.ifBroken],
  ['a 503', { previous: busy }, 'copies', busy.crashTitle],
  ['a 503 beside another result', { check: undefined, previous: { ...busy, check: 'copies' } }, crashId('copies', busy.crashTitle), busy.crashTitle],
] satisfies [string, Partial<Case>, string, string][])(
  'a case written by hand is offered with its steps once it showed %s only now and then', (_failure, item, id, title) => {
    const { expectation, left } = library()
    const because = `Record a case that reproduces “${title}” five times on the failing build.`
    const offered = { version: 1, id: 'left', says, ...described, sources: [], checks: [{ id, because }] }
    expect(Remaining.parse(left(item))).toEqual({ promises: [offered], missed: [] })
    // The promise keeps these words, so that it is the same one when a session hands it in and after the next fix.
    expect(expectation).toMatchObject({ writtenBy: 'hand', basis: 'current', ...described })
  },
)

test.each([
  ['cannot be played', [{ reason: 'does not fit', tried: undefined, previous: sometimes }]],
  ['cannot be played, whatever a session has added', [
    { reason: 'does not fit', tried: undefined, previous: sometimes }, { check: 'c1', previous: { ...sometimes, inherited: true } },
  ]],
  ['could not show a failure', [{}]],
  ['has just failed once', [{ failed: 1, tried: 5, next: undefined }]],
] satisfies [string, Partial<Case>[]][])('a case written by hand stays with its author if it %s', (_problem, cases) => {
  const { expectation, left } = library()
  expect(left(...cases)).toBeUndefined()
  expect(expectation).not.toHaveProperty('action')
})

test('a case written by hand that got a 503 now and then stays with its author once no attempt gets to its end', () => {
  const { saved, expectation, left } = library()
  saved.attempts[0]!.eligible = false
  expect(left({ check: undefined, tried: undefined, previous: { ...busy, check: 'copies' } })).toBeUndefined()
  expect(expectation).not.toHaveProperty('action')
})

test('a case written by hand is described with all that it reads, and its promise belongs to the check that failed now and then', () => {
  const { saved, left } = library()
  saved.recordings = [{
    version: 1, expectation: 'left', ifBroken: 'A loan takes two copies',
    steps: [{ as: 'Per', do: 'request', method: 'POST', path: '/loans', result: 'loan' }],
    readings: { answer: { as: 'Per', result: 'loan', field: 'status' }, copies: { ...status, path: '/books' } },
    checks: [{ id: 'taken', reading: 'answer', equals: '201', kind: 'number' }, { id: 'copies', reading: 'copies', equals: '2 left' }],
  }]
  Object.assign(saved.attempts[0]!, { check: 'taken', steps: [{ number: 1, result: { outcome: 'done' } }] })
  expect(left({ check: 'taken' }, { previous: sometimes })?.promises).toMatchObject([{
    as: 'Ida', surface: 'page', action: '1. Per sends POST /loans (result “loan”) 2. Per reads status from “loan” 3. Ida reads status on /books',
  }])
})

test('what a session has added to a case written by hand is offered until it is settled', () => {
  const { expectation, left } = library()
  Object.assign(expectation, described)
  expect(left({ check: 'c1' })?.promises).toMatchObject([{ id: 'left', action, checks: [{ id: 'c1', because: 'It held there too.' }] }])
})

test('a check that passes on the build that it failed on is not offered', () => {
  const { expectation, left } = library()
  Object.assign(expectation, described, { writtenBy: 'session' })
  const same = { previous: { ...sometimes, failing: builds.after.hash } }
  expect(left(same)).toBeUndefined()
  expect(left(same, { check: 'c1' })?.promises).toMatchObject([{ id: 'left', checks: [{ id: 'c1' }] }])
  expect(left({ ...same, failed: 2, tried: 2 })?.promises).toMatchObject([{ id: 'left', checks: [{ id: 'copies' }] }])
})
