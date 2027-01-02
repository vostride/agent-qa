import { expect, test } from 'vitest'
import { crashId } from '@vostride/protocol/cases'
import {
  parseRun, Progress, type Case, type Failure, type Gap, type Reading, type Run, type SavedExpectation, type SecondLook, type Trace,
} from '@vostride/protocol/facts'
import { assess } from './attempts.ts'
import { decide, type Facts } from './verdict.ts'

const builds = {
  before: { folder: 'builds/before', hash: 'a'.repeat(64) },
  after: { folder: 'builds/after', hash: 'b'.repeat(64) },
} as const
const title = 'A parcel has no delivery date'
const label = 'The label includes the delivery date.'
const question = 'Should the date appear on a draft label?'
const source = { from: 'request', words: label } as const
const original = { from: 'before', file: 'README.md', line: 4, through: 4, words: label } as const
const moved = { ...original, from: 'after', line: 12, through: 12 } as const
const subject = { expectation: 'label', check: 'date' }
const previousCrash = { run: '7', answer: 'broken', failing: 'd'.repeat(64), crash: true } as const

function empty(): Facts {
  return {
    builds, expectations: [], recordings: [], cases: [], attempts: [], readings: [], decisions: [], gaps: [], omissions: [],
    accessibility: 'warning', introduced: [], startup: { answer: 'works' }, listFinished: true, lastLook: true,
    coverage: { diffRead: true, irrelevant: false, gaps: [], covered: [] },
  }
}

function add(f: Facts, answer: 'works' | 'broken', e: Partial<SavedExpectation> = {}, check = 'date') {
  const id = e.id ?? 'label'
  const key = { expectation: id, check }
  f.expectations.push({
    version: 1, id, basis: 'current', sources: [e.basis === 'existing' ? original : source], says: label, writtenBy: 'hand', ...e,
  })
  f.recordings.push({
    version: 1, expectation: id, ifBroken: title,
    steps: [{ as: 'visitor', do: 'request', method: 'GET', path: '/label', result: 'reply' }],
    readings: { day: { as: 'visitor', result: 'reply', field: 'body', pointer: '/date' } },
    checks: [{ id: check, reading: 'day', equals: 'Tuesday' }],
  })
  function observe(purpose: 'first' | 'again' | 'before' | 'look', n: number) {
    const attempt = { id: check + n, purpose }
    const build = purpose === 'before' ? 'before' : 'after'
    const reading: Reading = {
      ...key, id: 'read-' + attempt.id, attempt, build, state: 'read', person: 'visitor',
      place: '/label', record: 'parcel', field: ['date'], value: build === 'before' || answer === 'works' ? '"Tuesday"' : 'null',
    }
    f.readings.push(reading)
    f.attempts.push({
      ...attempt, ...key, build, readings: [reading.id],
      steps: [{ number: 1, result: { outcome: 'done' }, ...(purpose === 'look' && { step: f.recordings.at(-1)!.steps[0] }) }],
    })
    return reading.id
  }
  const restsOn = [observe('first', 1)]
  const before = [observe('before', 2)]
  if (answer === 'broken') {
    restsOn.push(observe('again', 3))
    before.push(observe('before', 4))
    f.cases.push({ ...key, answer, title, restsOn, before, failed: 2, tried: 2, old: false, failing: builds.after })
  } else {
    f.cases.push({ ...key, answer, restsOn, before, control: 'on an empty reading' })
  }
  f.coverage!.covered!.push({ expectation: id, restsOn: [restsOn[0]!] })
  return () => {
    const proof = { readings: [observe('look', 5)] }
    return {
      version: 1, ...key, build: 'after', word: 'real', old: false, proof, shown: [...restsOn, ...before, ...proof.readings],
      because: 'The date was missing when I requested the label.',
    } as const satisfies SecondLook
  }
}

function checked(answer: 'works' | 'broken' = 'works', e?: Partial<SavedExpectation>) {
  const f = empty()
  add(f, answer, e)
  return f
}

function saved(f: Facts): Run {
  const { progress, ...result } = decide(f)
  for (const change of progress) Progress.parse({ ...change, elapsedMs: 30 })
  return parseRun(JSON.stringify({
    version: 1, id: '8', input: 'asked.json', title: 'Print parcel labels', message: 'Print parcel labels', request: label,
    image: 'sha256:' + 'c'.repeat(64), rules: 1, builds, elapsedMs: 70,
    ...((f.decisions.length || f.cases.some(c => c.previous)) && { earlier: 'runs/7' }),
    accepted: f.accepted,
    attempts: f.attempts, readings: f.readings, files: [], recordings: f.recordings, validations: f.validations,
    replacements: f.replacements, listFinished: f.listFinished, lastLook: f.lastLook, coverage: f.coverage,
    startup: f.startup, stop: f.stop, ...result,
  }))
}

test('an offline background request is reported once, separate from the completed checks', () => {
  const f = checked()
  for (const trace of f.attempts) trace.failures = [{
    id: 'map-' + trace.id, kind: 'response', step: 1, place: '/map?city=Oslo&at=…', status: 502, background: { noRoute: true }, details: 'Unavailable.',
  }]
  expect(saved(f)).toMatchObject({
    answer: 'could not check', cases: [{ answer: 'works' }], oldBugs: [],
    gaps: [{ reason: 'needs internet', details: expect.stringContaining('at /map ') }],
  })
})

// Both pages ask for the map, and the first one is open in two tabs.
function withTraffic() {
  const f = checked('broken')
  f.recordings[0]!.steps.push({ as: 'visitor', do: 'open', path: '/parcels' })
  for (const trace of f.attempts) {
    const error = {
      kind: 'response', step: 1, place: '/map', status: 500, background: { noRoute: false }, details: 'Unavailable.',
    } as const
    trace.steps.push({ number: 2, result: { outcome: 'done' } })
    trace.failures = [
      { ...error, id: 'map-' + trace.id }, { ...error, id: 'other-tab-' + trace.id }, { ...error, id: 'parcels-' + trace.id, step: 2 },
    ]
  }
  return f
}

test.each(['works', 'broken'] as const)('an old background error is separate when the new promise %s', answer => {
  const f = withTraffic()
  if (answer === 'works') for (const r of f.readings) if (r.state === 'read') r.value = '"Tuesday"'
  f.cases = assess({ expectation: f.expectations[0]!, recording: f.recordings[0]! }, f).cases
  const run = saved(f)
  expect(run).toMatchObject({
    answer, gaps: [], cases: [{ ...subject, answer, old: false, restsOn: ['read-date1', 'read-date3'] }],
    oldBugs: [{
      title: '/map answered with status 500', old: true, failed: 2, tried: 2,
      restsOn: ['map-date1', 'map-date3'], before: ['map-date2', 'map-date4'],
    }],
  })
})

test.each(['correct', 'wrong', 'repaired'])('a confirmed background failure returns on both builds beside a %s date', date => {
  const f = withTraffic()
  const expectation = { ...f.expectations[0]!, basis: 'existing' as const, sources: [original] }
  f.expectations = [expectation]
  if (date !== 'wrong') for (const r of f.readings) if (r.state === 'read') r.value = '"Tuesday"'
  const crash = { ...previousCrash, failed: 2, tried: 2, crashTitle: '/map answered with status 500' }
  const previous = new Map<string, NonNullable<Case['previous']>>()
  if (date === 'repaired') {
    previous.set(crashId(subject.check, crash.crashTitle), { ...crash, check: subject.check })
    previous.set(subject.check, { run: '7', answer: 'broken', failing: crash.failing, failed: 2, tried: 2, actual: null })
  } else previous.set(subject.check, crash)
  f.cases = assess({ expectation, recording: f.recordings[0]!, previous }, f).cases
  // A replay gives an error beside a wrong value its own history.
  for (const item of f.cases) if (!item.check) item.previous = { ...crash, check: subject.check }
  const run = saved(f)
  expect(run.answer).toBe('broken')
  expect(run.oldBugs).toEqual([])
  expect(run.cases).toContainEqual(expect.objectContaining({
    answer: 'broken', title: crash.crashTitle, failed: 2, tried: 2, restsOn: ['map-date1', 'map-date3'],
    old: true, before: ['map-date2', 'map-date4'],
  }))
  if (date !== 'correct') expect(run.cases).toContainEqual(expect.objectContaining({
    check: subject.check, answer: date === 'wrong' ? 'broken' : 'works', restsOn: ['read-date1', 'read-date3'],
  }))
})

test('reading only another field cannot add a trial to an old background error', () => {
  const f = withTraffic()
  const recording = f.recordings[0]!
  recording.readings.city = { as: 'visitor', result: 'reply', field: 'body', pointer: '/city' }
  recording.checks.push({ id: 'address', reading: 'city', equals: 'Oslo' })
  const attempt = { id: 'date5', purpose: 'again' } as const
  f.attempts.push({ ...f.attempts[0]!, ...attempt, failures: [], readings: ['city5'] })
  f.readings.push({ ...f.readings[0]!, attempt, id: 'city5', check: 'address', field: ['city'], state: 'read', value: '"Oslo"' })
  expect(saved(f).oldBugs).toMatchObject([{ failed: 2, tried: 2 }])
})

test('what a control shows is no further trial of an old background error', () => {
  const f = withTraffic()
  for (const r of f.readings) if (r.state === 'read') r.value = '"Tuesday"'
  f.recordings[0]!.control = { as: { visitor: 'guest' } }
  const first = f.attempts[0]!
  f.attempts.push({
    ...first, id: 'guest5', purpose: 'control', control: 'as another person', readings: [],
    failures: [{ ...first.failures![0]!, id: 'map-guest5' }],
  })
  expect(saved(f).oldBugs).toMatchObject([{ failed: 2, tried: 2 }])
})

test.each([
  ['a regression violates the original promise', 'existing', [original], false, 'broken'],
  ['the same words moved within an edited paragraph', 'existing', [original, moved], true, 'works'],
  ['a new guarantee concerns an old fault', 'current', [moved], true, 'broken'],
  ['a request takes precedence over a deferral', 'current', [source, { from: 'message', words: 'Dates will follow later.' }], true, 'broken'],
] satisfies [string, SavedExpectation['basis'], SavedExpectation['sources'], boolean, string][])('%s', (_name, basis, sources, old, answer) => {
  const f = checked('broken', { basis, sources })
  if (old) for (const reading of f.readings) if (reading.state === 'read') reading.value = 'null'
  f.cases[0]!.old = old
  f.cases[0]!.title = 'A proposed title'
  const result = saved(f)
  expect(result.answer).toBe(answer)
  expect(result.cases).toHaveLength(Number(answer === 'broken'))
  expect(result.oldBugs).toHaveLength(Number(answer === 'works'))
  expect([...result.oldBugs, ...result.cases][0]).toMatchObject({ ...subject, title, old, failed: 2, tried: 2 })
})

test.each([
  ['the list was interrupted', { listFinished: false }, 'list not finished'],
  ['the last look was interrupted', { lastLook: false }, 'no last look'],
  ['a flag alone is not evidence of coverage', { coverage: undefined }, 'no last look'],
  ['the reader skipped the change', { coverage: { diffRead: false, irrelevant: false, gaps: [] } }, 'no last look'],
  ['the reader did not check this promise', { coverage: { diffRead: true, irrelevant: false, gaps: [] } }, 'no last look'],
  ['time ran out', { stop: 'out of time' }, 'out of time'],
  ['someone stopped it', { stop: 'stopped' }, 'stopped'],
] satisfies [string, Partial<Facts>, string][])('a passing case is insufficient when %s', (_name, change, reason) => {
  const result = decide({ ...checked(), ...change })
  expect(result.answer).toBe('could not check')
  expect(result.gaps).toContainEqual(expect.objectContaining({ reason }))
  expect(result.cases[0]?.answer).toBe('works')
})

test('a confirmed bug needs no final review', () => {
  const run = saved({ ...checked('broken'), lastLook: false, coverage: undefined })
  expect(run).toMatchObject({ answer: 'broken', gaps: [] })
})

test.each([
  ['list not finished', { listFinished: false }], ['no last look', { listFinished: true }],
] as const)('whoever ran the search says why it ended early, and “%s” is not repeated', (reason, { listFinished }) => {
  const gap: Gap = { reason, details: 'The browser closed.', untried: ['the independent final review'], remedy: 'Try it again.' }
  const run = saved({ ...checked(), listFinished, lastLook: false, coverage: undefined, gaps: [gap] })
  expect(run).toMatchObject({ answer: 'could not check', gaps: [gap] })
  expect(run.gaps).toHaveLength(1)
})

test('every obligation needs a result, including each effect of a single recording', () => {
  const f = checked()
  expect(saved(f).answer).toBe('works')
  f.recordings[0]!.checks.push({ id: 'setup', given: true, reading: 'day', equals: 'Tuesday' })
  expect(decide(f).answer).toBe('works')
  f.recordings[0]!.checks.push({ id: 'second', reading: 'day', says: 'day' })
  expect(decide(f).gaps).toMatchObject([{ expectation: 'label', untried: [label] }])
  f.cases = []
  f.stop = 'stopped'
  expect(decide(f).answer).toBe('could not check')
  expect(decide(f).gaps).toContainEqual(expect.objectContaining({ expectation: 'label', reason: 'stopped' }))
})

test('a missed role in the final review stays visible with the exact words, and nothing else is in doubt', () => {
  const f = checked()
  f.coverage = { diffRead: true, irrelevant: false, gaps: [{ from: 'request', words: 'The recipient can print a copy too.' }] }
  expect(saved(f)).toMatchObject({
    answer: 'could not check',
    gaps: [{ reason: 'list not finished', untried: ['The recipient can print a copy too.'] }],
  })
})

test.each(['works', 'broken'] as const)('keep an unsupported speed promise when another case %s', answer => {
  const f = checked(answer)
  f.expectations.push({
    id: 'speed', version: 1, basis: 'current', writtenBy: 'session', says: 'Printing is faster.',
    sources: [{ from: 'message', words: 'Printing is faster.' }],
  })
  const gap: Gap = {
    expectation: 'speed', reason: 'cannot measure', details: 'Printing speed was not measured.',
    untried: ['Printing speed'], remedy: 'Time the same print job on each build.',
  }
  f.gaps.push(gap)
  const result = saved(f)
  expect(result.answer).toBe(answer === 'works' ? 'could not check' : 'broken')
  expect(result.gaps).toEqual([gap])
})

test('the final review names only the missed promise when another check is already open', () => {
  const f = checked()
  add(f, 'works', { id: 'weight', says: 'The weight is on the label.' }, 'unit')
  f.cases[1] = {
    expectation: 'weight', check: 'unit', answer: 'could not check', restsOn: [],
    reason: 'cannot be read', details: 'The scale did not respond.',
  }
  f.coverage!.covered = []
  expect(saved(f).gaps).toMatchObject([
    { reason: 'no last look', untried: [label] },
    { reason: 'cannot be read', expectation: 'weight' },
  ])
})

test.each(['works', 'broken'] as const)('without the model a handwritten case %s', answer => {
  const f = checked(answer)
  f.listFinished = f.lastLook = false
  f.coverage = undefined
  f.gaps = [{ reason: 'no model', details: 'No session ran.', untried: ['Other promises', 'Final review'], remedy: 'Sign in and retry.' }]
  const run = saved(f)
  expect(run.answer).toBe(answer === 'broken' ? 'broken' : 'could not check')
  expect(run.gaps).toEqual(f.gaps)
})

test.each([
  ['a runtime refactor', false, false, 'Checked the callers.', 'could not check'],
  ['only discovery said it was a comment', true, false, 'It runs.', 'could not check'],
  ['only the final reader said it was a comment', false, true, 'A comment changed.', 'could not check'],
  ['no evidence of irrelevance', true, true, undefined, 'could not check'],
  ['both readers identified a comment edit', true, true, 'Only a comment changed.', 'nothing to check'],
] as const)('%s', (_name, irrelevant, reviewed, because, answer) => {
  const f = empty()
  f.irrelevant = irrelevant
  f.coverage = { diffRead: true, irrelevant: reviewed, gaps: [], covered: [], because }
  const result = saved(f)
  expect(result.answer).toBe(answer)
  if (!irrelevant && !reviewed) expect(result.gaps[0]?.reason).toBe('no promises')
  add(f, 'works')
  expect(decide(f).answer).not.toBe('nothing to check')
})

test('a guess does not create a promise or hide a gap in a real one', () => {
  const f = checked('works', { basis: 'idea', sources: [] })
  expect(decide(f)).toMatchObject({ answer: 'could not check', gaps: [{ reason: 'no promises' }] })
})

test.each(['out of time', 'stopped'] as const)('%s before and after independent confirmation', stop => {
  const f = empty()
  const validate = add(f, 'broken', { writtenBy: 'session' })
  f.cases[0]!.next = [{ ask: 'second look' }]
  const first = decide(f)
  expect(first.progress).toEqual([{ kind: 'promises', count: 1 }, { kind: 'checking', title }])
  f.reported = first.progress.map(p => ({ ...p, elapsedMs: 10 }))
  expect(decide(f).progress).toEqual([])
  f.stop = stop
  expect(saved(f)).toMatchObject({
    answer: 'could not check', cases: [{ ...subject, answer: 'could not check', failed: 2, tried: 2, restsOn: ['read-date1', 'read-date3'] }],
  })
  f.validations = [validate()]
  expect(decide(f).progress).toEqual([{ kind: 'broken', title }])
  const run = saved(f)
  expect(run).toMatchObject({ answer: 'broken', cases: [{ title, answer: 'broken', failing: builds.after }], gaps: [{ reason: stop }] })
  expect(run.cases[0]).not.toHaveProperty('next')
})

test.each(['another check', 'another build', 'unseen', 'trial', 'only words', 'undecided', 'open question', 'old without proof'])(
  '%s cannot settle a repeated session failure', kind => {
    const f = empty()
    const look: SecondLook = add(f, 'broken', { writtenBy: 'session' })()
    f.validations = [look]
    if (kind === 'another check') look.check = 'other'
    if (kind === 'another build') look.build = 'before'
    if (kind === 'unseen') look.shown = []
    if (kind === 'trial') look.proof.readings = ['read-date1']
    if (kind === 'only words') look.proof = { sources: [source] }
    if (kind === 'undecided') f.validations = [{ ...look, word: 'unsure' }]
    if (kind === 'open question') f.validations = [{ ...look, word: 'open', question }]
    if (kind === 'old without proof') look.old = true
    expect(decide(f)).toMatchObject({
      answer: 'could not check', oldBugs: [], questions: [], cases: [{ answer: 'could not check', reason: 'not settled' }],
    })
  },
)

test('a question, a warning and an exclusion have no vote and stay distinct', () => {
  const f = checked()
  const look = add(f, 'broken', { id: 'draft', writtenBy: 'session', basis: 'idea', sources: [] }, 'draftDate')()
  f.validations = [{ ...look, word: 'open', question }]
  f.exclusions = [{ says: 'There is no carrier to test.', sources: [], reason: 'Local pickup only.' }]
  f.omissions.push('The courier portal')
  introduce(f)
  const run = saved(f)
  expect(run.answer).toBe('works')
  expect(run.cases).toHaveLength(1)
  expect(run.questions).toEqual([{ expectation: 'draft', question, restsOn: ['read-draftDate1', 'read-draftDate3'] }])
  expect(run.warnings).toEqual(f.introduced)
  expect(run.exclusions).toEqual(f.exclusions)
  expect(run.omissions).toEqual(['The courier portal', 'how it looks'])
  expect(decide(f).progress).toEqual([{ kind: 'promises', count: 1 }])
})

test('a single crash keeps an unpromised action open even when the other promises hold', () => {
  const f = checked()
  add(f, 'works', { id: 'draft', writtenBy: 'session', basis: 'idea', sources: [] }, 'draftDate')
  const attempt = f.attempts[2]!
  attempt.failures = [{ id: 'exit', kind: 'exit', details: 'Printing stopped the app.', lastLines: [] }]
  f.readings = f.readings.filter(r => r.attempt.id !== attempt.id)
  attempt.readings = []
  f.coverage!.covered!.pop()
  f.cases[1] = {
    expectation: 'draft', check: 'draftDate', answer: 'could not check', reason: 'not settled',
    details: 'The app stopped once.', failed: 1, tried: 1, restsOn: ['exit'], before: ['read-draftDate2'],
  }
  expect(saved(f)).toMatchObject({
    answer: 'could not check', cases: [f.cases[1], f.cases[0]], gaps: [{ expectation: 'draft', reason: 'not settled' }],
  })
  attempt.failures = [{ id: 'pipe', kind: 'worker', details: 'Disconnected.' }]
  f.cases[1].restsOn = ['pipe']
  expect(saved(f).answer).toBe('works')
})

// The case holds. Then somebody else tries the same, and the app may fail.
function comparing() {
  const f = checked()
  const recording = { ...f.recordings[0]!, control: { as: { visitor: 'guest' } } }
  f.recordings = [recording]
  function compare(build: 'before' | 'after', answer?: 'exit' | 'no button' | number) {
    const attempt = { id: 'guest' + f.attempts.length, purpose: 'control', control: 'as another person' } as const
    const trace: Trace = { ...subject, ...attempt, build, steps: [{ number: 1, result: { outcome: 'done' } }], readings: [] }
    f.attempts.push(trace)
    if (answer) Object.assign(trace, { eligible: false, reason: 'effect unknown' })
    if (answer === 'no button') {
      trace.steps = [{ number: 1, result: { outcome: 'not sent', because: 'There is no button.' } }]
    } else if (answer) {
      const error = { id: attempt.id + '-error', step: 1, details: 'Bad gateway.' }
      trace.failures = [answer === 'exit' ? { ...error, kind: 'exit', exitCode: 3, lastLines: [] }
        : { ...error, kind: 'response', place: '/label', status: answer }]
    } else {
      trace.readings = ['read-' + attempt.id]
      f.readings.push({
        ...subject, id: trace.readings[0]!, attempt, build, state: 'read', person: 'guest', place: '/label', record: 'parcel', field: ['date'], value: 'null',
      })
    }
  }
  function assessed(absentBefore?: Set<string>) {
    const { cases } = assess({ expectation: f.expectations[0]!, recording }, { ...f, builds, absentBefore })
    f.cases.splice(0, 1, ...cases)
    return saved(f)
  }
  return { f, compare, assessed }
}

test('an error in a control counts like one in the case, and no replacement can erase it', () => {
  const { f, compare, assessed: result } = comparing()
  add(f, 'works', { writtenBy: 'session' }, 'revised')
  f.expectations.pop()
  f.recordings[1]!.checks[0]!.replaces = 'date'
  f.replacements = [{ expectation: 'label', check: 'revised', answer: 'whole', why: 'The revised check uses the printed copy.' }]
  const [, revised] = f.cases
  for (const status of [502, undefined, undefined, undefined, undefined]) {
    compare('after', status)
    compare('before')
  }
  expect(result()).toMatchObject({
    answer: 'could not check', cases: [{ check: 'date', failed: 1, tried: 5 }, { check: 'revised', answer: 'works' }],
    gaps: [{ details: '“/label answered with status 502” came 1 of 5 times as another person.' }],
  })
  f.attempts.pop()
  f.readings.pop()
  f.attempts.pop()
  f.readings.pop()
  compare('after', 502)
  compare('before')
  expect(result()).toMatchObject({ answer: 'broken', cases: [{ check: 'date', title: '/label answered with status 502', failed: 2, tried: 5 }, revised] })
  // The ordinary attempt on the old build is another comparison.
  f.cases[0]!.before = ['read-date2']
  expect(() => saved(f)).toThrow('wrong side of the comparison')
})

test('an error in a control counts too if only the change has added what it does', () => {
  const { f, compare, assessed } = comparing()
  for (const build of ['after', 'before', 'after', 'before'] as const) compare(build, build === 'after' ? 502 : 'no button')
  const absent = new Set(f.attempts.filter(t => t.control && t.build === 'before').map(t => t.id))
  expect(assessed(absent)).toMatchObject({ answer: 'broken', cases: [{ failed: 2, old: false, before: [] }] })
})

test('an exit that was accepted in a control leaves only its own case out', () => {
  const { f, compare, assessed } = comparing()
  const title = 'The app stopped with exit code 3'
  f.decisions = [{ title, words: 'Guests get a page of their own.' }]
  f.accepted = [{ ...subject, title, crash: 'always', control: 'as another person' }]
  for (let i = 0; i < 5; i++) compare('after', 'exit')
  add(f, 'works', { id: 'draft' }, 'draftDate')
  expect(assessed()).toMatchObject({ answer: 'works', cases: [{ check: 'draftDate' }] })
})

test.each(['before', 'after'] as const)('a crash %s an update on an unpromised action', when => {
  const f = checked()
  add(f, 'works', { id: 'draft', writtenBy: 'session', basis: 'idea', sources: [] }, 'draftDate')
  f.coverage!.covered!.pop()
  const recording = f.recordings[1]!
  recording.steps.unshift({ as: 'visitor', do: 'open', path: '/draft' }, { do: 'update', deciding: true })
  const steps = recording.steps.map((_, i) => ({ number: i + 1, result: { outcome: 'done' as const } }))
  const attempt = f.attempts[2]!
  attempt.steps = when === 'before' ? steps.slice(0, 1) : steps
  if (when === 'before') delete attempt.check
  attempt.failures = [{ id: 'exit', kind: 'exit', details: 'The app stopped.', lastLines: [] }]
  attempt.readings = []
  f.readings = f.readings.filter(r => r.attempt.id !== attempt.id)
  f.attempts[3]!.steps = steps
  const draft = { expectation: f.expectations[1]!, recording }
  f.cases[1] = assess(draft, { ...f, builds }).cases[0]!
  expect(saved(f).answer).toBe(when === 'before' ? 'works' : 'could not check')

  const previous = new Map([['draftDate', { ...previousCrash, failed: 2, tried: 5 }]])
  f.cases[1] = assess({ ...draft, previous }, { ...f, builds }).cases[0]!
  expect(saved(f)).toMatchObject({
    answer: 'could not check', gaps: [{ expectation: 'draft' }],
    cases: [{ check: 'draftDate', failing: { hash: previousCrash.failing }, previous: previous.get('draftDate') }, f.cases[0]],
  })
})

test.each(['real', 'open', 'unsure', 'missing', 'old'] as const)('saved work disappeared without a written promise, review %s', word => {
  const f = checked()
  const look = add(f, 'broken', { id: 'saved', writtenBy: 'session', basis: 'idea', sources: [], loss: true }, 'restored')()
  if (word === 'open') f.validations = [{ ...look, word, question }]
  if (word === 'unsure') f.validations = [{ ...look, word }]
  if (word === 'real' || word === 'old') f.validations = [look]
  if (word === 'old') f.cases[1]!.old = true
  const run = saved(f)
  expect(run.questions).toEqual([])
  expect(run.answer).toBe(word === 'real' ? 'broken' : word === 'old' ? 'works' : 'could not check')
  expect(run.expectations[1]!.basis).toBe(word === 'real' || word === 'old' ? 'loss' : 'idea')
  expect(run.oldBugs).toHaveLength(Number(word === 'old'))
})

test('a human decision is confined to the exact earlier finding, even with identical new titles', () => {
  const f = checked('broken', { writtenBy: 'session' })
  f.cases[0]!.previous = { answer: 'broken', run: '7', failing: 'd'.repeat(64) }
  f.decisions.push({ title, words: '  A draft may leave this blank.\n' })
  f.accepted = [{ ...subject, title }]
  add(f, 'broken', { id: 'printed' }, 'printedDate')
  const run = saved(f)
  expect(run.answer).toBe('broken')
  expect(run.cases).toHaveLength(1)
  expect(run.cases[0]!.check).toBe('printedDate')
  expect(run.decisions).toEqual(f.decisions)
  expect(run.accepted).toEqual(f.accepted)
  // On the next repair the unrelated failure is also a known one.
  f.cases[1]!.previous = { answer: 'broken', run: '7', failing: 'e'.repeat(64) }
  expect(saved(f)).toMatchObject({ answer: 'broken', cases: [{ check: 'printedDate' }] })
  f.decisions[0]!.title += '.'
  expect(decide(f).cases).toHaveLength(2)
  expect(() => saved(f)).toThrow('Expected a decision for this effect')
})

test('skipping an accepted check leaves the other effects of its recording to be checked', () => {
  const f = checked()
  f.recordings[0]!.checks.push({ id: 'draftDate', reading: 'day', says: 'day' })
  f.decisions.push({ title, words: 'Leave the draft blank.' })
  f.accepted = [{ ...subject, check: 'draftDate', title }]
  expect(saved(f)).toMatchObject({ answer: 'works', gaps: [], cases: [{ check: 'date' }] })
  f.cases = []
  expect(saved(f)).toMatchObject({ answer: 'could not check', gaps: [{ expectation: 'label' }] })
})

test('what only held beside an accepted failure is neither open nor a promise that works', () => {
  const f = checked('broken')
  f.accepted = [{ ...subject, title }]
  f.decisions.push({ title, words: 'Leave the draft blank.' })
  f.recordings[0]!.checks.push({ id: 'draftNumber', reading: 'day', says: 'day' })
  const { control: _, ...beside } = checked().cases[0]!
  f.cases.push({ ...beside, check: 'draftNumber' })
  add(f, 'works', { id: 'printed' }, 'printedDate')
  expect(decide(f)).toMatchObject({ answer: 'works', gaps: [], cases: [{ check: 'printedDate' }] })
  const control = 'without the deciding step'
  for (const proved of [{ control }, { previous: { run: '7', answer: 'works', control } }] as const) {
    f.cases[1] = { ...beside, check: 'draftNumber', ...proved }
    expect(decide(f).cases).toMatchObject([{ check: 'draftNumber' }, { check: 'printedDate' }])
  }
})

test('another case can show an accepted bug again, and only a decision that somebody made explains it', () => {
  const f = empty()
  const look = add(f, 'broken', { writtenBy: 'session' })()
  const decision = 'A draft has no date'
  f.decisions.push({ title: decision, words: 'Leave the draft blank.' })
  f.validations = [{ ...look, word: 'explained', because: 'This label is a draft.', proof: { decision } }]
  f.coverage!.covered = []
  add(f, 'works', { id: 'printed' }, 'printedDate')
  expect(saved(f)).toMatchObject({
    answer: 'works', cases: [{ check: 'printedDate' }], gaps: [], exclusions: [{ says: label, reason: 'This label is a draft.' }],
  })
  f.accepted = [{ ...subject, title: decision, crash: 'sometimes' }]
  expect(decide(f).answer).toBe('could not check')
  expect(() => saved(f)).toThrow('Nobody made this decision')
  f.accepted = []
  f.decisions[0]!.title = 'A draft has no number'
  expect(decide(f).answer).toBe('could not check')
  expect(() => saved(f)).toThrow('Nobody made this decision')
  f.validations = [look]
  expect(saved(f).answer).toBe('broken')
})

test.each([
  ['message', 'existing', false, 'works'],
  ['request', 'existing', false, 'works'],
  ['after', 'existing', false, 'could not check'],
  ['message', 'current', false, 'could not check'],
  ['fix', 'existing', true, 'broken'],
] as const)('%s as an explanation of a %s obligation, already confirmed %s', (from, basis, known, answer) => {
  const f = empty()
  const look = add(f, 'broken', { writtenBy: 'session', basis })()
  if (known) f.cases[0]!.previous = { answer: 'broken', run: '7' }
  const words = 'Draft labels now omit the date.'
  const announcement = from === 'after' ? { from, words, file: 'README.md', line: 8, through: 8 } : { from, words }
  f.validations = [{ ...look, word: 'explained', proof: { sources: [announcement] } }]
  const result = decide(f)
  expect(result.answer).toBe(answer)
  if (answer === 'works') expect(result.exclusions).toMatchObject([{ says: label, sources: [announcement] }])
})

test.each([
  ['whole', 'explained', 'works'],
  ['less', 'explained', 'could not check'],
  [undefined, 'explained', 'could not check'],
  ['whole', 'unsure', 'could not check'],
  ['whole', 'real', 'broken'],
] as const)('replacement %s when the original check was %s', (scope, word, answer) => {
  const f = empty()
  const look = add(f, 'broken', { writtenBy: 'session' })()
  f.validations = [{ ...look, word }]
  add(f, 'works', { writtenBy: 'session' }, 'revised')
  f.expectations.pop()
  f.recordings[1]!.checks[0]!.replaces = 'date'
  if (scope) f.replacements = [{ expectation: 'label', check: 'revised', answer: scope, why: 'The revised check uses the printed copy.' }]
  const run = saved(f)
  expect(run.answer).toBe(answer)
  expect(run.cases.map(c => c.check)).toEqual(answer === 'works' ? ['revised'] : ['date', 'revised'])
  expect(run.readings).toEqual(f.readings)
  expect(run.validations).toEqual(f.validations)
  if (scope === 'less') expect(run.gaps[0]?.details).toBe(f.replacements![0]!.why)
})

test('a promise whose corrected check holds is not listed as left out', () => {
  const f = empty()
  const promise = { writtenBy: 'session', basis: 'existing' } as const
  const look = add(f, 'broken', promise)()
  add(f, 'works', promise, 'revised')
  f.expectations.pop()
  f.recordings[1]!.checks[0]!.replaces = 'date'
  // A reader can quote the message even if the check was wrong.
  f.validations = [{ ...look, word: 'explained', proof: { ...look.proof, sources: [{ from: 'message', words: 'Draft labels now omit the date.' }] } }]
  f.replacements = [{ expectation: 'label', check: 'revised', answer: 'whole', why: 'The revised check uses the printed copy.' }]
  expect(saved(f)).toMatchObject({ answer: 'works', cases: [{ check: 'revised' }], exclusions: [] })
})

test.each(['whole', 'less', undefined] as const)('an inconclusive control needs a complete replacement, review %s', scope => {
  const f = checked('works', { writtenBy: 'session' })
  f.cases[0] = {
    ...subject, answer: 'could not check', reason: 'never failed', details: 'The date was there even without printing.',
    restsOn: ['read-date1'], next: [{ ask: 'another recording' }],
  }
  add(f, 'works', { writtenBy: 'session' }, 'revised')
  f.expectations.pop()
  f.recordings[1]!.checks[0] = { id: 'revised', reading: 'day', replaces: 'date', says: scope === 'whole' ? 'Tuesday' : 'day' }
  if (scope) f.replacements = [{ ...subject, check: 'revised', answer: scope, why: scope === 'whole' ? 'The day matches.' : 'Any day would pass.' }]
  const run = saved(f)
  expect(run.answer).toBe(scope === 'whole' ? 'works' : 'could not check')
  expect(run.cases.map(c => c.check)).toEqual(scope === 'whole' ? ['revised'] : ['date', 'revised'])
})

test.each(['somebody', 'a second reader'])('a weak check is settled once %s has accepted what the better one found', who => {
  const f = checked('works', { writtenBy: 'session' })
  const weak: Case = f.cases[0] = {
    ...subject, answer: 'could not check', reason: 'never failed', details: 'The date was there even without printing.',
    restsOn: ['read-date1'], next: [{ ask: 'another recording' }],
  }
  const look = add(f, 'broken', { writtenBy: 'session' }, 'revised')()
  f.expectations.pop()
  f.recordings[1]!.checks[0]!.replaces = 'date'
  add(f, 'works', { id: 'printed' }, 'printedDate')
  f.decisions.push({ title, words: 'Leave the draft blank.' })
  if (who === 'somebody') f.accepted = [{ ...subject, check: 'revised', title }]
  else f.validations = [{ ...look, word: 'explained', because: 'This label is a draft.', proof: { decision: title } }]
  expect(saved(f)).toMatchObject({ answer: 'works', gaps: [], cases: [{ check: 'printedDate' }] })
  expect(decide({ ...f, recordings: f.recordings.toReversed() })).toEqual(decide(f))
  f.cases[0] = { ...weak, previous: { run: '7', answer: 'broken' } }
  expect(decide(f)).toMatchObject({ answer: 'could not check', cases: [{ check: 'date' }, { check: 'printedDate' }] })
})

test.each([
  ['an old bug', true, 'works'],
  ['a new bug', false, 'broken'],
] as const)('a check that never got to play is settled once a corrected one has confirmed %s', (_name, old, answer) => {
  const promise = { writtenBy: 'session', basis: 'existing' } as const
  const f = checked('works', promise)
  const faulty: Case = f.cases[0] = {
    ...subject, answer: 'could not check', reason: 'does not fit', details: 'The field already has that value.',
    restsOn: [], next: [{ ask: 'another recording' }],
  }
  const look = add(f, 'broken', promise, 'revised')()
  f.cases[1]!.old = old
  add(f, 'works', promise, 'anew')
  f.cases[2] = { ...faulty, check: 'anew' }
  f.expectations.splice(1)
  for (const recording of f.recordings.slice(1)) recording.checks[0]!.replaces = 'date'
  // Until somebody confirms the failure, all of them are open.
  expect(saved(f)).toMatchObject({ answer: 'could not check', cases: [{ check: 'anew' }, { check: 'date' }, { check: 'revised' }] })

  f.validations = [look]
  const run = saved(f)
  expect(run).toMatchObject({ answer, gaps: [] })
  expect([...run.oldBugs, ...run.cases]).toMatchObject([{ check: 'revised', old }])
  expect(run.oldBugs).toHaveLength(Number(old))

  // What an earlier run has confirmed has to be played again, and so has a crash or what failed only once there.
  for (const previous of [{ run: '7', answer: 'broken' }, { ...previousCrash, answer: 'could not check', failed: 1, tried: 3 }, unconfirmed] as const) {
    f.cases[0] = { ...faulty, previous }
    expect(decide(f).gaps).toMatchObject([{ expectation: 'label', reason: 'does not fit' }])
  }
})

test.each(['explained', 'unsure'] as const)('a corrected check has confirmed an old bug after the first failure was %s', word => {
  const promise = { writtenBy: 'session', basis: 'existing' } as const
  const f = empty()
  const first = add(f, 'broken', promise)()
  const better = add(f, 'broken', promise, 'revised')()
  f.expectations.pop()
  f.recordings[1]!.checks[0]!.replaces = 'date'
  f.cases[1]!.old = true
  f.validations = [{ ...first, word }, better]
  const once: Case = {
    ...subject, answer: 'could not check', reason: 'not settled', details: 'It failed once.',
    restsOn: ['read-date1'], failed: 1, tried: 2,
  }
  for (const item of [f.cases[0]!, once]) {
    f.cases[0] = item
    expect(decide(f)).toMatchObject({ answer: word === 'explained' ? 'works' : 'could not check', oldBugs: [{ check: 'revised' }] })
  }
})

function introduce(f: Facts) {
  const node = { rule: 'color-contrast', target: ['.stamp'], text: 'Postage', actual: 2, required: 4.5 }
  const scan = { path: '/label', as: 'visitor', state: 'complete' } as const
  f.readings[0]!.scan = { ...scan, id: 'new', violations: [node] }
  f.readings[1]!.scan = { ...scan, id: 'original', violations: [] }
  f.introduced = [{ scan: 'new', before: 'original', violation: 0 }]
}

test.each(['none', 'warning', 'error'] as const)('an accessibility comparison with %s', severity => {
  const f = checked()
  if (severity !== 'none') {
    introduce(f)
    f.accessibility = severity
  }
  const run = saved(f)
  expect(run.answer).toBe(severity === 'error' ? 'broken' : 'works')
  expect(run.warnings).toHaveLength(Number(severity === 'warning'))
  expect(run.errors).toHaveLength(Number(severity === 'error'))
  f.stop = 'out of time'
  f.lastLook = false
  expect(saved(f).answer).toBe(severity === 'error' ? 'broken' : 'could not check')
  if (severity === 'error') expect(decide(f).progress).toContainEqual({ kind: 'broken', title: 'Text is too pale — “Postage”' })
})

test.each([
  [{ id: 'x', kind: 'response', place: '/label', status: 503, details: 'Busy' }, '/label answered with status 503'],
  [{ id: 'x', kind: 'exit', exitCode: 9, lastLines: [], details: 'Ended' }, 'The app stopped with exit code 9'],
  [{ id: 'x', kind: 'no response', place: '/label', details: 'No reply' }, '/label stopped answering'],
  [{ id: 'x', kind: 'empty page', place: '/label', scriptErrors: ['No date'], details: 'Empty' }, 'A script failed and left /label empty'],
  [{ id: 'x', kind: 'network', details: 'No connection' }, undefined],
  [{ id: 'x', kind: 'host', details: 'No space' }, undefined],
  [{ id: 'x', kind: 'worker', details: 'Closed' }, undefined],
] satisfies [Failure, string | undefined][])('two runtime failures, %o', (failure, expected) => {
  const f = checked('broken', { writtenBy: 'session', basis: 'crash', sources: [] })
  f.stop = 'out of time'
  for (const i of [0, 2]) {
    const attempt = f.attempts[i]!
    attempt.failures = [{ ...failure, id: attempt.readings[0]! }]
    attempt.readings = []
  }
  f.readings = f.readings.filter(r => r.build === 'before')
  const run = saved(f)
  expect(run.answer).toBe(expected ? 'broken' : 'could not check')
  if (expected) expect(run.cases[0]?.title).toBe(expected)
})

test.each([
  ['failed once in five', { failed: 1, tried: 5 }],
  ['no old comparison', { before: [] }],
  ['the comparison is still running', { next: [{ purpose: 'before', build: 'before' }] }],
  ['the control was inconclusive', { next: [{ ask: 'another recording' }] }],
  ['a shortened recording lost the failure', { next: [{ ask: 'full recording' }] }],
] satisfies [string, Partial<Case>][])('%s cannot prove a failure', (_name, change) => {
  const f = checked('broken')
  Object.assign(f.cases[0]!, change)
  expect(saved(f)).toMatchObject({ answer: 'could not check', cases: [{ reason: 'not settled' }] })
})

test.each(['does not fit', 'effect unknown', 'cannot be read', 'never failed', 'needs internet', 'not settled'] as const)(
  'retain an inconclusive replay and how to repeat it, %s', reason => {
    const f = checked()
    const details = 'The new label was not available.'
    const remedy = 'Repeat the print request.'
    const item: Case = {
      ...subject, answer: 'could not check', restsOn: ['read-date1'], reason, details, remedy, failed: 1, tried: 5,
    }
    f.cases = [item]
    expect(saved(f)).toMatchObject({
      answer: 'could not check', cases: [item], gaps: [{ expectation: 'label', reason, details, remedy, untried: [label] }],
    })
  },
)

test('the startup verdict is binding even if another case passed', () => {
  const f = checked()
  f.startup = {
    answer: 'could not check', title: 'The original did not start', details: 'Server exited.',
    reason: 'does not start', restsOn: ['stopped'], remedy: 'Check the startup command.',
  }
  expect(decide(f).answer).toBe('could not check')
  f.startup = {
    answer: 'broken', title: 'New server exits', details: 'It exited twice.',
    restsOn: ['s1', 's2'], before: ['p1', 'p2'], failed: 2, tried: 2,
  }
  f.stop = 'stopped'
  const result = decide(f)
  expect(result.answer).toBe('broken')
  expect(result.progress).toContainEqual({ kind: 'broken', title: 'New server exits' })
  expect(result.gaps[0]?.reason).toBe('stopped')
})

test('reordering independent evidence cannot withdraw a confirmed failure or alter its references', () => {
  const f = empty()
  const proof = add(f, 'broken', { writtenBy: 'session', basis: 'existing' })()
  f.validations = [proof, { ...proof, word: 'explained', proof: { sources: [{ from: 'fix', words: 'Omit dates.' }] } }]
  add(f, 'works', { id: 'weight' }, 'unit')
  add(f, 'broken', { id: 'address', basis: 'existing' }, 'town')
  f.cases.at(-1)!.old = true
  f.gaps.push(
    { reason: 'cannot measure', details: 'No scale.', remedy: 'Weigh it.', untried: ['Weight'] },
    { reason: 'needs internet', details: 'No tracking.', remedy: 'Check in person.', untried: ['Tracking'] },
  )
  const copy = structuredClone(f)
  const original = decide(f)
  expect(f).toEqual(copy)
  expect(original).toMatchObject({ answer: 'broken', oldBugs: [{ check: 'town' }], cases: [{ check: 'date' }, { check: 'unit' }] })
  expect(decide({
    ...f, expectations: f.expectations.toReversed(), recordings: f.recordings.toReversed(),
    readings: f.readings.toReversed(), attempts: f.attempts.toReversed(), validations: f.validations.toReversed(),
    cases: f.cases.toReversed(), gaps: f.gaps.toReversed(),
  })).toEqual(original)
})

test('a passing check cannot replace a separate gap with no check ID', () => {
  const f = checked()
  const other: Case = {
    answer: 'could not check', expectation: 'label', reason: 'needs internet', details: 'Could not contact the printer.', restsOn: [],
  }
  f.cases.push(other)
  expect(saved(f)).toMatchObject({ answer: 'could not check', gaps: [{ reason: 'needs internet' }] })
})

test('a second correction can cover the part that the first correction missed', () => {
  const f = empty()
  const look = add(f, 'broken', { writtenBy: 'session' })()
  f.validations = [{ ...look, word: 'explained' }]
  f.replacements = []
  for (const answer of ['less', 'whole'] as const) {
    add(f, 'works', { writtenBy: 'session' }, answer)
    f.expectations.pop()
    f.recordings.at(-1)!.checks[0]!.replaces = 'date'
    f.replacements.push({ expectation: 'label', check: answer, answer, why: 'Checked the destination.' })
  }
  expect(saved(f).answer).toBe('works')
  expect(decide({ ...f, recordings: f.recordings.toReversed() })).toEqual(decide(f))
})

test.each([
  ['the first check once more', 'date', undefined], ['the failed attempt', 'attempt', undefined],
  ['the first check while the attempt has shown a failure', 'date', 1],
] as const)('a complete correction also settles an earlier attempt at one, when it names %s', (_name, replaces, failed) => {
  const f = checked('works', { writtenBy: 'session' })
  f.cases[0] = { ...subject, answer: 'could not check', reason: 'cannot be read', details: 'Two dates match.', restsOn: ['read-date1'] }
  for (const [check, named] of [['attempt', 'date'], ['complete', replaces]] as const) {
    add(f, 'works', { writtenBy: 'session' }, check)
    f.expectations.pop()
    f.recordings.at(-1)!.checks[0]!.replaces = named
  }
  f.cases[1] = {
    ...subject, check: 'attempt', answer: 'could not check', reason: 'does not fit', details: 'That option is already selected.',
    restsOn: [], ...(failed && { failed, tried: 2 }),
  }
  f.replacements = [{ ...subject, check: 'complete', answer: 'whole', why: 'It reads the printed copy.' }]
  expect(saved(f)).toMatchObject(failed ? { answer: 'could not check', cases: [{ check: 'attempt' }, { check: 'complete' }] }
    : { answer: 'works', gaps: [], cases: [{ check: 'complete' }] })
  expect(decide({ ...f, recordings: f.recordings.toReversed() })).toEqual(decide(f))
})

test('evidence of the original build or a control alone cannot clear the independent review', () => {
  const { f, compare, assessed } = comparing()
  compare('after')
  for (const cited of [f.cases[0]!.before!, f.attempts.at(-1)!.readings]) {
    f.coverage!.covered![0]!.restsOn = cited
    expect(assessed()).toMatchObject({ answer: 'could not check', gaps: [{ reason: 'no last look' }] })
  }
})

test('an app crash followed by a worker failure does not reproduce the crash', () => {
  const f = checked('broken', { basis: 'crash', writtenBy: 'session' })
  f.attempts[0]!.failures = [{ kind: 'exit', id: 'exit', details: 'App ended.', lastLines: [] }]
  f.attempts[2]!.failures = [{ kind: 'worker', id: 'worker', details: 'Pipe closed.' }]
  f.cases[0]!.restsOn = ['exit', 'worker']
  expect(decide(f).answer).toBe('could not check')
  f.cases[0]!.restsOn = ['worker', 'exit']
  expect(decide(f).answer).toBe('could not check')
})

test('a known failure on the same check stays established after a later explanation and correction', () => {
  const f = empty()
  const validate = add(f, 'broken', { basis: 'existing', writtenBy: 'session' })
  const original = f.cases[0]!
  original.previous = { answer: 'could not check', run: '7', failing: 'e'.repeat(64) }
  f.validations = [{ ...validate(), word: 'explained' }]
  add(f, 'works', undefined, 'corrected')
  f.expectations.pop()
  f.recordings[1]!.checks[0]!.replaces = 'date'
  f.replacements = [{ expectation: 'label', check: 'corrected', answer: 'whole', why: 'It tests the printed copy.' }]
  expect(decide(f)).toMatchObject({ answer: 'broken', cases: [{ answer: 'works' }, original] })
})

test('an action the old build did not have can break a new promise', () => {
  const f = checked('broken')
  f.cases[0]!.before = []
  for (const attempt of f.attempts.filter(a => a.purpose === 'before')) {
    attempt.readings = []
    attempt.steps[0]!.result = { outcome: 'not sent', because: 'Printing labels was not available.' }
  }
  f.readings = f.readings.filter(r => r.build === 'after')
  expect(saved(f).answer).toBe('broken')
  for (const attempt of f.attempts.filter(a => a.purpose === 'before')) attempt.steps = []
  expect(decide(f).answer).toBe('could not check')
})

test.each(['crash', 'stop', 'dependency', 'network'] as const)('a repeated %s interrupts a session case before the final reading', kind => {
  const f = checked('broken', { writtenBy: 'session' })
  for (const i of [0, 2]) {
    const attempt = f.attempts[i]!
    const id = attempt.readings[0]!
    attempt.readings = []
    attempt.eligible = false
    attempt.reason = 'effect unknown'
    if (kind === 'crash') {
      attempt.failures = [{ id, kind: 'exit', exitCode: 8, lastLines: [], details: 'Exited while printing.' }]
    } else {
      attempt.stop = {
        id, stage: 'start', cause: kind === 'stop' ? 'app' : kind, build: 'after', command: ['node', 'label.js'],
        attempt: { id: attempt.id, purpose: attempt.purpose }, lastLines: ['Stopped on restart.'],
      }
    }
  }
  f.readings = f.readings.filter(r => r.build === 'before')
  const result = decide(f)
  const broken = kind === 'crash' || kind === 'stop'
  expect(saved(f).answer).toBe(broken ? 'broken' : 'could not check')
  expect(result.progress.some(p => p.kind === 'checking')).toBe(false)
  if (broken) expect(result.cases[0]!.title).toBe(kind === 'crash' ? 'The app stopped with exit code 8' : 'The new build does not start')
})

test('an unreachable original condition is set aside by ID, never by the wording it shares with another role', () => {
  const f = checked('works', { basis: 'existing', as: 'Clerk' })
  const missing: SavedExpectation = { ...f.expectations[0]!, id: 'courier', as: 'Courier' }
  f.expectations.push(missing)
  const exclusion = { expectation: 'courier', says: label, sources: missing.sources, reason: 'No courier account is available.' }
  f.exclusions = [exclusion]
  expect(decide(f)).toMatchObject({
    answer: 'works', gaps: [], exclusions: [exclusion], progress: [{ kind: 'promises', count: 1 }],
  })
  missing.basis = 'current'
  expect(decide(f).answer).toBe('could not check')
  missing.basis = 'existing'
  missing.loss = true
  expect(decide(f).answer).toBe('could not check')
})

test('an exclusion cannot remove a failure, even if it was seen only once', () => {
  const f = checked('broken', { basis: 'existing' })
  const exclusion = { expectation: 'label', says: label, sources: [source], reason: 'No printer available.' }
  f.exclusions = [exclusion]
  expect(decide(f).answer).toBe('broken')
  const details = 'The failure happened only once.'
  f.cases[0] = {
    ...subject, answer: 'could not check', reason: 'not settled', details, restsOn: ['read-date1'], failed: 1, tried: 5,
    next: [{ ask: 'another recording' }],
  }
  expect(decide(f)).toMatchObject({ answer: 'could not check', gaps: [{ expectation: 'label', details }] })
})

test('an exclusion cannot withdraw what an earlier run has seen, even if it came only now and then', () => {
  const f = checked('works', { basis: 'existing', writtenBy: 'session' })
  f.exclusions = [{ expectation: 'label', says: label, sources: [source], reason: 'No printer available.' }]
  expect(decide(f).gaps).toMatchObject([{ reason: 'no promises' }])
  f.cases[0] = {
    ...subject, answer: 'could not check', reason: 'never failed', details: 'The label had its date on the failing build too.',
    restsOn: ['read-date1'], failed: 0, tried: 1, next: [{ ask: 'another recording' }], previous: unconfirmed,
  }
  const open = { answer: 'could not check', gaps: [{ expectation: 'label', reason: 'never failed' }] }
  expect(decide(f)).toMatchObject(open)
  const everyTime = { ...unconfirmed, failed: 2, tried: 2 }
  f.cases[0] = { ...f.cases[0]!, previous: everyTime }
  expect(decide(f).gaps).toMatchObject([{ reason: 'no promises' }])
  f.cases[0] = { ...f.cases[0]!, previous: { ...everyTime, failing: builds.after.hash } }
  expect(decide(f)).toMatchObject(open)
})

test.each([['hand', 'could not check'], ['session', 'works']] as const)('a better case in place of one by %s that cannot be played', (writtenBy, answer) => {
  const f = checked('works', { writtenBy })
  f.cases[0] = {
    ...subject, answer: 'could not check', reason: 'does not fit', details: 'The field already has that value.', restsOn: [],
    next: [{ ask: 'another recording' }],
  }
  add(f, 'works', {}, 'revised')
  f.expectations.pop()
  f.recordings[1]!.checks[0]!.replaces = 'date'
  f.replacements = [{ ...subject, check: 'revised', answer: 'whole', why: 'It reads the printed copy.' }]
  expect(saved(f)).toMatchObject({ answer, cases: answer === 'works' ? [{ check: 'revised' }] : [{ check: 'date' }, { check: 'revised' }] })
})

test('what a better case adds to a promise written by hand counts only after a second reader', () => {
  const f = checked()
  const look = add(f, 'broken', {}, 'revised')()
  f.expectations.pop()
  f.recordings[1]!.checks.push({ id: 'printed', reading: 'day', equals: 'Tuesday', replaces: 'date' })
  expect(decide(f)).toMatchObject({ answer: 'could not check', progress: [{ count: 1 }, { kind: 'checking', title }] })
  f.validations = [look]
  expect(decide(f)).toMatchObject({ answer: 'broken', cases: [{ answer: 'works' }, { check: 'revised', answer: 'broken' }] })
})

test('the final reader needs evidence for the remaining promise after an earlier bug is accepted', () => {
  const f = checked('broken', { writtenBy: 'session' })
  f.cases[0]!.previous = { answer: 'broken', run: '7' }
  f.accepted = [{ ...subject, title }]
  f.decisions.push({ title, words: 'Drafts leave the date blank.' })
  f.coverage!.covered = []
  add(f, 'works', { id: 'printed' }, 'printedDate')
  expect(saved(f)).toMatchObject({ answer: 'works', decisions: f.decisions, cases: [{ check: 'printedDate' }] })
  f.cases.shift()
  expect(saved(f).answer).toBe('works')
  f.coverage!.covered = []
  expect(saved(f).answer).toBe('could not check')
})

test('a visit or two references to the same fresh attempt cannot confirm a session case', () => {
  const f = empty()
  const look = add(f, 'broken', { writtenBy: 'session' })()
  f.validations = [look]
  const candidate = f.cases[0]!
  candidate.restsOn[1] = look.proof.readings[0]!
  expect(decide(f).answer).toBe('could not check')
  candidate.restsOn[1] = candidate.restsOn[0]!
  expect(decide(f).answer).toBe('could not check')
})

test('a revised case can inherit a failing snapshot without inheriting confirmation of its new check', () => {
  const f = empty()
  add(f, 'works', { writtenBy: 'session' })
  const validate = add(f, 'broken', { writtenBy: 'session' }, 'revised')
  f.expectations.pop()
  f.recordings[1]!.checks[0]!.replaces = 'date'
  const changed = f.cases[1]!
  changed.previous = { run: '7', answer: 'broken', failing: 'd'.repeat(64) }
  changed.next = [{ ask: 'second look' }]
  expect(decide(f)).toMatchObject({
    answer: 'could not check', cases: [{ answer: 'works' }, { answer: 'could not check', failing: { hash: 'd'.repeat(64) } }],
  })
  f.validations = [validate()]
  expect(decide(f).answer).toBe('broken')
})

test('an earlier failure that shows something else after a fix can be explained and replaced like a new one', () => {
  const f = empty()
  const look = add(f, 'broken', { writtenBy: 'session' })()
  add(f, 'works', { writtenBy: 'session' }, 'revised')
  f.expectations.pop()
  f.recordings[1]!.checks[0]!.replaces = 'date'
  f.validations = [{ ...look, word: 'explained', because: 'The check left out the second label.' }]
  f.replacements = [{ expectation: 'label', check: 'revised', answer: 'whole', why: 'It names both labels.' }]
  f.cases[0]!.previous = { run: '7', answer: 'broken', failing: 'd'.repeat(64) }
  expect(decide(f).answer).toBe('broken')
  f.cases[0]!.next = [{ ask: 'second look' }]
  expect(decide(f)).toMatchObject({ answer: 'works', cases: [{ check: 'revised' }] })
  delete f.replacements
  expect(decide(f)).toMatchObject({ answer: 'could not check', gaps: [{ details: 'The check left out the second label.' }] })
})

test('a new failure after a crash needs the requested second look even on the same check', () => {
  const f = empty()
  const validate = add(f, 'broken', { writtenBy: 'session' })
  f.cases[0]!.previous = previousCrash
  f.cases[0]!.next = [{ ask: 'second look' }]
  expect(decide(f)).toMatchObject({
    answer: 'could not check', cases: [{ answer: 'could not check', failing: { hash: previousCrash.failing } }],
    progress: [{ kind: 'promises', count: 1 }, { kind: 'checking', title }],
  })
  f.validations = [validate()]
  expect(decide(f).answer).toBe('broken')
})

const oneFailure = { run: '7', answer: 'could not check', failed: 1, tried: 5, actual: null, failing: 'd'.repeat(64) } as const
const unconfirmed = { ...oneFailure, unconfirmed: true } as const

test('a confirmed failure still counts after a partial fix failed only once in five', () => {
  const f = checked('broken', { writtenBy: 'session', basis: 'existing' })
  const original = empty()
  const confirmation = { ...add(original, 'broken')(), run: '5', readings: [original.readings.at(-1)!] }
  const previous = new Map([[subject.check, { ...oneFailure, established: true as const, confirmation }]])
  f.cases = assess({ expectation: f.expectations[0]!, recording: f.recordings[0]!, previous }, { ...f, builds }).cases
  expect(saved(f)).toMatchObject({ answer: 'broken', cases: [{ ...subject, answer: 'broken' }] })
})

test.each([false, true])('a shared crash cannot settle an intermittent date check, previously confirmed %s', established => {
  const f = checked('works', { basis: 'existing' })
  const date = f.readings[0]!
  f.attempts = []
  f.readings = []
  for (const build of ['after', 'before'] as const) {
    for (const n of [1, 2, 3, 4, 5]) {
      const attempt: Reading['attempt'] = { id: build + n, purpose: build === 'before' ? 'before' : n === 1 ? 'first' : 'again' }
      const id = 'read-' + attempt.id
      const busy = n === 1 || (n === 3 && build === 'after')
      if (!busy) f.readings.push({ ...date, id, attempt, build })
      f.attempts.push({
        ...subject, ...attempt, build, steps: [{ number: 1, result: { outcome: 'done' } }], readings: busy ? [] : [id],
        failures: busy ? [{ id, kind: 'response', place: '/label', status: 503, details: 'Busy' }] : [],
      })
    }
  }
  f.coverage!.covered = [{ expectation: 'label', restsOn: ['read-after2'] }]
  const prior = established ? { ...oneFailure, established: true as const } : unconfirmed
  const previous = new Map([[subject.check, prior]])
  f.cases = assess({ expectation: f.expectations[0]!, recording: f.recordings[0]!, previous }, { ...f, builds }).cases
  expect(saved(f)).toMatchObject({
    answer: 'could not check', oldBugs: [{ title: '/label answered with status 503', old: true, failed: 2, tried: 5 }],
    cases: [{ ...subject, answer: 'could not check', previous: prior, failing: { hash: prior.failing } }],
    gaps: [{ expectation: 'label', reason: 'not settled' }],
  })
})

test.each([
  ['a crash', 'hand', previousCrash],
  ['a crash', 'session', previousCrash],
  ['one failure in five', 'hand', unconfirmed],
  ['one failure in five', 'session', unconfirmed],
] as const)('after %s a %s check can reveal an old defect', (_history, writtenBy, prior) => {
  const f = empty()
  const validate = add(f, 'broken', { writtenBy, basis: 'existing' })
  for (const reading of f.readings) if (reading.state === 'read') reading.value = 'null'
  const previous = new Map([[subject.check, prior]])
  f.cases = assess({ expectation: f.expectations[0]!, recording: f.recordings[0]!, previous }, { ...f, builds }).cases
  if (writtenBy === 'session') {
    expect(saved(f).answer).toBe('could not check')
    f.validations = [validate()]
  }
  expect(saved(f)).toMatchObject({ answer: 'works', cases: [], oldBugs: [{ ...subject, old: true }] })
  f.expectations[0]!.basis = 'current'
  f.expectations[0]!.sources = [source]
  expect(saved(f)).toMatchObject({ answer: 'broken', oldBugs: [] })
})

test('a check that first ran after a crash can be corrected with independent proof', () => {
  const f = empty()
  const look = add(f, 'broken', { writtenBy: 'session' })()
  f.cases[0]!.previous = previousCrash
  f.cases[0]!.next = [{ ask: 'second look' }]
  f.validations = [{ ...look, word: 'explained', because: 'The check read the date of purchase.' }]
  add(f, 'works', { writtenBy: 'session' }, 'delivery')
  f.expectations.pop()
  f.recordings[1]!.readings.day = { as: 'visitor', result: 'reply', field: 'body', pointer: '/delivery' }
  f.recordings[1]!.checks[0]!.replaces = 'date'
  expect(saved(f).answer).toBe('could not check')
  f.replacements = [{ ...subject, check: 'delivery', answer: 'whole', why: 'It reads the delivery date.' }]
  expect(saved(f)).toMatchObject({ answer: 'works', cases: [{ check: 'delivery' }] })
})

test('an accepted earlier issue alone is no evidence that the rest of the app works', () => {
  const f = checked('broken')
  f.cases[0]!.previous = { run: '7', answer: 'broken' }
  f.accepted = [{ ...subject, title }]
  f.decisions.push({ title, words: 'Drafts leave the date blank.' })
  f.coverage!.covered = []
  expect(saved(f)).toMatchObject({ answer: 'could not check', cases: [], gaps: [{ reason: 'no promises' }] })
})
