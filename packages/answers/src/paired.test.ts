import { expect, test } from 'vitest'
import { checksIn, readingKeys, Recording, type Check } from '@vostride/protocol/cases'
import { Run, type Reading, type Trace } from '@vostride/protocol/facts'
import { assess } from './attempts.ts'
import { compareCheck, sameRefusals } from './compare.ts'
import { decide } from './verdict.ts'

const check = { id: 'conflict', reading: 'left', or: 'right', equals: '409', kind: 'number' } satisfies Check
const omit = 'without the deciding step'
const recording = Recording.parse({
  version: 1, expectation: 'lock', ifBroken: 'The second writer is not warned',
  steps: [
    { as: 'dee', do: 'request', method: 'POST', path: '/lock', result: 'first' },
    { as: 'sky', do: 'request', method: 'POST', path: '/lock', result: 'second', deciding: true },
  ],
  readings: { left: { as: 'dee', result: 'first', field: 'status' }, right: { as: 'sky', result: 'second', field: 'status' } },
  checks: [check],
})

test('both names, the comparison and the people must fit the case and its control', () => {
  expect(readingKeys(check)).toEqual(['left', 'right'])
  expect(() => Recording.parse({ ...recording, checks: [{ ...check, or: 'missing' }] })).toThrow('Unknown reading “missing”')
  expect(() => Recording.parse({ ...recording, checks: [{ ...check, or: 'left' }] })).toThrow('two different people')
  const invalid = Recording.safeParse({ ...recording, checks: [{ id: 'missing', reading: 'left', or: 'right', gone: true }] })
  expect(invalid.error?.issues.map(issue => issue.path)).toEqual([['checks', 0, 'gone']])
  const right = { as: 'sky', path: '/locks', column: ['Owner', 'File'] }
  expect(() => Recording.parse({ ...recording, readings: { ...recording.readings, right } })).toThrow('one cell per column')
  const step = { ...recording.steps[1], as: 'dee' }
  for (const control of [{ as: { sky: 'dee' } }, { number: 2, step }]) {
    expect(() => Recording.parse({ ...recording, control })).toThrow('two different people')
  }
  expect(Recording.parse({ ...recording, control: { number: 2, step: { ...step, as: 'cam' } } }).checks).toEqual([check])
})

function observed(key: string, value: unknown, id = 'try', purpose: 'first' | 'again' | 'before' = 'first'): Reading {
  return {
    id: id + '-' + key, attempt: { id, purpose }, build: purpose === 'before' ? 'before' : 'after',
    expectation: recording.expectation, check: check.id, person: recording.readings[key]!.as,
    place: 'POST /lock', step: key === 'left' ? 1 : 2, record: '', field: ['status'], state: 'read', value: JSON.stringify(value),
  }
}

function pair(left: unknown, right: unknown) {
  return new Map([['left', observed('left', left)], ['right', observed('right', right)]])
}

test('exactly one match, with each side using its own type and expanded expectation', () => {
  for (const left of [200, 409]) for (const right of [200, 409]) {
    expect(compareCheck(check, pair(left, right)).result).toBe(left === right ? 'fail' : 'pass')
  }
  const before = new Map([['left', observed('left', 409, 'old', 'before')], ['right', observed('right', '409', 'old', 'before')]])
  const implicit = { ...check, kind: undefined }
  expect(compareCheck(implicit, pair(409, 409), before).result).toBe('pass')
  expect(compareCheck(implicit, pair('409', 409), before).result).toBe('fail')
  const expanded = pair(403, 409)
  for (const r of expanded.values()) r.expected = '403'
  expect(compareCheck({ ...check, equals: '{status}' }, expanded).result).toBe('pass')
})

test('a visible list without the words counts beside a match even when a resource was blocked', () => {
  const notice = { id: check.id, reading: 'left', or: 'right', says: 'Locked' }
  const exact = { ...check, equals: ['Locked'], kind: undefined }
  const blocked = { path: '/edit', notLoaded: [{ kind: 'blocked' as const, origin: 'https://fonts.example.org' }] }
  for (const [a, b] of [[[], ['Locked']], [['Locked'], ['Later']], [[], []]] as const) {
    const values = pair(a, b)
    for (const r of values.values()) r.after = blocked
    for (const rule of [notice, exact]) expect(compareCheck(rule, values).result).toBe(a.length || b.length ? 'pass' : 'unknown')
    // The resource could have kept a message from both of them.
    expect(compareCheck({ ...exact, equals: [] }, values).result).toBe(a.length && b.length ? 'fail' : b.length ? 'pass' : 'unknown')
    // Without the deciding step the same resource was missing, so it isn't what makes the difference.
    const same = new Map([['left', false], ['right', false]])
    expect(compareCheck({ ...exact, equals: [] }, values, undefined, same).result).toBe(!a.length && b.length ? 'pass' : 'fail')
  }
  const partial = pair(['Locked'], [])
  partial.get('right')!.after = blocked
  for (const state of ['not read', 'more than one'] as const) {
    partial.set('right', { ...observed('right', []), state, reason: 'No unique result.' })
    expect(compareCheck(notice, partial).result).toBe('unknown')
  }
  partial.delete('right')
  expect(compareCheck(notice, partial).result).toBe('unknown')
})

function example(rule = check) {
  const subject = { recording: { ...recording, checks: [rule] }, expectation: {
    version: 1 as const, id: 'lock', says: 'Only one writer owns the lock.',
    writtenBy: 'hand' as const, basis: 'existing' as const, sources: [],
  } }
  const run: Run = {
    version: 1, input: 'asked.json', id: '1', title: 'Lock files', message: 'Lock files', image: 'sha256:' + 'c'.repeat(64),
    builds: { before: { folder: 'builds/before', hash: 'a'.repeat(64) }, after: { folder: 'builds/after', hash: 'b'.repeat(64) } },
    rules: 1, elapsedMs: 10, answer: 'could not check', expectations: [subject.expectation], recordings: [subject.recording],
    attempts: [], readings: [], files: [], cases: [], decisions: [], questions: [], oldBugs: [], gaps: [], warnings: [],
    omissions: [], listFinished: true, lastLook: true,
  }
  function play(id: string, purpose: 'first' | 'again' | 'before' | 'control', left: number, right?: number) {
    const attempt = purpose === 'control' ? { id, purpose, control: omit } as const : { id, purpose }
    const build = purpose === 'before' ? 'before' : 'after'
    const trace: Trace = { ...attempt, build, expectation: 'lock', check: check.id, steps: [], readings: [] }
    for (const [i, status] of [left, right].entries()) {
      if (purpose === 'control' && i) continue
      trace.steps.push({ number: i + 1, result: { outcome: 'done', status } })
      if (status === undefined) continue
      const r = { ...observed(i ? 'right' : 'left', status, id), attempt, build } satisfies Reading
      trace.readings.unshift(r.id)
      run.readings.push(r)
    }
    run.attempts.push(trace)
    return trace
  }
  function result() {
    run.cases = assess(subject, run).cases
    run.answer = run.cases[0]!.answer
    return run.cases[0]!
  }
  return { run, play, result }
}

test('omitting a request keeps the other status, whichever was written first in the check', () => {
  for (const rule of [check, { ...check, reading: 'right', or: 'left' }]) {
    const { play, result, run } = example(rule)
    expect(checksIn(run.recordings[0]!, omit)).toEqual([{ id: 'conflict', reading: 'left', equals: '409', kind: 'number' }])
    play('old', 'before', 409, 200)
    play('new', 'first', 200, 409)
    expect(result().next).toEqual([{ purpose: 'control', control: omit, build: 'after' }])
    play('one', 'control', 200)
    expect(result()).toMatchObject({ answer: 'works', tried: 1, control: omit, restsOn: ['new-' + rule.reading, 'one-left'] })
    Run.parse(run)
  }
})

test('two wrong answers count as one trial and the same failure can change hands', () => {
  const { run, play, result } = example()
  play('old', 'before', 201, 200)
  play('new', 'first', 200, 201)
  play('old2', 'before', 201, 200)
  play('new2', 'again', 200, 201)
  expect(result()).toMatchObject({ answer: 'broken', old: true, failed: 2, tried: 2, restsOn: ['new-left', 'new2-left'] })
  Run.parse(run)
  const corrupt = (change: (r: Run) => void) => {
    const copy = structuredClone(run)
    change(copy)
    expect(Run.safeParse(copy).success).toBe(false)
  }
  corrupt(r => { r.readings[3]!.person = 'dee' })
  corrupt(r => { r.readings[3]!.attempt.id = 'new2' })
  corrupt(r => { r.cases[0]!.restsOn[0] = 'new-right' })
  corrupt(r => {
    r.attempts[1]!.readings.shift()
    r.readings.splice(3, 1)
  })
  corrupt(r => {
    r.attempts[0]!.readings.shift()
    r.readings.splice(1, 1)
  })
  corrupt(r => { r.readings[3] = { ...r.readings[3]!, state: 'more than one' } })
})

test('the count of intermittent failures cannot include an attempt with only one answer', () => {
  const { run, play, result } = example()
  for (let i = 0; i < 5; i++) {
    play('old' + i, 'before', 200, 409)
    play('new' + i, i ? 'again' : 'first', 200, i < 2 ? 200 : 409)
  }
  expect(result()).toMatchObject({ answer: 'broken', failed: 2, tried: 5, restsOn: ['new0-left', 'new1-left'] })
  Run.parse(run)
  run.attempts.at(-1)!.readings.shift()
  run.readings.pop()
  expect(() => Run.parse(run)).toThrow('number of trials')
})

test('an incomplete attempt cannot supply the other person’s answer', () => {
  const { play, result } = example()
  play('old', 'before', 409, 200)
  play('new', 'first', 409)
  play('other', 'again', 200, 409)
  expect(result()).toMatchObject({ answer: 'could not check', reason: 'cannot be read', tried: 1 })
})

test('reopening a confirmation requires a whole visit on each cited build', () => {
  const { run } = example()
  function visit(id: string, build: 'before' | 'after') {
    const attempt = { id, purpose: 'look' } as const
    const readings = readingKeys(check).map(key => {
      const { expectation, check: name, ...reading } = observed(key, 200, id)
      run.readings.push({ ...reading, build, attempt })
      return reading.id
    })
    const steps = recording.steps.map((step, i) => ({ number: i + 1, step, result: { outcome: 'done' as const } }))
    run.attempts.push({ ...attempt, build, steps, readings })
    return readings
  }
  const now = visit('now', 'after')
  const other = visit('other', 'after')
  const old = visit('old', 'before')
  const proof = { readings: [...now, ...old] }
  run.validations = [{
    version: 1, word: 'real', expectation: recording.expectation, check: check.id, build: 'after', old: true,
    because: 'Neither build rejects a duplicate.', proof, shown: [...now, ...other, ...old],
  }]
  Run.parse(run)
  proof.readings = [...now, old[0]!]
  expect(() => Run.parse(run)).toThrow('same visit')
  proof.readings = [now[0]!, other[1]!, ...old]
  expect(() => Run.parse(run)).toThrow('same visit')
})

test('only the refusal of the two actions in the check can change hands', () => {
  const { play, result } = example()
  play('old', 'before', 403, 200)
  play('new', 'first', 200, 403)
  play('old2', 'before', 403, 200)
  play('new2', 'again', 200, 403)
  expect(result()).toMatchObject({ answer: 'broken', old: true })
  const setup: Recording = { ...recording, steps: [{ as: 'dee', do: 'open', path: '/' }, ...recording.steps] }
  expect(sameRefusals(setup, check, [403, false, false], [false, false, 403])).toBe(false)
  expect(sameRefusals(setup, check, [false, 403, false], [false, false, 403])).toBe(true)
})

test('of two actions at the same moment the app can refuse either, even if one list shows the result', () => {
  const [first, second] = recording.steps
  const locks = (when?: 'at the same moment') => Recording.parse({
    ...recording, steps: [{ as: 'dee', do: 'open', path: '/' }, first, { ...second, when }],
    readings: { locks: { as: 'dee', path: '/locks', role: 'listitem', all: true } }, checks: [{ id: 'both', reading: 'locks', equals: ['dee', 'sky'] }],
  })
  const same = (setup: Recording, refused: (boolean | number)[]) => sameRefusals(setup, setup.checks[0], [false, 409, false], refused)
  const timed = locks('at the same moment')
  expect(same(timed, [false, false, 409])).toBe(true)
  expect(same(locks(), [false, false, 409])).toBe(false)
  for (const other of [[false, 409, 409], [false, false, false], [409, false, false], [false, false, 403]]) expect(same(timed, other)).toBe(false)
})

test('a setup check using the same two selectors needs both answers of its own', () => {
  const { run, play, result } = example()
  run.recordings[0]!.checks.unshift({ ...check, id: 'ready', given: true })
  for (const trace of [play('old', 'before', 200, 409), play('new', 'first', 409, 200)]) {
    for (const id of [...trace.readings]) {
      const copy = { ...run.readings.find(r => r.id === id)!, check: 'ready', id: id + '-setup' }
      trace.readings.push(copy.id)
      run.readings.push(copy)
    }
  }
  expect(result().next).toEqual([{ purpose: 'control', control: omit, build: 'after' }])
  const other = run.readings.find(r => r.id === 'new-right-setup')!
  expect(other.state).toBe('read')
  if (other.state === 'read') other.value = '409'
  expect(result()).toMatchObject({ answer: 'could not check', reason: 'does not fit', tried: 0 })
  run.attempts[1]!.readings = run.attempts[1]!.readings.filter(id => id !== other.id)
  expect(result()).toMatchObject({ answer: 'could not check', reason: 'cannot be read', tried: 0 })
})

type Shown = string[] | 'nowhere' | 'two'

// Both people open the same page and claim the last seat. A section with the answer comes only after a claim.
function seats(basis: 'existing' | 'current' = 'existing') {
  const { run } = example()
  const claim = { do: 'click', role: 'button', name: 'Claim seat' } as const
  const section = { lines: true, in: { heading: 'Answer' } } as const
  run.recordings = [Recording.parse({
    ...recording,
    steps: [{ as: 'dee', do: 'open', path: '/' }, { as: 'sky', do: 'open', path: '/' }, { as: 'dee', ...claim }, { as: 'sky', ...claim, deciding: true }],
    readings: { left: { as: 'dee', ...section }, right: { as: 'sky', ...section }, count: { as: 'dee', path: '/seats', role: 'status' } },
    checks: [{ id: 'ready', reading: 'count', says: 'seat', given: true }, { id: 'conflict', reading: 'left', or: 'right', says: 'Seat taken' }],
  })]
  run.expectations[0]!.basis = basis
  function play(purpose: 'first' | 'again' | 'before' | 'control', left: Shown, right: Shown, count = '4 seats') {
    const id = 'try' + run.attempts.length
    const attempt = purpose === 'control' ? { id, purpose, control: omit } as const : { id, purpose }
    const build = purpose === 'before' ? 'before' : 'after'
    const keys: Pick<Reading, 'attempt' | 'build' | 'expectation' | 'kept'> = { attempt, build, expectation: 'lock', kept: ['page.png'] }
    // An old build without the page to claim a seat answers with 404.
    const steps = run.recordings[0]!.steps.map((step, i) => ({
      number: i + 1, result: { outcome: 'done' as const, status: step.do === 'click' && !count ? 404 : 200 },
    }))
    if (purpose === 'control') steps.pop()
    const step = steps.length
    const found = [['dee', left] as const, ['sky', right] as const].map(([person, shown]): Reading => {
      const base = { ...keys, id: id + '-' + person, check: 'conflict', person, place: '/', record: 'Answer', field: ['lines'] satisfies [string], step }
      if (shown === 'two') return { ...base, state: 'more than one' }
      if (shown === 'nowhere') return { ...base, state: 'not read', reason: 'The requested heading was not found.', notFound: 'place' }
      return { ...base, state: 'read', value: JSON.stringify(shown) }
    })
    run.readings.push({
      ...keys, id: id + '-count', check: 'ready', person: 'dee', place: '/seats', record: '', field: ['status'], step,
      state: 'read', value: JSON.stringify(count),
    }, ...found)
    run.files.push({ path: 'files/' + id + '/page.png', hash: 'e'.repeat(64) })
    run.attempts.push({ ...attempt, build, expectation: 'lock', check: 'ready', steps, readings: [id + '-count', ...found.map(r => r.id)] })
  }
  function result() {
    const { cases, next } = assess({ expectation: run.expectations[0]!, recording: run.recordings[0]! }, run)
    run.cases = cases
    run.answer = cases[0]!.answer
    return { item: cases[0]!, next }
  }
  return { run, play, result }
}

test('independent proof keeps the empty side of a paired setup without counting it as a single result', () => {
  const { run, play, result } = seats()
  const subject = run.recordings[0]!
  const [count, pair] = subject.checks
  delete count!.given
  pair!.given = true
  run.expectations[0]!.writtenBy = 'session'
  for (const purpose of ['first', 'again'] as const) {
    play('before', [], ['Seat taken.'])
    play(purpose, [], ['Seat taken.'], 'Full')
  }
  expect(result().item.answer).toBe('broken')
  const attempt = { id: 'visit', purpose: 'look' } as const
  const readings = ['left', 'right', 'count']
  const steps = subject.steps.map((step, i) => ({ number: i + 1, step, result: { outcome: 'done' as const } }))
  run.attempts.push({ ...attempt, build: 'after', steps, readings })
  const base = { attempt, build: 'after' as const, step: 4, place: '/', field: ['lines'], record: 'Answer' }
  const empty = {
    state: 'not read' as const, reason: 'The page did not load completely.', notFound: 'entries' as const,
    after: { path: '/', notLoaded: [{ kind: 'blocked' as const, origin: 'https://logo.example' }] },
  }
  run.readings.push(
    { ...base, ...empty, id: 'left', person: 'dee' },
    { ...base, id: 'right', person: 'sky', state: 'read', value: '["Seat taken."]' },
    { ...base, id: 'count', person: 'dee', place: '/seats', field: ['status'], state: 'read', value: '"Full"' },
  )
  run.validations = [{
    version: 1, word: 'real', expectation: 'lock', check: count!.id, build: 'after', old: false,
    because: 'The count disappeared.', proof: { readings }, shown: readings,
  }]
  const verdict = () => decide({ ...run, introduced: [], accessibility: 'warning' }).answer
  expect(verdict()).toBe('broken')
  Run.parse(run)
  run.readings.pop()
  run.readings.push({ ...base, ...empty, id: 'count', person: 'dee' })
  expect(verdict()).toBe('could not check')
  expect(() => Run.parse(run)).toThrow('same visit')
})

test('the control can lack the section with the answer, like the control of a check of one person', () => {
  const taken = ['Seat taken.']
  for (const [left, right] of [['nowhere', 'nowhere'], [['Seat claimed.'], 'nowhere'], ['nowhere', []]] satisfies [Shown, Shown][]) {
    const { run, play, result } = seats()
    play('before', ['Seat claimed.'], taken)
    play('first', ['Seat claimed.'], taken)
    expect(result().next).toEqual([{ purpose: 'control', control: omit, build: 'after' }])
    play('control', left, right)
    expect(result().item).toMatchObject({ answer: 'works', control: omit, restsOn: ['try1-dee', 'try2-dee'] })
    Run.parse(run)
  }
  // Elsewhere a section that nobody can find is no answer.
  const { play, result } = seats()
  play('before', ['Seat claimed.'], taken)
  play('first', 'nowhere', taken)
  expect(result().item).toMatchObject({ answer: 'could not check', details: 'The requested heading was not found.' })
})

test('an old build that refuses the whole action has no answers, and the result can still be saved', () => {
  for (const missing of ['nowhere', 'two'] as const) for (const broken of [true, false]) {
    const { run, play, result } = seats('current')
    const now = broken ? ['Seat claimed.'] : ['Seat taken.']
    play('first', ['Seat claimed.'], now)
    play('before', missing, missing, '')
    if (broken) {
      play('again', ['Seat claimed.'], now)
      play('before', missing, missing, '')
    } else play('control', ['Seat claimed.'], 'nowhere')
    expect(result().item.answer).toBe(broken ? 'broken' : 'works')
    Run.parse(run)
    // On the new build both answers count.
    const at = run.readings.findIndex(r => r.id === 'try0-sky')
    const { value, ...reading } = run.readings[at] as Extract<Reading, { state: 'read' }>
    run.readings[at] = { ...reading, state: 'more than one' }
    expect(() => Run.parse(run)).toThrow('Expected both readings')
  }
})
