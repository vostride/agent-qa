import { mkdir, mkdtempDisposable, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { readingKeys, Recording } from '@vostride/protocol/cases'
import { parseRun, type Order, type PlayedStep, type Run, type Trace } from '@vostride/protocol/facts'
import { bugs } from '../extensions/bugs.ts'
import { previousChecks } from '../repairs/history.ts'
import { render } from '../report.ts'
import { loadRun, startRun } from '../store.ts'

const together = 'at the same moment'
const early = 'before the answer'
const hash = 'a'.repeat(64)
const expectation = 'booking'
const title = 'The booking is wrong'
const open = { as: 'Rae', do: 'open', path: '/book' } as const
const button = { as: 'Rae', do: 'click', role: 'button', name: 'Book' } as const
const notice = { id: 'notice', reading: 'left', or: 'right', says: 'Sold out' }
const orders: Order[] = ['forward', 'reverse', 'forward', 'reverse', 'forward']
const missed = { details: 'No request left the page.', remedy: 'Try a button that sends a request.' }

function sample(says: string, script: Pick<Recording, 'steps' | 'readings' | 'checks' | 'readAfter'>): Run {
  return {
    version: 1, id: '1', title: 'Reserve a seat', message: says, input: 'asked.json', rules: 1, elapsedMs: 5000,
    builds: { before: { folder: 'builds/before', hash }, after: { folder: 'builds/after', hash: 'b'.repeat(64) } },
    image: 'sha256:' + hash, answer: 'broken', listFinished: true, lastLook: true,
    expectations: [{ version: 1, id: expectation, says, writtenBy: 'hand', basis: 'existing',
      sources: [{ from: 'message', words: says }] }],
    recordings: [Recording.parse({ version: 1, expectation, ifBroken: title, ...script })],
    attempts: [], readings: [], files: [], cases: [], warnings: [], questions: [], oldBugs: [], decisions: [], gaps: [], omissions: [],
  }
}

function play(run: Run, id: string, build: Trace['build'], timing: PlayedStep['timing'] | typeof missed, values: Record<string, unknown>) {
  const script = run.recordings[0]!
  const purpose = build === 'before' ? 'before' : build === 'failing' ? 'control' : run.attempts.some(t => t.build === 'after') ? 'again' : 'first'
  const control = build === 'failing' ? 'on the failing build' : undefined
  const trace: Trace = {
    id, build, purpose, control, failing: control ? 'b'.repeat(64) : undefined, expectation, check: script.checks[0]!.id,
    readings: [], steps: script.steps.map((_, i) => ({ number: i + 1, result: { outcome: 'done' } })),
  }
  Object.assign(trace.steps.at(-1)!, typeof timing === 'object' ? { missed: timing } : { timing })
  run.attempts.push(trace)
  for (const check of script.checks) for (const key of readingKeys(check)) {
    const read = script.readings[key]!
    const result = 'result' in read ? read.result : undefined
    const step = result ? script.steps.findIndex(s => 'result' in s && s.result === result) + 1 : script.readAfter?.[key]
    const reading = id + '-' + key
    const kept = key === 'left' || result ? [] : [key + '.png']
    for (const file of kept) run.files.push({ path: 'files/' + id + '/' + file, hash })
    trace.readings.push(reading)
    run.readings.push({
      id: reading, attempt: { id, purpose, control }, build, expectation, check: check.id, person: read.as,
      step, place: '/book', field: [key], record: '', state: 'read', value: JSON.stringify(values[key]), kept,
    })
  }
  return trace
}

function reopened(run: Run, previous?: Run) {
  const saved = parseRun(JSON.stringify(run), previous)
  const terminal = render(saved)
  const markdown = bugs(saved).found.map(f => f.bug.text).join('\n')
  expect(terminal).toBe(render(run))
  expect(markdown).toBe(bugs(run).found.map(f => f.bug.text).join('\n'))
  return { terminal, markdown }
}

function seats() {
  return sample('Only one person can reserve the seat.', {
    steps: [open, { ...open, as: 'Kit' },
      { ...button, name: 'Book morning' }, { ...button, as: 'Kit', name: 'Book evening', when: together, deciding: true }],
    readings: { left: { as: 'Rae', role: 'alert', all: true }, right: { as: 'Kit', role: 'alert', all: true } },
    checks: [notice],
  })
}

const full = ['Sold out']
const refused = (order: Order) => order === 'forward' ? { left: [], right: full } : { left: full, right: [] }

function twice() {
  const run = seats()
  for (const [i, order] of orders.entries()) {
    play(run, 'old' + i, 'before', order, refused(order))
    play(run, 'new' + i, 'after', order, order === 'forward' ? refused(order) : { left: [], right: [] })
  }
  run.cases.push({
    expectation, check: 'notice', answer: 'broken', title, failed: 2, tried: 5, old: false, failing: run.builds.after,
    restsOn: ['new3-left', 'new1-left'], before: orders.map((_, i) => 'old' + i + '-left'), picture: 'files/new3/right.png',
  })
  return run
}

test('the first cited failure keeps the companion picture and the release order beside the right names', () => {
  const run = twice()
  run.recordings[0]!.steps[1] = { ...open, as: 'Kit', when: together }
  for (const trace of run.attempts) trace.steps[1]!.missed = missed
  run.readings = run.readings.toReversed()
  run.attempts = run.attempts.toReversed()
  const { terminal, markdown } = reopened(run)
  for (const text of [terminal, markdown]) {
    expect(text).toMatch(/Found +Rae: \[\]\s+Kit: \[\]/)
    expect(text).toContain(run.expectations[0]!.says)
    expect(text).toMatch(/2\. At the same moment Kit opens \/book\n/)
    expect(text).toContain('3. Rae clicks button “Book morning”')
    expect(text).toContain('4. At the same moment Kit clicks button “Book evening”. Kit’s request went first.')
    expect(text).not.toContain(missed.details)
    expect(text).toMatch(/Seen +2 of 5 times/)
    expect(text).toContain('Rae’s request went first. Rae: [] Kit: ["Sold out"]')
    expect(text).toContain('Kit’s request went first. Rae: ["Sold out"] Kit: []')
  }
  expect(terminal).toContain('Picture    runs/1/files/new3/right.png')
  expect(markdown).not.toContain('files/')
  run.cases[0]!.picture = 'files/new1/right.png'
  expect(() => parseRun(JSON.stringify(run))).toThrow('picture')
})

test('a crash on the first step of a pair still shows the second action and its actual timing', () => {
  const run = twice()
  for (const trace of run.attempts) {
    if (trace.steps.at(-1)!.timing !== 'reverse' || trace.build !== 'after') continue
    trace.readings = []
    trace.failures = [{ kind: 'response', step: 3, id: trace.id + '-down', status: 503, place: '/book', details: 'Busy' }]
    run.readings = run.readings.filter(r => r.attempt.id !== trace.id)
    run.files = run.files.filter(f => !f.path.startsWith('files/' + trace.id + '/'))
  }
  const item = run.cases[0]!
  item.restsOn = ['new3-down', 'new1-down']
  delete item.picture
  for (const text of Object.values(reopened(run))) {
    expect(text).toContain('HTTP 503 at /book')
    expect(text).toContain('Kit clicks button “Book evening”. Kit’s request went first.')
    expect(text).not.toContain('reads alert')
  }
})

test('the terminal and Markdown reopen with both API replies and requests that can be sent again without their secrets', async () => {
  const send = { do: 'request', method: 'POST', path: '/tickets' } as const
  const headers = { Cookie: 'session=dummy-session', 'set-cookie': ['id=dummy-id; HttpOnly'] }
  const run = sample('One reservation gets a conflict.', {
    steps: [
      { ...send, as: 'Rae', result: 'a', body: { token: 'dummy-token', size: 'sample-size', headers } },
      { ...send, as: 'Kit', result: 'b', body: 'Cookie: dummy-cookie', when: together, deciding: true },
    ],
    readings: { left: { as: 'Rae', result: 'a', field: 'status' }, right: { as: 'Kit', result: 'b', field: 'status' } },
    checks: [{ id: 'notice', reading: 'left', or: 'right', equals: '409', kind: 'number' }],
  })
  await using root = await mkdtempDisposable(join(tmpdir(), 'tickets-'))
  const before = join(root.path, 'old')
  const after = join(root.path, 'new')
  await Promise.all([mkdir(before), mkdir(after)])
  const recording = run.recordings[0]!
  const input = {
    version: 1, before: 'old', after: 'new', message: run.message,
    recipe: { image: 'node:24', start: ['node', 'tickets.mjs'], ready: 'Ready', people: { Rae: '/rae', Kit: '/kit' } },
    cases: [{ expectation: { version: 1, id: expectation, says: run.message, sources: run.expectations[0]!.sources }, recording }],
  }
  const store = await startRun(root.path, JSON.stringify(input), { before, after }, new AbortController().signal)
  run.builds = store.builds
  await store.add({ kind: 'recording', recording })
  for (const [i, order] of orders.entries()) {
    const refused = order === 'forward' ? { left: 200, right: 409 } : { left: 409, right: 200 }
    play(run, 'new' + i, 'after', order, { left: 409, right: 409 })
    play(run, 'old' + i, 'before', order, refused)
  }
  for (const { id, purpose, steps, build } of run.attempts) {
    await store.add({ kind: 'attempt', attempt: { id, purpose }, build })
    for (const step of steps) await store.add({ kind: 'step', attempt: id, step })
  }
  for (const reading of run.readings) await store.add({ kind: 'reading', reading })
  run.cases.push({ expectation, check: 'notice', answer: 'broken', title, failed: 5, tried: 5, old: false, failing: run.builds.after,
    restsOn: orders.map((_, i) => 'new' + i + '-left'), before: orders.map((_, i) => 'old' + i + '-left') })
  await store.add({ kind: 'case', case: run.cases[0]! })
  const printed = await store.finish(run)
  const saved = await loadRun(store.folder)
  expect(render(saved)).toBe(render(printed))
  expect(bugs(saved)).toEqual(bugs(printed))
  const journal = await readFile(join(store.folder, 'events.jsonl'), 'utf8')
  expect(JSON.stringify(saved) + journal).not.toContain('dummy-')
  const body = { token: '[private]', size: 'sample-size', headers: { Cookie: '[private]', 'set-cookie': '[private]' } }
  for (const text of [render(saved), bugs(saved).found[0]!.bug.text]) {
    expect(text).toMatch(/Found +Rae: 409\s+Kit: 409/)
    expect(text).toContain('Rae’s request went first. Rae: 200 Kit: 409')
    expect(text).toContain('Kit’s request went first. Rae: 409 Kit: 200')
    expect(text).toContain('Rae sends POST /tickets ' + JSON.stringify(body))
    expect(text).toContain('At the same moment Kit sends POST /tickets "[private]"')
    expect(text).not.toContain('dummy-')
  }
  const repair = await startRun(root.path, JSON.stringify({ ...input, cases: [], earlier: 'runs/1' }),
    { before, after, earlier: store.folder }, new AbortController().signal)
  expect(repair.earlier?.recordings).toEqual([recording])
})

test('the repair compares the same release order and counts five passes once across checks', () => {
  const previous = twice()
  const run = seats()
  run.id = '2'
  run.earlier = 'runs/1'
  run.answer = 'works'
  run.builds.after.hash = 'c'.repeat(64)
  const script = run.recordings[0]!
  script.readings.total = { as: 'Kit', role: 'status' }
  script.checks.push({ id: 'count', reading: 'total', equals: '1' })
  const prior = previousChecks(previous).checks.get(expectation)!.get('notice')!
  play(run, 'old', 'before', 'forward', { ...refused('forward'), total: '1' })
  for (const [i, order] of orders.entries()) play(run, 'fix' + i, 'after', order, { ...refused(order), total: '1' })
  for (const id of ['control', 'repeat']) play(run, id, 'failing', 'reverse', { left: [], right: [], total: '2' })
  const pass = { expectation, answer: 'works', tried: 5, failed: 0 } as const
  run.cases.push({
    ...pass, check: 'notice', before: ['old-left'], previous: prior, failing: { folder: 'builds/failing/' + prior.failing, hash: prior.failing! },
    control: 'on the failing build', restsOn: ['control-left', 'repeat-left', ...orders.map((_, i) => 'fix' + i + '-left')],
  }, { ...pass, check: 'count', before: ['old-total'], restsOn: orders.map((_, i) => 'fix' + i + '-total') })
  const { terminal } = reopened(run, previous)
  expect(terminal).toContain('With the bug Rae: [] Kit: [], now Rae: ["Sold out"] Kit: []. Tried five times.')
  expect(terminal.match(/Tried five times\./g)).toHaveLength(1)
  expect(terminal).not.toMatch(/never|impossible|Seen /i)
})

test('a separate crash repair still reports five trials when its check is in the history', () => {
  const run = seats()
  run.id = '2'
  run.earlier = 'runs/1'
  run.answer = 'works'
  run.builds.after.hash = 'c'.repeat(64)
  run.expectations[0]!.basis = 'crash'
  const failing = 'b'.repeat(64)
  for (const [i, order] of orders.entries()) play(run, 'fix' + i, 'after', order, refused(order))
  run.cases.push({
    expectation, answer: 'works', tried: 5, failed: 0, restsOn: orders.map((_, i) => 'fix' + i + '-left'),
    previous: { run: '1', answer: 'broken', check: 'notice', crash: true, order: 'reverse', failed: 5, tried: 5, failing },
    failing: { folder: 'builds/failing/' + failing, hash: failing },
  })
  expect(reopened(run).terminal).toContain('In run 1 it was broken, now it works. Tried five times.')
})

test('a fresh pass adds the count to the promise and keeps a later open check separate', () => {
  const run = seats()
  run.answer = 'works'
  for (const [i, order] of orders.entries()) play(run, 'pass' + i, 'after', order, refused(order))
  run.cases.push({ expectation, check: 'notice', answer: 'works', failed: 0, tried: 5, restsOn: orders.map((_, i) => 'pass' + i + '-left') })
  const promise = run.expectations[0]!.says
  expect(reopened(run).terminal).toContain('works   ' + promise + ' Tried five times.')
  run.answer = 'could not check'
  run.gaps.push({ expectation, reason: 'no way to try it', ...missed, untried: ['Another payment method'] })
  const { terminal } = reopened(run)
  expect(terminal).toContain('open    ' + promise)
  expect(terminal).toContain('Missing    ' + missed.details)
  expect(terminal).toContain('Passed     Tried five times.')
  expect(terminal).not.toContain('works   ' + promise)
})

function payment() {
  return sample('A double click adds one booking.', {
    steps: [open, button, { ...button, when: together }],
    readings: { number: { as: 'Rae', role: 'status' } }, checks: [{ id: 'count', reading: 'number', equals: '1' }],
  })
}

test('a double click can send one request, two or none', () => {
  const run = payment()
  const receipts = orders.map((_, i) => 'pay' + i + '-number')
  for (const i of orders.keys()) {
    play(run, 'pay' + i, 'after', 'two requests', { number: '2' })
    play(run, 'old' + i, 'before', 'one request', { number: '1' })
  }
  run.cases.push({ expectation, check: 'count', title, answer: 'broken', failed: 5, tried: 5, old: false,
    restsOn: receipts, before: orders.map((_, i) => 'old' + i + '-number'), picture: 'files/pay0/number.png', failing: run.builds.after })
  for (const text of Object.values(reopened(run))) {
    expect(text).toContain('At the same moment Rae clicks button “Book” again. Two requests went out together.')
    expect(text).toMatch(/Old build +Only one request went out before the first answer\. "1"/)
    expect(text).toMatch(/Seen +5 of 5 times/)
  }
  const right = payment()
  for (const i of orders.keys()) play(right, 'pay' + i, 'after', 'one request', { number: '1' })
  right.answer = 'works'
  right.cases.push({ expectation, check: 'count', answer: 'works', failed: 0, tried: 5, restsOn: receipts })
  const { terminal } = reopened(right)
  expect(terminal).toContain('Only one request went out before the first answer.')
  expect(terminal).toContain('Tried five times.')
  expect(terminal).not.toContain('Two requests')
  const none = payment()
  none.answer = 'could not check'
  play(none, 'no', 'after', missed, { number: '0' })
  none.cases.push({ expectation, check: 'count', answer: 'could not check', reason: 'no way to try it', ...missed,
    failed: 0, tried: 0, restsOn: ['no-number'] })
  const text = reopened(none).terminal
  expect(text).toContain('Missing    ' + missed.details + '\n        You can    ' + missed.remedy)
  expect(text).not.toMatch(/request went out|Seen |Steps |Found |five times|at the same moment/i)
})

test('four completed attempts stay open and never borrow a fifth from the old build', () => {
  const run = payment()
  run.answer = 'could not check'
  run.stop = 'stopped'
  for (let i = 0; i < 4; i++) play(run, 'pay' + i, 'after', 'one request', { number: '1' })
  play(run, 'old', 'before', 'two requests', { number: '1' })
  run.cases.push({ expectation, check: 'count', answer: 'could not check', reason: 'stopped', details: 'The case was stopped.',
    remedy: 'Repeat the verification.', failed: 0, tried: 4, restsOn: ['pay0-number', 'pay1-number', 'pay2-number', 'pay3-number'],
    before: ['old-number'] })
  const { terminal } = reopened(run)
  expect(terminal).toContain('Seen       0 of 4 times')
  expect(terminal).toContain('The case was stopped.')
  expect(terminal).not.toContain('Tried five times.')
})

test('a choice of winner is distinct from a missed release and shows only the saved explanation', () => {
  const run = seats()
  run.recordings[0]!.checks = [{ id: 'notice', reading: 'left', says: 'Sold out' }]
  const details = 'The old build accepts either person first.'
  const remedy = 'Check the total instead.'
  run.answer = 'could not check'
  play(run, 'race', 'after', 'forward', refused('forward'))
  play(run, 'a', 'before', 'forward', refused('forward'))
  play(run, 'b', 'before', 'reverse', refused('reverse'))
  run.cases.push({ expectation, check: 'notice', answer: 'could not check', reason: 'does not fit',
    details, remedy, restsOn: ['race-left'], before: ['a-left', 'b-left'] })
  const { terminal } = reopened(run)
  expect(terminal).toContain('Missing    ' + details + '\n        You can    ' + remedy)
  expect(terminal).not.toMatch(/Seen |Steps |Found |Tried |No request/)
})

test('the timing that counts is on the new build even if double clicks behave differently across tries', () => {
  const run = payment()
  run.answer = 'works'
  for (const i of orders.keys()) play(run, 'pay' + i, 'after', i ? 'one request' : 'two requests', { number: '1' })
  run.cases.push({ expectation, check: 'count', answer: 'works', failed: 0, tried: 5, restsOn: orders.map((_, i) => 'pay' + i + '-number') })
  const { terminal } = reopened(run)
  expect(terminal).toContain('In one try, two requests went out together.')
  expect(terminal).toContain('In another, only one request went out before the first answer.')
  expect(terminal.match(/Tried five times\./g)).toHaveLength(1)
})

function search() {
  return sample('The results follow the last search.', {
    steps: [
      open, { ...button, name: 'Find today' },
      { as: 'Rae', do: 'type', text: 'May', name: 'Month', role: 'textbox', when: early },
      { ...button, name: 'Find month', when: early, deciding: true },
    ],
    readings: { list: { as: 'Rae', role: 'list' } }, readAfter: { list: 4 },
    checks: [{ id: 'matches', reading: 'list', equals: 'May' }],
  })
}

test.each([
  ['two people', seats, 'forward', refused('forward'),
    '3. Rae clicks button “Book morning”\n4. At the same moment Kit clicks button “Book evening”\n'],
  ['a double click', payment, 'one request', { number: '1' },
    '2. Rae clicks button “Book”\n3. At the same moment Rae clicks button “Book” again\n'],
  ['a late answer', search, 'cancelled', { list: 'May' },
    '3. Before the answer arrives, Rae types “[private]” into textbox “Month”\n4. Then Rae clicks button “Find month”\n'],
] as const)('a crash during %s keeps the actions together and says nothing about the requests', (_, scene, timing, values, together) => {
  for (const ended of [true, false]) {
    const run = scene()
    const script = run.recordings[0]!
    const check = script.checks[0]!
    for (const purpose of ['first', 'again'] as const) {
      const steps: PlayedStep[] = script.steps.map((_, i) => ({ number: i + 1, result: { outcome: 'done' } }))
      Object.assign(steps.at(-1)!, ended ? { result: { outcome: 'unknown', because: 'The page could not be read.' } } : { missed })
      const failure = { id: purpose + '-down', step: steps.length, details: 'The app failed.' }
      run.attempts.push({ id: purpose, purpose, build: 'after', expectation, check: check.id, readings: [], steps,
        failures: [ended ? { ...failure, kind: 'exit', exitCode: 1, lastLines: [] } : { ...failure, kind: 'response', status: 500, place: '/book' }] })
    }
    for (const id of ['old', 'same']) play(run, id, 'before', timing, values)
    run.cases.push({ expectation, check: check.id, answer: 'broken', title, failed: 2, tried: 2, old: false, failing: run.builds.after,
      restsOn: ['first-down', 'again-down'], before: ['old-' + check.reading, 'same-' + check.reading] })
    for (const text of Object.values(reopened(run))) {
      expect(text.replaceAll(/\n +/g, '\n')).toContain(together)
      expect(text).not.toContain(missed.details)
    }
  }
})

test.each([
  ['as another person', seats(), { as: { Rae: 'Lou' } }, 'forward',
    '3. Lou clicks button “Book morning”\n4. At the same moment Kit clicks button “Book evening”. Lou’s request went first.\n', 'Lou’s request went first. '],
  ['with another step', sample('The list shows the month.', {
    steps: [open, { ...button, name: 'Find today' }, { ...button, name: 'Find month' }],
    readings: { list: { as: 'Rae', role: 'list' } }, checks: [{ id: 'matches', reading: 'list', equals: 'May' }],
  }), { number: 3, step: { ...button, name: 'Find week', when: early } }, 'late',
    '2. Rae clicks button “Find today”\n3. Before the answer arrives, Rae clicks button “Find week”\n4. Only now the answer arrives\n',
    'The answer arrived after the next action. '],
] as const)('an error that came only %s keeps the actions and the timing of those attempts', (control, run, changed, timing, actions, before) => {
  const script = run.recordings[0]!
  const check = script.checks[0]!
  script.control = structuredClone(changed) as Recording['control']
  for (const step of script.steps) if ('deciding' in step) delete step.deciding
  const values = { left: full, right: [], list: 'Week' }
  for (const id of ['old1', 'new1', 'old2', 'new2']) {
    const attempt = { id, purpose: 'control', control } as const
    const trace = Object.assign(play(run, id, id.startsWith('new') ? 'after' : 'before', timing, values), attempt)
    if (trace.build === 'after') {
      trace.readings = []
      trace.failures = [{ kind: 'response', step: script.steps.length, id: id + '-down', status: 503, place: '/book', details: 'Busy' }]
      run.readings = run.readings.filter(r => r.attempt.id !== id)
      run.files = run.files.filter(f => !f.path.startsWith('files/' + id + '/'))
    }
    for (const r of run.readings) if (r.attempt.id === id) Object.assign(r, { attempt, person: changed && 'as' in changed && r.person === 'Rae' ? 'Lou' : r.person })
  }
  run.cases.push({ expectation, check: check.id, answer: 'broken', title, failed: 2, tried: 2, old: false, failing: run.builds.after,
    restsOn: ['new1-down', 'new2-down'], before: ['old1-' + check.reading, 'old2-' + check.reading] })
  for (const text of Object.values(reopened(run))) {
    expect(text.replaceAll(/\n +/g, '\n')).toContain(actions)
    expect(text).toMatch(new RegExp('Old build +' + before))
    expect(text).toContain(`2 of 2 times ${control}`)
  }
})

test('the held reply arrives after the last input and before the reading', () => {
  const run = search()
  for (const i of [0, 1]) {
    const trace = play(run, 'search' + i, 'after', 'late', { list: 'Today' })
    trace.steps[2]!.result = { outcome: 'done', visibleInput: true }
    play(run, 'old' + i, 'before', 'cancelled', { list: 'May' })
  }
  run.cases.push({ expectation, check: 'matches', answer: 'broken', title, failed: 2, tried: 2, old: false,
    restsOn: ['search0-list', 'search1-list'], before: ['old0-list', 'old1-list'], picture: 'files/search0/list.png',
    failing: run.builds.after })
  for (const text of Object.values(reopened(run))) {
    expect(text).toContain('3. Before the answer arrives, Rae types “May” into textbox “Month”')
    expect(text).toMatch(/4\. .*Rae clicks button “Find month”\s+5\. Only now the answer arrives\s+6\. Rae reads list/)
    expect(text).toMatch(/Old build +The page cancelled the request\. "May"/)
    expect(text).toMatch(/Seen +2 of 2 times/)
  }
})

test.each([
  ['cancelled', 'The page cancelled the request.'],
  ['waited', 'No answer could come late.'],
  ['late', 'The answer arrived after the later actions.'],
] as const)('a passing search reports what happened to the answer (%s)', (timing, result) => {
  const run = search()
  play(run, 'search', 'after', timing, { list: 'May' })
  run.answer = 'works'
  run.cases.push({ expectation, check: 'matches', answer: 'works', failed: 0, tried: 1, restsOn: ['search-list'] })
  const { terminal } = reopened(run)
  expect(terminal).toContain(result)
  expect(terminal).not.toMatch(/Tried five times|Only now/)
  if (timing === 'waited') expect(terminal).toContain('wait')
})

test.each(['cancelled', 'waited'] as const)('a search can still be wrong when the reply is %s', timing => {
  const run = search()
  for (const i of [0, 1]) {
    play(run, 'fresh' + i, 'after', timing, { list: 'Today' })
    play(run, 'old' + i, 'before', 'late', { list: 'May' })
  }
  run.cases.push({ expectation, check: 'matches', answer: 'broken', title, failed: 2, tried: 2, old: false,
    restsOn: ['fresh0-list', 'fresh1-list'], before: ['old0-list', 'old1-list'], picture: 'files/fresh0/list.png',
    failing: run.builds.after })
  for (const text of Object.values(reopened(run))) {
    expect(text).not.toMatch(/Before the answer arrives|Only now/)
    expect(text).toContain('types “[private]”')
    expect(text).toContain(timing === 'waited' ? 'No answer could come late.' : 'The page cancelled the request.')
  }
})
