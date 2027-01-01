import { expect, test } from 'vitest'
import { crashId, type Method, type Step } from '@vostride/protocol/cases'
import { parseRun, type Case, type Run, type Violation } from '@vostride/protocol/facts'
import { bugs } from './bugs.ts'
import { page } from './identity.ts'

const hash = 'f'.repeat(64)
const words = 'Each room lists the chairs left.'
function empty(id = '1'): Run {
  return {
    version: 1, id, input: 'asked.json', title: 'Count chairs', message: 'Count chairs', decisions: [],
    image: 'sha256:' + hash, rules: 1, elapsedMs: 100,
    builds: { before: { folder: 'builds/before', hash }, after: { folder: 'builds/after', hash: id.repeat(64) } },
    answer: 'works', listFinished: true, lastLook: true,
    expectations: [], recordings: [], attempts: [], readings: [], files: [], cases: [],
    warnings: [], questions: [], oldBugs: [], gaps: [], omissions: [],
  }
}

function previous(run: Run) {
  const { found } = bugs(parseRun(JSON.stringify(run)))
  return found.map(({ identity }, i) => ({ id: 'ticket-' + i, open: true, identity: structuredClone(identity) }))
}

type Place = { path?: string, as?: string, pointer?: string, send?: Method }
function room(run: Run, path: string, title: string, {
  as = 'visitor', pointer = '/chairs', send, after = '1', before = '3', quote = words, ends = path, typed,
}: Place & { after?: string, before?: string, quote?: string, ends?: string, typed?: string } = {}) {
  const key = String(run.recordings.length)
  const sent: Step[] = send ? [{ do: 'request', as, method: send, path, deciding: true }] : []
  if (typed) sent.push({ do: 'open', as, path }, { do: 'type', as, role: 'textbox', name: 'Room', text: typed })
  const steps: Step[] = [...sent, { do: 'request', as, method: 'GET', path, result: 'list' }]
  const subject = { expectation: 'e' + key, check: 'c' + key }
  run.expectations.push({
    version: 1, id: subject.expectation, says: words, basis: 'existing', writtenBy: 'hand',
    sources: [{ from: 'before', file: 'guide/rooms.md', words: quote, line: 2, through: 2 }],
  })
  run.recordings.push({
    version: 1, expectation: subject.expectation, ifBroken: title, steps,
    readings: { left: { as, result: 'list', field: 'body', pointer } },
    checks: [{ id: subject.check, reading: 'left', equals: '3' }],
  })
  for (const purpose of ['first', 'again', 'before'] as const) {
    const id = purpose + key
    const build = purpose === 'before' ? 'before' : 'after'
    const reading = 'read-' + id
    run.attempts.push({
      ...subject, id, build, purpose, readings: [reading],
      steps: steps.map((_, i) => ({ number: i + 1, result: { outcome: 'done', status: 200 } })),
    })
    run.readings.push({
      ...subject, id: reading, attempt: { id, purpose }, build, person: as, place: 'GET ' + ends, record: 'result list',
      field: ['body'], state: 'read', value: JSON.stringify(build === 'after' ? after : before),
    })
  }
  const proof = { ...subject, title, tried: 2, before: ['read-before' + key], restsOn: ['read-first' + key, 'read-again' + key] }
  const item: Case = after === '3' ? { ...proof, answer: 'works', failed: 0 } :
    { ...proof, answer: 'broken', failed: 2, old: false, failing: run.builds.after }
  run.cases.push(item)
  if (item.answer === 'broken') run.answer = 'broken'
  return item
}

test('the same sentence can be broken at two addresses even after every title and check ID changes', () => {
  const first = empty()
  room(first, '/loft', 'The loft is full')
  room(first, '/hall', 'Two places missing downstairs')
  const next = empty('2')
  room(next, '/hall', 'Bad total in the hall', { quote: 'Each room lists\nthe chairs left.' })
  room(next, '/loft', 'Wrong count upstairs')
  room(next, '/hall', 'The room width is missing', { quote: 'Every room lists its width.' })
  const { found, fixed, untried } = bugs(parseRun(JSON.stringify(next)), previous(first))
  expect(found.map(b => b.id)).toEqual(['ticket-1', 'ticket-0', undefined])
  expect(fixed).toEqual([])
  expect(untried).toEqual([])
  expect(found[0]!.bug).toEqual({
    kind: 'behavior', title: 'Bad total in the hall', text: expect.stringContaining('visitor sends GET /hall'),
  })
})

test('a number stands for a record only in an address, not in the name of an extension', () => {
  expect(page('GET /rooms/7/plan')).toBe('GET /rooms/…/plan')
  expect(page('s3 objects')).toBe('s3 objects')
})

test('another record, filter or anchor is the same page, another route is not', () => {
  const first = empty()
  room(first, '/rooms/7?sort=name', 'Too few chairs')
  room(first, '/rooms/0198c2f4-77aa-7c1e-9b57-3f0a4d1e6c22/plan', 'The plan has too few chairs')
  room(first, '/#/loft', 'The loft has too few chairs')
  const next = empty('2')
  room(next, '/rooms/0198d6b1-02cd-7f42-a1f8-90be5ac3d717/plan', 'Chairs missing in the plan')
  room(next, '/rooms/12#chairs', 'The count is wrong')
  room(next, '/rooms', 'The list has the wrong count')
  room(next, '/#/hall', 'The hall has the wrong count')
  expect(bugs(parseRun(JSON.stringify(next)), previous(first)).found.map(b => b.id)).toEqual(['ticket-1', 'ticket-0', undefined, undefined])
})

test.each<[string, Place, Place]>([
  ['action', { send: 'PATCH' }, { send: 'DELETE' }],
  ['person', { as: 'Ari' }, { as: 'Lei' }],
  ['value', { pointer: '/chairs' }, { pointer: '/desks' }],
  ['record', { path: '/rooms/7' }, { path: '/rooms/12' }],
])('two bugs of one sentence that differ only in the %s keep their tickets in any order', (_, one, other) => {
  const first = empty()
  room(first, one.path ?? '/hall', 'The first', one)
  room(first, other.path ?? '/hall', 'The second', other)
  const next = empty('2')
  room(next, one.path ?? '/hall', 'Something is wrong', one)
  room(next, other.path ?? '/hall', 'Something else is wrong', other)
  expect(bugs(parseRun(JSON.stringify(next)), previous(first)).found.map(b => b.id)).toEqual(['ticket-0', 'ticket-1'])
  next.cases = next.cases.toReversed()
  expect(bugs(next, previous(first)).found.map(b => b.id)).toEqual(['ticket-1', 'ticket-0'])
})

test('a bug that comes with the next change is not the one that its old build had', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  const next = empty('2')
  next.builds.before.hash = first.builds.after.hash
  room(next, '/hall', 'The count is gone', { after: '' })
  expect(bugs(parseRun(JSON.stringify(next)), previous(first))).toMatchObject({ found: [{ id: undefined }], untried: ['ticket-0'] })
})

test('one title covers both people, but two titles can distinguish different values from the same request', () => {
  const first = empty()
  room(first, '/hall', 'Off by two', { as: 'Ari' })
  room(first, '/hall', 'Off by two', { as: 'Lei' })
  room(first, '/hall', 'Wrong number of desks', { pointer: '/desks' })
  const known = previous(first)
  expect(known).toHaveLength(2)
  const { bug } = bugs(first).found[0]!
  expect(bug.text).toContain('Ari sends')
  expect(bug.text).toContain('Lei sends')
  expect(bug.text).not.toContain('guide/rooms.md')
  const next = empty('2')
  room(next, '/hall', 'Missing desks', { pointer: '/desks' })
  room(next, '/hall', 'Missing chairs')
  room(next, '/hall', 'Missing tables', { pointer: '/tables' })
  expect(bugs(next, known).found.map(b => b.id)).toEqual(['ticket-1', 'ticket-0', undefined])
})

test('a shared quotation leaves the only match for a second bug free', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  room(first, '/hall', 'Wrong total', { quote: 'All seats count.' })
  const next = empty('2')
  room(next, '/hall', 'Both numbers are wrong')
  next.expectations[0]!.sources.push({ from: 'request', words: 'All seats count.' })
  room(next, '/hall', 'Wrong chairs')
  expect(bugs(next, previous(first)).found.map(b => b.id)).toEqual(['ticket-1', 'ticket-0'])
})

test('a saved check gets its bug before another case with the same words and address', () => {
  const first = empty()
  room(first, '/hall', 'Wrong chairs')
  const next = empty('2')
  next.earlier = 'runs/1'
  const saved = room(next, '/hall', 'Wrong chairs', { ends: '/rooms/hall' })
  saved.previous = { answer: 'broken', run: first.id, failing: first.builds.after.hash }
  room(next, '/hall', 'Other chairs')
  next.cases = next.cases.toReversed()
  expect(bugs(parseRun(JSON.stringify(next), first), previous(first)).found.map(b => b.id)).toEqual([undefined, 'ticket-0'])
})

test('independent searches of identical builds can both start numbering checks at one', () => {
  const first = empty()
  room(first, '/loft', 'Loft')
  const second = empty('2')
  second.builds.after.hash = first.builds.after.hash
  room(second, '/hall', 'Hall')
  const known = [...previous(first), { ...previous(second)[0]!, id: 'hall' }]
  const next = empty('3')
  next.earlier = 'runs/2'
  const saved = room(next, '/hall', 'Still wrong')
  saved.previous = { answer: 'broken', run: '2', failing: second.builds.after.hash }
  const result = bugs(parseRun(JSON.stringify(next), second), known)
  expect(result.found[0]!.id).toBe('hall')
  expect(result.untried).toEqual(['ticket-0'])
})

test('a passing case alone proves nothing, a failing baseline or the saved failure proves the fix', () => {
  const first = empty()
  room(first, '/hall', 'The count is wrong')
  const known = previous(first)
  const next = empty('2')
  room(next, '/hall', 'Count', { after: '3' })
  expect(bugs(parseRun(JSON.stringify(next)), known)).toMatchObject({ fixed: [], untried: ['ticket-0'] })
  // The build from before the bug can only lack what this case needs.
  const changed = empty('3')
  room(changed, '/hall', 'Count', { after: '3', before: '0' })
  expect(bugs(parseRun(JSON.stringify(changed)), known)).toMatchObject({ fixed: [], untried: ['ticket-0'] })
  changed.builds.before.hash = first.builds.after.hash
  expect(bugs(parseRun(JSON.stringify(changed)), known)).toMatchObject({ fixed: ['ticket-0'], untried: [] })
  // The app shows the result on another page, now that it works.
  changed.readings.at(-1)!.place = 'GET /hall/new'
  room(first, '/hall/new', 'The form comes back')
  expect(bugs(parseRun(JSON.stringify(changed)), previous(first))).toMatchObject({ fixed: ['ticket-1'], untried: ['ticket-0'] })
  const fix = empty('4')
  fix.earlier = 'runs/2'
  const saved = room(fix, '/hall', 'Count', { after: '3' })
  saved.previous = { answer: 'could not check', run: '2', failing: first.builds.after.hash, failed: 2, tried: 2 }
  saved.failing = { folder: 'builds/failing/' + first.builds.after.hash, hash: first.builds.after.hash }
  expect(bugs(parseRun(JSON.stringify(fix)), known).fixed).toEqual(['ticket-0'])
  expect(bugs(first, [{ ...known[0]!, open: false }]).found[0]!.id).toBeUndefined()
})

test('the saved failure is fixed even when a different check of that sentence now fails at the same address', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  const next = empty('2')
  next.earlier = 'runs/1'
  const saved = room(next, '/hall', 'Count', { after: '3' })
  const failing = first.builds.after.hash
  saved.previous = { answer: 'broken', run: '1', failing }
  saved.failing = { folder: 'builds/failing/' + failing, hash: failing }
  room(next, '/hall', 'Wrong list', { pointer: '/list' })
  const result = bugs(parseRun(JSON.stringify(next), first), previous(first))
  expect(result.found[0]!.id).toBeUndefined()
  expect(result.fixed).toEqual(['ticket-0'])
})

test.each([
  ['passes', { answer: 'works', failing: '1' }],
  ['still fails', { answer: 'broken', failing: '2' }],
  ['fails in another way', { answer: 'broken', failing: '2', crash: true }],
] as const)('a saved case that holds clears its bug on any page, also if it %s in a check in between', (_, between) => {
  const first = empty()
  // A run hides what was typed if one of its attempts could not type it.
  room(first, '/hall/new', 'The form comes back', { typed: '[private]' })
  const known = previous(first)
  const fix = empty('3')
  fix.earlier = 'runs/2'
  const saved = room(fix, '/hall/new', 'The form comes back', { typed: 'Hall', ends: '/hall', after: '3' })
  const failing = between.failing.repeat(64)
  saved.previous = { ...between, failing, run: '2', failed: 2, tried: 2 }
  saved.failing = { folder: 'builds/failing/' + failing, hash: failing }
  expect(bugs(parseRun(JSON.stringify(fix)), known)).toMatchObject({ fixed: ['ticket-0'], untried: [] })
  // A build that still has the bug can pass by chance.
  fix.builds.after.hash = first.builds.after.hash
  expect(bugs(parseRun(JSON.stringify(fix)), known)).toMatchObject({ fixed: [], untried: ['ticket-0'] })
})

test.each(['type', 'request'])('different inputs to the same %s step can lead to different bugs', kind => {
  function search(run: Run, name: string, after = '1') {
    const item = room(run, '/search', 'Wrong count', { typed: name, ends: '/rooms/' + name, after })
    if (kind === 'request') {
      run.recordings[0]!.steps[1] = { as: 'visitor', do: 'request', method: 'POST', path: '/search', body: { text: name } }
    }
    return item
  }
  const first = empty()
  search(first, 'Hall')
  const known = previous(first)
  const other = empty('2')
  other.builds.after.hash = first.builds.after.hash
  search(other, 'Loft')
  expect(bugs(parseRun(JSON.stringify(other)), known).found[0]!.id).toBeUndefined()

  const fix = empty('3')
  fix.earlier = 'runs/2'
  const saved = search(fix, 'Loft', '3')
  const failing = other.builds.after.hash
  saved.previous = { answer: 'broken', run: '2', failing }
  saved.failing = { folder: 'builds/failing/' + failing, hash: failing }
  expect(bugs(parseRun(JSON.stringify(fix), other), known)).toMatchObject({ fixed: [], untried: ['ticket-0'] })
})

test('a corrected case goes on with the bug of the one that it replaces', () => {
  const first = empty()
  room(first, '/hall/new', 'The form comes back')
  const fix = empty('2')
  fix.earlier = 'runs/1'
  room(fix, '/hall/new', 'The form comes back')
  fix.cases.pop()
  room(fix, '/hall', 'Wrong count')
  fix.expectations.pop()
  fix.recordings[1]!.checks[0]!.replaces = 'c0'
  const run = parseRun(JSON.stringify(fix).replaceAll('"e1"', '"e0"'))
  expect(bugs(run, previous(first)).found.map(b => b.id)).toEqual(['ticket-0'])
})

test('two folders can number the same run and check alike, but a repair only clears what its own case has shown', () => {
  const other = empty()
  room(other, '/loft', 'The width is missing', { quote: 'Every room lists its width.' })
  const fix = empty('2')
  fix.earlier = 'runs/1'
  const saved = room(fix, '/hall', 'Wrong count', { after: '3' })
  const failing = other.builds.after.hash
  saved.previous = { answer: 'broken', run: '1', failing }
  saved.failing = { folder: 'builds/failing/' + failing, hash: failing }
  expect(bugs(parseRun(JSON.stringify(fix)), previous(other))).toMatchObject({ fixed: [], untried: ['ticket-0'] })
})

test('one successful comparison cannot close two tickets, or a grouped failure with a missing check', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  room(first, '/hall', 'Wrong list', { pointer: '/list' })
  const next = empty('2')
  next.builds.before.hash = first.builds.after.hash
  room(next, '/hall', 'Count', { after: '3', before: '1' })
  expect(bugs(next, previous(first))).toMatchObject({ fixed: ['ticket-0'], untried: ['ticket-1'] })
  first.cases[1]!.title = 'Wrong count'
  expect(bugs(next, previous(first))).toMatchObject({ fixed: [], untried: ['ticket-0'] })
})

test('a known bug that both builds have stays open, although the same sentence was repaired elsewhere on the page', () => {
  const first = empty()
  room(first, '/hall', 'Wrong list', { pointer: '/list' })
  const next = empty('2')
  next.builds.before.hash = first.builds.after.hash
  room(next, '/hall', 'Count', { after: '3', before: '1' })
  const item = room(next, '/hall', 'List', { pointer: '/list', before: '1' })
  next.cases.pop()
  next.oldBugs.push({ ...item, old: true })
  next.answer = 'works'
  expect(bugs(parseRun(JSON.stringify(next)), previous(first))).toEqual({ found: [], fixed: [], untried: [] })
})

test('a crash has its own ticket beside the wrong value, even with the same title', () => {
  const run = empty()
  const title = '/hall answered with status 502'
  const item = room(run, '/hall', title)
  for (const id of ['stop1', 'stop2']) {
    run.attempts.push({
      id, expectation: item.expectation, check: item.check, purpose: 'again', build: 'after', readings: [],
      steps: [{ number: 1, result: { outcome: 'done', status: 502 } }],
      failures: [{ id: 'error-' + id, kind: 'response', status: 502, place: '/hall', details: 'Bad gateway', step: 1 }],
    })
  }
  run.cases.push({
    expectation: item.expectation, answer: 'broken', title, old: false, failed: 2, tried: 4, failing: run.builds.after,
    restsOn: ['error-stop1', 'error-stop2'], before: item.before,
  })
  const known = previous(run)
  expect(known).toHaveLength(2)
  run.cases = run.cases.toReversed()
  const { found } = bugs(run, known)
  expect(found.map(b => b.id)).toEqual(['ticket-1', 'ticket-0'])
  expect(found[0]!.bug.text).toContain('HTTP 502 at /hall')

  const fix = empty('2')
  fix.earlier = 'runs/1'
  const checked = room(fix, '/hall', title, { after: '3' })
  const failing = run.builds.after.hash
  checked.failing = { folder: 'builds/failing/' + failing, hash: failing }
  checked.previous = { run: '1', answer: 'broken', failing }
  expect(bugs(parseRun(JSON.stringify(fix)), known)).toMatchObject({ fixed: ['ticket-0', 'ticket-1'], untried: [] })
  const { recordings } = fix
  // Another case that ends on the page of the crash has never shown it.
  fix.recordings = [{ ...recordings[0]!, ifBroken: 'Wrong count' }]
  const elsewhere = parseRun(JSON.stringify(fix))
  for (const reading of elsewhere.readings) reading.place = '/hall'
  expect(bugs(elsewhere, known).untried).toContain('ticket-1')
  fix.recordings = recordings
  // A crash that came only sometimes needs more than one passing replay.
  fix.cases.push({
    expectation: checked.expectation, answer: 'could not check', reason: 'not settled', details: 'It can come back.', restsOn: [],
    failing: checked.failing, previous: { ...checked.previous, crash: true, crashTitle: title, check: checked.check, failed: 2, tried: 4 },
  })
  expect(bugs(parseRun(JSON.stringify(fix)), known)).toMatchObject({ fixed: ['ticket-0'], untried: ['ticket-1'] })
  // A better case can stand for the crash alone, but not while the report leaves the crash open.
  const open = fix.cases.pop()!
  Object.assign(checked.previous, { crash: true })
  const better = parseRun(JSON.stringify(fix).replaceAll('"c0"', '"c1"'))
  better.recordings[0]!.checks[0]!.replaces = crashId('c0', title)
  better.recordings.unshift(run.recordings[0]!)
  // Later repairs only know that it has worked.
  for (const crash of [true, undefined] as const) {
    better.cases[0]!.previous!.crash = crash
    expect(bugs(parseRun(JSON.stringify(better)), known)).toMatchObject({ fixed: ['ticket-1'], untried: ['ticket-0'] })
  }
  better.cases.push(open)
  expect(bugs(parseRun(JSON.stringify(better)), known)).toMatchObject({ fixed: [], untried: ['ticket-0', 'ticket-1'] })
  // A fresh error keeps the ticket open even though it cannot be replaced in this run.
  better.attempts.push(run.attempts.find(t => t.id === 'stop1')!)
  Object.assign(better.cases.at(-1)!, { failed: 1, tried: 5, restsOn: ['error-stop1'] })
  expect(bugs(parseRun(JSON.stringify(better)), known)).toMatchObject({ fixed: [], untried: ['ticket-0', 'ticket-1'] })
  // A crash that came alone stands for its check, which keeps the ticket open in the same way.
  better.recordings[1]!.checks[0]!.replaces = 'c0'
  Object.assign(better.cases.at(-1)!, { check: 'c0', previous: { ...open.previous, check: undefined } })
  expect(bugs(parseRun(JSON.stringify(better)), known)).toMatchObject({ fixed: [], untried: ['ticket-0', 'ticket-1'] })

  // Without the earlier run only the old build still shows it, and the case has nothing of it to compare.
  const next = empty('3')
  next.builds.before.hash = failing
  const { before } = room(next, '/hall', 'Count', { after: '3' })
  before!.length = 0
  next.readings.pop()
  next.attempts.at(-1)!.readings = []
  next.attempts.at(-1)!.failures = [{ id: 'gone', kind: 'response', status: 502, place: '/hall', details: 'Bad gateway', step: 1 }]
  expect(bugs(parseRun(JSON.stringify(next)), known)).toMatchObject({ fixed: ['ticket-1'], untried: ['ticket-0'] })
})

test('two errors of one recording have a ticket each, and both close once it holds', () => {
  const run = empty()
  const { expectation, check, before } = room(run, '/hall', 'Wrong count')
  run.cases.pop()
  for (const status of [502, 503]) {
    run.attempts.push({
      id: 'stop' + status, expectation, check, purpose: 'again', build: 'after', readings: [],
      steps: [{ number: 1, result: { outcome: 'done', status } }],
      failures: [{ id: 'error' + status, kind: 'response', status, place: '/hall', details: 'Unavailable', step: 1 }],
    })
    run.cases.push({
      expectation, answer: 'broken', title: '/hall answered with status ' + status, old: false, failed: 2, seen: 1, tried: 4,
      failing: run.builds.after, restsOn: ['error' + status, 'error' + (1005 - status)], before,
    })
  }
  const known = previous(run)
  const [first, second] = run.cases
  const next = () => bugs(parseRun(JSON.stringify(run)), known)
  expect(next().found.map(b => b.id)).toEqual(['ticket-0', 'ticket-1'])
  run.cases = [second!]
  expect(next()).toMatchObject({ found: [{ id: 'ticket-1' }], fixed: [], untried: ['ticket-0'] })

  const fix = empty('2')
  fix.earlier = 'runs/1'
  const checked = room(fix, '/hall', 'Wrong count', { after: '3' })
  const failing = run.builds.after.hash
  checked.failing = { folder: 'builds/failing/' + failing, hash: failing }
  checked.previous = { run: '1', answer: 'broken', failing, failed: 4, seen: 2, tried: 4, crash: true, crashTitle: first!.title }
  expect(bugs(parseRun(JSON.stringify(fix)), known)).toMatchObject({ found: [], fixed: ['ticket-0', 'ticket-1'], untried: [] })
})

test('only a successful start clears a startup failure', () => {
  const run = empty()
  run.answer = 'broken'
  run.probes = [{ attempt: { id: 'baseline', purpose: 'start' }, build: 'before' }]
  for (const id of ['one', 'two']) {
    const attempt = { id, purpose: 'start' } as const
    run.probes.push({ attempt, build: 'after', stop: {
      attempt, build: 'after', id: 'stop-' + id, cause: 'app', stage: 'start', exitCode: 1, command: ['start'], lastLines: [],
    } })
  }
  run.startup = {
    answer: 'broken', before: ['baseline'], restsOn: ['stop-one', 'stop-two'], failed: 2, tried: 2,
    title: 'Startup failed', details: 'The app ended with exit code 1.',
  }
  const known = previous(run)
  expect(bugs(run, known).found[0]).toMatchObject({ id: 'ticket-0', bug: { kind: 'start' } })
  const next = empty('2')
  expect(bugs(next, known).untried).toEqual(['ticket-0'])
  next.startup = { answer: 'works' }
  expect(bugs(next, known).fixed).toEqual(['ticket-0'])
})

const pale: Violation = { rule: 'color-contrast', text: 'Reserved', target: ['td:nth-child(2)'], actual: 2, required: 4.5 }
function visit(run: Run, as: string, path: string, violations: Violation[], status = 200) {
  const key = String(run.attempts.length)
  for (const build of ['before', 'after'] as const) {
    const id = build + key
    run.attempts.push({
      id, purpose: 'look', build, readings: [], steps: [], looks: [{
        as, id: 'look-' + id, result: { path, text: '', notLoaded: [], scan: {
          id: 'scan-' + id, as, path, state: 'complete', status, violations: build === 'after' ? violations : [],
        } },
      }],
    })
  }
  return { scan: 'scan-after' + key, before: 'scan-before' + key, violation: 0 }
}

test('a moved element keeps its bug until the same people have clean scans of that page', () => {
  const first = empty()
  first.errors = [visit(first, 'Ari', '/desk', [pale]), visit(first, 'Lei', '/desk', [pale])]
  first.answer = 'broken'
  const known = previous(first)
  expect(known).toHaveLength(1)
  const next = empty('2')
  const moved = { ...pale, target: ['td:nth-child(5)'], actual: 3 }
  next.errors = [visit(next, 'Lei', '/desk', [moved])]
  const same = bugs(next, known).found[0]!
  expect(same).toMatchObject({ id: 'ticket-0', bug: { kind: 'accessibility' } })
  const partial = empty('3')
  visit(partial, 'Lei', '/desk', [])
  expect(bugs(partial, [{ ...known[0]!, identity: same.identity }]).untried).toEqual(['ticket-0'])
  const clean = empty('3')
  visit(clean, 'Ari', '/desk', [])
  visit(clean, 'Lei', '/rooms', [])
  visit(clean, 'Lei', '/desk', [], 404)
  expect(bugs(parseRun(JSON.stringify(clean)), known).untried).toEqual(['ticket-0'])
  visit(clean, 'Lei', '/desk', [])
  expect(bugs(clean, known).fixed).toEqual(['ticket-0'])
  clean.warnings = [visit(clean, 'Lei', '/desk', [moved])]
  expect(bugs(parseRun(JSON.stringify(clean)), known)).toEqual({ found: [], fixed: [], untried: [] })
})

test('a new failure on a different page element is not the old error at a different position', () => {
  const first = empty()
  const one = { ...pale, target: ['#price'], ancestry: 'tr > td:nth-of-type(2)' }
  const another = { ...pale, target: ['#seat'], ancestry: 'tr > td:nth-of-type(3)' }
  first.errors = [visit(first, 'Ari', '/desk', [one, another])]
  first.errors.push({ ...first.errors[0]!, violation: 1 })
  expect(previous(first)).toHaveLength(2)
})

test('old bugs, questions and unfinished cases produce no tickets', () => {
  const run = empty()
  const item = room(run, '/hall', 'Count')
  run.oldBugs = [{ ...item, old: true }]
  run.cases = [{ expectation: item.expectation, answer: 'could not check', reason: 'stopped', details: 'Stopped.', restsOn: [] }]
  run.questions = [{ expectation: item.expectation, question: 'Is this right?', restsOn: item.restsOn }]
  run.answer = 'could not check'
  expect(bugs(parseRun(JSON.stringify(run))).found).toEqual([])
})

test('quoted app text cannot end the Markdown block, send a command or hide the steps in a long report', () => {
  const run = empty()
  const title = '\u001b[31mCount\u001b[0m\n' + '🪑'.repeat(300)
  room(run, '/hall', title, { quote: 'New\n```\n/close\n@sam\n\u0007\u202e', after: 'x'.repeat(50_000) })
  const { bug } = bugs(parseRun(JSON.stringify(run))).found[0]!
  expect(bug.title).toMatch(/^Count 🪑+…$/u)
  expect(bug.title.length).toBeLessThanOrEqual(200)
  expect(bug.text.length).toBeLessThanOrEqual(30_000)
  expect(bug.text.match(/^ {0,3}`{3,}/gm)).toHaveLength(2)
  expect(bug.text).toContain('/close')
  expect(bug.text).toContain('@sam')
  expect(bug.text).toContain('visitor sends GET /hall')
  expect(bug.text).not.toMatch(/runs\/|rooms\.md|[\u0007\u202e]/)
})

test('stack traces and saved file paths stay local while the address of the page stays readable', () => {
  const run = empty()
  room(run, '/app/hall', 'Check @host', {
    quote: 'From file:///tmp/page.js and runs/7/files/sample/picture.png', after: 'See\u00a0runs/7/files/sample/plan.pdf',
  })
  const { text, title } = bugs(parseRun(JSON.stringify(run))).found[0]!.bug
  expect(title).not.toContain('@host')
  expect(text).not.toMatch(/page\.js|picture\.png|plan\.pdf/)
  expect(text).toContain('See\\u00a0[file]')
  expect(text).toContain('GET /app/hall')
})
