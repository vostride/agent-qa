import type { Recording } from '@vostride/protocol/cases'
import { Accessibility, Gap, type Reading, type Scan, type Trace, type Violation } from '@vostride/protocol/facts'
import { expect, test } from 'vitest'
import { introduced, uncompared } from './accessibility.ts'

const page = { as: 'Ari', path: '/library' }
const action = { as: page.as, do: 'open', path: page.path } as const
const pale = { rule: 'color-contrast', target: ['#copy'], text: 'Loan period', actual: 2.3, required: 4.5 }
const old = { ...pale, target: ['#hours'], text: 'Open late' }

function complete(id: string, ...violations: Violation[]): Extract<Scan, { state: 'complete' }> {
  return { ...page, id, state: 'complete', violations }
}

function attempt(build: 'before' | 'after', ...scans: Scan[]): Trace {
  return {
    id: 'try-' + scans[0]!.id, purpose: build === 'after' ? 'first' : 'before', build, expectation: 'borrow',
    steps: scans.map((scan, i) => ({ number: i + 1, result: { outcome: 'done', scan } })), readings: [],
  }
}

function compare(...attempts: Trace[]) {
  return introduced({ attempts, readings: [], recordings: [] })
}

test('only new nodes point into the original scan, with the picture of the matching attempt', () => {
  const first = attempt('after', { ...complete('current', old, pale), kept: ['file.txt', 'sample.png'] }, complete('repeat', pale))
  const prior = attempt('before', complete('original', { ...old, actual: 1.2 }), complete('back'))
  const again = { ...attempt('after', complete('again', pale, old)), purpose: 'again' as const }
  const expected = Accessibility.parse({ scan: 'current', violation: 1, before: 'original', picture: 'files/try-current/sample.png' })
  expect(compare(first, prior, again)).toEqual({ introduced: [expected], gaps: [] })
  expect(compare(again, prior, first)).toEqual(compare(first, prior, again))
})

test('repairing one item and moving the last item to the top leaves eleven old problems', () => {
  const item = (id: number, position: number) => ({
    ...pale, target: [`li:nth-child(${position}) > span`], record: 'Volume ' + id,
  })
  const volumes = Array.from({ length: 12 }, (_, i) => item(i + 1, i + 1))
  const prior = attempt('before', complete('original', ...volumes))
  const remaining = [item(12, 1), ...volumes.slice(1, 11)]
  expect(compare(prior, attempt('after', complete('moved', ...remaining)))).toEqual({ introduced: [], gaps: [] })
  const changed = attempt('after', complete('changed', item(13, 1), ...remaining.slice(1)))
  expect(compare(prior, changed).introduced).toEqual([{ scan: 'changed', violation: 0, before: 'original' }])
})

test('the same words on separate elements and different rules on one element stay separate', () => {
  const other = { ...pale, target: ['#extra'] }
  const button = { ...pale, rule: 'button-name' }
  const current = attempt('after', complete('current', pale, other, button))
  const prior = attempt('before', complete('original', pale))
  expect(compare(prior, current).introduced.map(a => a.violation)).toEqual([1, 2])
  const first = { ...pale, target: ['li:nth-child(1)'] }
  const second = { ...pale, target: ['li:nth-child(2)'] }
  expect(compare(attempt('before', complete('one', first)), attempt('after', complete('two', first, second))).introduced)
    .toEqual([{ scan: 'two', violation: 1, before: 'one' }])
})

test('stable controls stay old through text changes while the same link in the footer can break', () => {
  const help = { ...pale, target: ['header > a'], text: 'Help' }
  const count = { ...pale, target: ['.status'], text: '2 messages' }
  const save = { ...pale, target: ['#save'], text: 'Save', record: '3 tickets' }
  const prior = attempt('before', complete('original', help, count, save))
  const current = attempt('after', complete('current',
    { ...count, text: '3 messages' }, { ...save, record: '4 tickets' }, { ...help, target: ['footer > a'] }))
  expect(compare(prior, current).introduced).toEqual([{ scan: 'current', violation: 2, before: 'original' }])
})

test('a verified absence is a baseline, but an old violation seen on any repeat still counts as old', () => {
  const absent = attempt('before', { ...page, id: 'missing', state: 'absent', reason: 'The link is new.' })
  const current = attempt('after', complete('current', pale))
  expect(compare(absent, current)).toEqual({ introduced: [{ scan: 'current', violation: 0, before: 'missing' }], gaps: [] })
  const seen = attempt('before', complete('seen', pale))
  expect(compare(current, seen, absent, attempt('before', complete('clean')))).toEqual({ introduced: [], gaps: [] })
})

test('a rendered refusal is compared with the same refusal, never a missing or successful page', () => {
  const refusal = attempt('after', { ...complete('notice', pale), status: 409 })
  const prior = attempt('before', { ...complete('old'), status: 409 })
  expect(compare(prior, refusal).introduced).toEqual([{ scan: 'notice', violation: 0, before: 'old' }])
  const missing = attempt('before', { ...complete('missing'), status: 404 })
  expect(compare(missing, refusal)).toMatchObject({ introduced: [], gaps: [{}] })
  expect(compare(missing, attempt('after', complete('loaded', pale)))).toMatchObject({ introduced: [], gaps: [{}] })
})

test('missing and failed scans are gaps only where a comparison was needed', () => {
  const failed = attempt('before', { ...page, id: 'failed', state: 'failed', reason: 'Page timed out.' })
  const current = attempt('after', complete('current', pale))
  const partial = compare(failed, current)
  expect(partial.introduced).toEqual([])
  expect(Gap.parse(partial.gaps[0]).details).toContain('Page timed out')
  expect(compare(current)).toMatchObject({ introduced: [], gaps: [{ reason: 'cannot be read' }] })
  expect(compare(attempt('after', complete('clean')))).toEqual({ introduced: [], gaps: [] })
  expect(compare(attempt('after', { ...page, state: 'failed', reason: 'Document replaced.' })))
    .toMatchObject({ introduced: [], gaps: [{ details: expect.stringContaining('Document replaced') }] })
})

test('unrelated pages, people, recordings and journey points cannot prove a new finding', () => {
  const earlier = attempt('before', complete('earlier'))
  const current = attempt('after', complete('clean'), complete('current', pale))
  const elsewhere = attempt('before', complete('other'), { ...complete('different'), path: '/archive' })
  const guest = attempt('before', complete('page'), { ...complete('guest'), as: 'visitor' })
  const different = { ...attempt('before', complete('start'), complete('end')), check: 'other' }
  expect(compare(earlier, current, elsewhere, guest, different)).toMatchObject({ introduced: [], gaps: [{}] })
})

test('a scan of the page left behind by an interrupted action is no comparison', () => {
  const current = attempt('after', complete('current', pale))
  const prior = attempt('before', complete('old'))
  prior.steps[0]!.result = { outcome: 'not sent', because: 'The button was covered.', scan: complete('blocked') }
  expect(compare(prior, current)).toMatchObject({ introduced: [], gaps: [{}] })
  prior.steps[0]!.result = { outcome: 'unknown', because: 'The page stopped answering.', scan: complete('uncertain') }
  expect(compare(prior, current)).toMatchObject({ introduced: [], gaps: [{}] })
  const absent = { ...page, id: 'missing', state: 'absent', reason: 'The link is new.' } as const
  prior.steps[0]!.result.scan = absent
  expect(compare(prior, current)).toMatchObject({ introduced: [], gaps: [{}] })
  prior.steps[0]!.result = {
    outcome: 'not sent', because: 'No matching link.', scan: absent,
  }
  expect(compare(prior, current).introduced).toEqual([{ scan: 'current', violation: 0, before: 'missing' }])
})

test('an update starts on the original build and only the later pages can show a regression', () => {
  const recording: Recording = {
    version: 1, expectation: 'borrow', ifBroken: 'The shelf disappears.',
    steps: [action, { do: 'update' }, action],
    readings: { page: { as: page.as, lines: true } },
    checks: [{ id: 'shelf', reading: 'page', says: 'On loan' }],
  }
  const prior = attempt('before', complete('first'), complete('restart'), complete('baseline'))
  const current = attempt('after', complete('early', old), complete('update'), complete('now', pale))
  const control = { ...attempt('after', complete('control', old)), purpose: 'control' as const, control: 'as another person' as const }
  expect(introduced({ attempts: [current, prior, control], readings: [], recordings: [recording] })).toEqual({
    introduced: [{ scan: 'now', violation: 0, before: 'baseline' }], gaps: [],
  })
})

test('an exploratory visit is compared with the same prefix, even if the visit went on', () => {
  function visit(build: Trace['build'], name: string, tab: string, scan: Scan): Trace {
    return {
      id: build + name + tab, purpose: 'look', build, readings: [],
      steps: [
        { number: 1, step: action, result: { outcome: 'done' } },
        { number: 2, step: { as: page.as, do: 'click', role: 'button', name }, result: { outcome: 'done' } },
      ],
      looks: [{ id: 'view-' + scan.id, as: page.as, step: 2, tab, result: { path: page.path, text: '', notLoaded: [], scan } }],
    }
  }
  const current = visit('after', 'Borrow', 'notes', complete('now', pale))
  current.steps.push({ number: 3, step: action, result: { outcome: 'done' } })
  const unrelated = visit('before', 'Return', 'notes', complete('return'))
  const otherTab = visit('before', 'Borrow', 'main', complete('another'))
  expect(compare(current, unrelated, otherTab)).toMatchObject({ introduced: [], gaps: [{}] })
  const facts = { attempts: [current, unrelated, otherTab], recordings: [], readings: [] }
  expect(uncompared(facts)).toEqual(new Set([current.id]))
  const prior = visit('before', 'Borrow', 'notes', complete('borrow'))
  facts.attempts.push(prior)
  expect(uncompared(facts)).toEqual(new Set())
  expect(compare(current, unrelated, prior).introduced).toEqual([{ scan: 'now', violation: 0, before: 'borrow' }])
})

test('a reading may navigate to a generated address in each attempt and keep the proof on the reading', () => {
  const recording: Recording = {
    version: 1, expectation: 'borrow', ifBroken: 'Loan details are missing.',
    steps: [action, { as: page.as, do: 'click', role: 'button', name: 'Loan', makes: { name: 'loan', key: 'ID', where: {} } }],
    readings: { loan: { as: page.as, path: '/loans/{loan}', lines: true } },
    checks: [{ id: 'terms', reading: 'loan', says: 'Days' }],
  }
  const attempts: Trace[] = []
  const readings: Reading[] = []
  for (const [id, build, purpose] of [['ad3', 'before', 'before'], ['e21', 'after', 'first']] as const) {
    const place = '/loans/' + id
    const scan = { ...complete('scan-' + id, ...build === 'before' ? [] : [pale]), path: place, step: 2 }
    attempts.push({
      id, purpose, build, expectation: 'borrow', readings: ['value-' + id],
      steps: [{ number: 1, result: { outcome: 'done' } }, { number: 2, result: { outcome: 'done', made: { loan: id } } }],
    })
    readings.push({
      id: 'value-' + id, attempt: { id, purpose }, state: 'read', value: '"Days"', build,
      expectation: 'borrow', check: 'terms', person: page.as, place, field: ['terms'], record: '', kept: ['view.png'], scan,
    })
  }
  const facts = { recordings: [recording], attempts, readings }
  expect(introduced(facts)).toEqual({
    introduced: [{ scan: 'scan-e21', violation: 0, before: 'scan-ad3', picture: 'files/e21/view.png' }], gaps: [],
  })
  readings[0]!.scan!.path = '/loans/abc'
  expect(introduced(facts)).toMatchObject({ introduced: [], gaps: [{}] })
  // The collection and the newly created item happen to have the same key in one build.
  readings[0]!.scan!.path = '/accounts/ad3/loans/ad3'
  readings[1]!.scan!.path = '/accounts/ad3/loans/e21'
  expect(introduced(facts).introduced).toHaveLength(1)
})

test('reopening the page between downloads clears earlier clicks only in that tab', () => {
  const recording: Recording = {
    version: 1, expectation: 'borrow', ifBroken: 'Loan details are missing.',
    steps: [action, { as: page.as, do: 'click', role: 'button', name: 'Loan', makes: { name: 'loan', key: 'ID', where: {} } }, action],
    readings: {
      receipt: { as: page.as, file: '{loan}', column: 'Title', link: 'Receipt' },
      copy: { as: page.as, file: '{loan}', column: 'Title', link: 'Copy' },
    },
    readAfter: { receipt: 2, copy: 3 },
    checks: [{ id: 'first', reading: 'receipt', says: 'Atlas' }, { id: 'second', reading: 'copy', says: 'Atlas' }],
  }
  const prior = attempt('before', complete('start'), complete('loan'), complete('back'))
  const current = attempt('after', complete('open'), complete('borrowed'), complete('again'))
  const readings: Reading[] = []
  const facts = { attempts: [prior, current], readings, recordings: [recording] }
  for (const trace of facts.attempts) {
    const { id, purpose, build, expectation } = trace
    const base = {
      attempt: { id, purpose }, build, expectation, person: page.as, place: page.path, record: 'loan 1', field: ['Title'],
    }
    const read = { state: 'read' as const, value: '["Atlas"]', kept: ['loan.csv'] }
    trace.readings.push(id + '-first', id + '-second')
    trace.steps[2]!.result.loaded = true
    readings.push({
      ...base, id: id + '-first', step: 2, check: 'first',
      ...trace === prior ? { state: 'not read', reason: 'Covered' } : { ...read, scan: { ...complete('receipt'), afterDownload: true } },
    }, {
      ...base, ...read, id: id + '-second', step: 3, check: 'second',
      scan: { ...complete(build, ...trace === current ? [pale] : []), afterDownload: true },
    })
  }
  expect(introduced(facts)).toEqual({ introduced: [{ scan: 'after', violation: 0, before: 'before' }], gaps: [] })
  recording.steps[2] = { ...action, tab: 'other' }
  expect(introduced(facts)).toMatchObject({ introduced: [], gaps: [{}] })
})
