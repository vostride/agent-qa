import { expect, test } from 'vitest'
import { crashId, type Check, type Recording } from '@vostride/protocol/cases'
import { Failure, Next, parseRun, type Case, type Reading, type Run, type Trace } from '@vostride/protocol/facts'
import { assess, type RecordedCase } from './attempts.ts'

const hash = 'c'.repeat(64)
const before = { purpose: 'before', build: 'before' }
const first = { purpose: 'first', build: 'after' }
const again = { purpose: 'again', build: 'after' }
const omit = 'without the deciding step'
const saved = 'on the failing build'
const control = { purpose: 'control', build: 'after', control: omit }
const original = { ...control, build: 'before' }
const snapshot = { purpose: 'control', build: 'failing', control: saved, failing: hash }
const record = { ask: 'another recording' }
const review = { ask: 'second look' }
const absent = Symbol('absent')
const multiple = Symbol('multiple')
const unavailable = Symbol('unavailable')
const refused = Symbol('refused')
const nowhere = Symbol('nowhere')
const label: Check = { id: 'label', reading: 'state', equals: 'sent' }
const count: Check = { id: 'count', reading: 'items', equals: '6' }
const as = 'Nora'
const order: Recording = {
  version: 1, expectation: 'parcel', ifBroken: 'The parcel still awaits shipping',
  steps: [{ do: 'open', as, path: '/order' }, { do: 'click', as, role: 'button', name: 'Send', deciding: true }],
  readings: { state: { as, term: 'State' }, items: { as, term: 'Items' } }, checks: [label],
}

type Purpose = Exclude<Trace['purpose'], 'control'> | NonNullable<Trace['control']>

function example(changes: Partial<Recording> = {}) {
  const recording = { ...order, ...changes }
  const previous = new Map<string, NonNullable<Case['previous']>>()
  const subject: RecordedCase = {
    expectation: {
      version: 1, id: recording.expectation, says: 'Shipping a parcel updates its state.',
      writtenBy: 'hand', basis: 'existing', sources: [],
    },
    recording, previous,
  }
  const run: Run = {
    version: 1, input: 'asked.json', id: '3', title: 'Ship parcels', message: 'Ship parcels', image: 'sha256:' + hash,
    builds: { before: { folder: 'builds/before', hash: 'a'.repeat(64) }, after: { folder: 'builds/after', hash: 'b'.repeat(64) } },
    rules: 1, elapsedMs: 50, answer: 'could not check', expectations: [subject.expectation], recordings: [recording],
    attempts: [], readings: [], files: [], cases: [], decisions: [], questions: [], oldBugs: [], gaps: [], warnings: [],
    omissions: [], listFinished: false, lastLook: false,
  }
  function play(id: string, purpose: Purpose, values: unknown[] = [], options: Partial<Trace> = {}) {
    const build = options.build ?? (purpose === saved ? 'failing' : purpose === 'before' ? 'before' : 'after')
    const attempt = purpose === 'first' || purpose === 'before' || purpose === 'again' || purpose === 'look'
      ? { id, purpose } : { id, purpose: 'control' as const, control: purpose }
    const trace: Trace = {
      ...attempt, build, ...(purpose === saved && { failing: hash }),
      ...(purpose !== 'look' && { expectation: recording.expectation, check: recording.checks[0]!.id }),
      steps: recording.steps.flatMap((step, i) => purpose === omit && 'deciding' in step && step.deciding
        ? [] : [{ number: i + 1, result: { outcome: 'done' as const }, ...(purpose === 'look' && { step }) }]),
      readings: [], ...options,
    }
    run.attempts.push(trace)
    for (const [i, value] of values.entries()) {
      if (value === undefined) continue
      const check = recording.checks[i]!
      const observed = {
        id: id + '-' + check.id, attempt, build, person: purpose === 'as another person' ? 'Luis' : as,
        place: '/order', record: 'Parcel', field: [check.reading], kept: ['receipt.png'],
        ...(purpose !== 'look' && { expectation: recording.expectation, check: check.id }),
      }
      const reading: Reading = value === absent ? { ...observed, state: 'not there', anchor: 'Order' }
        : value === refused ? { ...observed, state: 'not there', reason: 'The page answered with HTTP 404.' }
        : value === multiple ? { ...observed, state: 'more than one' }
        : value === unavailable ? { ...observed, state: 'not read', reason: 'The page was incomplete.' }
        : value === nowhere ? { ...observed, state: 'not read', reason: 'There was no list.', notFound: 'place' }
        : { ...observed, state: 'read', value: JSON.stringify(value) }
      run.readings.push(reading)
      trace.readings.push(reading.id)
    }
    if (trace.readings.length) run.files.push({ path: 'files/' + id + '/receipt.png', hash })
    return trace
  }
  function pair(i: number, after: unknown[], original = ['sent'] as unknown[]) {
    play('o' + i, 'before', original)
    return play('n' + i, i === 1 ? 'first' : 'again', after)
  }
  function result(absentBefore?: Set<string>) {
    const assessment = assess(subject, { ...run, absentBefore })
    Next.parse(assessment.next)
    parseRun(JSON.stringify({ ...run, cases: assessment.cases, ...(previous.size && { earlier: 'runs/2' }) }))
    return assessment
  }
  return { recording, previous, subject, run, play, pair, result }
}

test('requests only the missing sides and cites two fresh failures and their paired originals', () => {
  const { play, result, run } = example()
  expect(result().next).toEqual([first, before])
  play('old', 'before', ['sent'])
  expect(result().next).toEqual([first])
  play('new', 'first', ['ready'])
  expect(result()).toMatchObject({
    next: [again, before], cases: [{ answer: 'could not check', reason: 'not settled', failed: 1, tried: 1, restsOn: ['new-label'] }],
  })
  play('again', 'again', ['ready'])
  expect(result().next).toEqual([before])
  play('original', 'before', ['sent'])
  expect(result()).toMatchObject({
    next: [], cases: [{
      check: 'label', answer: 'broken', old: false, failed: 2, tried: 2, title: order.ifBroken, failing: run.builds.after,
      restsOn: ['new-label', 'again-label'], before: ['old-label', 'original-label'], picture: 'files/new/receipt.png',
    }],
  })
})

test('delivery order and identical repeated replies cannot change the evidence or frequency', () => {
  const { pair, run, result, subject } = example()
  for (const n of [1, 2]) {
    pair(n, ['held'])
    const expected = result()
    const attempts = [...run.attempts, ...structuredClone(run.attempts)].toReversed()
    const readings = [...structuredClone(run.readings), ...run.readings].toReversed()
    const copy = structuredClone({ ...run, attempts, readings })
    const facts = { ...run, attempts, readings }
    expect(assess(subject, facts)).toEqual(expected)
    expect(facts).toEqual(copy)
  }
})

test.each([1, 2])('one inconsistent pair schedules every remaining pair, with %i failures overall', failed => {
  const { pair, result } = example()
  pair(1, ['ready'])
  pair(2, ['sent'])
  expect(result().next).toEqual([again, before, again, before, again, before])
  for (const i of [3, 4, 5]) pair(i, [i === 5 && failed === 2 ? 'ready' : 'sent'])
  expect(result()).toMatchObject({
    next: failed === 2 ? [] : [record], cases: [{
      answer: failed === 2 ? 'broken' : 'could not check', tried: 5, failed, old: false,
      restsOn: failed === 2 ? ['n1-label', 'n5-label'] : ['n1-label'], picture: 'files/n1/receipt.png',
      before: ['o1-label', 'o2-label', 'o3-label', 'o4-label', 'o5-label'],
    }],
  })
})

test('two different effects failing once each do not confirm one another', () => {
  const { pair, result } = example({ checks: [label, count] })
  pair(1, ['ready', '6'], ['sent', '6'])
  pair(2, ['sent', '5'], ['sent', '6'])
  expect(result().next).toHaveLength(6)
  for (const i of [3, 4, 5]) pair(i, ['sent', '6'], ['sent', '6'])
  expect(result()).toMatchObject({ next: [record], cases: [
    { check: 'label', answer: 'could not check', failed: 1, tried: 5, restsOn: ['n1-label'] },
    { check: 'count', answer: 'could not check', failed: 1, tried: 5, restsOn: ['n2-count'] },
  ] })
})

test('one matching old failure out of five counts even if the guarantee is new', () => {
  const { subject, pair, result } = example()
  for (let i = 1; i <= 5; i++) pair(i, [i <= 2 ? 'ready' : 'sent'], [i === 4 ? 'ready' : 'sent'])
  for (const basis of ['existing', 'current'] as const) {
    subject.expectation.basis = basis
    expect(result().cases[0]).toMatchObject({ answer: 'broken', old: true, failed: 2, tried: 5 })
  }
})

test('the same failed check with a different old result is a regression', () => {
  const { pair, result } = example()
  pair(1, ['returned'], ['ready'])
  pair(2, ['waiting'], ['ready'])
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'broken', old: false, failed: 2 }] })
})

test('an old failure counts as old although it shows another time in every attempt', () => {
  for (const [word, old] of [['lost', true], ['sold', false]] as const) {
    const { pair, result } = example()
    pair(1, ['lost at 10:02:07'], [word + ' at 10:02:09'])
    pair(2, ['lost at 10:02:31'], [word + ' at 10:02:34'])
    expect(result().cases[0]).toMatchObject({ answer: 'broken', old, failed: 2 })
  }
})

test.each([
  ['101', '103', '105', '107'],
  ['5bd0133f-a55f-4702-bacd-305556896e73', 'c95cb459-4f77-4174-9534-93283d40429e',
    '50fe6791-ab31-4413-8e27-547c134e6057', 'a59409e3-cc54-479b-bf05-f871fbf73c00'],
  ['019441f3-19a7-7699-b780-426614174000', '019441f4-0003-7364-9010-5035318eab19',
    '019441f3-4bb7-7e05-938a-82a99173f02c', '019441f4-0920-7e7b-8248-42da64686555'],
  ['V1StGXR8_Z5jdHi6B-myT', 'kPw-t9LxQzRmAeYb7hCuN', 'Zr4uNfKqWv8DsXo1_-GiE', 'bHcMjTePyVaLwSk3Rq0nU'],
  ['ra-cIfoiPQ-sitstfCAug', 'YkHKwtyWkHLoEdCgHDBCB', 'Ar-CJYCYwFjIFWGDAuJxJ', 'KwIBymedTJqcQeIaXMpPI'],
])('a changing ID such as %s leaves the name and file type to compare', (a, b, c, d) => {
  for (const [name, original, old] of [
    ['label-*.pdf', 'label-*.pdf', true],
    ['label-*.html', 'label-*.pdf', false],
    ['draft-*.pdf', 'label-*.pdf', false],
    ['*_draft.pdf', '*_label.pdf', false],
  ] as const) {
    const { pair, previous, result, subject } = example({ checks: [{ ...label, equals: 'label.pdf' }] })
    pair(1, [name.replace('*', a)], [original.replace('*', b)])
    pair(2, [name.replace('*', c)], [original.replace('*', d)])
    expect(result().cases[0]).toMatchObject({ answer: 'broken', old, failed: 2 })
    subject.expectation.writtenBy = 'session'
    previous.set(label.id, { run: '2', answer: 'broken', failing: hash, actual: original.replace('*', b) })
    expect(result().next).toEqual(old ? [] : [review])
  }
})

test('a changing time in a file name does not hide a different year', () => {
  const { pair, result } = example({ checks: [{ ...label, equals: 'export.csv' }] })
  pair(1, ['export-2027-01-01T20-10-07-015Z.csv'], ['export-2026-01-01T20-10-17-240Z.csv'])
  pair(2, ['export-2027-01-01T20-10-18-404Z.csv'], ['export-2026-01-01T20-10-23-003Z.csv'])
  expect(result().cases[0]).toMatchObject({ answer: 'broken', old: false, failed: 2 })
})

test.each([true, false])('a repeated wrong list respects check ordering set to %s', inOrder => {
  const { pair, result } = example({ checks: [{ ...label, equals: ['A', 'B'], inOrder }] })
  for (const i of [1, 2]) pair(i, [['B', 'C']], [['C', 'B']])
  expect(result().cases[0]).toMatchObject({ answer: 'broken', old: !inOrder, missing: ['A'], tooMuch: ['C'] })
})

test('an old refusal does not establish the same setup despite the same wrong total', () => {
  const { play, result } = example({ checks: [{ ...label, given: true }, count] })
  for (const i of [1, 2]) {
    const old = play('o' + i, 'before', ['waiting', '5'])
    old.steps[1]!.result = { outcome: 'done', form: { path: '/order', button: 'Send', outcome: 'refused' } }
    play('n' + i, i === 1 ? 'first' : 'again', ['sent', '5'])
  }
  expect(result()).toMatchObject({ cases: [{ check: 'count', answer: 'broken', old: false, before: ['o1-count', 'o2-count'] }] })
})

test.each([403, 409])('a simultaneous 409 can change hands only if the old refusal was the same (HTTP %i)', status => {
  const { play, result } = example({
    steps: [
      { as, do: 'request', method: 'POST', path: '/orders/1', result: 'first' },
      { as: 'Luis', do: 'request', method: 'POST', path: '/orders/2', result: 'second', when: 'at the same moment' },
    ],
    readings: { items: { as, path: '/orders', role: 'status' } }, checks: [count],
  })
  for (const i of [1, 2, 3, 4, 5]) {
    const old = play('o' + i, 'before', ['5'])
    const current = play('n' + i, i === 1 ? 'first' : 'again', ['5'])
    old.steps[1]!.result = { outcome: 'done', status }
    current.steps[0]!.result = { outcome: 'done', status: 409 }
    for (const t of [old, current]) t.steps[1]!.timing = i % 2 ? 'forward' : 'reverse'
  }
  expect(result().cases[0]).toMatchObject({ answer: 'broken', old: status === 409 })
})

test('failed or unknown setup invalidates a later reading without making the setup a bug', () => {
  for (const state of ['waiting', multiple, unavailable]) {
    const { pair, result } = example({ checks: [{ ...label, given: true }, count] })
    for (const i of [1, 2]) pair(i, [state, '5'], ['sent', '6'])
    expect(result()).toMatchObject({ next: [record], cases: [{ check: 'count', answer: 'could not check', tried: 0, failed: 0 }] })
  }
})

test('known absence of an action on the old build differs from an unavailable baseline', () => {
  const { play, result, subject } = example()
  subject.expectation.basis = 'current'
  for (const i of [1, 2]) {
    const old = play('o' + i, 'before')
    old.steps[1]!.result = { outcome: 'not sent', because: 'No Send button.' }
    play('n' + i, i === 1 ? 'first' : 'again', ['held'])
  }
  expect(result()).toMatchObject({ cases: [{ answer: 'could not check', reason: 'does not fit' }] })
  expect(result(new Set(['o1', 'o2']))).toMatchObject({ cases: [{ answer: 'broken', old: false, before: [] }] })
})

test.each([
  ['does not fit', { outcome: 'not sent', because: 'There is no matching button “Print”.' }],
  ['effect unknown', { outcome: 'unknown', mismatch: true, because: 'An unexpected dialog interrupted the action.' }],
] as const)('a step that stops a case has to be recorded again, unless it stops only the control, %s', (reason, step) => {
  const steps: Recording['steps'] = [...order.steps, { do: 'click', as, role: 'button', name: 'Print' }]
  const stopped = { reason, details: step.because, eligible: false }
  const wrong = example({ steps })
  wrong.play('o1', 'before', ['sent'])
  wrong.play('n1', 'first', [], stopped).steps[2]!.result = step
  expect(wrong.result()).toMatchObject({ next: [record], cases: [{
    answer: 'could not check', reason, details: step.because, remedy: 'Record the action again on fresh data.',
  }] })
  const dependent = example({ steps })
  dependent.pair(1, ['sent'])
  dependent.play('skipped', omit, [], stopped).steps[1]!.result = step
  expect(dependent.result()).toMatchObject({ next: [record], cases: [{
    answer: 'could not check', reason, details: 'The case could not be played without the deciding step. ' + step.because,
    remedy: 'Choose another deciding step, or give a control that can be played to the end.',
  }] })
})

test.each<[Purpose, string, string?]>([
  ['first', 'The page could not be read after the action.'],
  ['with another step', 'The app did not finish answering the request.'],
  ['first', 'Nora’s click sent several requests at once.', 'Use a request step for each person.'],
])('a lost reply needs a fresh attempt, %s', (purpose, details, remedy) => {
  const request = { as, do: 'request', method: 'POST', path: '/send' } as const
  const { pair, play, result } = example({ control: { number: 2, step: request } })
  if (purpose === 'first') play('old', 'before', ['sent'])
  else pair(1, ['sent'])
  const lost = play('lost', purpose, [], { reason: 'effect unknown', details, remedy, eligible: false })
  lost.steps[1]!.result = { outcome: 'unknown', because: 'The browser did not receive a complete reply.' }
  expect(result().cases).toMatchObject([{
    answer: 'could not check', reason: 'effect unknown', details, remedy: remedy ?? 'Repeat the case on fresh data.',
  }])
})

test('what the old build cannot show leaves only a failure open, not a promise that holds', () => {
  for (const old of [unavailable, multiple, 'refused'] as const) {
    const { play, result, subject } = example({ checks: [label, count] })
    const trace = play('o1', 'before', old === 'refused' ? [] : [old, old])
    if (old === 'refused') {
      trace.steps[1]!.result = { outcome: 'not sent', because: 'No Send button.' }
      trace.reason = 'does not fit'
    }
    play('n1', 'first', ['sent', '5'])
    play('skipped', omit, ['waiting', '5'])
    // The author of a wrong check can hand in a better one only after somebody else has looked at the failure.
    for (const [writtenBy, wanted] of [['hand', record], ['session', review]] as const) {
      subject.expectation.writtenBy = writtenBy
      expect(result()).toMatchObject({ next: [wanted], cases: [
        { check: 'label', answer: 'works', tried: 1, before: [] },
        { check: 'count', answer: 'could not check', failed: 1, tried: 1, next: [wanted] },
      ] })
    }
  }
})

test('a promise can hold where the old build crashed', () => {
  const { play, result } = example()
  play('o1', 'before', [], { failures: [{ id: 'exit', kind: 'exit', step: 2, details: 'It ended.', lastLines: [] }] })
  play('n1', 'first', ['sent'])
  play('skipped', omit, ['waiting'])
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'works', tried: 1, before: [] }] })
})

test('a new session failure needs independent proof, a known one counts as long as it shows the same', () => {
  const { pair, previous, subject, result, run } = example()
  subject.expectation.writtenBy = 'session'
  pair(1, ['lost'])
  pair(2, ['lost'])
  expect(result()).toMatchObject({ next: [review], cases: [{ answer: 'broken', next: [review] }] })
  previous.set(label.id, { run: '2', answer: 'broken', failing: hash, actual: 'lost' })
  expect(result()).toMatchObject({ next: [], cases: [{
    answer: 'broken', failing: run.builds.after, previous: { actual: 'lost', failing: hash },
  }] })
  // Behind the bug the check itself can be wrong. It then fails on a good fix too, with another value.
  for (const actual of ['waiting', undefined]) {
    previous.set(label.id, { run: '2', answer: 'broken', failing: hash, actual })
    expect(result()).toMatchObject({ next: [review], cases: [{ answer: 'broken', next: [review] }] })
  }
})

test('a correction needs its own proof, and a known failure of its own counts like any other', () => {
  const { pair, previous, subject, run } = example({ checks: [{ ...label, replaces: 'state' }] })
  pair(1, ['lost'])
  pair(2, ['lost'])
  const known = { run: '2', answer: 'broken', failing: hash, actual: 'lost' } as const
  for (const [prior, next] of [[{ ...known, inherited: true }, [review]], [known, []]] as const) {
    previous.set(label.id, prior)
    expect(assess(subject, run)).toMatchObject({ next, cases: [{ answer: 'broken' }] })
  }
})

test('a known failure shows the same as before, apart from the time', () => {
  const { pair, previous, subject, result } = example()
  subject.expectation.writtenBy = 'session'
  pair(1, ['lost at 10:02:07'])
  pair(2, ['lost at 10:02:31'])
  for (const [actual, next] of [['lost at 9:15:00', []], ['sold at 9:15:00', [review]]] as const) {
    previous.set(label.id, { run: '2', answer: 'broken', failing: hash, actual })
    expect(result()).toMatchObject({ next, cases: [{ answer: 'broken' }] })
  }
})

test('the report shows the known failure and not another one beside it, even if its time changes', () => {
  const { pair, previous, result } = example()
  previous.set(label.id, { run: '2', answer: 'broken', failing: hash, actual: 'lost at 9:15:00' })
  for (const [i, state] of ['held', 'lost at 10:02:07', 'sent', 'held', 'lost at 10:02:31'].entries()) pair(i + 1, [state])
  expect(result().cases).toMatchObject([{
    answer: 'broken', failed: 4, tried: 5, restsOn: ['n2-label', 'n1-label', 'n4-label', 'n5-label'], picture: 'files/n2/receipt.png',
  }])
})

test('what a fix still leaves missing needs a new second look, because it may stand elsewhere on the page by now', () => {
  const { pair, previous, subject, result } = example()
  subject.expectation.writtenBy = 'session'
  previous.set(label.id, { run: '2', answer: 'broken', failing: hash })
  pair(1, [absent])
  pair(2, [absent])
  expect(result()).toMatchObject({ next: [review], cases: [{ answer: 'broken', next: [review] }] })
})

test('a case written by hand needs no second look, but everything does that a better one finds', () => {
  for (const [replaces, next] of [[undefined, []], ['state', [review]]] as const) {
    const { pair, subject, run } = example({ checks: [{ ...label, replaces }, count] })
    pair(1, ['sent', '5'], ['sent', '6'])
    pair(2, ['sent', '5'], ['sent', '6'])
    expect(assess(subject, run).cases.find(c => c.check === 'count')).toMatchObject({ answer: 'broken', failed: 2, ...(next.length && { next }) })
    expect(assess(subject, run).next.filter(n => 'ask' in n)).toEqual(next)
  }
})

test('a failed visit never confirms a case and the shorter passing sequence does not explain it', () => {
  const { play, subject, pair, result } = example()
  play('look', 'look', ['ready'])
  subject.seen = { attempt: 'look', readings: { state: 'look-label' } }
  pair(1, ['ready'])
  expect(result().next).toEqual([again, before])
  const replay = example()
  replay.play('look', 'look', ['ready'])
  replay.subject.seen = subject.seen
  replay.pair(1, ['sent'])
  expect(replay.result()).toMatchObject({
    next: [{ ask: 'full recording' }], cases: [{ answer: 'could not check', failed: 0, tried: 1, restsOn: ['look-label', 'n1-label'] }],
  })
  replay.subject.seen.full = true
  expect(replay.result().next).toEqual(Array.from({ length: 4 }, () => [again, before]).flat())
  for (const i of [2, 3, 4, 5]) replay.pair(i, ['sent'])
  expect(replay.result()).toMatchObject({
    next: [review], cases: [{ answer: 'could not check', failed: 0, tried: 5, next: [review] }],
  })
  replay.play('negative', omit, ['ready'])
  expect(replay.result().next).toEqual([review])
})

test('a control must reach the effects, where a completed search finding no row is a failure', () => {
  const { pair, play, result } = example()
  pair(1, ['sent'])
  expect(result().next).toEqual([control])
  play('skipped', omit, [absent])
  expect(result()).toMatchObject({ next: [], cases: [{
    answer: 'works', tried: 1, failed: 0, control: omit, restsOn: ['n1-label', 'skipped-label'], before: ['o1-label'],
  }] })
})

test.each([nowhere, refused])('without the deciding step there may be no list, or no page at all, %s', value => {
  const { pair, play, result } = example({ checks: [label, count] })
  pair(1, ['sent', '6'], [refused, nowhere])
  play('skipped', omit, [value, value])
  expect(result()).toMatchObject({ next: [], cases: [
    { check: 'label', answer: 'works', control: omit, restsOn: ['n1-label', 'skipped-label'] },
    { check: 'count', answer: 'works', control: omit, restsOn: ['n1-count', 'skipped-count'] },
  ] })
})

test('one discriminating effect is enough for the recording, with separate evidence per effect', () => {
  const { pair, play, result } = example({ checks: [label, count] })
  pair(1, ['sent', '6'], ['sent', '6'])
  expect(result().next).toEqual([control])
  play('skipped', omit, ['sent', '4'])
  expect(result()).toMatchObject({ next: [], cases: [
    { check: 'label', answer: 'works', control: omit, restsOn: ['n1-label', 'skipped-label'] },
    { check: 'count', answer: 'works', control: omit, restsOn: ['n1-count', 'skipped-count'] },
  ] })
})

test.each([unavailable, multiple])('one effect that fails in the control is enough where another cannot be read, %s', value => {
  const { pair, play, result } = example({ checks: [label, count] })
  pair(1, ['sent', '6'], ['sent', '6'])
  play('skipped', omit, ['ready', value])
  expect(result()).toMatchObject({ next: [], cases: [
    { check: 'label', answer: 'works', control: omit, restsOn: ['n1-label', 'skipped-label'] },
    { check: 'count', answer: 'works', control: omit, restsOn: ['n1-count', 'skipped-count'] },
  ] })
  const same = example({ checks: [label, count] })
  same.pair(1, ['sent', '6'], ['sent', '6'])
  same.play('skipped', omit, ['sent', value])
  expect(same.result()).toMatchObject({ next: [record], cases: [
    { answer: 'could not check', reason: 'cannot be read' }, { answer: 'could not check', reason: 'cannot be read' },
  ] })
})

const page = (...notLoaded: NonNullable<NonNullable<Reading['after']>['notLoaded']>) => ({ path: '/order', notLoaded })
const logo = { kind: 'blocked', origin: 'https://logos.example' } as const
const chat = { kind: 'blocked', origin: 'https://chat.example' } as const
const account = (time: number, status = 401) => ({ kind: 'response', path: '/account?_=' + time, status } as const)

test.each([
  ['works', [logo], [logo]],
  ['works', [account(1798700000123)], [account(1798700009456)]],
  ['works', [logo, chat], [logo]],
  ['could not check', [logo], [logo, chat]],
  ['could not check', [logo], [chat]],
  ['could not check', [], [logo]],
  ['could not check', [account(1798700000123)], [account(1798700009456, 503)]],
] as const)('what is missing only without the deciding step gives %s if %j failed with it and %j without it', (answer, failed, skipped) => {
  for (const value of [nowhere, []]) {
    const { pair, play, result, run } = example({ checks: [{ ...label, equals: ['sent'] }] })
    pair(1, [['sent']], [['sent']])
    run.readings.at(-1)!.after = page(...failed)
    play('skipped', omit, [value])
    run.readings.at(-1)!.after = page(...skipped)
    expect(result().cases).toMatchObject([{ answer, ...(answer === 'works' ? { control: omit } : { reason: 'cannot be read' }) }])
  }
})

test('a request can fail on the first page, and the deciding step then opens one where everything loads', () => {
  const { pair, play, result, run } = example()
  pair(1, ['sent']).steps[0]!.result = { outcome: 'done', after: page(logo) }
  run.readings.at(-1)!.after = page()
  play('skipped', omit, [nowhere])
  run.readings.at(-1)!.after = page(logo)
  expect(result().cases).toMatchObject([{ answer: 'works', control: omit }])
  run.readings.at(-1)!.after!.scriptErrors = ['TypeError']
  expect(result().cases).toMatchObject([{ answer: 'could not check', reason: 'cannot be read' }])
})

const alternatives = [
  [omit, undefined],
  ['as another person', { as: { Nora: 'Luis' } }],
  ['with another step', { number: 2, step: { as, do: 'open', path: '/order' } }],
] as const

test.each(alternatives)('a shorter list %s counts only beside the same failures', (kind, control) => {
  const { pair, play, result, run } = example({
    control, readings: { items: { as, column: 'items' } }, checks: [{ ...count, equals: ['Hat', 'Bag'] }],
  })
  pair(1, [['Hat', 'Bag']], [['Hat', 'Bag']])
  run.readings[0]!.after = page(logo, chat)
  run.readings[1]!.after = page(logo)
  play('alternative', kind, [['Hat']])
  const alternative = run.readings.at(-1)!
  alternative.after = page(logo)
  expect(result().cases).toMatchObject([{ answer: 'works', control: kind, restsOn: ['n1-count', 'alternative-count'] }])
  alternative.after.scriptErrors = ['TypeError']
  expect(result().cases).toMatchObject([{ answer: 'could not check', reason: 'cannot be read' }])
  alternative.after = page(logo, chat)
  expect(result().cases).toMatchObject([{ answer: 'could not check', reason: 'cannot be read' }])
})

test('what the new build does not show either proves nothing without the deciding step', () => {
  const { pair, play, result, run } = example({ checks: [label, count] })
  pair(1, ['sent', nowhere], ['sent', '6'])
  play('skipped', omit, ['sent', nowhere])
  for (const reading of run.readings) reading.after = page(logo)
  expect(result().cases).toMatchObject([{ check: 'label', answer: 'could not check' }, { check: 'count', answer: 'could not check' }])
})

test('a complete control cannot prove another check with a column or entry missing both times', () => {
  const readings = { ...order.readings, items: { as, column: 'items' } }
  const items = { id: 'items', reading: 'items', says: 'Bag' }
  for (const value of [nowhere, ['Box']]) {
    const { pair, play, result, run } = example({ readings, checks: [label, items] })
    pair(1, ['sent', value], ['sent', ['Box', 'Bag']])
    run.readings.at(-1)!.after = page(logo)
    play('skipped', omit, ['sent', value])
    run.readings.at(-1)!.after = page()
    expect(result().cases).toMatchObject([{ check: 'label', answer: 'could not check' }, { check: 'items', answer: 'could not check' }])
  }
})

const backgroundControls = alternatives.flatMap(([kind, control]) => [true, false].map(noRoute => ({ kind, control, noRoute })))
test.each(backgroundControls)('a shared background error may come earlier $kind (offline $noRoute)', ({ kind, control, noRoute }) => {
  const background = { kind: 'response', background: { noRoute }, place: '/map?at=…', status: 502, details: 'Unavailable.' } as const
  const map = (time: number) => page({ kind: 'response', path: '/map?at=' + time, status: 502 })
  const { play, result, run } = example({ control })
  for (const i of noRoute ? [1] : [1, 2]) {
    play('o' + i, 'before', ['sent'], { failures: [{ ...background, id: 'old' + i, step: 2 }] })
    play('n' + i, i === 1 ? 'first' : 'again', ['sent'], { failures: [{ ...background, id: 'new' + i, step: 2 }] })
    run.readings.at(-1)!.after = map(1798700000123)
  }
  const skipped = play('skipped', kind, [kind === omit ? nowhere : 'ready'], { failures: [{ ...background, id: 'skipped', step: 1 }] })
  run.readings.at(-1)!.after = map(1798700009456)
  expect(result().cases).toMatchObject([{ answer: 'works', control: kind }])
  skipped.failures!.push({ ...background, id: 'other', place: '/prices', step: 1 })
  expect(result().cases).toMatchObject([{ answer: 'could not check' }])
})

const traffic = (id: string) => ({
  id, kind: 'response', background: { noRoute: false }, place: '/traffic', status: 500, step: 1, details: 'Unavailable.',
} as const)

test('a previous background error does not hide a changed value or prove a missing value', () => {
  const { play, result, run } = example({ checks: [label, count] })
  for (const i of [1, 2]) {
    play('o' + i, 'before', ['sent', '6'], { failures: [traffic('old' + i)] })
    play('n' + i, i === 1 ? 'first' : 'again', ['held', nowhere], { failures: [traffic('new' + i)] })
    run.readings.at(-1)!.after = page({ kind: 'response', path: '/traffic', status: 500 })
    if (i === 1) expect(result().next).toEqual([again, before])
  }
  expect(result().cases).toMatchObject([
    { answer: 'broken', old: false, restsOn: ['n1-label', 'n2-label'], before: ['o1-label', 'o2-label'] },
    { answer: 'could not check', reason: 'cannot be read' },
  ])
  // Removing the failed request cannot hide that the value changed either.
  for (const trace of run.attempts) if (trace.build === 'after') delete trace.failures
  expect(result().cases[0]).toMatchObject({ answer: 'broken', old: false })
})

test.each([
  { place: '/traffic?road=1' }, { status: 503 }, { step: 2 }, { background: undefined },
])('a different response on the same page is still new (%j)', change => {
  const { play, result } = example()
  for (const i of [1, 2]) {
    play('o' + i, 'before', ['sent'], { failures: [traffic('old' + i)] })
    play('n' + i, i === 1 ? 'first' : 'again', ['sent'], { failures: [{ ...traffic('new' + i), ...change }] })
  }
  expect(result().cases).toMatchObject([{
    answer: 'broken', old: false, restsOn: ['new1', 'new2'], before: ['o1-label', 'o2-label'],
  }])
})

const confirmedTraffic = {
  run: '2', answer: 'broken', failing: hash, crash: true, crashTitle: '/traffic answered with status 500', failed: 2, tried: 2,
} as const

test.each([
  [true, false], [true, true], [false, false],
])('a saved build can reproduce a wrong value beside a background error (also on repair %s, confirmed earlier %s)', (remains, confirmed) => {
  const { previous, play, result } = example()
  previous.set('label', { run: '2', answer: 'broken', failing: hash, failed: 2, tried: 5 })
  if (confirmed) previous.set(crashId('label', confirmedTraffic.crashTitle), { ...confirmedTraffic, check: 'label' })
  for (const i of remains ? [1, 2] : [1]) {
    play('o' + i, 'before', ['sent'], { failures: [traffic('old' + i)] })
    play('n' + i, i === 1 ? 'first' : 'again', ['sent'], { failures: remains ? [traffic('new' + i)] : [] })
  }
  expect(result().next).toEqual(Array.from({ length: 5 }, () => snapshot))
  for (const i of [1, 2, 3, 4, 5]) play('then' + i, saved, ['held'], { failures: [traffic('saved' + i)] })
  const error = { answer: 'broken', old: true, restsOn: ['new1', 'new2'], before: ['old1', 'old2'] }
  expect(result().cases).toMatchObject([{ answer: 'works', control: saved }, ...confirmed ? [error] : []])
})

test('a crash is still new beside a background error that came back on both builds', () => {
  const { previous, play, result } = example()
  previous.set('label', confirmedTraffic)
  for (const i of [1, 2]) {
    play('o' + i, 'before', ['sent'], { failures: [traffic('old' + i)] })
    play('n' + i, i === 1 ? 'first' : 'again', [], { failures: [traffic('new' + i), { ...busy, id: 'busy' + i, step: 1 }] })
  }
  expect(result().cases).toMatchObject([
    { answer: 'broken', old: true, restsOn: ['new1', 'new2'], before: ['old1', 'old2'] },
    { answer: 'broken', old: false, restsOn: ['busy1', 'busy2'], before: ['o1-label', 'o2-label'] },
  ])
})

test('a wrong value still counts on pages with an accepted background error', () => {
  const { pair, play, result, run } = example()
  const title = '/map answered with status 503'
  run.earlier = 'runs/2'
  run.decisions = [{ title, words: 'The map is being replaced.' }]
  run.accepted = [{ title, expectation: 'parcel', check: 'label', crash: 'sometimes' }]
  for (const i of [1, 2, 3, 4, 5]) {
    const failed = i === 1 || i === 3
    const trace = pair(i, [failed ? 'held' : 'sent'])
    if (failed) {
      trace.failures = [{
        id: 'map' + i, kind: 'response', background: { noRoute: false }, place: '/map', status: 503, step: 2, details: 'Unavailable.',
      }]
      run.readings.at(-1)!.after = page({ kind: 'response', path: '/map', status: 503 })
    }
  }
  play('skipped', omit, ['ready'])
  expect(result().cases).toMatchObject([{ answer: 'broken', failed: 2, tried: 5, restsOn: ['n1-label', 'n3-label'] }])
})

const unavailableOrder: Failure = { id: 'busy', kind: 'response', place: '/order', status: 503, details: 'Unavailable.' }
const exit: Failure = { id: 'busy', kind: 'exit', exitCode: 1, lastLines: [], details: 'It ended.' }

// Somebody accepted what one of two cases had shown, and it can interrupt every attempt again.
function accepting(crash: 'always' | 'sometimes', check = 'label', failure: Failure = unavailableOrder) {
  const all = example()
  const { run } = all
  const title = failure === exit ? 'The app stopped with exit code 1' : '/order answered with status 503'
  run.recordings.push({ ...order, checks: [{ ...label, id: 'other' }] })
  run.earlier = 'runs/2'
  run.decisions = [{ title, words: 'It restarts at noon.' }]
  run.accepted = [{ title, expectation: 'parcel', check, crash }]
  return { ...all, interrupt: (trace: Trace) => { trace.failures = [{ ...failure, id: trace.id + '-busy' }] } }
}

test('accepted errors in a row leave a wrong value to be found', () => {
  const { pair, interrupt, result } = accepting('sometimes')
  for (const i of [1, 2]) interrupt(pair(i, []))
  expect(result().next).toEqual([again, before, again, before, again, before])
  for (const i of [3, 4, 5]) pair(i, ['held'])
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'broken', failed: 3, tried: 3 }] })
})

test.each([
  ['sometimes', 'label', 'broken'], ['always', 'label', 'could not check'], ['always', 'other', 'broken'],
] as const)('an accepted error that came %s in the case “%s” now stops every attempt', (crash, check, answer) => {
  const { pair, interrupt, result } = accepting(crash, check)
  for (const i of [1, 2, 3, 4, 5]) interrupt(pair(i, []))
  expect(result()).toMatchObject({ next: [], cases: [answer === 'broken' ? { answer, failed: 5, tried: 5 } :
    { answer, details: 'An accepted crash prevented this check.', restsOn: ['n1-busy', 'n2-busy', 'n3-busy', 'n4-busy', 'n5-busy'] }] })
})

test.each([
  ['an error at an address is accepted here too', unavailableOrder, 'works'], ['a stop of the app still counts here', exit, 'broken'],
] as const)('after somebody accepted it in another case %s', (_name, failure, answer) => {
  const { pair, play, interrupt, result } = accepting('sometimes', 'other', failure)
  for (const i of [1, 2, 3, 4, 5]) {
    const stopped = i === 1 || i === 3
    const trace = pair(i, stopped ? [] : ['sent'])
    if (stopped) interrupt(trace)
  }
  play('skipped', omit, ['ready'])
  expect(result()).toMatchObject({ next: [], cases: [answer === 'works' ? { answer, control: omit } : { answer, failed: 2, tried: 5 }] })
})

test('an accepted error on both builds cannot explain the exit beside it on the old build', () => {
  const { pair, play, result } = accepting('sometimes')
  for (const i of [1, 2]) {
    play('o' + i, 'before', [], { failures: [{ ...busy, id: 'busy' + i }, { ...exit, id: 'stopped' + i, step: 2 }] })
    play('n' + i, i === 1 ? 'first' : 'again', [], { failures: [{ ...busy, id: 'gateway' + i, status: 502 }] })
  }
  pair(3, []).failures = [{ ...busy, id: 'accepted' }]
  for (const i of [4, 5]) pair(i, ['sent'])
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'could not check', old: false, restsOn: ['gateway1', 'gateway2'] }] })
})

test('each control that an accepted error interrupts is played again, up to five times', () => {
  const { pair, play, interrupt, previous, result } = accepting('sometimes')
  pair(1, ['sent'])
  interrupt(play('skipped1', omit))
  expect(result().next).toEqual([control])
  interrupt(play('skipped2', omit))
  play('skipped3', omit, ['sent'])
  previous.set('label', { run: '2', answer: 'broken', failing: hash, failed: 2, tried: 2 })
  for (const i of [1, 2, 3]) interrupt(play('then' + i, saved))
  expect(result().next).toEqual([snapshot])
  play('then4', saved, ['ready'])
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'works', control: saved, restsOn: ['n1-label', 'then4-label'] }] })
  const always = accepting('sometimes')
  always.pair(1, ['sent'])
  for (const i of [1, 2, 3, 4, 5]) always.interrupt(always.play('skipped' + i, omit))
  expect(always.result().next).toEqual(Array.from({ length: 5 }, () => original))
  for (const i of [1, 2, 3, 4, 5]) always.play('original' + i, omit, ['ready'], { build: 'before' })
  expect(always.result()).toMatchObject({ next: [], cases: [{ answer: 'broken', failed: 5, tried: 5 }] })
})

// What the app answers in the control, on the new build or on the original one.
function comparing(changes: Partial<Recording> = {}, kind: typeof alternatives[number][0] = omit) {
  const all = example(changes)
  all.pair(1, ['sent'])
  let n = 0
  const respond = (build: 'before' | 'after') => (...answers: (number | string)[]) => answers.map(answer => {
    const id = build + ++n
    return typeof answer === 'string' ? all.play(id, kind, [answer], { build }) :
      all.play(id, kind, [], { build, eligible: false, reason: 'effect unknown', failures: [{ ...busy, id: id + '-error', status: answer, step: 1 }] })
  })
  // The old build gets an error when it plays the case itself.
  function oldError() {
    all.play('o2', 'before', [], { failures: [{ ...busy, id: 'busy', step: 1 }] })
    for (const i of [3, 4, 5]) all.play('o' + i, 'before', ['sent'])
    for (const i of [2, 3, 4, 5]) all.play('n' + i, 'again', ['sent'])
  }
  return { ...all, now: respond('after'), then: respond('before'), oldError }
}

const status = (code: number) => `/order answered with status ${code}`

test.each(alternatives)('an error %s is broken once it has come twice and never on the old build', (kind, changed) => {
  const { now, then, result, run } = comparing({ control: changed }, kind)
  const fresh = { ...control, control: kind }
  const old = { ...original, control: kind }
  now(502)
  expect(result()).toMatchObject({ next: [old, old, fresh], cases: [{ check: 'label', answer: 'could not check', failed: 1, tried: 1 }] })
  then('ready', 'ready')
  now(502)
  expect(result()).toMatchObject({ next: [], cases: [{
    check: 'label', answer: 'broken', old: false, failed: 2, tried: 2, failing: run.builds.after,
    restsOn: ['after1-error', 'after4-error'], before: ['before2-label', 'before3-label'],
  }] })
})

test('one error in five controls stays open beside four that show the difference', () => {
  const { now, then, result } = comparing()
  now(502, 'ready')
  then('ready', 'ready')
  expect(result().next).toEqual([control, control, control, original, original, original])
  now('ready', 'ready', 'ready')
  then('ready', 'ready', 'ready')
  expect(result()).toMatchObject({ next: [record], cases: [{
    answer: 'could not check', failed: 1, tried: 5, details: `“${status(502)}” came 1 of 5 times without the deciding step.`,
  }] })
})

test('two errors that take turns in the control are two bugs, and only one has the place of the check', () => {
  const { now, then, result } = comparing()
  now(502, 503, 'ready', 'ready', 'ready')
  then('ready', 'ready', 'ready', 'ready', 'ready')
  const { next, cases } = result()
  expect(next).toEqual([])
  expect(cases).toMatchObject([
    { check: 'label', answer: 'broken', failed: 2, seen: 1, tried: 5, restsOn: ['after1-error', 'after2-error'] },
    { check: undefined, answer: 'broken', failed: 2, seen: 1, tried: 5, restsOn: ['after2-error', 'after1-error'] },
  ])
})

test.each(['in the same control', 'in the case itself'])('an error that the old build shows too %s is an old bug', where => {
  const { now, then, oldError, result } = comparing()
  if (where === 'in the case itself') {
    oldError()
    then('ready', 'ready')
  } else then(503, 503)
  now(503, 503)
  const { next, cases } = result()
  // The check still has nothing that shows it can fail.
  expect(next).toEqual([record])
  expect(cases).toMatchObject([{ check: 'label', answer: 'could not check', failed: 0 }, { check: undefined, answer: 'broken', old: true, failed: 2 }])
})

test('an error in the control counts even if that control spoils the setup of the check', () => {
  const { pair, play, result } = example({ checks: [{ ...label, given: true }, count] })
  pair(1, ['sent', '6'], ['sent', '6'])
  for (const i of [1, 2]) {
    play('new' + i, omit, [], { eligible: false, reason: 'effect unknown', failures: [{ ...busy, id: 'busy' + i, step: 1 }] })
    play('old' + i, omit, ['ready', '6'], { build: 'before' })
  }
  expect(result()).toMatchObject({ next: [], cases: [{ check: 'count', answer: 'broken', failed: 2, old: false }] })
})

test('another error on the old build leaves the one in the control open', () => {
  const { now, then, result } = comparing()
  now(502, 502)
  then(503, 503)
  expect(result()).toMatchObject({ next: [], cases: [{ check: 'label', answer: 'could not check', failed: 2, old: false }] })
})

const [opened, sent] = order.steps
const update = { do: 'update' } as const

test.each<[string, Partial<Recording>, typeof alternatives[number][0], number, boolean]>([
  ['after the update', { steps: [opened!, sent!, update, opened!] }, omit, 4, true],
  ['before the update', { steps: [opened!, sent!, update, opened!] }, omit, 1, false],
  ['that leaves the update out', { steps: [opened!, { ...update, deciding: true }, opened!] }, omit, 3, false],
  ['that replaces the update', { steps: [opened!, update, opened!], control: { number: 2, step: opened! } }, 'with another step', 3, false],
  ['before an update of its own', { control: { number: 2, step: update } }, 'with another step', 1, false],
])('an error in a control %s counts only if the new build was running', (_when, changes, kind, step, counts) => {
  const { pair, play, result } = example(changes)
  pair(1, ['sent'])
  play('busy', kind, [], { eligible: false, reason: 'effect unknown', details: busy.details, failures: [{ ...busy, id: 'busy-error', step }] })
  expect(result()).toMatchObject({
    next: counts ? [{ build: 'before' }, { build: 'before' }, { build: 'after' }] : [record],
    cases: [{ check: 'label', answer: 'could not check', failed: Number(counts), ...(!counts && { details: busy.details }) }],
  })
})

test('a control that the old build cannot play is named also if that build gets another error in the case itself', () => {
  const { now, oldError, play, result } = comparing()
  const because = 'There is no button.'
  oldError()
  now(502, 502)
  for (const id of ['old1', 'old2']) {
    play(id, omit, [], { build: 'before', eligible: false, reason: 'does not fit', details: because, steps: [{ number: 1, result: { outcome: 'not sent', because } }] })
  }
  expect(result()).toMatchObject({ next: [record], cases: [{
    answer: 'could not check', failed: 2, details: 'The case could not be played without the deciding step. ' + because,
  }] })
})

test.each([
  ['a page that refuses it', 'broken'], ['a missing button after that step', 'broken'],
  ['a missing button at that step', 'could not check'], ['a button there that only the change has added', 'broken'],
  ['an unknown effect after that step', 'could not check'], ['a failed extension after that step', 'could not check'],
])('where the old build ends its control with %s, the error is %s', (end, answer) => {
  const { now, play, result } = comparing({ steps: [...order.steps, { do: 'click', as, role: 'button', name: 'Print' }] })
  const opened = { number: 1, result: { outcome: 'done' } } as const
  const missing = { outcome: 'not sent', because: 'There is no button.' } as const
  now(502, 502)
  for (const id of ['old1', 'old2']) {
    const early = { build: 'before', eligible: false, reason: 'does not fit', details: 'There is no button.', steps: [opened, { number: 3, result: missing }] } as const
    if (end === 'a page that refuses it') play(id, omit, [refused], { build: 'before' })
    else if (end === 'a missing button after that step') play(id, omit, ['ready'], { ...early, steps: [...early.steps] })
    else if (end === 'an unknown effect after that step') {
      play(id, omit, [], { ...early, steps: [opened, { number: 3, result: { outcome: 'unknown', because: 'Nobody saw it arrive.' } }] })
    } else if (end === 'a failed extension after that step') {
      play(id, omit, [], { ...early, steps: [...early.steps], failures: [{ id: id + '-service', kind: 'extension', step: 3, details: 'The printer service stopped.' }] })
    } else play(id, omit, [], { ...early, steps: [{ number: 1, result: missing }] })
  }
  const added = end === 'a button there that only the change has added' ? new Set(['old1', 'old2']) : undefined
  expect(result(added)).toMatchObject({ next: answer === 'broken' ? [] : [record], cases: [{ answer, failed: 2, tried: 2 }] })
})

test('an error in the control also counts where the reply that the check reads went with the step', () => {
  const { pair, play, result } = example({
    steps: [order.steps[0]!, { do: 'request', as, method: 'POST', path: '/order/send', result: 'sent', deciding: true }],
    readings: { ...order.readings, state: { as, result: 'sent', field: 'body' } }, checks: [label, count],
  })
  pair(1, ['sent', '6'], ['sent', '6'])
  for (const i of [1, 2, 3, 4, 5]) {
    if (i % 2) play('old' + i, omit, [undefined, '6'], { build: 'before' })
    const stopped = i === 1 || i === 3
    play('new' + i, omit, stopped ? [] : [undefined, '6'],
      stopped ? { eligible: false, reason: 'effect unknown', failures: [{ ...busy, id: 'busy' + i, step: 1 }] } : {})
    if (i % 2 === 0) play('old' + i, omit, [undefined, '6'], { build: 'before' })
  }
  expect(result().cases).toMatchObject([
    { check: 'count', answer: 'could not check', failed: 0 },
    { check: 'label', answer: 'broken', failed: 2, tried: 5, before: ['old1-count', 'old2-count', 'old3-count', 'old4-count', 'old5-count'] },
  ])
})

test('an error that both builds show now and then in the control hides neither the difference nor itself', () => {
  const { now, then, result } = comparing()
  now(503, 'ready', 'ready', 'ready', 'ready')
  then(503, 'ready', 'ready', 'ready', 'ready')
  expect(result().cases).toMatchObject([
    { check: 'label', answer: 'works', control: omit, restsOn: ['n1-label', 'after2-label'] }, { check: undefined, failed: 1, tried: 5, old: true },
  ])
})

test('a background request that fails in the same control on both builds says nothing about the change', () => {
  const { pair, play, result, run } = example()
  const background: Failure = { id: 'map', kind: 'response', place: '/map', status: 502, step: 1, details: 'Unavailable.', background: { noRoute: true } }
  pair(1, ['sent'])
  play('skipped', omit, [nowhere], { failures: [background] })
  run.readings.at(-1)!.after = page({ kind: 'response', path: '/map', status: 502 })
  expect(result().next).toEqual([original, original, control])
  play('original', omit, [nowhere], { build: 'before', failures: [{ ...background, id: 'old' }] })
  expect(result()).toMatchObject({ next: [record], cases: [{ answer: 'could not check', failed: 0 }] })
  run.readings.find(r => r.id === 'n1-label')!.after = page({ kind: 'response', path: '/map', status: 502 })
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'works', control: omit }] })
})

test('a background error in the control was already present in the case on the old build', () => {
  const { play, result } = example()
  const failure = (id: string): Failure => ({
    id, kind: 'response', place: '/map', status: 502, step: 1, details: 'Unavailable.', background: { noRoute: false },
  })
  play('o1', 'before', ['sent'], { failures: [failure('old')] })
  play('n1', 'first', ['sent'])
  for (const i of [1, 2]) {
    play('new' + i, omit, ['ready'], { failures: [failure('new-map' + i)] })
    play('old' + i, omit, ['ready'], { build: 'before' })
  }
  expect(result().cases).toMatchObject([{ answer: 'could not check', failed: 0 }, { answer: 'broken', old: true, failed: 2 }])
})

test('a blocked request that both builds send leaves the control of the old build healthy, also at another step', () => {
  const { play, result } = example()
  const blocked = (id: string, step: number): Failure => ({
    id, kind: 'response', background: { noRoute: true }, place: '/map', status: 502, step, details: 'Unavailable.',
  })
  play('o1', 'before', ['sent'], { failures: [blocked('old', 2)] })
  play('n1', 'first', ['sent'], { failures: [blocked('new', 2)] })
  for (const i of [1, 2]) {
    play('fresh' + i, omit, [], { eligible: false, reason: 'effect unknown', failures: [{ ...busy, id: 'busy' + i, step: 1 }] })
    play('original' + i, omit, ['ready'], { build: 'before', failures: [blocked('earlier' + i, 1)] })
  }
  expect(result().cases).toMatchObject([{ answer: 'broken', failed: 2, tried: 2, old: false }])
})

test.each([unavailableOrder, exit])('an accepted error may come in the control too, and another one there still counts, %#', failure => {
  const { pair, play, interrupt, result } = accepting('sometimes', 'label', failure)
  pair(1, ['sent'])
  interrupt(play('skipped1', omit))
  play('skipped2', omit, [], { eligible: false, reason: 'effect unknown', failures: [{ ...busy, id: 'other', status: 502, step: 1 }] })
  expect(result().next).toEqual([original, original, original, original, original, control, control, control])
  for (const i of [1, 2, 3, 4, 5]) play('original' + i, omit, ['ready'], { build: 'before' })
  for (const i of [3, 4, 5]) play('skipped' + i, omit, ['ready'])
  expect(result()).toMatchObject({ next: [record], cases: [{ answer: 'could not check', failed: 1, restsOn: ['other'] }] })
})

test.each([['the control', 'could not check'], ['the case itself', 'broken']] as const)(
  'an exit that was accepted in the control and stops %s ends as %s', (where, answer) => {
    const { run, pair, play, interrupt, result } = accepting('always', 'label', exit)
    run.accepted![0]!.control = omit
    if (where === 'the case itself') {
      for (const i of [1, 2]) interrupt(pair(i, []))
      expect(result()).toMatchObject({ next: [], cases: [{ answer, failed: 2, tried: 2 }] })
      return
    }
    pair(1, ['sent'])
    for (const i of [1, 2, 3, 4, 5]) interrupt(play('skipped' + i, omit))
    expect(result()).toMatchObject({ next: [], cases: [{
      answer, details: 'An accepted crash prevented this check.',
      restsOn: ['n1-label', 'skipped1-busy', 'skipped2-busy', 'skipped3-busy', 'skipped4-busy', 'skipped5-busy'],
    }] })
  },
)

test('an alternative actor and a substitute step are separate controls', () => {
  for (const kind of ['as another person', 'with another step'] as const) {
    const { pair, play, result } = example({
      control: kind === 'as another person' ? { as: { Nora: 'Luis' } }
        : { number: 2, step: { do: 'click', as, name: 'Save', role: 'button' } },
    })
    pair(1, ['sent'])
    play('skipped', omit, ['ready'])
    expect(result().next).toEqual([{ ...control, control: kind }])
    play('alternative', kind, ['waiting'])
    expect(result()).toMatchObject({ next: [], cases: [{ answer: 'works', control: kind, restsOn: ['n1-label', 'alternative-label'] }] })
  }
})

test.each([omit, 'as another person'] as const)('a failed setup check identifies the control, %s', kind => {
  const { pair, play, result } = example({
    checks: [{ ...label, given: true }, count],
    control: kind === omit ? undefined : { as: { Nora: 'Luis' } },
  })
  pair(1, ['sent', '6'], ['sent', '6'])
  expect(result().next).toEqual([{ ...control, control: kind }])
  play('alternative', kind, ['held', '3'])
  expect(result()).toMatchObject({ next: [record], cases: [{
    answer: 'could not check', reason: 'does not fit', tried: 1, failed: 0,
    details: `The setup check “label” failed in the control ${kind}.`,
    remedy: 'Choose another deciding step, or give a control that preserves the setup.',
  }] })
})

test.each(['interrupted', 'unavailable', 'error', 'unknown', 'ambiguous'] as const)(
  'an invalid control cannot confirm the result or run indefinitely, %s', why => {
    const { pair, play, result } = example({ checks: [{ ...label, given: true }, count] })
    pair(1, ['sent', '6'], ['sent', '6'])
    const trace = play('skipped', omit, ['sent', why === 'unavailable' ? unavailable : why === 'ambiguous' ? multiple : '3'])
    if (why === 'interrupted') trace.reason = 'stopped'
    if (why === 'error') trace.steps[0]!.result = { outcome: 'done', after: { path: '/error', status: 404 } }
    if (why === 'unknown') trace.steps[0]!.result = { outcome: 'unknown', because: 'The page closed.' }
    expect(result()).toMatchObject({ next: why === 'interrupted' ? [] : [record], cases: [{ answer: 'could not check' }] })
  },
)

test('a control which still passes needs a stronger test or the exact faulty snapshot', () => {
  const { pair, play, previous, result } = example()
  pair(1, ['sent'])
  play('skipped', omit, ['sent'])
  expect(result()).toMatchObject({ next: [record], cases: [{ answer: 'could not check', reason: 'never failed' }] })
  previous.set('label', { run: '2', answer: 'broken', failing: hash, failed: 2, tried: 2 })
  play('different', saved, ['ready'], { failing: 'f'.repeat(64) })
  expect(result().next).toEqual([snapshot])
  play('then', saved, ['ready'])
  expect(result()).toMatchObject({ next: [], cases: [{
    answer: 'works', control: saved, tried: 1, failed: 0, restsOn: ['n1-label', 'then-label'], failing: { hash },
  }] })
})

test('a request cannot be left out when its own response is being checked', () => {
  const { pair, previous, play, result } = example({
    steps: [{ do: 'request', method: 'POST', as, path: '/dispatch', result: 'dispatch', deciding: true }],
    readings: { state: { as, result: 'dispatch', field: 'body', pointer: '/state' } },
  })
  pair(1, ['sent'])
  expect(result().next).toEqual([record])
  previous.set('label', { run: '2', answer: 'broken', failing: hash })
  expect(result().next).toEqual([snapshot])
  play('then', saved, ['held'])
  expect(result().cases[0]).toMatchObject({ answer: 'works', control: saved })
})

test('without the deciding step nobody reads its response, so another effect has to fail', () => {
  const dispatch = {
    steps: [{ do: 'request', method: 'POST', as, path: '/dispatch', result: 'dispatch', deciding: true }],
    readings: { state: { as, result: 'dispatch', field: 'body' }, items: { as, path: '/order', term: 'Items' } }, checks: [label, count],
  } satisfies Partial<Recording>
  const { pair, play, result } = example(dispatch)
  pair(1, ['sent', '6'], ['sent', '6'])
  expect(result().next).toEqual([control])
  play('skipped', omit, [undefined, '4'])
  expect(result()).toMatchObject({ next: [], cases: [
    { check: 'label', answer: 'works', control: omit, restsOn: ['n1-label'] },
    { check: 'count', answer: 'works', control: omit, restsOn: ['n1-count', 'skipped-count'] },
  ] })
  const same = example(dispatch)
  same.pair(1, ['sent', '6'], ['sent', '6'])
  same.play('skipped', omit, [undefined, '6'])
  expect(same.result()).toMatchObject({ next: [record], cases: [{ reason: 'never failed' }, { reason: 'never failed' }] })
  // On the failing build the response is there again.
  same.previous.set('label', { run: '2', answer: 'broken', failing: hash })
  same.play('then', saved, [unavailable, '4'])
  expect(same.result().cases[0]).toMatchObject({ answer: 'could not check', reason: 'cannot be read' })
})

test('an extension that was read right after the only step is read before anything in the control', () => {
  const { play, result, run } = example({
    steps: [{ as, do: 'request', method: 'POST', path: '/parcels', deciding: true }],
    readings: { labels: { as, read: 'printer labels' } }, readAfter: { labels: 1 },
    checks: [{ id: 'printed', reading: 'labels', equals: ['Parcel'] }],
  })
  play('old', 'before', [['Parcel']])
  play('new', 'first', [['Parcel']])
  for (const reading of run.readings) reading.step = 1
  expect(result().next).toEqual([control])
  play('omitted', omit, [[]])
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'works', control: omit, restsOn: ['new-printed', 'omitted-printed'] }] })
  run.readings.at(-1)!.step = 1
  expect(result).toThrow('step')
})

test('whoever sends another request instead also reads its response', () => {
  const dispatch = { do: 'request', method: 'POST', as, path: '/dispatch', result: 'dispatch' } as const
  const { pair, play, result, run } = example({
    steps: [{ ...dispatch, deciding: true }], readings: { state: { as, result: 'dispatch', field: 'body' } },
    control: { number: 1, step: { ...dispatch, as: 'Luis' } },
  })
  pair(1, ['sent'])
  play('alternative', 'with another step', ['held'])
  run.readings.at(-1)!.person = 'Luis'
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'works', restsOn: ['n1-label', 'alternative-label'] }] })
})

test('a saved response can prove a repair when only one of its fields was ever wrong, and the next repair too', () => {
  const response = {
    steps: [{ do: 'request', method: 'GET', as, path: '/order', result: 'order', deciding: true }],
    readings: {
      state: { as, result: 'order', field: 'body', pointer: '/state' },
      items: { as, result: 'order', field: 'body', pointer: '/items' },
    },
    checks: [label, count],
  } satisfies Partial<Recording>
  const { pair, previous, play, result } = example(response)
  previous.set('label', { run: '2', answer: 'works' })
  previous.set('count', { run: '2', answer: 'broken', failing: hash })
  pair(1, ['sent', '6'], ['sent', '6'])
  expect(result().next).toEqual([snapshot])
  play('then', saved, ['sent', '4'])
  expect(result()).toMatchObject({ next: [], cases: [
    { check: 'label', answer: 'works', restsOn: ['n1-label'] },
    { check: 'count', answer: 'works', control: saved, restsOn: ['n1-count', 'then-count'] },
  ] })
  const next = example(response)
  next.previous.set('label', { run: '2', answer: 'works' })
  next.previous.set('count', { run: '2', answer: 'works', failing: hash, control: saved })
  next.pair(1, ['sent', '6'], ['sent', '6'])
  expect(next.result()).toMatchObject({ next: [], cases: [
    { check: 'label', answer: 'works', restsOn: ['n1-label'] }, { check: 'count', answer: 'works', restsOn: ['n1-count'] },
  ] })
})

test('a check that held in the run before needs no second control, and a new failure still needs its comparison', () => {
  const held = { run: '2', answer: 'works', control: omit } as const
  const { pair, previous, result } = example()
  previous.set('label', held)
  pair(1, ['sent'])
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'works', restsOn: ['n1-label'], previous: held }] })
  const broken = example()
  broken.previous.set('label', held)
  broken.pair(1, ['lost'])
  expect(broken.result().next).toEqual([again, before])
})

test('an incomplete response on the faulty build cannot establish a control for both fields', () => {
  const { pair, previous, play, result } = example({ checks: [label, count] })
  previous.set('label', { run: '2', answer: 'broken', failing: hash })
  pair(1, ['sent', '6'], ['sent', '6'])
  play('same', omit, ['sent', '6'])
  play('then', saved, ['held', unavailable])
  expect(result()).toMatchObject({ next: [record], cases: [
    { answer: 'could not check', reason: 'cannot be read' }, { answer: 'could not check' },
  ] })
})

test('the same failed request cannot establish a missing item on the saved build', () => {
  const { pair, previous, play, run, result } = example({
    readings: { items: { as, column: 'items' } }, checks: [{ ...count, equals: ['Hat', 'Bag'] }],
  })
  previous.set('count', { run: '2', answer: 'broken', failing: hash })
  pair(1, [['Hat', 'Bag']], [['Hat', 'Bag']])
  play('same', omit, [['Hat', 'Bag']])
  play('then', saved, [['Hat']])
  for (const reading of run.readings) reading.after = page(logo)
  expect(result().cases).toMatchObject([{ answer: 'could not check', reason: 'cannot be read' }])
})

test.each(alternatives)('an unproved removal cannot prove or block a repair %s', (kind, control) => {
  const removed = { id: 'removed', reading: 'items', gone: true } as const
  const { pair, previous, play, run, result } = example({
    readings: { ...order.readings, items: { as, role: 'listitem', in: { heading: 'Order' }, name: 'Hat' } },
    checks: [removed, label], control,
  })
  pair(1, [unavailable, 'sent'], [unavailable, 'sent'])
  play('same', kind, ['Hat', 'sent'])
  for (const reading of run.readings) reading.after = page(logo)
  expect(result().cases).toMatchObject([
    { answer: 'could not check', reason: 'cannot be read' },
    { answer: 'could not check', reason: 'never failed', details: 'No passing check failed in the control.' },
  ])
  previous.set('label', { run: '2', answer: 'broken', failing: hash })
  expect(result().next).toEqual([snapshot])
  play('then', saved, [unavailable, 'held'])
  expect(result().cases).toMatchObject([
    { check: 'removed', answer: 'could not check', reason: 'cannot be read' },
    { check: 'label', answer: 'works', control: saved, restsOn: ['n1-label', 'then-label'] },
  ])
})

test('an empty reading can disprove positive text but cannot disprove absence or an empty list', () => {
  const steps = order.steps.slice(0, 1)
  for (const [check, value] of [
    [label, 'sent'], [{ id: 'title', reading: 'state', says: 'sent' }, 'sent today'],
    [{ id: 'empty', reading: 'state', equals: '' }, ''], [{ id: 'only', reading: 'state', equals: ['one'] }, ['one']],
  ] satisfies [Check, unknown][]) {
    const { pair, result } = example({ steps, checks: [check] })
    pair(1, [value], [value])
    expect(result()).toMatchObject({ next: [], cases: [{ answer: 'works', control: 'on an empty reading' }] })
  }
  for (const [check, value] of [
    [{ id: 'removed', reading: 'state', gone: true }, absent], [{ id: 'empty', reading: 'state', equals: [] }, []],
  ] satisfies [Check, unknown][]) {
    const readings = { state: { as, term: 'State', in: { heading: 'Order' } } }
    const { pair, result, recording, play } = example({ steps, readings, checks: [check] })
    pair(1, [value], [value])
    expect(result()).toMatchObject({ next: [record], cases: [{ answer: 'could not check', reason: 'never failed' }] })
    recording.control = { as: { Nora: 'Luis' } }
    expect(result().next).toEqual([{ ...control, control: 'as another person' }])
    play('allowed', 'as another person', ['sent'])
    expect(result().cases[0]).toMatchObject({ answer: 'works', control: 'as another person' })
  }
})

test.each([true, false])('a previously intermittent failure needs five reproductions on its own snapshot, stable %s', stable => {
  const { pair, previous, play, result, run } = example()
  previous.set('label', { run: '2', answer: 'broken', failing: hash, failed: 2, tried: 5 })
  pair(1, ['sent'])
  play('skipped', omit, ['waiting'])
  expect(result().next).toEqual(Array.from({ length: 5 }, () => snapshot))
  for (let i = 1; i <= 4; i++) play('then' + i, saved, ['ready'])
  expect(result().next).toEqual([snapshot])
  play('then5', saved, [stable ? 'ready' : 'sent'])
  const { cases, next } = result()
  expect(next).toEqual(stable ? [] : [record])
  expect(cases[0]).toMatchObject({ answer: stable ? 'works' : 'could not check', tried: 1, failed: 0, failing: { hash } })
  if (!stable) {
    expect(cases[0]).toMatchObject({ remedy: `Record a case that reproduces “${order.ifBroken}” five times on the failing build.` })
    return
  }
  expect(cases[0]?.restsOn).toEqual(['n1-label', 'then1-label', 'then2-label', 'then3-label', 'then4-label', 'then5-label'])
  cases[0]!.restsOn.pop()
  expect(() => parseRun(JSON.stringify({ ...run, earlier: 'runs/2', cases }))).toThrow('Expected five controls')
})

const busy = { kind: 'response', place: '/order', status: 503, step: 2, details: 'Busy.' } as const
const priorCrash = {
  run: '2', answer: 'broken', failing: hash, failed: 2, tried: 5, crash: true, crashTitle: '/order answered with status 503',
} as const
const inBackground = (id: string, place: string): Failure => ({ ...busy, id, place, background: { noRoute: false } })

test('after an error in each control one that shows the difference is enough, and a new error there is broken', () => {
  for (const code of [undefined, 502]) {
    const { previous, now, then, result } = comparing()
    previous.set('label', { ...priorCrash, failed: 2, tried: 2, crashedIn: omit })
    expect(result()).toMatchObject({ next: [control], cases: [{ answer: 'could not check', details: 'The comparison is unfinished.' }] })
    now(code ?? 'ready')
    if (code) {
      now(code)
      then('ready', 'ready')
    }
    const { next, cases } = result()
    expect(next).toEqual([])
    expect(cases).toMatchObject([code ? { answer: 'broken', failed: 2, old: false } : { answer: 'works', control: omit, failed: 0 }])
  }
})

test('a repaired control that shows no difference says so and leaves the saved build alone', () => {
  const { previous, now, result } = comparing()
  previous.set('label', { ...priorCrash, failed: 2, tried: 2, crashedIn: omit })
  now('sent')
  expect(result()).toMatchObject({ next: [record], cases: [{ answer: 'could not check', details: 'No passing check failed in the control.' }] })
})

test('an error that a good control has settled is not looked for again', () => {
  const { previous, pair, play, result } = example({ checks: [label, count] })
  previous.set('label', { ...priorCrash, answer: 'works', control: omit, failed: 2, tried: 2, crashedIn: omit })
  previous.set('count', { run: '2', answer: 'works', control: omit })
  pair(1, ['sent', '6'], ['sent', '6'])
  expect(result()).toMatchObject({ next: [], cases: [{ check: 'label', answer: 'works' }, { check: 'count', answer: 'works' }] })
  // Another check can still need the control, where both builds have an old error.
  previous.delete('count')
  expect(result().next).toEqual([control])
  for (const build of ['after', 'before'] as const) for (const i of [1, 2]) {
    play(build + i, omit, [], { build, eligible: false, reason: 'effect unknown', failures: [{ ...busy, id: build + i + '-busy', status: 502, step: 1 }] })
  }
  expect(result().cases).toMatchObject([
    { check: 'label', answer: 'works' }, { check: 'count', answer: 'could not check' }, { check: undefined, answer: 'broken', old: true },
  ])
})

test('a check that has proved itself before still waits for the control in which an error of its own came', () => {
  const { previous, now, result } = comparing()
  previous.set('label', { run: '2', answer: 'works', control: omit })
  previous.set(crashId('label', status(503)), { ...priorCrash, failed: 2, crashedIn: omit, check: 'label' })
  expect(result()).toMatchObject({ next: [control], cases: [{ check: 'label', answer: 'could not check' }] })
  now('ready')
  expect(result()).toMatchObject({ next: [], cases: [{ check: 'label', answer: 'works' }] })
})

test('an error in the control takes neither the place of a wrong value nor that of one from an earlier run', () => {
  for (const wrong of [false, true]) {
    const { previous, pair, play, result } = example({ checks: [label, count] })
    previous.set(wrong ? 'count' : 'label', { run: '2', answer: 'broken', failing: hash, failed: 2, tried: 2 })
    if (wrong) previous.set('label', { ...priorCrash, failed: 2, tried: 2, crashedIn: omit })
    pair(1, [wrong ? 'held' : 'sent', '6'], ['sent', '6'])
    if (wrong) pair(2, ['held', '6'], ['sent', '6'])
    for (const i of [1, 2]) {
      play('new' + i, omit, [], { eligible: false, reason: 'effect unknown', failures: [{ ...busy, id: 'busy' + i, step: 1 }] })
      play('old' + i, omit, ['ready', '6'], { build: 'before' })
    }
    expect(result().cases).toMatchObject([
      wrong ? { check: 'label', answer: 'broken', title: order.ifBroken } : { check: 'label', answer: 'could not check', failed: 0 },
      { check: 'count' }, { check: undefined, answer: 'broken', restsOn: ['busy1', 'busy2'] },
    ])
  }
})

test('two known errors of the control keep their cases beside a new one in the same attempts', () => {
  const { previous, play, then, result } = comparing()
  const known = { ...priorCrash, failed: 2, tried: 2, crashedIn: omit } as const
  const news = '/news answered with status 503'
  previous.set('label', { ...known, crashTitle: '/map answered with status 503' })
  previous.set(crashId('label', news), { ...known, crashTitle: news, check: 'label' })
  for (const id of ['new1', 'new2']) {
    const beside = (place: string) => ({ ...inBackground(id + place.slice(1), place), step: 1 })
    play(id, omit, [], { eligible: false, reason: 'effect unknown', failures: [beside('/map'), beside('/news'), { ...busy, id, status: 502, step: 1 }] })
  }
  then('ready', 'ready')
  expect(result().cases).toMatchObject([
    { check: 'label', restsOn: ['new1map', 'new2map'] }, { check: undefined, restsOn: ['new1', 'new2'] },
    { check: undefined, restsOn: ['new1news', 'new2news'] },
  ])
})

test.each([hash, undefined])('an error that came once in five controls stays open after a good one and needs a case that shows it, %#', failing => {
  const { previous, now, result } = comparing()
  previous.set('label', { ...priorCrash, answer: 'could not check', failing, failed: 1, crashedIn: omit })
  expect(result().next).toEqual([control])
  now('ready')
  expect(result()).toMatchObject({ next: [record], cases: [{
    answer: 'could not check', failed: 0,
    details: `“${status(503)}” came 1 of 5 times without the deciding step before this fix. One good replay does not show that this is gone.`,
    remedy: `Record a case that reproduces “${status(503)}” five times on the failing build. So far it came only without the deciding step.`,
  }] })
})

test.each([
  [503, 'The control stopped before the result could be checked.'],
  [502, `“${status(503)}” came 1 of 5 times without the deciding step before this fix. One good replay does not show that this is gone.`],
])('an error that came once in five controls stays open unless it comes on both builds, as %s does now', (code, details) => {
  const { previous, now, then, result } = comparing()
  previous.set('label', { ...priorCrash, failed: 1, unconfirmed: true, crashedIn: omit })
  now(code, code)
  then(code, code)
  expect(result()).toMatchObject({ next: [record], cases: [
    { check: 'label', answer: 'could not check', failed: 0, details }, { check: undefined, answer: 'broken', old: true },
  ] })
})

test('a repair tries the control five times if two errors took turns there', () => {
  const { previous, now, then, result } = comparing()
  const seen = { ...priorCrash, failed: 5, crashedIn: omit } as const
  previous.set('label', { ...seen, seen: 3 })
  previous.set(crashId('label', status(502)), { ...seen, seen: 2, crashTitle: status(502), check: 'label' })
  expect(result().next).toEqual(Array.from({ length: 5 }, () => control))
  now('ready', 'ready', 'ready', 'ready')
  expect(result().next).toEqual([control])
  now('ready')
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'works', control: omit }] })
  // Half a fix has left one of them.
  now(502)
  then('ready', 'ready', 'ready', 'ready', 'ready')
  expect(result()).toMatchObject({ cases: [{ check: 'label', answer: 'could not check' }, { failed: 1, restsOn: ['after6-error'] }] })
})

test('five fresh controls reproduce the same occasional crash without needing a reading after it', () => {
  const { pair, previous, play, result, run } = example()
  previous.set('label', priorCrash)
  pair(1, ['sent'])
  expect(result().next).toEqual(Array.from({ length: 5 }, () => snapshot))
  for (let i = 1; i <= 5; i++) {
    play('then' + i, saved, [], { eligible: false, reason: 'effect unknown', failures: [{ ...busy, id: 'busy' + i }] })
    if (i === 4) expect(result().next).toEqual([snapshot])
  }
  const { cases, next } = result()
  expect(next).toEqual([])
  expect(cases).toMatchObject([{
    answer: 'works', tried: 1, failed: 0, control: saved, failing: { hash },
    restsOn: ['n1-label', 'busy1', 'busy2', 'busy3', 'busy4', 'busy5'],
  }])
  const report = () => parseRun(JSON.stringify({ ...run, earlier: 'runs/2', cases }))
  const last = cases[0]!.restsOn.pop()!
  expect(report).toThrow(/control/i)
  cases[0]!.restsOn.push(last)
  run.attempts.at(-1)!.failures = [{ ...busy, id: last, status: 502 }]
  expect(report).toThrow(/control/i)
})

test.each(['another path', 'another status', 'an exit', 'a wrong value', 'a pass', 'a timeout', 'another build'])(
  'four reproductions and %s cannot establish that a crash is fixed', why => {
    const { pair, previous, play, result } = example()
    previous.set('label', priorCrash)
    pair(1, ['sent'])
    for (let i = 1; i <= 4; i++) play('then' + i, saved, [], { failures: [{ ...busy, id: 'busy' + i }] })
    const failure: Failure = why === 'an exit' ? { kind: 'exit', id: 'last', details: 'Stopped.', lastLines: [] }
      : { ...busy, id: 'last', status: why === 'another status' ? 500 : 503, place: why === 'another path' ? '/news' : '/order' }
    if (why === 'a wrong value' || why === 'a pass') play('then5', saved, [why === 'a pass' ? 'sent' : 'ready'])
    else play('then5', saved, [], {
      failures: [failure], failing: why === 'another build' ? 'e'.repeat(64) : hash,
      reason: why === 'a timeout' ? 'out of time' : 'effect unknown',
    })
    expect(result()).toMatchObject({ cases: [{ answer: 'could not check' }], next: [why === 'another build' ? snapshot : record] })
  },
)

test('a wrong value on every control cannot stand in for an occasional crash', () => {
  const { pair, previous, play, result } = example()
  previous.set('label', priorCrash)
  pair(1, ['sent'])
  for (let i = 1; i <= 5; i++) play('then' + i, saved, ['ready'])
  expect(result()).toMatchObject({ cases: [{ answer: 'could not check' }], next: [record] })
})

test.each([
  [true, false], [true, true], [false, false], [false, true],
])('a background error only counts on a complete control (complete %s, also on original %s)', (complete, shared) => {
  const { previous, play, result } = example()
  previous.set('label', priorCrash)
  play('o1', 'before', ['sent'], { failures: shared ? [{ ...busy, id: 'old', background: { noRoute: false } }] : [] })
  play('n1', 'first', ['sent'])
  for (let i = 1; i <= 5; i++) play('then' + i, saved, ['sent'], {
    eligible: complete, reason: complete ? undefined : 'effect unknown',
    failures: [inBackground('map' + i, '/map'), inBackground('busy' + i, '/order')],
  })
  expect(result().cases[0]?.answer).toBe(complete ? 'works' : 'could not check')
})

test('a crash cannot establish a control after a failed setup check or an incomplete comparison', () => {
  const setup = example({ checks: [{ ...count, given: true }, label] })
  setup.previous.set('label', priorCrash)
  setup.pair(1, ['6', 'sent'], ['6', 'sent'])
  const interrupted = example()
  interrupted.previous.set('label', priorCrash)
  interrupted.play('new', 'first', ['sent'])
  interrupted.play('old', 'before', [], { reason: 'stopped' })
  for (let i = 1; i <= 5; i++) {
    const failures = [{ ...busy, id: 'busy' + i }]
    setup.play('then' + i, saved, ['3'], { failures })
    interrupted.play('then' + i, saved, [], { failures })
  }
  for (const { result } of [setup, interrupted]) expect(result().cases[0]?.answer).toBe('could not check')
})

test('a case still proves an occasional crash fixed when the old build crashes in it too', () => {
  const { play, previous, result } = example()
  previous.set('label', priorCrash)
  play('new', 'first', ['sent'])
  play('old', 'before', [], { failures: [{ ...busy, id: 'old-busy' }] })
  for (let i = 1; i <= 5; i++) play('then' + i, saved, [], { failures: [{ ...busy, id: 'busy' + i }] })
  expect(result().cases).toMatchObject([{ answer: 'works', control: saved }])
})

test('a setup check that the crash kept from being read leaves the proof standing', () => {
  const { pair, previous, play, result } = example({ checks: [{ ...count, given: true }, label] })
  previous.set('label', priorCrash)
  pair(1, ['6', 'sent'], ['6', 'sent'])
  for (let i = 1; i <= 5; i++) play('then' + i, saved, [], {
    eligible: false, reason: 'effect unknown', failures: [{ ...busy, id: 'busy' + i }],
  })
  expect(result().cases).toMatchObject([{ check: 'label', answer: 'works', control: saved }])
})

test('a single app exit among passes needs the same exit on all five controls', () => {
  const { pair, previous, play, result } = example()
  previous.set('label', { ...priorCrash, failed: 1, answer: 'could not check', crashTitle: 'The app stopped with exit code 4' })
  pair(1, ['sent'])
  for (let i = 1; i <= 5; i++) play('then' + i, saved, [], {
    failures: [{ id: 'stopped' + i, kind: 'exit', exitCode: 4, lastLines: [], details: 'Stopped.' }],
  })
  expect(result().cases[0]).toMatchObject({ answer: 'works', control: saved })
})

test.each([
  ['another status', { ...busy, status: 502 }], ['an exit', { ...exit, step: 2 }],
] as const)('a 503 and %s, once each in five tries, are two bugs with a count of their own', (_name, other) => {
  const { pair, result } = example()
  for (const [i, failure] of [busy, other].entries()) pair(i + 1, []).failures = [{ ...failure, id: 'error' + (i + 1) }]
  expect(result().next).toEqual([again, before, again, before, again, before])
  for (const i of [3, 4, 5]) pair(i, ['sent'])
  const bug = { answer: 'broken', old: false, failed: 2, seen: 1, tried: 5 }
  expect(result()).toMatchObject({ next: [], cases: [
    { ...bug, check: 'label', restsOn: ['error1', 'error2'] }, { ...bug, check: undefined, restsOn: ['error2', 'error1'] },
  ] })
})

test('requests that fail together are one bug, and two if they fail in different attempts', () => {
  const together = example()
  for (const i of [1, 2]) together.pair(i, ['sent']).failures = [inBackground('map' + i, '/map'), inBackground('news' + i, '/news')]
  const { cases, next } = together.result()
  expect(next).toEqual([])
  expect(cases).toMatchObject([{ answer: 'broken', failed: 2, tried: 2, restsOn: ['map1', 'map2'] }])
  expect(cases[0]).not.toHaveProperty('seen')
  // The one that an earlier run has reported goes on.
  const crashTitle = '/news answered with status 503'
  together.previous.set(crashId('label', crashTitle), { ...priorCrash, check: 'label', crashTitle })
  expect(together.result().cases).toMatchObject([{ answer: 'broken', failed: 2, tried: 2, restsOn: ['news1', 'news2'] }])
  const apart = example()
  for (const i of [1, 2, 3, 4, 5]) {
    const trace = apart.pair(i, ['sent'])
    if (i < 3) trace.failures = [i === 1 ? inBackground('map', '/map') : inBackground('news', '/news')]
  }
  expect(apart.result().cases).toMatchObject([
    { answer: 'broken', failed: 2, seen: 1, restsOn: ['map', 'news'] }, { answer: 'broken', failed: 2, seen: 1, restsOn: ['news', 'map'] },
  ])
})

test('a good replay beside an accepted error still looks for the one that took turns with it', () => {
  const { pair, previous, result } = accepting('always')
  previous.set('label', { ...priorCrash, failed: 5, seen: 2, crashTitle: '/news answered with status 503' })
  const replay = (i: number) => {
    pair(i, ['sent']).failures = [i % 2 ? inBackground('order' + i, '/order') : inBackground('news' + i, '/news')]
  }
  replay(1)
  expect(result().next).toEqual(Array.from({ length: 4 }, () => [again, before]).flat())
  for (const i of [2, 3, 4, 5]) replay(i)
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'broken', failed: 2, tried: 5, restsOn: ['news2', 'news4'] }] })
})

test('a request that fails in the background does not hide what stopped the app beside it', () => {
  const { pair, result } = example()
  pair(1, ['sent']).failures = [inBackground('map1', '/map')]
  pair(2, []).failures = [inBackground('map2', '/map'), { ...exit, id: 'stopped', step: 2 }]
  for (const i of [3, 4, 5]) pair(i, ['sent'])
  expect(result().cases).toMatchObject([
    { answer: 'broken', failed: 2, restsOn: ['map1', 'map2'] }, { answer: 'broken', failed: 2, seen: 1, restsOn: ['stopped', 'map1'] },
  ])
})

test('a shared 503 beside a new error still explains the interruption on the old build', () => {
  const { pair, play, result } = accepting('sometimes')
  play('o1', 'before', [], { failures: [{ ...busy, id: 'old' }] })
  play('n1', 'first', [], { failures: [{ ...busy, id: 'shared' }, { ...exit, id: 'exit1', step: 2 }] })
  pair(2, []).failures = [{ ...exit, id: 'exit2', step: 2 }]
  for (const i of [3, 4, 5]) pair(i, ['sent'])
  expect(result().cases).toMatchObject([{ answer: 'broken', old: false, failed: 2, tried: 5, restsOn: ['exit1', 'exit2'] }])
})

test('an error that the old build shows too does not make a new one an old bug', () => {
  const { pair, play, result } = example()
  play('o1', 'before', [], { failures: [{ ...busy, id: 'old' }] })
  play('n1', 'first', [], { failures: [{ ...exit, id: 'stopped', step: 2 }] })
  play('o2', 'before', ['sent'])
  play('n2', 'again', [], { failures: [{ ...busy, id: 'busy' }] })
  for (const i of [3, 4, 5]) pair(i, ['sent'])
  expect(result()).toMatchObject({ next: [record], cases: [
    { check: 'label', answer: 'could not check', old: false, failed: 1, tried: 5, restsOn: ['stopped'] },
    { answer: 'could not check', old: true, failed: 1, tried: 5, restsOn: ['busy'] },
  ] })
})

test('unrelated failures and snapshots cannot supply the missing control for a repair', () => {
  const { pair, play, result, previous } = example({ checks: [label, count] })
  previous.set('label', { run: '2', answer: 'broken', failing: hash })
  previous.set('count', { run: '2', answer: 'broken', failing: 'd'.repeat(64) })
  pair(1, ['sent', '6'], ['sent', '6'])
  play('same', omit, ['sent', '6'])
  expect(result().next).toEqual([snapshot, { ...snapshot, failing: 'd'.repeat(64) }])
  play('old-label', saved, ['sent', '4'])
  play('old-count', saved, ['ready', '6'], { failing: 'd'.repeat(64) })
  expect(result()).toMatchObject({ next: [record], cases: [
    { answer: 'could not check', reason: 'never failed' }, { answer: 'could not check', reason: 'never failed' },
  ] })
})

test.each([
  { kind: 'exit', lastLines: ['Stopped.'] },
  { kind: 'response', status: 503, place: '/dispatch' },
  { kind: 'no response' },
  { kind: 'empty page', place: '/order', scriptErrors: ['Unknown value.'] },
] as const)('an app failure counts once per fresh attempt without a final reading, $kind', failure => {
  const { play, result, subject } = example()
  subject.expectation.writtenBy = 'session'
  for (const i of [1, 2]) {
    const id = 'failure' + i
    play('o' + i, 'before', ['sent'])
    const failureAtStep = Failure.parse({ ...failure, id, step: 2, details: 'The app stopped.' })
    const trial = play('n' + i, i === 1 ? 'first' : 'again', [], {
      failures: [failureAtStep, { ...failureAtStep, id: id + '-extra' }], eligible: false, reason: 'effect unknown',
    })
    trial.steps[1]!.result = { outcome: 'unknown', because: 'The page closed.' }
    if (i === 1) expect(result().next).toEqual([again, before])
  }
  expect(result()).toMatchObject({ next: [], cases: [{
    answer: 'broken', tried: 2, failed: 2, old: false, restsOn: ['failure1', 'failure2'], before: ['o1-label', 'o2-label'],
  }] })
})

test.each([
  { place: '/postage', status: 502, step: 1 },
  { place: '/map?city=Oslo', status: 502, step: 1 },
  { place: '/map', status: 503, step: 1 },
  { place: '/map', status: 502, step: 2 },
])('a shared background error does not hide another at $place ($status, step $step)', other => {
  const { play, result } = example()
  const shared = { kind: 'response', background: { noRoute: true }, place: '/map', status: 502, step: 1, details: 'Unavailable.' } as const
  for (const i of [1, 2]) {
    play('o' + i, 'before', ['sent'], { failures: [{ ...shared, id: 'old' + i }] })
    play('n' + i, i === 1 ? 'first' : 'again', ['sent'], {
      failures: [{ ...shared, id: 'shared' + i }, { ...shared, ...other, id: 'new' + i }],
    })
  }
  expect(result()).toMatchObject({ next: [], cases: [{
    answer: 'broken', old: false, failed: 2, tried: 2, restsOn: ['new1', 'new2'],
  }] })
})

test('an ambiguous label on the original page does not hide two crashes opening it', () => {
  const { play, result } = example({ steps: order.steps.slice(0, 1) })
  for (const i of [1, 2]) {
    play('o' + i, 'before', [multiple])
    play('n' + i, i === 1 ? 'first' : 'again', [], {
      failures: [{ id: 'exit' + i, kind: 'exit', step: 1, details: 'The app ended.', lastLines: [] }],
    })
    if (i === 1) expect(result().next).toEqual([again, before])
  }
  expect(result()).toMatchObject({ next: [], cases: [{
    answer: 'broken', failed: 2, tried: 2, restsOn: ['exit1', 'exit2'], before: ['o1-label', 'o2-label'],
  }] })
})

test.each(['sent', 'held'])('an old crash followed by %s needs all five pairs before comparing the effects', state => {
  const { play, result } = example()
  play('o1', 'before', [], { failures: [{ id: 'exit', kind: 'exit', step: 2, details: 'It ended.', lastLines: [] }] })
  play('n1', 'first', ['held'])
  expect(result().next).toEqual([again, before])
  play('o2', 'before', [state])
  play('n2', 'again', ['held'])
  expect(result().next).toEqual([again, before, again, before, again, before])
})

test('an intermittent old crash leaves the completed comparisons available for a separate regression', () => {
  const { play, result } = example()
  const stopped = (id: string): Partial<Trace> => ({
    failures: [{ id, kind: 'response', status: 503, step: 2, place: '/order', details: 'Unavailable.' }],
  })
  play('o1', 'before', [], stopped('old'))
  play('n1', 'first', [], stopped('first-crash'))
  for (const i of [2, 3, 4, 5]) play('o' + i, 'before', ['sent'])
  play('n2', 'again', ['sent'])
  play('n3', 'again', ['held'])
  play('n4', 'again', ['held'])
  play('n5', 'again', [], stopped('second-crash'))
  expect(result()).toMatchObject({ next: [], cases: [
    { answer: 'broken', old: false, failed: 2, tried: 3, restsOn: ['n3-label', 'n4-label'],
      before: ['o2-label', 'o3-label', 'o4-label', 'o5-label'] },
    { answer: 'broken', old: true, failed: 2, tried: 5, restsOn: ['first-crash', 'second-crash'] },
  ] })
})

test('a refusal is an observable response and can itself be expected', () => {
  const { pair, play, result } = example({ checks: [{ ...label, equals: 'Already sent' }] })
  pair(1, ['Already sent'], ['Already sent']).steps[1]!.result = {
    outcome: 'done', after: { path: '/order', status: 409 }, form: { outcome: 'refused', path: '/order', button: 'Send' },
  }
  expect(result().next).toEqual([control])
  play('skipped', omit, ['sent'])
  expect(result().cases[0]).toMatchObject({ answer: 'works', failed: 0, tried: 1 })
})

test('waiting on the form answer keeps the original explanation available for comparison', () => {
  const { play, result } = example({
    steps: [...order.steps, { as, do: 'wait', reading: { as, role: 'heading' }, is: 'Cannot send' }],
    checks: [{ ...label, equals: 'Already sent' }],
  })
  const after: Reading['after'] = {
    path: '/order', status: 409, notLoaded: [{ kind: 'refused', path: '/order', status: 409, document: true }],
  }
  for (const i of [1, 2]) {
    const old = play('o' + i, 'before', ['Already sent'])
    const fresh = play('n' + i, i === 1 ? 'first' : 'again', ['Unknown order'])
    for (const trace of [old, fresh]) {
      trace.steps[1]!.result = { outcome: 'done', after, form: { path: '/order', button: 'Send', outcome: 'refused' } }
      trace.steps[2]!.result = { outcome: 'done', after, observed: 'Cannot send' }
    }
  }
  expect(result().cases).toMatchObject([{ answer: 'broken', failed: 2, old: false, before: ['o1-label', 'o2-label'] }])
})

test('a page that opened before and is refused now is broken', () => {
  const { play, result } = example()
  const answered = (trace: Trace, status: number) => {
    trace.steps.at(-1)!.result = { outcome: 'done', after: { path: '/order', status } }
  }
  for (const i of [1, 2]) {
    play('o' + i, 'before', ['sent'])
    answered(play('n' + i, i === 1 ? 'first' : 'again', [refused]), 404)
  }
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'broken', old: false, failed: 2, tried: 2, restsOn: ['n1-label', 'n2-label'] }] })

  const wrongPath = example()
  answered(wrongPath.play('o1', 'before', [refused]), 404)
  answered(wrongPath.play('n1', 'first', [refused]), 404)
  expect(wrongPath.result()).toMatchObject({ next: [record], cases: [{
    answer: 'could not check', reason: 'cannot be read', failed: 1, details: 'On the old build, step 2 ended on an error page.',
  }] })

  const repair = example()
  repair.pair(1, ['sent'])
  answered(repair.play('skipped', omit, [refused]), 404)
  expect(repair.result().cases).toMatchObject([{
    answer: 'could not check', reason: 'cannot be read', details: 'In the control, step 1 ended on an error page.',
  }])
  const fixed = example()
  fixed.previous.set('label', { run: '2', answer: 'broken', failing: hash, failed: 2, tried: 2 })
  fixed.pair(1, ['sent'])
  fixed.play('skipped', omit, ['sent'])
  answered(fixed.play('saved', saved, [refused]), 404)
  expect(fixed.result()).toMatchObject({ next: [], cases: [{ answer: 'works', control: saved }] })
})

test('a message on a page that is refused can itself be expected', () => {
  const { play, result } = example({ checks: [{ ...label, equals: 'No such order' }] })
  play('o1', 'before', ['sent'])
  play('n1', 'first', ['No such order']).steps[1]!.result = { outcome: 'done', after: { path: '/order/9', status: 404 } }
  play('skipped', omit, ['sent'])
  expect(result().cases[0]).toMatchObject({ answer: 'works', failed: 0, tried: 1 })
})

test.each(['host', 'network', 'worker'] as const)('a %s failure never reproduces an app crash', kind => {
  const { play, result } = example()
  play('o1', 'before', ['sent'])
  play('o2', 'before', ['sent'])
  play('n1', 'first', [], { failures: [{ kind: 'exit', id: 'exit', details: 'Ended.', lastLines: [] }] })
  play('n2', 'again', [], { reason: 'effect unknown', details: 'Unavailable.', failures: [{ kind, id: 'other', details: 'Unavailable.' }] })
    .steps[1]!.result = { outcome: 'unknown', because: 'The step ended without a confirmed result.' }
  expect(result()).toMatchObject({ cases: [{
    answer: 'could not check', tried: 1, failed: 1, reason: kind === 'network' ? 'needs internet' : 'effect unknown',
    details: 'Unavailable.', remedy: expect.stringMatching(/repeat the case/i),
  }] })
})

test.each([
  ['out of time', 'Time ran out before this case started.', 'Time ran out during this case.'],
  ['stopped', 'Verification was stopped before this case started.', 'The case was stopped.'],
] as const)('distinguishes a queued case from an interrupted attempt when %s', (stop, waiting, started) => {
  const { run, play, result } = example()
  run.stop = stop
  run.recordings.push({ ...order, checks: [count] })
  play('other', 'first', [], { check: 'count', reason: stop, steps: [] })
  expect(result()).toMatchObject({ next: [], cases: [{ reason: stop, tried: 0, details: waiting }] })

  play('original', 'before', [], { reason: stop, steps: [] })
  expect(result()).toMatchObject({ next: [], cases: [{ reason: stop, tried: 0, details: started }] })
})

test.each(['stopped', 'out of time', 'no model'] as const)('unavailable work is not requested again, %s', reason => {
  const { play, result } = example()
  play('n1', 'first', [], { reason, details: 'Nothing ran.' })
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'could not check', reason, details: 'Nothing ran.', tried: 0 }] })
})

test('a matched old crash counts as old', () => {
  const { play, result } = example()
  for (const i of [1, 2]) {
    play('o' + i, 'before', [], { failures: [{ kind: 'no response', id: 'old' + i, step: 2, details: 'No reply.' }] })
    play('n' + i, i === 1 ? 'first' : 'again', [], {
      failures: [{ kind: 'no response', id: 'new' + i, step: 2, details: 'No reply.' }],
    })
  }
  expect(result().cases[0]).toMatchObject({ answer: 'broken', old: true, before: ['old1', 'old2'] })
})

test.each(['before', 'after'] as const)('an app stop belongs to the build running at the update, %s', build => {
  const { play, result } = example({ steps: [order.steps[0]!, { do: 'update', deciding: true }] })
  for (const i of [1, 2]) {
    play('o' + i, 'before', ['sent'])
    const attempt = { id: 'n' + i, purpose: i === 1 ? 'first' as const : 'again' as const }
    const trace = play(attempt.id, attempt.purpose, [], { stop: {
      id: 'stop' + i, build, cause: 'app', stage: 'ready', command: ['node', 'orders.mjs'], lastLines: [], attempt,
    } })
    trace.steps[1]!.result = { outcome: 'unknown', because: 'The new version did not start.' }
  }
  expect(result().cases[0]).toMatchObject(build === 'after'
    ? { answer: 'broken', restsOn: ['stop1', 'stop2'] } : { answer: 'could not check', reason: 'does not start', failed: 0 })
})

test('a runtime failure before an update is not evidence against the new build', () => {
  const { play, result } = example({ steps: [order.steps[0]!, { do: 'update', deciding: true }] })
  for (const i of [1, 2]) {
    play('o' + i, 'before', ['sent'])
    play('n' + i, i === 1 ? 'first' : 'again', [], {
      steps: [{ number: 1, result: { outcome: 'unknown', because: 'The page closed.' } }],
      failures: [{ kind: 'exit', step: 1, id: 'exit' + i, details: 'It ended.', lastLines: [] }],
    })
  }
  expect(result().cases[0]).toMatchObject({ answer: 'could not check', tried: 0, failed: 0 })
})

test('a case names the service that used up the time instead of asking for another run', () => {
  const { run, play, result } = example()
  run.stop = 'out of time'
  const details = 'The app has waited for bank since step 2. It got POST /pay and gave no answer.'
  play('n1', 'first', [], { reason: 'effect unknown', details, failures: [{ kind: 'extension', id: 'silent', step: 2, details }] })
    .steps[1]!.result = { outcome: 'unknown', because: 'The step ended without a confirmed result.' }
  expect(result()).toMatchObject({ next: [], cases: [{
    answer: 'could not check', reason: 'out of time', details, restsOn: ['silent'],
    remedy: 'Check the extension and the case, and run this again.',
  }] })
})

test('an interruption ends new work but retains two matched failures', () => {
  const { run, pair, result } = example()
  run.stop = 'stopped'
  pair(1, ['ready'])
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'could not check', reason: 'stopped' }] })
  pair(2, ['ready'])
  expect(result()).toMatchObject({ next: [], cases: [{ answer: 'broken', failed: 2, tried: 2 }] })
})
