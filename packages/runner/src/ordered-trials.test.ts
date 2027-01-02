import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { assess, type RecordedCase } from '@vostride/answers/attempts'
import { decide } from '@vostride/answers/verdict'
import { checksIn, crashId, readingKeys, readInControl, Recording, when } from '@vostride/protocol/cases'
import { citedFailure, Next, parseRun, type Case, type Order, type Reading, type Run, type Trace } from '@vostride/protocol/facts'
import { releaseOrder, untimed } from '@vostride/protocol/timing'
import { bugs } from './extensions/bugs.ts'
import { limit, playing } from './limit.ts'
import { keepHistory, replaySaved, restore } from './repairs.ts'
import { previousChecks, previousFor } from './repairs/history.ts'
import { replay } from './replay.ts'
import { render } from './report.ts'
import { loadRun, startRun } from './store.ts'
import { protectedFailure } from './tools/cases.ts'

const together = 'at the same moment'
const orders: Order[] = ['forward', 'reverse', 'forward', 'reverse', 'forward']
const claim = 'Only one coupon can be redeemed.'
const request = { do: 'request', method: 'POST', path: '/redeem' } as const
const coupon = Recording.parse({
  version: 1, expectation: 'coupon', ifBroken: 'Both copies are accepted',
  steps: [{ ...request, as: 'Kim', result: 'one' }, { ...request, as: 'Ray', result: 'two', when: together, deciding: true }],
  readings: { one: { as: 'Kim', result: 'one', field: 'status' }, two: { as: 'Ray', result: 'two', field: 'status' } },
  checks: [{ id: 'refused', reading: 'one', or: 'two', equals: '409', kind: 'number' }],
})
const omit = 'without the deciding step'
const saved = 'on the failing build'
const missed = { details: 'No matching post.', remedy: 'Try a different action.' }
const old = { purpose: 'before', build: 'before' } as const
const after = { purpose: 'again', build: 'after' } as const
const first = { purpose: 'first', build: 'after' } as const
type Play = Pick<Trace, 'purpose' | 'build' | 'control' | 'failing'> & { order?: Order }
type Outcome = 'pass' | 'fail' | 'miss' | 'crash' | 'other crash' | 'exit' | 'missing' | 'uncertain' | 'cut' | [number, number]

function sample(recording: Recording, { purpose, build, order, control, failing }: Play, out: Outcome, id: string) {
  const attempt = { id, purpose, control }
  const { expectation } = recording
  const trace: Trace = { ...attempt, build, failing, expectation, check: recording.checks[0]!.id, steps: [], readings: [],
    eligible: purpose !== 'look' }
  const readings: Reading[] = []
  for (const [i, step] of recording.steps.entries()) {
    if (control === omit && 'deciding' in step && step.deciding) continue
    const played: Trace['steps'][number] = { number: i + 1, result: { outcome: 'done' } }
    if (purpose === 'look') played.step = step
    if (when(step) && out !== 'missing' && out !== 'cut') {
      if (out === 'miss') played.missed = missed
      else if (out !== 'uncertain') played.timing = order ?? 'one request'
    }
    trace.steps.push(played)
  }
  if (out === 'cut' || out === 'missing') {
    trace.steps[0]!.result = { outcome: 'not sent', because: 'Missing button.', absentUnder: '/coupons' }
    trace.eligible = false
    trace.reason = out === 'cut' ? 'stopped' : 'does not fit'
    return { trace, readings }
  }
  if (out === 'crash' || out === 'other crash' || out === 'exit') {
    trace.eligible = false
    trace.reason = 'effect unknown'
    const last = trace.steps.at(-1)!
    const failure = { id: id + '-failure', step: last.number, details: 'Stopped.' }
    // Whoever comes second gets the error, at the address of their own action.
    const late = recording.steps[order === 'reverse' ? 0 : 1]!
    trace.failures = [out === 'exit' ? { ...failure, kind: 'exit', exitCode: 1, lastLines: [] }
      : { ...failure, kind: 'response', status: out === 'crash' ? 500 : 503, place: 'path' in late ? late.path! : '/redeem' }]
    if (out === 'exit') {
      last.result = { outcome: 'unknown', because: 'The connection was lost.' }
      delete last.timing
    }
    return { trace, readings }
  }
  const statuses = Array.isArray(out) ? out : out === 'fail' || control === omit ? [200, 200]
    : order === 'reverse' ? [409, 200] : [200, 409]
  for (const check of checksIn(recording, control)) for (const key of readingKeys(check)) {
    const person = readInControl(recording.readings[key]!, recording.control, control).as
    const step = person === 'Kim' ? 1 : 2
    const reading = id + '-' + check.id + '-' + key
    trace.readings.push(reading)
    readings.push({ id: reading, check: check.id, expectation, attempt, build, person, step, place: 'POST /redeem',
      field: ['status'], record: '', state: 'read', value: String(statuses[step - 1]) })
  }
  return { trace, readings }
}

function example(recording = coupon, earlier?: Run, accepted?: Run['accepted']) {
  const number = Number(earlier?.id ?? 0) + 1
  const run: Run = {
    version: 1, input: 'asked.json', id: String(number), title: 'Coupons', message: claim, image: 'sha256:' + 'c'.repeat(64),
    builds: { before: { folder: 'builds/before', hash: 'a'.repeat(64) }, after: { folder: 'builds/after', hash: String(number).repeat(64) } },
    rules: 1, elapsedMs: 10, answer: 'could not check', expectations: [{
      version: 1, id: 'coupon', says: claim, sources: [{ from: 'message', words: claim }], basis: 'existing', writtenBy: 'hand',
    }], recordings: [recording], attempts: [], readings: [], files: [], cases: [], decisions: [], questions: [], oldBugs: [],
    gaps: [], warnings: [], omissions: [], listFinished: true, lastLook: true, coverage: { gaps: [], diffRead: true, irrelevant: false },
    ...(earlier && { earlier: 'runs/' + earlier.id, fix: 'Fix coupons', accepted }),
  }
  if (earlier && recording.checks.some(c => c.replaces)) run.recordings.unshift(...earlier.recordings)
  const previous = previousFor(recording, previousChecks(earlier, accepted), run.recordings)
  const subject: RecordedCase = { expectation: run.expectations[0]!, recording, previous }
  const absentBefore = new Set<string>()
  function add(request: Play, outcome: Outcome = 'pass') {
    const { trace, readings } = sample(recording, request, outcome, 'a' + (90 - run.attempts.length * 3))
    run.attempts.unshift(trace)
    run.readings.unshift(...readings)
    if (outcome === 'missing') absentBefore.add(trace.id)
    return trace
  }
  function both(change: Outcome[], original: Outcome[] = orders.map(() => 'pass')) {
    for (const [i, out] of change.entries()) add({ ...i ? after : first, order: orders[i] }, out)
    for (const [i, out] of original.entries()) add({ ...old, order: orders[i] }, out)
  }
  function result() {
    const { cases, next } = assess(subject, { ...run, absentBefore })
    run.cases = cases
    return { cases, next: Next.parse(next) }
  }
  function verdict() {
    result()
    const ids = run.attempts.filter(t => t.build === 'after' && !t.control && t.eligible && !t.steps.some(s => s.missed))
      .flatMap(t => t.readings)
    if (ids.length) run.coverage!.covered = [{ expectation: 'coupon', restsOn: ids }]
    const { progress, ...verdict } = decide({ ...run, accessibility: 'warning', introduced: [] })
    return parseRun(JSON.stringify({ ...run, ...verdict }), earlier)
  }
  return { run, subject, add, both, result, verdict }
}

const reverse: Outcome[] = ['pass', 'fail', 'pass', 'fail', 'pass']
const passes: Outcome[] = orders.map(() => 'pass')
const failures: Outcome[] = orders.map(() => 'fail')

test('a race alternates the releases one trial at a time and needs just one old attempt when it passes', () => {
  const { add, result, run } = example()
  const actions: Play[] = [
    { ...first, order: 'forward' }, { ...old, order: 'forward' },
    ...orders.slice(1).map(order => ({ ...after, order })), { purpose: 'control', build: 'after', control: omit },
  ]
  for (const action of actions) {
    expect(result().next).toEqual([action])
    add(action, action.build === 'before' ? 'miss' : 'pass')
  }
  expect(result()).toMatchObject({ cases: [{ answer: 'works', failed: 0, tried: 5, control: omit }], next: [] })
  expect(run.cases[0]!.restsOn).toHaveLength(6)
  expect(parseRun(JSON.stringify(run)).attempts).toHaveLength(7)
  const changed = structuredClone(run)
  changed.attempts.find(t => releaseOrder(t) === 'reverse')!.steps[1]!.timing = 'forward'
  expect(() => parseRun(JSON.stringify(changed))).toThrow('orders')
})

test('a reverse-only failure counts twice, even with shuffled or repeated observations and a visit', () => {
  const { run, subject, both, verdict } = example()
  both(reverse)
  const original = verdict()
  expect(original.cases).toMatchObject([{ answer: 'broken', old: false, failed: 2, tried: 5 }])
  expect(citedFailure(original, original.cases[0]!)?.order).toBe('reverse')
  const doubled = { ...run, attempts: [...run.attempts, ...run.attempts.toReversed()], readings: run.readings.toReversed() }
  doubled.attempts.push({ ...run.attempts[0]!, purpose: 'look', id: 'visit' })
  expect(assess(subject, doubled).cases).toEqual(run.cases)
})

test('a single failure stays open, and a release with no evidence cannot contribute another one', () => {
  const { both, verdict } = example()
  both(['pass', 'fail', 'pass', 'pass', 'pass'])
  expect(verdict().cases).toMatchObject([{ answer: 'could not check', tried: 5, failed: 1 }])
  const other = example()
  other.both(['pass', 'fail', 'pass', 'uncertain', 'pass'])
  expect(other.result().cases).toMatchObject([{ answer: 'could not check', tried: 4, failed: 1 }])
})

test('a double click gets five trials in click order whether one request or two left the page', () => {
  const click = { as: 'Kim', do: 'click', role: 'button', name: 'Redeem' }
  const script = Recording.parse({
    ...coupon, steps: [{ as: 'Kim', do: 'open', path: '/' }, click, { ...click, when: together }],
    readings: { one: { as: 'Kim', role: 'status' } }, checks: [{ id: 'paid', reading: 'one', equals: '200', kind: 'number' }],
  })
  const { add, result, verdict } = example(script)
  for (const [i, action] of [first, old, after, after, after, after].entries()) {
    expect(result().next).toStrictEqual([action])
    const trial = add(action)
    if (i % 2) trial.steps[2]!.timing = 'two requests'
  }
  expect(verdict().cases).toMatchObject([{ answer: 'works', tried: 5, control: 'on an empty reading' }])
})

test('a shared background error counts only the five trials after a missed release', () => {
  const { run, add, both, verdict } = example()
  const skipped = add({ ...after, order: 'reverse' }, 'miss')
  both(passes)
  add({ purpose: 'control', build: 'after', control: omit })
  for (const trace of run.attempts) trace.failures = [{
    id: trace.id + '-map', kind: 'response', background: { noRoute: false }, step: 1,
    place: '/map', status: 500, details: 'Unavailable.',
  }]
  const result = verdict()
  expect(result).toMatchObject({ answer: 'works', oldBugs: [{ failed: 5, tried: 5 }] })
  expect(result.oldBugs[0]!.restsOn).not.toContain(skipped.id + '-map')
})

test('an occasional accepted crash counts again when it stops all five actual trials after a missed release', () => {
  const title = '/redeem answered with status 500'
  const { run, both, add, verdict } = example(coupon, failure('crash'), [{ expectation: 'coupon', check: 'refused', title, crash: 'sometimes' }])
  run.decisions = [{ title, words: 'An occasional error is expected.' }]
  add({ ...after, order: 'reverse' }, 'miss')
  both(orders.map(() => 'crash'))
  expect(verdict().cases).toMatchObject([{ answer: 'broken', title, failed: 5, tried: 5 }])
})

test('an occasional error that now stops all five trials stays open if the old build also stopped', () => {
  const title = '/redeem answered with status 500'
  const { run, both, verdict } = example(coupon, failure('crash'), [{ expectation: 'coupon', check: 'refused', title, crash: 'sometimes' }])
  run.decisions = [{ title, words: 'An occasional error is expected.' }]
  both(orders.map(() => 'crash'), ['pass', 'pass', 'pass', 'pass', 'exit'])
  expect(verdict().cases).toMatchObject([{ answer: 'could not check', failed: 5, tried: 5 }])
})

test('an accepted error that stops some trials leaves only what else went wrong open', () => {
  const title = '/redeem answered with status 500'
  const beside = example()
  beside.both(['fail', 'crash', 'fail', 'crash', 'pass'])
  const scenes: { change: Outcome[], open: object[], earlier?: Run, stop?: Run['stop'] }[] = [
    { change: ['pass', 'crash', 'pass', 'crash', 'pass'], open: [] },
    { change: ['fail', 'crash', 'pass', 'crash', 'pass'], open: [{ failed: 1, tried: 3 }] },
    { change: ['pass', 'crash', 'pass', 'crash'], stop: 'stopped', open: [{ reason: 'stopped' }] },
    // The wrong value beside it was seen before and needs all five.
    { change: ['pass', 'crash', 'pass', 'pass', 'pass'], earlier: beside.verdict(),
      open: [{ details: 'An accepted crash prevented this check.', failed: 0, tried: 4, restsOn: { length: 5 } }] },
  ]
  for (const { change, open, stop, earlier = failure('crash') } of scenes) {
    const { run, both, verdict } = example(coupon, earlier, [{ expectation: 'coupon', check: 'refused', title, crash: 'sometimes' }])
    Object.assign(run, { stop, decisions: [{ title, words: 'An occasional error is expected.' }] })
    both(change)
    const { cases, gaps } = verdict()
    expect(cases).toMatchObject(open)
    expect(gaps.filter(g => g.expectation)).toHaveLength(open.length)
  }
})

test.each([reverse, failures].map(change => ({ change })))('a winner that depends on order cannot establish a failure: $change', ({ change }) => {
  const { run, result, both, verdict } = example()
  both(change, reverse)
  const { cases: [item] } = result()
  expect(item).toMatchObject({
    answer: 'could not check', reason: 'does not fit', details: 'On the old build this also depends on who is first.',
    remedy: 'Check what holds whoever is first, such as that one of the two is refused.', next: [{ ask: 'another recording' }],
  })
  expect(item).not.toHaveProperty('failed')
  expect(item).not.toHaveProperty('tried')
  expect(protectedFailure(run, item!)).toBe(false)
  expect(verdict().oldBugs).toEqual([])
})

function confirmRedemption(run: Run, add: ReturnType<typeof example>['add']) {
  const visit = add({ purpose: 'look', build: 'after', order: 'reverse' }, 'fail')
  run.validations = [{
    version: 1, expectation: 'coupon', check: 'refused', word: 'real', old: false, build: 'after',
    because: 'Both coupons were accepted.', shown: visit.readings, proof: { readings: visit.readings },
  }]
}

function confirmedRace() {
  const { run, add, both, result, verdict } = example()
  run.expectations[0]!.basis = 'current'
  both(reverse, reverse)
  expect(result()).toMatchObject({ cases: [{ answer: 'broken', failed: 2, tried: 5 }], next: [{ ask: 'second look' }] })
  expect(verdict().cases).toMatchObject([{ answer: 'could not check', details: 'The failure still needs independent confirmation.' }])
  confirmRedemption(run, add)
  const confirmed = verdict()
  expect(confirmed.cases).toMatchObject([{ answer: 'broken', tried: 5, failed: 2 }])
  return confirmed
}

test('a promise made by this change needs independent confirmation of an order-dependent failure, but only once', () => {
  const fix = example(coupon, confirmedRace())
  fix.run.expectations[0]!.basis = 'current'
  fix.both(reverse, reverse)
  expect(fix.result().next).toEqual([])
  expect(fix.verdict().cases).toMatchObject([{ answer: 'broken', tried: 5, failed: 2 }])
})

test('a repair cites the order in which both people redeemed the coupon even if it also refused both', () => {
  const mixed = example(coupon, confirmedRace())
  mixed.run.expectations[0]!.basis = 'current'
  mixed.both([[409, 409], 'fail', 'pass', 'pass', [409, 409]], reverse)
  const earlier = mixed.verdict()
  expect(citedFailure(earlier, earlier.cases[0]!)?.order).toBe('reverse')
  const next = example(coupon, earlier)
  next.run.expectations[0]!.basis = 'current'
  next.both(reverse, reverse)
  expect(next.result().next).toEqual([])
  expect(next.verdict().cases).toMatchObject([{ answer: 'broken', previous: { order: 'reverse', confirmation: { run: '1' } } }])
})

test('a confirmed double redemption keeps its proof across repairs with different receipt codes', () => {
  const receipts = Recording.parse({
    ...coupon,
    readings: { one: { as: 'Kim', result: 'one', field: 'body' }, two: { as: 'Ray', result: 'two', field: 'body' } },
    checks: [{ id: 'refused', reading: 'one', or: 'two', says: 'Already used' }],
  })
  function redeem(outcomes: Outcome[], earlier?: Run) {
    const race = example(receipts, earlier)
    const { run } = race
    run.expectations[0]!.basis = 'current'
    race.both(outcomes, reverse)
    if (!earlier) confirmRedemption(run, race.add)
    for (const [i, reading] of run.readings.entries()) if (reading.state === 'read') {
      reading.field = ['body']
      reading.value = JSON.stringify(reading.value === '409' ? 'Already used' : 'Redeemed K' + run.id + i)
    }
    return race
  }
  const initial = redeem(reverse).verdict()
  const mixed = redeem([[409, 409], 'fail', 'pass', 'fail', 'pass'], initial).verdict()
  expect(mixed.answer).toBe('broken')
  const next = redeem(reverse, mixed)
  expect(next.result().next).toEqual([])
  expect(next.verdict().cases).toMatchObject([{ answer: 'broken', previous: { order: 'reverse', confirmation: { run: '1' } } }])
  expect(redeem(orders.map(() => [409, 409]), mixed).result().next).toEqual([{ ask: 'second look' }])
})

test('a hand-written case needs a reader the first time the old result depends on the order', () => {
  const start = example()
  start.run.expectations[0]!.basis = 'current'
  start.both(reverse)
  const earlier = start.verdict()
  expect(earlier.answer).toBe('broken')
  const fix = example(coupon, earlier)
  fix.run.expectations[0]!.basis = 'current'
  fix.both(reverse, reverse)
  expect(fix.result().next).toEqual([{ ask: 'second look' }])
  expect(fix.verdict().answer).toBe('could not check')
})

test.each([200, 409])('a partial fix that gave both people %i once keeps only matching confirmation', status => {
  const partial = example(coupon, confirmedRace())
  partial.run.expectations[0]!.basis = 'current'
  partial.both(['pass', [status, status], 'pass', 'pass', 'pass'], reverse)
  const earlier = partial.verdict()
  expect(earlier.cases).toMatchObject([{ answer: 'could not check', failed: 1, tried: 5 }])
  const fix = example(coupon, earlier)
  fix.run.expectations[0]!.basis = 'current'
  fix.both(['pass', [status, status], 'pass', [status, status], 'pass'], reverse)
  expect(fix.result().next).toEqual(status === 200 ? [] : [{ ask: 'second look' }])
  expect(fix.verdict().answer).toBe(status === 200 ? 'broken' : 'could not check')
})

test.each([
  { name: 'both orders', original: failures },
  { name: 'occasionally in one order', original: ['pass', 'fail', 'pass', 'pass', 'pass'] as Outcome[] },
  { name: 'always in one order and occasionally in the other', original: ['pass', 'fail', 'fail', 'fail', 'pass'] as Outcome[] },
])('an existing fault in $name is an old bug', ({ original }) => {
  const { both, verdict } = example()
  both(reverse, original)
  expect(verdict().oldBugs).toMatchObject([{ answer: 'broken', old: true }])
})

test('each failure needs its own order on the old build, even when counts match', () => {
  const { add, both, run, verdict } = example()
  both(reverse, ['pass', 'pass', 'pass'])
  add({ ...old, order: 'forward' })
  add({ ...old, order: 'forward' })
  run.stop = 'stopped'
  expect(verdict().cases).toMatchObject([{ answer: 'could not check', failed: 2, tried: 5 }])
})

test.each([1, 2, 3])('after %i misses only completed releases count', count => {
  const { result, add, both } = example()
  both(['pass'], ['pass'])
  for (let i = 0; i < count; i++) add({ ...after, order: 'reverse' }, 'miss')
  if (count < 3) {
    expect(result().next).toEqual([{ ...after, order: 'reverse' }])
    for (const order of orders.slice(1)) add({ ...after, order })
    add({ purpose: 'control', build: 'after', control: omit })
    expect(result().cases[0]).toMatchObject({ answer: 'works', tried: 5 })
  } else expect(result()).toMatchObject({ next: [], cases: [{ answer: 'could not check', tried: 1, reason: 'no way to try it', ...missed }] })
})

test.each([2, 3])('the old build retries its own misses and stops at three: %i', count => {
  const { result, add, both } = example()
  both(reverse, ['pass'])
  for (let i = 0; i < count; i++) add({ ...old, order: 'reverse' }, 'miss')
  if (count === 2) expect(result().next).toEqual([{ ...old, order: 'reverse' }])
  else expect(result()).toMatchObject({ next: [], cases: [{ answer: 'could not check', tried: 5, failed: 2, ...missed }] })
})

test('interruption never promotes four passes, but two matched failures survive', () => {
  for (const change of [passes, reverse]) {
    const { run, add, both, verdict } = example()
    both(change.slice(0, 4), passes.slice(0, 4))
    add({ ...after, order: 'forward' }, 'cut')
    run.stop = 'stopped'
    expect(verdict().cases[0]).toMatchObject(change === passes
      ? { answer: 'could not check', tried: 4, reason: 'stopped' } : { answer: 'broken', failed: 2, tried: 4 })
  }
})

test('a passing check beside a failure and two crashes does not have five passes', () => {
  const recording = structuredClone(coupon)
  recording.checks = [{ id: 'one', reading: 'one', equals: '200' }, { id: 'two', reading: 'two', equals: '409' }]
  const { both, verdict } = example(recording)
  both(['fail', 'crash', 'fail', 'crash', 'fail'], orders.map(() => [200, 409]))
  expect(verdict().cases).toEqual(expect.arrayContaining([
    expect.objectContaining({ check: 'one', answer: 'could not check', tried: 3 }),
    expect.objectContaining({ check: 'two', answer: 'broken', failed: 3, tried: 3 }),
    expect.objectContaining({ title: '/redeem answered with status 500', answer: 'broken', tried: 5, failed: 2 }),
  ]))
})

function failure(outcome: Outcome = 'fail') {
  const { both, verdict } = example()
  both(['pass', outcome, 'pass', outcome, 'pass'])
  return verdict()
}

function onSaved(run: Run, order: Order = 'reverse'): Play {
  return { purpose: 'control', build: 'failing', control: saved, failing: run.builds.after.hash, order }
}

test.each(['fail', 'crash'] as const)('two of five controls in the failing order settle an occasional %s through two repairs', out => {
  const earlier = failure(out)
  const { result, add, both, verdict } = example(coupon, earlier)
  both(passes, ['pass'])
  const control = onSaved(earlier)
  for (const outcome of ['pass', out, 'pass', 'pass', out] as const) {
    expect(result().next).toEqual([control])
    add(control, outcome)
  }
  const fixed = verdict()
  const item = fixed.cases[0]!
  expect(item).toMatchObject({
    answer: 'works', tried: 5, control: saved, previous: { failed: 2, tried: 5, order: 'reverse', failing: earlier.builds.after.hash },
  })
  expect(item.restsOn).toHaveLength(7)
  const copy = structuredClone(fixed)
  copy.cases[0]!.restsOn.pop()
  expect(() => parseRun(JSON.stringify(copy), earlier)).toThrow('control')
  const altered = structuredClone(fixed)
  altered.attempts[0]!.steps[1]!.timing = 'forward'
  expect(() => parseRun(JSON.stringify(altered), earlier)).toThrow('order')
  const missing = structuredClone(fixed)
  delete missing.cases[0]!.previous!.order
  expect(() => parseRun(JSON.stringify(missing), earlier)).toThrow('order')
  const next = example(coupon, fixed)
  next.both(passes, ['pass'])
  expect(next.verdict().cases[0]).toMatchObject({ answer: 'works', tried: 5, previous: { control: saved } })
})

test.each([0, 1, 2])('stop when two matches have been seen or become impossible, with %i matches', count => {
  const earlier = failure()
  const { result, add, both, verdict } = example(coupon, earlier)
  both(passes, ['pass'])
  const control = onSaved(earlier)
  const tries = count === 2 ? 2 : 4 + count
  for (let i = 0; i < tries; i++) {
    expect(result().next).toEqual([control])
    add(control, i < count ? 'fail' : 'pass')
  }
  expect(result().next.some(n => 'purpose' in n)).toBe(false)
  expect(verdict().cases[0]!.answer).toBe(count === 2 ? 'works' : 'could not check')
})

test('a different crash, missed timing and a different release cannot prove the saved crash', () => {
  const earlier = failure('crash')
  const { add, both, result, verdict } = example(coupon, earlier)
  both(passes, ['pass'])
  const control = onSaved(earlier)
  add(onSaved(earlier, 'forward'), 'crash')
  Object.assign(add(control, 'crash').steps[1]!, { timing: undefined, missed })
  for (const out of ['miss', 'other crash', 'crash'] as const) add(control, out)
  expect(result().next).toEqual([control])
  add(control, 'miss')
  expect(verdict().cases[0]).toMatchObject({ answer: 'could not check', reason: 'no way to try it', ...missed })
})

test('an app that stops before vostride sees the release has to stop twice more, whoever is first', () => {
  const earlier = failure('exit')
  const { result, add, both, verdict } = example(coupon, earlier)
  both(passes, ['pass'])
  for (const order of orders.slice(0, 4)) {
    const control = onSaved(earlier, order)
    expect(result().next).toEqual([control])
    add(control, order === 'reverse' ? 'exit' : 'pass')
  }
  const item = verdict().cases[0]!
  expect(item).toMatchObject({ answer: 'works', tried: 5, control: saved, previous: { failed: 2, crashTitle: 'The app stopped with exit code 1' } })
  expect(item.previous).not.toHaveProperty('order')
  expect(item.restsOn).toHaveLength(7)
})

test('the errors that two people get at different addresses are each repeated in the order that showed them', () => {
  const script = { ...coupon, steps: coupon.steps.map((step, i) => ({ ...step, path: '/coupons/' + (i + 1) })) } as Recording
  const start = example(script)
  start.both(['crash', 'crash', 'pass', 'crash', 'pass'])
  const earlier = start.verdict()
  const { result, add, both, verdict } = example(script, earlier)
  both(passes, ['pass'])
  for (const order of ['forward', 'reverse'] as const) {
    const control = onSaved(earlier, order)
    for (let i = 0; i < 2; i++) {
      expect(result().next).toEqual([control])
      add(control, 'crash')
    }
  }
  const works = { answer: 'works', tried: 5, control: saved }
  expect(verdict()).toMatchObject({ answer: 'works', cases: [
    { ...works, previous: { failed: 3, seen: 2, order: 'reverse', crashTitle: '/coupons/1 answered with status 500' } },
    { ...works, previous: { failed: 3, seen: 1, order: 'forward', crashTitle: '/coupons/2 answered with status 500' } },
  ] })
})

test('accepting a crash preserves the order and saved build of the wrong value beside it', () => {
  const start = example()
  start.both(['fail', 'crash', 'fail', 'crash', 'pass'])
  const earlier = start.verdict()
  const title = '/redeem answered with status 500'
  const fix = example(coupon, earlier, [{ expectation: 'coupon', check: 'refused', title, crash: 'sometimes' }])
  fix.run.decisions = [{ title, words: 'Maintenance can interrupt a purchase.' }]
  fix.both(passes, ['pass'])
  const control = onSaved(earlier, 'forward')
  expect(fix.result().next).toEqual([control])
  fix.add(control, 'fail')
  fix.add(control, 'fail')
  expect(fix.verdict()).toMatchObject({ answer: 'works', cases: [{
    answer: 'works', tried: 5, previous: { order: 'forward', failing: earlier.builds.after.hash, failed: 2, tried: 3 },
  }] })
})

test.each(['fail', 'crash'] as const)('a replacement of one earlier %s must reproduce it on all five controls in that order', out => {
  const start = example()
  start.both(['pass', out, 'pass', 'pass', 'pass'])
  const broken = start.verdict()
  const replacement = { ...coupon, checks: [{ ...coupon.checks[0]!, id: 'receipt', replaces: 'refused' }] }
  const fix = example(replacement, broken)
  fix.run.replacements = [{ expectation: 'coupon', check: 'receipt', answer: 'whole', why: 'The same two people use the coupon.' }]
  fix.both(passes, ['pass'])
  const control = onSaved(broken)
  for (let i = 0; i < 5; i++) {
    expect(fix.result().next).toEqual([control])
    fix.add(control, out)
  }
  const reopened = fix.verdict()
  const item = reopened.cases.find(c => c.check === 'receipt')!
  expect(item).toMatchObject({ answer: 'works', previous: { order: 'reverse', inherited: true, failed: 1 }, control: saved })
  expect(item.restsOn).toHaveLength(10)
  item.restsOn.pop()
  expect(() => parseRun(JSON.stringify(reopened), broken)).toThrow('control')
})

test('the old build needs timing only when a later candidate fails', () => {
  const { add, result } = example()
  add({ ...first, order: 'forward' })
  add({ ...old, order: 'forward' }, 'miss')
  expect(result().next).toEqual([{ ...after, order: 'reverse' }])
  add({ ...after, order: 'reverse' }, 'fail')
  for (const order of orders.slice(0, 2)) {
    expect(result().next).toEqual([{ ...old, order }])
    add({ ...old, order })
  }
  expect(result().next).toEqual([{ ...after, order: 'forward' }])
})

test('after five passes an error in the control is compared with the old build, one trial at a time', () => {
  const { add, both, result, verdict } = example()
  both(passes, ['pass'])
  const control = { purpose: 'control', build: 'after', control: omit } as const
  const original = { ...control, build: 'before' } as const
  add(control, 'crash')
  expect(verdict().cases).toMatchObject([{ answer: 'could not check', failed: 1, tried: 1 }])
  for (const [next, out] of [[original, 'pass'], [control, 'crash'], [original, 'pass']] satisfies [Play, Outcome][]) {
    expect(result().next).toEqual([next])
    add(next, out)
  }
  expect(verdict().cases).toMatchObject([{ answer: 'broken', title: '/redeem answered with status 500', failed: 2, tried: 2, old: false }])
})

test('a comparison alone brings two people together and keeps its release order on repair', () => {
  const recording = Recording.parse({
    ...coupon, steps: [coupon.steps[0], { ...request, as: 'Ray', result: 'two' }],
    control: { number: 2, step: { ...request, as: 'Ray', result: 'two', when: together } },
  })
  const start = example(recording)
  start.add(first)
  start.add(old)
  const control = { purpose: 'control', control: 'with another step', order: 'forward' } as const
  expect(start.result().next).toEqual([{ ...control, build: 'after' }])
  for (const build of ['after', 'before', 'after', 'before'] as const) {
    start.add({ ...control, build }, build === 'after' ? 'crash' : 'pass').steps[1]!.timing = 'forward'
  }
  const broken = start.verdict()
  expect(broken.answer).toBe('broken')
  const fix = example(recording, broken)
  fix.add(first)
  fix.add(old)
  expect(fix.result().next).toEqual([{ ...control, build: 'after' }])
  fix.add({ ...control, build: 'after' }, 'fail').steps[1]!.timing = 'forward'
  expect(fix.verdict().cases).toMatchObject([{ answer: 'works', previous: { crashedIn: control.control, order: 'forward' } }])
})

test('after an error in each control a repair needs its five passes and one control without it', () => {
  const start = example()
  start.both(passes, ['pass'])
  const control = { purpose: 'control', build: 'after', control: omit } as const
  for (const build of ['after', 'before', 'after', 'before'] as const) start.add({ ...control, build }, build === 'after' ? 'crash' : 'pass')
  const fix = example(coupon, start.verdict())
  fix.both(passes, ['pass'])
  expect(fix.result().next).toEqual([control])
  fix.add(control)
  expect(fix.verdict().cases).toMatchObject([{ answer: 'works', tried: 5, control: omit, previous: { crashedIn: omit } }])
})

test('five passes of a pair say nothing about an occasional error of its control', () => {
  const { subject, both, add, result } = example()
  const crashTitle = '/redeem answered with status 500'
  subject.previous = new Map<string, NonNullable<Case['previous']>>([
    ['refused', { run: '1', answer: 'works', control: omit }],
    [crashId('refused', crashTitle), {
      run: '1', check: 'refused', answer: 'could not check', failing: 'f'.repeat(64), crash: true, crashTitle, crashedIn: omit, failed: 1, tried: 5,
    }],
  ])
  both(passes, ['pass'])
  const control = { purpose: 'control', build: 'after', control: omit } as const
  expect(result().next).toEqual([control])
  add(control)
  expect(result()).toMatchObject({ next: [], cases: [{ check: 'refused', answer: 'works' }] })
})

const bothChecks = { ...coupon, checks: [
  { id: 'first', reading: 'one', equals: '200' }, { id: 'second', reading: 'two', equals: '200' },
] }

test('two checks share the controls in one order, and each cites just the two that it needs', () => {
  const good = orders.map((): Outcome => [200, 200])
  const start = example(bothChecks)
  start.both(orders.map(order => order === 'reverse' ? [409, 409] : [200, 200]), good)
  const broken = start.verdict()
  const { both, add, result, verdict } = example(bothChecks, broken)
  both(good, good.slice(0, 1))
  for (const shown of [[409, 200], [409, 409], [409, 409]] satisfies Outcome[]) {
    expect(result().next).toEqual([onSaved(broken)])
    add(onSaved(broken), shown)
  }
  const { cases } = verdict()
  expect(cases).toMatchObject([{ answer: 'works', check: 'first' }, { answer: 'works', check: 'second' }])
  for (const item of cases) expect(item.restsOn).toHaveLength(7)
})

test('the same failing build can need a separate control in each order', () => {
  const start = example(bothChecks)
  start.both(passes, failures)
  const broken = start.verdict()
  expect(broken.cases.map(c => citedFailure(broken, c)?.order)).toEqual(['reverse', 'forward'])
  const fix = example(bothChecks, broken)
  fix.both(failures, ['fail'])
  for (const order of ['reverse', 'forward'] as const) {
    const control = onSaved(broken, order)
    for (let i = 0; i < 2; i++) {
      expect(fix.result().next).toEqual([control])
      fix.add(control, [409, 409])
    }
  }
  const fixed = fix.verdict()
  for (const item of fixed.cases) {
    expect(item).toMatchObject({ answer: 'works', tried: 5, control: saved })
    const kept = fixed.attempts.filter(t => t.failing && t.readings.some(id => item.restsOn.includes(id)))
    expect(kept.map(releaseOrder)).toEqual([item.previous!.order, item.previous!.order])
  }
})

test.each([failures, reverse].map(change => ({ change })))('five passes on the build that failed before are no fix: $change', async ({ change }) => {
  const start = example()
  start.both(change)
  const { run, subject } = example(coupon, start.verdict())
  run.builds = start.run.builds
  const { signal } = new AbortController()
  const cases = await replay(setup(run), run, { ...subject, signal }, async options => sample(coupon, options, 'pass', 'p' + run.attempts.length))
  expect(cases).toMatchObject([{ answer: 'could not check', reason: 'not settled', tried: 5, failed: 0 }])
  expect(run.attempts.some(t => t.control)).toBe(false)
})

test('a failure on every try still takes the ordinary control', () => {
  const start = example()
  start.both(failures)
  const fix = example(coupon, start.verdict())
  fix.both(passes, ['pass'])
  expect(fix.result().next).toEqual([{ purpose: 'control', build: 'after', control: omit }])
  fix.add({ purpose: 'control', build: 'after', control: omit })
  expect(fix.verdict().cases[0]).toMatchObject({ answer: 'works', control: omit, tried: 5 })
})

test('a sequential case at the same address cannot clear a timed ticket', () => {
  const broken = failure()
  const known = bugs(broken).found.map(({ identity }) => ({ id: 'coupon', identity, open: true }))
  const script = { ...coupon, steps: coupon.steps.map(untimed) }
  const { add, verdict } = example(script)
  add(first)
  add(old, 'fail')
  add({ purpose: 'control', build: 'after', control: omit })
  const ordinary = verdict()
  ordinary.builds.before.hash = broken.builds.after.hash
  ordinary.builds.after.hash = 'd'.repeat(64)
  expect(ordinary.cases[0]!.answer).toBe('works')
  expect(bugs(ordinary, known)).toMatchObject({ fixed: [], untried: ['coupon'] })
  const fix = example(coupon, broken)
  fix.both(passes, ['pass'])
  fix.add(onSaved(broken), 'fail')
  fix.add(onSaved(broken), 'fail')
  expect(bugs(fix.verdict(), known)).toMatchObject({ fixed: ['coupon'], untried: [] })
})

test('the same title keeps two tickets when only one recording is timed, even for a replacement', () => {
  const broken = failure()
  const sequential = { ...coupon, steps: coupon.steps.map(untimed), checks: [{ ...coupon.checks[0]!, id: 'serial' }] }
  const both = structuredClone(broken)
  both.recordings.push(sequential)
  const replayed = example(sequential)
  for (const [i, request] of [first, old, after, old].entries()) {
    const { trace, readings } = sample(sequential, request, request.build === 'after' ? 'fail' : 'pass', 's' + i)
    both.attempts.push(trace)
    both.readings.push(...readings)
  }
  both.cases.push(...assess(replayed.subject, both).cases)
  expect(bugs(parseRun(JSON.stringify(both))).found).toHaveLength(2)

  const saved = bugs(broken).found.map(({ identity }) => ({ identity, id: 'race', open: true }))
  const check = { ...sequential.checks[0]!, replaces: 'refused' }
  const fix = example({ ...sequential, checks: [check] })
  fix.run.recordings.unshift(coupon)
  fix.run.builds.before.hash = broken.builds.after.hash
  fix.run.builds.after.hash = 'f'.repeat(64)
  fix.add(first)
  fix.add(old, 'fail')
  fix.add({ purpose: 'control', build: 'after', control: omit })
  const verdict = fix.verdict()
  expect(verdict.cases).toMatchObject([{ answer: 'works', check: 'serial' }])
  expect(bugs(verdict, saved)).toMatchObject({ fixed: [], untried: ['race'] })
})

test('a late answer keeps its ticket when the next search takes more steps before it', () => {
  const click = { as: 'Kim', do: 'click', role: 'button', name: 'Show' } as const
  const late = { ...click, name: 'Hide', when: 'before the answer' } as const
  const broken = failure()
  const [one, two] = [[click, late], [click, late, late]].map(steps => ({ ...broken, recordings: [{ ...coupon, steps }] }))
  const known = bugs(one!).found.map(({ identity }) => ({ identity, id: 'late', open: true }))
  expect(bugs(two!, known).found.map(b => b.id)).toEqual(['late'])
  expect(bugs(broken, known).found.map(b => b.id)).toEqual([undefined])
})

const setup = (run: Pick<Run, 'builds'>) => ({ run }) as Parameters<typeof replay>[0]

test('the wrong value and a crash on the other release keep separate tickets and proofs across repairs', async () => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'coupons-'))
  const before = join(folder.path, 'before')
  const after = join(folder.path, 'after')
  for (const build of [before, after]) await mkdir(build)
  await writeFile(join(before, 'app.js'), 'original')
  const signal = new AbortController().signal
  async function verify(changes: Outcome[], controls: Outcome[], earlier?: Run) {
    await writeFile(join(after, 'app.js'), 'update ' + (earlier?.id ?? 'initial'))
    const expectation = { version: 1, id: 'coupon', says: claim, sources: [{ from: 'message', words: claim }] }
    const input = {
      version: 1, before: 'before', after: 'after', message: earlier ? 'Repair the coupon check' : claim,
      recipe: { image: 'node:24', start: ['node', 'app.js'], ready: 'Ready', people: { Kim: '/kim', Ray: '/ray' } },
      ...earlier ? { earlier: 'runs/' + earlier.id } : { cases: [{ expectation, recording: coupon }] },
    }
    const paths = { before, after, earlier: earlier && join(folder.path, 'runs', earlier.id) }
    const store = await startRun(folder.path, JSON.stringify(input), paths, signal)
    const restored = await restore(store, signal)
    const { saved } = restored
    for (const expectation of saved.expectations) await store.add({ kind: 'expectation', expectation })
    for (const recording of saved.recordings) await store.add({ kind: 'recording', recording })
    let fresh = 0
    let tried = 0
    await replaySaved(restored, subject => replay(setup(store), saved, subject, async options => {
      const { purpose, control, build, recording } = options
      const out = build === 'failing' ? controls[tried++] : build === 'before' || control ? 'pass' : changes[fresh++]
      if (!out) throw new Error('Unexpected replay')
      const id = 'p' + saved.attempts.length
      const { trace, readings } = sample(recording, options, out, id)
      await store.add({ kind: 'attempt', attempt: { id, purpose, control }, build })
      for (const step of trace.steps) await store.add({ kind: 'step', attempt: id, step })
      for (const failure of trace.failures ?? []) await store.add({ kind: 'failure', attempt: id, failure })
      for (const reading of readings) await store.add({ kind: 'reading', reading })
      return { trace, readings }
    }))
    expect(fresh).toBe(5)
    expect(tried).toBe(controls.length)
    saved.listFinished = saved.lastLook = true
    const restsOn = saved.attempts.filter(t => t.build === 'after' && !t.control).flatMap(t => t.readings)
    saved.coverage = { gaps: [], diffRead: true, irrelevant: false, covered: [{ expectation: saved.expectations[0]!.id, restsOn }] }
    const { progress, ...verdict } = decide({ ...saved, builds: store.builds, omissions: [], introduced: [], accessibility: 'warning' })
    keepHistory(restored, verdict.cases)
    for (const item of verdict.cases) await store.add({ kind: 'case', case: item })
    for (const gap of verdict.gaps) await store.add({ kind: 'gap', gap })
    const finished = await store.finish({
      version: 1, id: store.id, builds: store.builds, input: 'asked.json', rules: 1,
      image: 'sha256:' + 'e'.repeat(64), elapsedMs: 10, files: [], ...saved, ...verdict,
    })
    const opened = await loadRun(store.folder)
    expect(render(opened)).toEqual(render(finished))
    return opened
  }
  const broken = await verify(['fail', 'crash', 'fail', 'crash', 'pass'], [])
  const tickets = bugs(broken).found.map(({ bug, identity }) => ({ id: bug.title, identity, open: true }))
  expect(tickets).toHaveLength(2)
  const title = '/redeem answered with status 500'
  const partial = await verify(passes, ['fail', 'fail', 'pass', 'crash', 'pass', 'pass', 'pass'], broken)
  expect(partial.answer).toBe('could not check')
  expect(bugs(partial, tickets)).toMatchObject({ fixed: [coupon.ifBroken], untried: [title] })
  const fixed = await verify(passes, ['crash', 'crash'], partial)
  expect(fixed.gaps).toEqual([])
  expect(fixed.answer).toBe('works')
  expect(fixed.attempts.filter(t => t.failing).map(t => [t.failing, releaseOrder(t)]))
    .toEqual(Array(2).fill([broken.builds.after.hash, 'reverse']))
  expect(bugs(fixed, tickets.filter(t => t.id === title)).fixed).toEqual([title])
  expect((await verify(passes, [], fixed)).answer).toBe('works')
})

test('a control released in the wrong order cannot prove a fix or retry forever', async () => {
  const { run, subject } = example(coupon, failure())
  const signal = new AbortController().signal
  let controls = 0
  const cases = await replay(setup(run), run, { ...subject, signal }, async options => {
    const id = 'play' + run.attempts.length
    if (options.build !== 'failing') return sample(coupon, options, 'pass', id)
    expect(options.order).toBe('reverse')
    expect(++controls).toBeLessThanOrEqual(3)
    return sample(coupon, { ...options, order: 'forward' }, 'fail', id)
  })
  expect(controls).toBe(3)
  expect(cases).toMatchObject([{ answer: 'could not check', reason: 'no way to try it', tried: 5 }])
  expect(run.attempts.filter(t => t.build === 'failing').map(releaseOrder)).toEqual(['forward', 'forward', 'forward'])
})

test('changing the person only has to make the check fail, even if the control used the other order', async () => {
  const recording = Recording.parse({
    ...coupon, control: { as: { Ray: 'Dee' } },
    steps: [coupon.steps[0], { ...request, as: 'Ray', result: 'two', when: together }],
  })
  const { run, subject } = example(recording)
  const signal = new AbortController().signal
  run.cases = await replay(setup(run), run, { ...subject, signal }, async options => {
    const id = 'p' + run.attempts.length
    if (!options.control) return sample(recording, options, 'pass', id)
    expect(options.order).toBe('forward')
    return sample(recording, { ...options, order: 'reverse' }, 'fail', id)
  })
  expect(parseRun(JSON.stringify(run)).cases).toMatchObject([{ answer: 'works', tried: 5, control: 'as another person' }])
})

test('a try that misses tells the next one on the same build which writes belong together', async () => {
  const { run, subject } = example()
  const signal = new AbortController().signal
  const cases = await replay(setup(run), run, { ...subject, signal }, async options => {
    const hints = options.competing!.getOrInsertComputed(options.build, () => new Set())
    const out = hints.has('PUT /sealed') ? 'pass' : 'miss'
    hints.add('PUT /sealed')
    return sample(coupon, options, out, 'p' + run.attempts.length)
  })
  expect(cases).toMatchObject([{ answer: 'works', tried: 5 }])
  expect(run.attempts.filter(t => t.steps.some(s => s.missed)).map(t => t.build)).toEqual(['after', 'before'])
  expect(JSON.stringify(run)).not.toContain('sealed')
})

test.each([1, 2])('a missing control at position %i on the original build needs no release', async position => {
  const { run, subject } = example()
  const played: string[] = []
  let active = 0
  const signal = new AbortController().signal
  const cases = await replay(setup(run), run, { ...subject, signal }, async options => {
    const { build, order } = options
    expect(++active).toBe(1)
    played.push(build + ' ' + order)
    const out = build === 'before' ? 'missing' : order === 'reverse' ? 'fail' : 'pass'
    const result = sample(coupon, options, out, 'p' + played.length)
    if (out === 'missing' && position === 2) {
      const [a, b] = result.trace.steps
      b!.result = a!.result
      a!.result = { outcome: 'done' }
    }
    await Promise.resolve()
    active--
    return result
  })
  expect(played).toEqual(orders.flatMap(order => ['after ' + order, 'before ' + order]))
  expect(cases).toMatchObject([{ answer: 'broken', failed: 2, tried: 5, before: [] }])
  expect(parseRun(JSON.stringify({ ...run, cases })).cases[0]!.old).toBe(false)
})

test('a replay owns its turn through the last control and an independent run has its own queue', async () => {
  const { run, subject } = example()
  const signal = new AbortController().signal
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const turns: string[] = []
  const race = replay(setup(run), run, { ...subject, signal }, async options => {
    turns.push(options.purpose)
    started.resolve()
    await release.promise
    return sample(coupon, options, 'pass', 'p' + turns.length)
  })
  await started.promise
  const variant = playing(run)(async () => { turns.push('variant') })
  await playing(example().run)(async () => { turns.push('independent') })
  release.resolve()
  const [cases] = await Promise.all([race, variant])
  expect(cases[0]!.answer).toBe('works')
  expect(turns).toEqual(['first', 'independent', 'before', 'again', 'again', 'again', 'again', 'control', 'variant'])
})

test('a cancelled race leaves the queue before the current work has finished', async () => {
  const { run, subject } = example()
  const stop = new AbortController()
  const release = Promise.withResolvers<void>()
  const busy = playing(run)(() => release.promise)
  const cancelled = replay(setup(run), run, { ...subject, signal: stop.signal }, async () => {
    throw new Error('A cancelled recording was played.')
  })
  stop.abort()
  expect(await cancelled).toMatchObject([{
    answer: 'could not check', reason: 'stopped', details: 'Verification was stopped before this case started.',
  }])
  release.resolve()
  await busy
  expect(run.attempts).toEqual([])
})

test('two ordinary cases can run in parallel and an exclusive turn waits for both before going first', async () => {
  const play = limit(2)
  const release = Promise.withResolvers<void>()
  const turns: number[] = []
  const first = play(async () => { turns.push(1) })
  const second = play(async () => { turns.push(2); await release.promise })
  const exclusive = play(async () => { turns.push(3) }, { exclusive: true })
  const last = play(async () => { turns.push(4) })
  await first
  expect(turns).toEqual([1, 2])
  release.resolve()
  await Promise.all([second, exclusive, last])
  expect(turns).toEqual([1, 2, 3, 4])
})

test('cancelling the next exclusive turn makes spare capacity available immediately', async () => {
  const play = limit(2)
  const release = Promise.withResolvers<void>()
  const stop = new AbortController()
  const busy = play(() => release.promise)
  const race = play(async () => 'unexpected', { exclusive: true, signal: stop.signal })
  const ready = vi.fn(async () => 'ready')
  const ordinary = play(ready)
  expect(ready).not.toHaveBeenCalled()
  stop.abort()
  await expect(race).rejects.toBe(stop.signal.reason)
  expect(await ordinary).toBe('ready')
  release.resolve()
  await busy
})

test('a control that fails to save its evidence frees every slot', async () => {
  const { run, subject } = example()
  const signal = new AbortController().signal
  const race = replay(setup(run), run, { ...subject, signal }, async options => {
    if (options.purpose === 'control') throw new Error('Disk full.')
    return sample(coupon, options, 'pass', 'p' + run.attempts.length)
  })
  const next = playing(run)(async () => 'ready', { exclusive: true })
  await expect(race).rejects.toThrow('saving its evidence')
  expect(await next).toBe('ready')
  expect(run.attempts).toHaveLength(6)
})
