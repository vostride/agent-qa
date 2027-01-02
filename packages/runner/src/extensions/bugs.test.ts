import { expect, test } from 'vitest'
import { crashId, type Method, type Step } from '@vostride/protocol/cases'
import { parseRun, type Case, type Run, type Violation } from '@vostride/protocol/facts'
import { savedRun } from '../../../../tests/saved-run.ts'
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
  // The search for related cases can add a source to the promise.
  next.expectations[0]!.sources.push({ from: 'fix', words: 'Include every chair.' })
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
  const saved = room(fix, '/hall', 'The count is wrong', { after: '3' })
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
  const saved = room(next, '/hall', 'Wrong count', { after: '3' })
  const failing = first.builds.after.hash
  saved.previous = { answer: 'broken', run: '1', failing }
  saved.failing = { folder: 'builds/failing/' + failing, hash: failing }
  room(next, '/hall', 'Wrong list', { pointer: '/list' })
  const known = previous(first)
  expect(bugs(parseRun(JSON.stringify(next), first), known)).toMatchObject({ found: [{ id: undefined }], fixed: ['ticket-0'] })
  // Half a fix had turned the wrong count into an error.
  next.earlier = 'runs/2'
  saved.previous = { ...saved.previous, run: '2', failed: 2, tried: 2, crash: true, crashTitle: 'GET /hall answered with status 503' }
  expect(bugs(parseRun(JSON.stringify(next)), known)).toMatchObject({ found: [{ id: undefined }], fixed: ['ticket-0'] })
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

function replay(run: Run, first: Run, title: string, options: Place = {}) {
  run.earlier = 'runs/' + first.id
  const item = room(run, '/hall', title, { after: '3', ...options })
  const failing = first.builds.after.hash
  item.previous = { run: first.id, answer: 'broken', failing, failed: 2, tried: 2 }
  item.failing = { folder: 'builds/failing/' + failing, hash: failing }
  return item
}

test('a passing neighbour cannot take the ticket of an open case after its own ticket closed', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  room(first, '/hall', 'Missing chairs', { pointer: '/available' })
  const fix = empty('2')
  const pass = replay(fix, first, 'Wrong count')
  const other = replay(fix, first, 'Missing chairs', { pointer: '/available' })
  fix.cases[1] = { ...other, answer: 'could not check', reason: 'not settled', details: 'One attempt was interrupted.' }
  fix.answer = 'could not check'
  const known = previous(first)
  const partial = bugs(parseRun(JSON.stringify(fix)), known)
  expect(partial.fixed).toEqual(['ticket-0'])
  expect(partial.proof.get('ticket-0')).toEqual(pass.restsOn)
  const again = bugs(fix, [{ ...known[0]!, open: false }, known[1]!])
  expect(again.fixed).toEqual([])
  expect(again.untried).toEqual(['ticket-1'])
  expect(again.reasons.get('ticket-1')).toEqual({ case: 1, text: 'One attempt was interrupted.' })
})

test('rediscovery updates one matching check without dropping another person under the same title', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count', { as: 'Ari' })
  room(first, '/hall', 'Wrong count', { as: 'Lei' })
  const next = empty('2')
  room(next, '/hall', 'Wrong total', { as: 'Ari', send: 'POST' })
  const [again] = bugs(next, previous(first)).found
  expect(again!.id).toBe('ticket-0')
  const known = [{ id: again!.id!, identity: structuredClone(again!.identity), open: true }]
  const fix = empty('3')
  const one = replay(fix, next, 'Wrong total', { as: 'Ari', send: 'POST' })
  expect(bugs(fix, known).untried).toEqual(['ticket-0'])
  const two = replay(fix, next, 'Wrong count', { as: 'Lei' })
  two.previous!.failing = first.builds.after.hash
  two.failing = { hash: first.builds.after.hash, folder: 'builds/failing/' + first.builds.after.hash }
  const complete = bugs(parseRun(JSON.stringify(fix)), known)
  expect(complete.fixed).toEqual(['ticket-0'])
  expect(complete.proof.get('ticket-0')).toEqual([...one.restsOn, ...two.restsOn])
})

test('another recording that shows the same bug cannot displace its still open original', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  const next = empty('2')
  const prior = replay(next, first, 'Wrong count')
  next.cases[0] = { ...prior, answer: 'could not check', reason: 'not settled', details: 'The control passed.' }
  room(next, '/hall', 'Still wrong', { send: 'PATCH' })
  const [again] = bugs(next, previous(first)).found
  expect(again!.id).toBe('ticket-0')
  const known = [{ id: again!.id!, identity: again!.identity, open: true }]
  const fix = empty('3')
  const original = replay(fix, next, 'Wrong count')
  original.previous!.answer = 'could not check'
  original.previous!.failing = first.builds.after.hash
  original.failing = { hash: first.builds.after.hash, folder: 'builds/failing/' + first.builds.after.hash }
  replay(fix, next, 'Still wrong', { send: 'PATCH' })
  fix.cases[0] = { ...original, answer: 'could not check', reason: 'not settled', details: 'The control passed.' }
  expect(bugs(fix, known).untried).toEqual(['ticket-0'])
  fix.cases[0] = original
  expect(bugs(fix, known).fixed).toEqual(['ticket-0'])
})

test('a fresh comparison must show the affected field and person on an old build that has the bug', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  const known = previous(first)
  for (const other of [{ pointer: '/desks' }, { as: 'Lei' }, { typed: 'Atrium' }, { quote: 'Every room has chairs.' }]) {
    const fix = empty('2')
    fix.builds.before.hash = first.builds.after.hash
    room(fix, '/hall', 'Count', { after: '3', before: '1', ...other })
    expect(bugs(fix, known).fixed).toEqual([])
  }
  const fix = empty('2')
  const pass = room(fix, '/hall', 'Total seats', { after: '3', before: '1' })
  expect(bugs(fix, known).fixed).toEqual([])
  fix.builds.before.hash = first.builds.after.hash
  expect(bugs(fix, known).proof.get('ticket-0')).toEqual(pass.restsOn)
  fix.stop = 'stopped'
  expect(bugs(fix, known).untried).toEqual(['ticket-0'])
})

test('a count that still fails leaves the ticket of a repaired one alone, on the next commit and in a repair', () => {
  const first = empty()
  room(first, '/hall', 'The chairs are wrong')
  const known = previous(first)
  const failing = first.builds.after.hash
  const check = (run: Run) => bugs(parseRun(JSON.stringify(run)), known)
  // Another search types a name before it counts the same chairs, so its case proves nothing about the first one.
  const next = (was: string) => {
    const run = empty('2')
    run.builds.before.hash = failing
    room(run, '/hall', 'Chairs', { after: '3', before: was, typed: 'Hall' })
    const tables = room(run, '/hall', 'Tables', { pointer: '/tables', before: '1' })
    run.cases.pop()
    run.oldBugs.push({ ...tables, old: true })
    run.answer = 'works'
    return check(run)
  }
  expect(next('1')).toMatchObject({ found: [], fixed: [], untried: ['ticket-0'] })
  // A case that both builds pass has not shown that anything was repaired.
  expect(next('3')).toMatchObject({ found: [], fixed: [], untried: [] })

  const fix = empty('3')
  fix.earlier = 'runs/9'
  const saved = room(fix, '/hall', 'Chairs', { after: '3', typed: 'Hall' })
  saved.previous = { answer: 'broken', run: '9', failing, failed: 2, tried: 2 }
  saved.failing = { folder: 'builds/failing/' + failing, hash: failing }
  room(fix, '/hall', 'Tables', { pointer: '/tables' })
  expect(check(fix)).toMatchObject({ found: [{ id: undefined }], fixed: [], untried: ['ticket-0'] })
  // A repaired crash says nothing about the wrong value.
  saved.previous.crashTitle = 'GET /hall answered with status 503'
  expect(check(fix).found[0]!.id).toBe('ticket-0')
  // The same count still fails after another input.
  saved.previous.crashTitle = undefined
  room(fix, '/hall', 'Chairs after a change', { typed: 'Porch' })
  expect(check(fix).found.map(b => b.id)).toEqual([undefined, 'ticket-0'])
})

test('a ticket for two people stays with the one who still sees the bug', () => {
  const first = empty()
  for (const as of ['visitor', 'staff']) room(first, '/rooms/7', 'The chairs are wrong', { as })
  const next = empty('2')
  next.builds.before.hash = first.builds.after.hash
  room(next, '/rooms/7', 'Chairs', { after: '3', before: '1', typed: 'Seven' })
  const item = room(next, '/rooms/12', 'Chairs', { as: 'staff', before: '1' })
  next.cases.pop()
  next.oldBugs.push({ ...item, old: true })
  next.answer = 'works'
  expect(bugs(parseRun(JSON.stringify(next)), previous(first))).toMatchObject({ found: [], fixed: [], untried: [] })
})

test('a failure and a pass on identical builds cannot prove a repair', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  const fix = empty('2')
  room(fix, '/hall', 'Wrong count', { before: '1', after: '3' })
  fix.builds.before.hash = fix.builds.after.hash
  expect(bugs(parseRun(JSON.stringify(fix)), previous(first)).fixed).toEqual([])
})

test('a case closes its bug when another change came before the repair, even if the first run hid what was typed', () => {
  const first = empty()
  // The build without the bug had no such field yet.
  room(first, '/hall/new', 'The form comes back', { typed: '[private]' })
  const known = previous(first)
  const other = empty('2')
  other.builds.before.hash = first.builds.after.hash
  const item = room(other, '/hall/new', 'The form comes back', { typed: 'Hall', before: '1' })
  other.cases.pop()
  other.oldBugs.push({ ...item, old: true })
  other.answer = 'works'
  expect(bugs(parseRun(JSON.stringify(other)), known)).toMatchObject({ found: [], fixed: [] })
  const fix = empty('3')
  fix.builds.before.hash = other.builds.after.hash
  const pass = room(fix, '/hall/new', 'The form comes back', { typed: 'Hall', before: '1', after: '3' })
  expect(bugs(parseRun(JSON.stringify(fix)), known).proof.get('ticket-0')).toEqual(pass.restsOn)
})

test('a check cannot use the pass or the failed comparison of a different reading in the same recording', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  const fix = empty('2')
  fix.builds.before.hash = first.builds.after.hash
  const item = room(fix, '/hall', 'Count', { after: '3' })
  const recording = fix.recordings[0]!
  recording.readings.desks = { as: 'visitor', result: 'list', field: 'body', pointer: '/desks' }
  recording.checks.push({ id: 'desks', reading: 'desks', equals: '3' })
  for (const reading of [...fix.readings]) {
    const other = { ...reading, id: 'desks-' + reading.id, check: 'desks', value: reading.build === 'before' ? '"1"' : '"3"' }
    fix.attempts.find(t => t.id === reading.attempt.id)!.readings.push(other.id)
    fix.readings.push(other)
  }
  fix.cases.push({ ...item, check: 'desks', restsOn: item.restsOn.map(id => 'desks-' + id), before: ['desks-read-before0'] })
  expect(bugs(parseRun(JSON.stringify(fix)), previous(first)).fixed).toEqual([])
})

test.each([true, false])('changing a room and deleting it can lead to the same wrong count (deciding %s)', deciding => {
  const first = empty()
  room(first, '/hall', 'Wrong count', { send: 'PATCH' })
  room(first, '/hall', 'Wrong count after deletion', { send: 'DELETE' })
  function mark(run: Run) {
    for (const { steps } of run.recordings) {
      const action = steps[0]!
      if (!deciding && 'deciding' in action) delete action.deciding
    }
  }
  mark(first)
  const fix = empty('2')
  fix.builds.before.hash = first.builds.after.hash
  room(fix, '/hall', 'Correct count', { send: 'DELETE', after: '3', before: '1' })
  mark(fix)
  expect(bugs(parseRun(JSON.stringify(fix)), previous(first)).fixed).toEqual(['ticket-1'])
  room(fix, '/hall', 'Correct count', { send: 'PATCH', after: '3', before: '1' })
  mark(fix)
  expect(bugs(parseRun(JSON.stringify(fix)), previous(first)).fixed).toEqual(['ticket-0', 'ticket-1'])
})

test('reusing a run number does not make a replay of another build the saved case', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  const other = structuredClone(first)
  other.builds.after.hash = 'b'.repeat(64)
  const fix = empty('2')
  replay(fix, other, 'Wrong count')
  const result = bugs(parseRun(JSON.stringify(fix)), previous(first))
  expect(result.fixed).toEqual([])
  expect(result.reasons.get('ticket-0')?.case).toBe(0)
})

test('a replay can keep its source and gain another while a separate bug ends the search before final review', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  const fix = empty('2')
  replay(fix, first, 'Wrong count')
  fix.expectations[0]!.sources.push({ from: 'fix', words: 'Include every chair.' })
  room(fix, '/attic', 'Missing seats')
  fix.lastLook = false
  expect(bugs(parseRun(JSON.stringify(fix)), previous(first)).fixed).toEqual(['ticket-0'])
  fix.expectations[0]!.sources.shift()
  expect(bugs(fix, previous(first)).fixed).toEqual([])
})

test('a reviewed replacement must reproduce the intermittent wrong value on the saved failing build', () => {
  const first = empty()
  const broken = room(first, '/hall', 'Wrong count')
  for (let i = 1; i <= 3; i++) {
    const id = 'enough' + i
    first.attempts.push({ ...first.attempts[1]!, id, readings: ['ok' + i] })
    first.readings.push({ ...first.readings[1]!, state: 'read', value: '"3"', id: 'ok' + i, attempt: { id, purpose: 'again' } })
  }
  broken.tried = 5
  const known = previous(first)
  const fix = empty('3')
  fix.earlier = 'runs/2'
  room(fix, '/hall', 'Wrong count')
  fix.cases.pop()
  fix.answer = 'works'
  fix.attempts = []
  fix.readings = []
  const item = room(fix, '/hall', 'Count after sorting', { send: 'PATCH', after: '3' })
  fix.expectations.pop()
  fix.recordings[1]!.checks[0]!.replaces = 'c0'
  // The intermediate repair showed it once more. The verdict saved that build for the controls.
  const failing = '2'.repeat(64)
  item.previous = { run: '2', answer: 'could not check', failing, inherited: true, failed: 1, tried: 5 }
  item.failing = { hash: failing, folder: 'builds/failing/' + failing }
  const control = 'on the failing build'
  item.control = control
  for (let i = 1; i <= 5; i++) {
    const attempt = { id: 'old' + i, purpose: 'control', control } as const
    const id = 'wrong' + i
    fix.attempts.push({ ...fix.attempts[0]!, ...attempt, build: 'failing', failing, readings: [id] })
    fix.readings.push({ ...fix.readings[0]!, id, attempt, build: 'failing', state: 'read', value: '"1"' })
    item.restsOn.push(id)
  }
  const run = parseRun(JSON.stringify(fix).replaceAll('"e1"', '"e0"'))
  expect(bugs(run, known).fixed).toEqual([])
  run.replacements = [{ expectation: 'e0', check: 'c1', answer: 'whole', why: 'Sorting still counts the same chairs.' }]
  expect(bugs(parseRun(JSON.stringify(run)), known).proof.get('ticket-0')).toEqual(item.restsOn)
  const last = run.attempts.at(-1)!
  last.failing = first.builds.after.hash
  expect(bugs(run, known).fixed).toEqual([])
  last.failing = failing
  Object.assign(run.readings.at(-1)!, { value: '"3"' })
  expect(bugs(run, known).fixed).toEqual([])
})

test.each([1, 2])('a better case closes the bug of each case that it goes back to, here %i', failed => {
  // Each recording corrects the one before, and only the last has a case.
  function corrections(id: string, sends: (Method | undefined)[], after: string) {
    const run = empty(id)
    for (const [i, send] of sends.entries()) {
      run.cases = []
      room(run, '/hall', 'Wrong count', { send, after })
      if (i) run.recordings[i]!.checks[0]!.replaces = 'c' + (i - 1)
    }
    run.expectations.splice(1)
    return parseRun(JSON.stringify(run).replaceAll(/"e\d"/g, '"e0"'))
  }
  const sends = [undefined, 'PATCH', 'PUT'] as const
  // Half a fix can leave the first case open, or also the one that corrected it.
  const half = corrections('1', sends.slice(0, failed), '1')
  const known = previous(half)
  const fix = corrections('2', [...sends], '3')
  const item = fix.cases[0]!
  const failing = half.builds.after.hash
  const control = 'on the failing build'
  const attempt = { id: 'old', purpose: 'control', control } as const
  fix.earlier = 'runs/1'
  Object.assign(item, { control, failing: { folder: 'builds/failing/' + failing, hash: failing } })
  item.previous = { run: '1', answer: 'broken', failing, inherited: true, failed: 2, tried: 2 }
  fix.attempts.push({ ...fix.attempts.at(-1)!, ...attempt, build: 'failing', failing, readings: ['wrong'] })
  fix.readings.push({ ...fix.readings.at(-1)!, id: 'wrong', attempt, build: 'failing', state: 'read', value: '"1"' })
  item.restsOn.push('wrong')
  fix.replacements = [{ expectation: 'e0', check: 'c2', answer: 'whole', why: 'It still counts the same chairs.' }]
  expect(bugs(parseRun(JSON.stringify(fix)), known).proof.get('ticket-0')).toEqual(item.restsOn)
  // A correction of a single error says nothing about the count.
  fix.recordings[failed]!.checks[0]!.replaces = crashId('c' + (failed - 1), '/hall answered with status 503')
  expect(bugs(fix, known).fixed).toEqual([])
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
  expect(bugs(parseRun(JSON.stringify(next)), previous(first))).toEqual({
    found: [], fixed: [], untried: [], proof: new Map(), reasons: new Map(),
  })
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
  expect(bugs(parseRun(JSON.stringify(fix)), known)).toMatchObject({ fixed: ['ticket-0'], untried: ['ticket-1'] })
  const { recordings } = fix
  // Another case that ends on the page of the crash has never shown it.
  fix.recordings = [{ ...recordings[0]!, ifBroken: 'Wrong count', steps: [{ do: 'request', as: 'visitor', method: 'GET', path: '/other', result: 'list' }] }]
  const elsewhere = parseRun(JSON.stringify(fix))
  for (const reading of elsewhere.readings) reading.place = '/hall'
  expect(bugs(elsewhere, known).untried).toContain('ticket-1')
  fix.recordings = recordings
  // An occasional crash needs a control that reproduces that error.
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
  better.cases[0]!.previous = { ...checked.previous, answer: 'works', control: 'on the failing build' }
  expect(bugs(parseRun(JSON.stringify(better)), known).fixed).toEqual([])
  better.replacements = [{ expectation: checked.expectation, check: 'c1', answer: 'whole', why: 'The same request still runs.' }]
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
  Object.assign(better.cases[0]!.previous!, { crash: true, crashTitle: title })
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
  expect(bugs(parseRun(JSON.stringify(next)), known).fixed).toEqual([])
  const one = next.attempts.at(-1)!
  for (let i = 1; i < 5; i++) next.attempts.push({ ...one, id: 'try' + i, failures: [{ ...one.failures![0]!, id: 'gone' + i }] })
  expect(bugs(parseRun(JSON.stringify(next)), known)).toMatchObject({ fixed: ['ticket-1'], untried: ['ticket-0'] })
})

test('two errors of one recording have a ticket each, and both close once it holds', () => {
  const run = empty()
  const { expectation, check, before } = room(run, '/hall', 'Wrong count')
  run.cases.pop()
  run.readings = run.readings.filter(r => r.build === 'before')
  run.attempts = run.attempts.filter(t => t.build === 'before')
  for (const status of [502, 503]) {
    run.attempts.push({
      id: 'stop' + status, expectation, check, purpose: 'again', build: 'after', readings: [],
      steps: [{ number: 1, result: { outcome: 'done', status } }],
      failures: [{ id: 'error' + status, kind: 'response', status, place: '/hall', details: 'Unavailable', step: 1 }],
    })
    run.cases.push({
      expectation, answer: 'broken', title: '/hall answered with status ' + status, old: false, failed: 2, seen: 1, tried: 2,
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
  checked.previous = { run: '1', answer: 'broken', failing, failed: 2, seen: 1, tried: 2, crash: true, crashTitle: first!.title }
  expect(bugs(parseRun(JSON.stringify(fix)), known)).toMatchObject({ found: [], fixed: ['ticket-0', 'ticket-1'], untried: [] })
})

function outage(id = '1', place = '/hall', status = 500) {
  const first = empty(id)
  const item = room(first, place, 'Wrong count')
  for (const trace of first.attempts.filter(t => t.build === 'after')) {
    trace.readings = []
    trace.failures = [{ id: 'error-' + trace.id, kind: 'response', status, place, details: 'Unavailable', step: 1 }]
  }
  first.readings = first.readings.filter(r => r.build === 'before')
  item.title = `${place} answered with status ${status}`
  item.restsOn = ['error-first0', 'error-again0']
  return first
}

test('the same error at another record keeps its ticket, and another status gets its own', () => {
  const known = previous(outage('1', '/rooms/7'))
  const [found] = bugs(outage('2', '/rooms/12'), known).found
  expect(found!.id).toBe('ticket-0')
  expect(found!.identity).toMatchObject({ error: '/rooms/12 answered with status 500', checks: [{ address: '/rooms/12' }] })
  expect(bugs(outage('2', '/rooms/12', 503), known).found.map(b => b.id)).toEqual([undefined])
  expect(bugs(outage('2', '/rooms'), known).found.map(b => b.id)).toEqual([undefined])
})

test('a search that stops the app with another exit code gets its own ticket', () => {
  function stopped(place: string, exitCode: number) {
    const run = outage('1', place)
    for (const trace of run.attempts) {
      if (trace.build !== 'after') continue
      trace.failures = [{ id: 'error-' + trace.id, kind: 'exit', exitCode, lastLines: [], details: 'Stopped.', step: 1 }]
    }
    run.cases[0]!.title = 'The app stopped with exit code ' + exitCode
    return parseRun(JSON.stringify(run))
  }
  const known = previous(stopped('/hall', 1))
  expect(bugs(stopped('/loft', 1), known).found[0]!.id).toBe('ticket-0')
  expect(bugs(stopped('/loft', 2), known).found[0]!.id).toBeUndefined()
})

test('an error that is gone at one record and still there at another keeps its ticket', () => {
  const first = outage('1', '/rooms/7')
  const next = outage('2', '/rooms/12')
  next.builds.before.hash = first.builds.after.hash
  next.oldBugs.push({ ...next.cases.pop() as Extract<Case, { answer: 'broken' }>, old: true })
  const repaired = room(next, '/rooms/7', 'Chairs', { after: '3', typed: 'Seven' })
  const [failure] = first.attempts[0]!.failures!
  Object.assign(next.attempts.at(-1)!, { readings: [], failures: [{ ...failure, id: 'error-before1' }] })
  next.readings.pop()
  repaired.before = []
  expect(bugs(next, previous(first))).toMatchObject({ found: [], fixed: [], untried: [] })
})

test('a passing correction leaves the original check’s unresolved error open', () => {
  const first = outage()
  const title = first.cases[0]!.title!
  const original = structuredClone(first.recordings[0]!)
  original.checks[0]!.id = 'seats'
  const fix = empty('2')
  const pass = replay(fix, first, 'Wrong count')
  Object.assign(pass.previous!, { crash: true, crashTitle: title })
  for (const run of [first, fix]) {
    run.recordings[0]!.checks[0]!.replaces = crashId('seats', title)
    run.recordings.unshift(original)
  }
  const known = previous(first)
  const failing = 'a'.repeat(64)
  const details = 'One good replay does not show that this is gone.'
  fix.cases.push({
    expectation: pass.expectation, answer: 'could not check', reason: 'not settled', details, restsOn: [],
    failing: { folder: 'builds/failing/' + failing, hash: failing },
    previous: { run: first.id, answer: 'could not check', check: 'seats', crash: true, crashTitle: title, failing, failed: 1, tried: 5 },
  })
  fix.answer = 'could not check'
  const result = bugs(parseRun(JSON.stringify(fix)), known)
  expect(result.fixed).toEqual([])
  expect(result.reasons.get('ticket-0')).toEqual({ case: 1, text: details })
  fix.cases[1]!.previous!.crashTitle = '/hall answered with status 503'
  expect(bugs(fix, known).fixed).toEqual(['ticket-0'])

  // If the original itself now fails, it takes over without duplicating the correction.
  const seats = (run: Run) => parseRun(JSON.stringify(run).replaceAll('"c0"', '"seats"'))
  const again = seats(outage('3'))
  const [found] = bugs(again, known).found
  expect(found!.id).toBe('ticket-0')
  const repaired = empty('4')
  replay(repaired, again, 'Wrong count')
  expect(bugs(seats(repaired), [{ ...known[0]!, identity: found!.identity }]).fixed).toEqual(['ticket-0'])
})

test('a confirmed outage survives an inconclusive reading and closes when its own case passes', () => {
  const first = outage()
  const known = previous(first)
  const fix = empty('3')
  const saved = room(fix, '/hall', 'Wrong count', { after: '3' })
  for (const run of ['1', '2']) {
    fix.earlier = 'runs/' + run
    saved.previous = { run, answer: 'could not check', unconfirmed: true }
    if (run === '2') {
      const failing = '2'.repeat(64)
      Object.assign(saved.previous, { failing, failed: 1, tried: 5 })
      saved.failing = { folder: 'builds/failing/' + failing, hash: failing }
    }
    expect(bugs(parseRun(JSON.stringify(fix)), known).fixed).toEqual(['ticket-0'])
  }
})

test('a command with no reading needs a successful exit even when the same recording also met a 503', () => {
  const first = savedRun()
  const item = first.cases[0]!
  first.cases = [item]
  const title = '/outbox answered with status 503'
  for (const id of ['busy', 'busyAgain']) {
    first.attempts.push({
      id, expectation: item.expectation, check: item.check, purpose: 'again', build: 'after', readings: [],
      steps: [{ number: 1, result: { outcome: 'done', status: 503 } }],
      failures: [{ id: 'down-' + id, kind: 'response', status: 503, place: '/outbox', details: 'Unavailable', step: 1 }],
    })
  }
  first.cases.push({
    expectation: item.expectation, answer: 'broken', title, old: false, failed: 2, tried: 4,
    failing: first.builds.after, restsOn: ['down-busy', 'down-busyAgain'], before: item.before,
  })
  const known = previous(first)
  expect(known).toHaveLength(2)
  const fix = empty('6')
  fix.earlier = 'runs/' + first.id
  fix.expectations = [first.expectations[0]!]
  fix.recordings = [first.recordings[0]!]
  const attempt = { id: 'corrected', purpose: 'first' } as const
  const command = { ...first.attempts[0]!.commands![0]!, id: 'exit' }
  const reading = { ...first.readings[0]!, attempt, build: 'after', id: 'delivered' } as const
  fix.readings = [reading]
  fix.attempts = [{ ...attempt, build: 'after', expectation: item.expectation, check: item.check, commands: [command],
    steps: [{ number: 1, result: { outcome: 'done' } }], readings: [reading.id] }]
  const failing = first.builds.after.hash
  fix.cases = [{
    expectation: item.expectation, check: item.check, answer: 'works', restsOn: [reading.id],
    previous: { run: first.id, answer: 'broken', failing }, failing: { hash: failing, folder: 'builds/failing/' + failing },
  }]
  expect(bugs(parseRun(JSON.stringify(fix)), known)).toMatchObject({ fixed: ['ticket-0'], untried: ['ticket-1'] })
  command.exitCode = 3
  expect(bugs(fix, known).fixed).toEqual([])
  command.exitCode = 0
  command.command = 'node jobs/another.mjs'
  expect(bugs(fix, known).fixed).toEqual([])
  delete fix.attempts[0]!.commands
  expect(bugs(fix, known).fixed).toEqual([])
})

test('the same files can be their own repair under another recipe only if they failed every time', () => {
  const first = empty()
  const build = first.builds.after
  build.recipe = 'a'.repeat(64)
  room(first, '/hall', 'Wrong count')
  const [known] = previous(first)
  const fix = { ...empty(), id: '2', earlier: 'runs/1' }
  fix.builds.after.recipe = 'b'.repeat(64)
  const saved = room(fix, '/hall', 'Wrong count', { after: '3' })
  saved.previous = { answer: 'broken', run: '1', failing: build.hash, recipe: build.recipe, failed: 2, tried: 2 }
  saved.failing = { ...build, folder: 'builds/failing/' + build.hash }
  expect(bugs(parseRun(JSON.stringify(fix)), [known!]).fixed).toEqual(['ticket-0'])
  fix.builds.after.recipe = build.recipe
  expect(bugs(parseRun(JSON.stringify(fix)), [known!]).reasons.get('ticket-0')).toEqual({ case: 0, text: 'The build has not changed since it failed.' })
  fix.builds.after.recipe = 'b'.repeat(64)
  const occasional = structuredClone(known!)
  if (occasional.identity.kind === 'behavior') occasional.identity.checks[0]!.bad.tried = 5
  expect(bugs(parseRun(JSON.stringify(fix)), [occasional]).untried).toEqual(['ticket-0'])
})

test('a confirmed failure after a verified repair begins a new occurrence', () => {
  const first = empty()
  room(first, '/hall', 'Wrong count')
  const known = previous(first)
  const fix = empty('2')
  replay(fix, first, 'Wrong count')
  const { fixed } = bugs(fix, known)
  expect(fixed).toEqual(['ticket-0'])
  const next = empty('3')
  next.builds.before.hash = fix.builds.after.hash
  room(next, '/hall', 'Wrong count')
  const again = bugs(next, known.map(row => ({ ...row, open: !fixed.includes(row.id) })))
  expect(again.found.map(bug => bug.id)).toEqual([undefined])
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
  expect(bugs(next, known).untried).toEqual(['ticket-0'])
  next.probes = [{ attempt: { id: 'started', purpose: 'start' }, build: 'after', data: 'seed' }]
  expect(bugs(next, known).untried).toEqual(['ticket-0'])
  delete next.probes[0]!.data
  expect(bugs(next, known).fixed).toEqual(['ticket-0'])
  expect(bugs(next, known).proof.get('ticket-0')).toEqual(['started'])
  next.builds.after.hash = run.builds.after.hash
  expect(bugs(next, known).untried).toEqual(['ticket-0'])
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
  expect(bugs(clean, known).proof.get('ticket-0')).toEqual(['scan-after0', 'scan-after6'])
  clean.warnings = [visit(clean, 'Lei', '/desk', [moved])]
  expect(bugs(parseRun(JSON.stringify(clean)), known)).toEqual({
    found: [], fixed: [], untried: [], proof: new Map(), reasons: new Map(),
  })
})

test('an incomplete scan has no proof even on the right page', () => {
  const first = empty()
  first.answer = 'broken'
  first.errors = [visit(first, 'Ari', '/desk', [pale])]
  const fix = empty('2')
  visit(fix, 'Ari', '/desk', [])
  fix.attempts.at(-1)!.looks![0]!.result.scan = { id: 'scan-after0', state: 'failed', path: '/desk', as: 'Ari', reason: 'Page changed.' }
  const result = bugs(parseRun(JSON.stringify(fix)), previous(first))
  expect(result.untried).toEqual(['ticket-0'])
  expect(result.reasons.get('ticket-0')?.text).toContain('complete scan')
  expect(result.proof.size).toBe(0)
})

test('a stopped run cannot drop a page from the proof needed for a shared accessibility ticket', () => {
  const first = empty()
  first.errors = [visit(first, 'Ari', '/desk', [pale]), visit(first, 'Ari', '/seat', [pale])]
  first.answer = 'broken'
  const interrupted = empty('2')
  interrupted.stop = 'stopped'
  visit(interrupted, 'Ari', '/desk', [])
  interrupted.errors = [visit(interrupted, 'Ari', '/seat', [pale])]
  const [same] = bugs(interrupted, previous(first)).found
  const last = empty('3')
  visit(last, 'Ari', '/seat', [])
  expect(bugs(last, [{ id: same!.id!, identity: same!.identity, open: true }]).untried).toEqual(['ticket-0'])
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
