import { expect, test } from 'vitest'
import { explain } from './base.ts'
import { casesByCheck, Event, Failure, Next, parseRun, Progress, Run, type Reading, type Trace } from './facts.ts'

const hash = (letter: string) => letter.repeat(64)
const expectation = 'print'
const check = 'inks'
const promise = { expectation, check }
const title = 'A proof omits the second ink'

function empty(): Run {
  return {
    version: 1, id: '12', input: 'asked.json', title: 'Offer duotone prints', message: 'Offer duotone prints\n',
    request: '  Print both inks.\r\n', decisions: [], image: 'sha256:' + hash('0'), rules: 1,
    builds: { before: { folder: 'builds/before', hash: hash('a') }, after: { folder: 'builds/after', hash: hash('b') } },
    answer: 'could not check', elapsedMs: 1200, listFinished: false, lastLook: false,
    expectations: [], recordings: [], attempts: [], readings: [], cases: [], files: [],
    warnings: [], questions: [], oldBugs: [], gaps: [], omissions: ['how it looks'],
  }
}

function replay(): Run {
  const run = empty()
  run.seed = { path: 'seed.tar', hash: hash('a') }
  run.expectations.push({
    id: expectation, version: 1, says: 'The proof lists both inks.', writtenBy: 'hand', basis: 'current',
    sources: [{ from: 'request', words: 'Print both inks.', run: '12' }],
  })
  run.recordings.push({
    version: 1, expectation, ifBroken: title,
    steps: [
      { as: 'Rae', do: 'open', path: '/studio' },
      { as: 'Rae', do: 'click', role: 'button', name: 'Add violet', deciding: true },
      { as: 'Rae', do: 'click', role: 'button', name: 'Print', makes: { name: 'job', key: 'ID', where: {} } },
    ],
    readings: { sheet: { as: 'Rae', file: '{job}', link: 'Proof', column: 'Ink' } },
    checks: [{ id: check, reading: 'sheet', equals: ['Blue', 'Violet'] }],
  })
  for (const [i, purpose] of (['before', 'first', 'again', 'before'] as const).entries()) {
    const id = 'trial' + i
    const build = purpose === 'before' ? 'before' : 'after'
    const value = build === 'before' ? '["Blue","Violet"]' : '["Blue"]'
    const trace: Trace = {
      id, purpose, build, expectation,
      steps: [
        { number: 1, result: { outcome: 'done', after: { path: '/studio' } } },
        { number: 2, result: { outcome: 'done', kept: ['button.png'] } },
        { number: 3, result: { outcome: 'done', made: { job: '9' } } },
      ],
      readings: ['sheet' + i],
    }
    run.attempts.push(trace)
    run.readings.push({
      ...promise, id: 'sheet' + i, attempt: { id, purpose }, build, state: 'read', value, person: 'Rae',
      place: '/studio', record: 'Print 9', field: ['Ink'], kept: ['sheet.csv', 'proof.png'],
    })
    for (const name of ['sheet.csv', 'proof.png', 'button.png']) {
      run.files.push({ path: 'files/' + id + '/' + name, hash: hash(String(i)) })
    }
  }
  run.cases.push({
    ...promise, answer: 'broken', title, failed: 2, tried: 2, old: false, missing: ['Violet'], tooMuch: [],
    restsOn: ['sheet1', 'sheet2'], before: ['sheet0', 'sheet3'], picture: 'files/trial1/proof.png',
    failing: { ...run.builds.after },
  })
  run.answer = 'broken'
  return run
}

function roundTrip(run: Run, earlier?: Run) {
  const saved = JSON.stringify(run)
  expect(parseRun(saved, earlier)).toStrictEqual(run)
}

function rejects(run: Run, path: string) {
  const result = Run.safeParse(run)
  expect(result.success).toBe(false)
  expect(explain(result.error!)).toContain(path)
}

test('same names and values in concurrent attempts still point to distinct observations', () => {
  const run = replay()
  run.readings = run.readings.toReversed()
  run.attempts = run.attempts.toReversed()
  roundTrip(run)
  expect(() => parseRun(JSON.stringify(run).replace('"id":"12"', '"id":"1","id":"12"'))).toThrow('Duplicate key')
})

test('a decision covers all checks with its title, also of another recording, and each one needs its own', () => {
  const run = replay()
  const extra = { id: 'second', reading: 'sheet', says: 'Violet' }
  run.recordings.push({ ...run.recordings[0]!, checks: [extra] })
  for (const attempt of run.attempts) attempt.check = check
  run.earlier = 'runs/11'
  run.cases = []
  run.answer = 'could not check'
  const decision = { title, words: 'Only the first ink belongs on the proof.' }
  run.decisions = [decision]
  run.accepted = [{ ...promise, title }, { expectation, check: extra.id, title }]
  roundTrip(run)
  run.decisions.push(decision)
  roundTrip(run)
  run.decisions.push(decision)
  rejects(run, 'decisions')
})

test('a stop has the probe and diagnostic output instead of a screenshot', () => {
  const run = empty()
  const attempt = { id: 'probe', purpose: 'start' } as const
  run.probes = [{
    attempt, build: 'before', stop: {
      id: 'halt', attempt, build: 'before', stage: 'start', command: ['node', 'studio.js'],
      exitCode: 1, cause: 'app', lastLines: ['Missing palette'],
    },
  }]
  run.startup = {
    answer: 'could not check', title: 'The studio did not start', reason: 'does not start', restsOn: ['halt'],
    details: 'The palette is missing.', remedy: 'Install the palette.',
  }
  roundTrip(run)
  run.probes[0]!.stop!.build = 'after'
  rejects(run, 'probes[0].stop.build')
  run.probes[0]!.stop!.build = 'before'
  run.startup.restsOn = ['missing']
  rejects(run, 'startup.restsOn[0]')
})

test('a new accessibility warning points to the measured node, the image and the old page', () => {
  const run = replay()
  const scan = { as: 'Rae', path: '/studio', step: 2, state: 'complete' } as const
  const node = { rule: 'contrast', target: ['.caption'], text: 'Sample', actual: 2.2, required: 4.5 }
  run.attempts[0]!.steps[1]!.result.scan = { ...scan, id: 'light', violations: [] }
  run.attempts[1]!.steps[1]!.result.scan = { ...scan, id: 'pale', violations: [node] }
  run.warnings = [{ scan: 'pale', violation: 0, before: 'light', picture: 'files/trial1/button.png' }]
  roundTrip(run)
  run.attempts[1]!.steps[1]!.result.scan.path = '/press'
  rejects(run, 'warnings[0].before')
  // A page can move on by itself before it is scanned
  run.attempts[1]!.steps[1]!.result.scan.path = '/studio'
  run.attempts[1]!.steps[1]!.result.after = { path: '/loading' }
  roundTrip(run)
  run.warnings[0]!.violation = 1
  rejects(run, 'warnings[0].violation')
  run.warnings[0]!.before = 'pale'
  rejects(run, 'warnings[0].before')
  run.attempts[0]!.steps[1]!.result.scan.step = 3
  rejects(run, 'attempts[0].steps[1].result.scan.step')
})

test('a new address needs the matching created key at the same point on both builds', () => {
  const run = replay()
  const page = { as: 'Rae', state: 'complete' } as const
  const old = run.attempts[0]!.steps[2]!
  old.result = { outcome: 'done', made: { job: '7' }, scan: { ...page, id: 'old', path: '/proof/7', violations: [] } }
  const current = run.attempts[1]!.steps[2]!
  current.result.scan = {
    ...page, id: 'new', path: '/proof/9', violations: [{ rule: 'button-name', target: ['#print'], text: '' }],
  }
  run.errors = [{ scan: 'new', violation: 0, before: 'old' }]
  roundTrip(run)
  old.result.scan!.path = '/proof/8'
  rejects(run, 'errors[0].before')
  old.result.scan!.path = '/proof/9'
  run.attempts[0]!.steps[0]!.result.scan = old.result.scan
  delete old.result.scan
  rejects(run, 'errors[0].before')
})

test('an interrupted repair retains a partial prefix and the actual failing revision of this check', () => {
  const original = replay()
  const run = replay()
  const failing = { hash: original.builds.after.hash, folder: 'builds/failing/' + original.builds.after.hash }
  run.id = '13'
  run.earlier = 'runs/12'
  run.builds.after.hash = hash('c')
  run.fix = ''
  run.answer = 'could not check'
  run.stop = 'stopped'
  run.attempts = [{ id: 'new', purpose: 'first', build: 'after', expectation, eligible: false,
    steps: [{ number: 1, result: { outcome: 'done' } }], readings: [], reason: 'stopped' }]
  run.readings = []
  run.files = []
  run.cases = [{
    ...promise, answer: 'could not check', reason: 'stopped', details: 'Stopped before printing.', restsOn: [],
    previous: { run: '12', answer: 'broken', actual: ['Blue'] }, failing,
  }]
  run.gaps = [{ expectation, reason: 'stopped', details: 'Printing was interrupted.', remedy: 'Retry.', untried: ['Print'] }]
  roundTrip(run)
  roundTrip(run, original)
  const next = structuredClone(run)
  next.id = '14'
  next.earlier = 'runs/13'
  next.cases[0]!.previous = { run: '13', answer: 'could not check', failing: failing.hash }
  roundTrip(next, run)
  run.cases[0]!.failing = { hash: hash('d'), folder: 'builds/failing/' + hash('d') }
  expect(() => parseRun(JSON.stringify(run), original)).toThrow('failing')
  run.cases[0]!.failing = run.builds.after
  rejects(run, 'cases[0].failing')
})

test('omitting an action keeps the original step numbers, and controls stay separate from retries', () => {
  const run = replay()
  const attempt = { id: 'trial2', purpose: 'control', control: 'without the deciding step' } as const
  const control = run.attempts[2]!
  Object.assign(control, attempt)
  control.steps.splice(1, 1)
  run.readings[2]!.attempt = attempt
  const current = run.readings[1]!
  if (current.state === 'read') current.value = '["Blue","Violet"]'
  run.cases = [{ ...promise, title, answer: 'works', failed: 0, tried: 1, restsOn: ['sheet1', 'sheet2'], before: ['sheet0'] }]
  run.answer = 'could not check'
  roundTrip(run)
  // Without the action there may be no list to read. The case itself always needs one.
  for (const i of [2, 1]) {
    const { value, ...unread } = { ...run.readings[i]!, state: 'not read' as const, reason: 'There was no list.', value: undefined }
    run.readings[i] = unread
    if (i === 2) roundTrip(run)
    else rejects(run, 'cases[0].restsOn[0]')
  }
  run.readings[1] = current
  control.steps[1]!.number = 2
  rejects(run, 'attempts[2].steps[1].number')
})

test('a reply that went with the omitted step leaves the control to the other checks', () => {
  const run = replay()
  const { steps, readings, checks } = run.recordings[0]!
  steps[1] = { as: 'Rae', do: 'request', method: 'POST', path: '/violet', result: 'added', deciding: true }
  readings.reply = { as: 'Rae', result: 'added', field: 'body' }
  checks[0]!.reading = 'reply'
  checks.push({ id: 'proof', reading: 'sheet', equals: ['Blue', 'Violet'] })
  for (const reading of run.readings) reading.field = ['body']
  const control = { id: 'trial2', purpose: 'control', control: 'without the deciding step' } as const
  Object.assign(run.attempts[2]!, control, { readings: [] }).steps.splice(1, 1)
  run.readings.splice(2, 1)
  run.cases = [{ ...promise, title, answer: 'works', control: control.control, failed: 0, tried: 1, restsOn: ['sheet1'], before: ['sheet0'] }]
  run.answer = 'could not check'
  roundTrip(run)
  run.attempts.splice(2, 1)
  rejects(run, 'cases[0].control')
})

test('validation and coverage can cite a visit without converting it to a retry', () => {
  const run = replay()
  const attempt = { id: 'visit', purpose: 'look' } as const
  const reading: Reading = { ...run.readings[1]!, id: 'looked', attempt, kept: [] }
  run.readings.push(reading)
  run.attempts.push({
    ...attempt, build: 'after', readings: ['looked'],
    steps: [{ number: 1, step: { do: 'open', as: 'Rae', path: '/studio' }, result: { outcome: 'done' } }],
    looks: [{ id: 'available', as: 'Rae', step: 1, result: { path: '/studio', text: 'Print in any colour.', notLoaded: [] } }],
  })
  run.expectations[0]!.sources.push({ from: 'page', build: 'after', observation: 'available', words: 'Print in any colour.' })
  run.validations = [{
    version: 1, ...promise, build: 'after', word: 'real', old: false, because: 'Only blue printed.',
    shown: ['sheet1', 'sheet0', 'looked'], proof: { readings: ['looked'] },
  }]
  run.coverage = { diffRead: true, irrelevant: false, gaps: [], covered: [{ expectation, restsOn: ['looked'] }] }
  roundTrip(run)
  run.validations[0]!.proof = { readings: ['sheet1'] }
  rejects(run, 'validations[0].proof.readings[0]')
  run.validations[0]!.proof = { readings: ['looked'] }
  run.validations[0]!.shown = ['sheet1']
  rejects(run, 'validations[0].proof.readings[0]')
  run.cases[0]!.restsOn = ['sheet1', 'looked']
  rejects(run, 'cases[0].restsOn[1]')
})

function crash(run: Run, indexes: number[]) {
  for (const i of indexes) {
    const trace = run.attempts[i]!
    trace.steps.pop()
    trace.failures = [{ id: 'crash' + i, step: 2, kind: 'response', status: 503, place: '/print', details: 'Service unavailable' }]
    trace.readings = []
    trace.eligible = false
    trace.reason = 'effect unknown'
  }
  run.readings = run.readings.filter(r => !indexes.some(i => r.id === 'sheet' + i))
}

test('a crash proves a failure of any promise, without a final reading', () => {
  const run = replay()
  crash(run, [1, 2])
  run.cases[0]!.restsOn = ['crash1', 'crash2']
  run.cases[0]!.picture = 'files/trial2/button.png'
  roundTrip(run)
  run.cases[0]!.tried = 3
  rejects(run, 'cases[0].tried')
  run.cases[0]!.tried = 2
  const failure = run.attempts[1]!.failures![0]!
  expect(Failure.safeParse({ ...failure, status: 409 }).success).toBe(false)
  run.attempts[1]!.failures = [{ id: failure.id, step: 2, kind: 'network', details: 'Offline.' }]
  rejects(run, 'cases[0].restsOn[0]')
})

test('a different error that confirms a crash is not counted as this one', () => {
  const run = replay()
  crash(run, [1, 2])
  Object.assign(run.attempts[2]!.failures![0]!, { status: 502 })
  run.cases[0]!.restsOn = ['crash1', 'crash2']
  delete run.cases[0]!.picture
  rejects(run, 'cases[0].seen')
  run.cases[0]!.seen = 2
  rejects(run, 'cases[0].seen')
  run.cases[0]!.seen = 1
  roundTrip(run)
  Object.assign(run.attempts[2]!.failures![0]!, { status: 503 })
  rejects(run, 'cases[0].seen')
})

test('a crash has to come from the same recording, even when the promise has two', () => {
  const run = replay()
  crash(run, [1, 2])
  const recording = run.recordings[0]!
  run.recordings.push({ ...recording, checks: [{ ...recording.checks[0]!, id: 'other' }],
    steps: [{ as: 'Rae', do: 'open', path: '/archive' }, ...recording.steps.slice(1)] })
  for (const attempt of run.attempts) attempt.check = check
  run.attempts.push({
    id: 'archive', purpose: 'again', build: 'after', expectation, check: 'other', readings: [],
    steps: [{ number: 1, result: { outcome: 'unknown', because: 'The app stopped.' } }],
    failures: [{ id: 'exit', kind: 'exit', step: 1, details: 'The app stopped.', lastLines: [] }],
  })
  const bug = run.cases[0]!
  delete bug.picture
  bug.restsOn = ['crash1', 'crash2']
  roundTrip(run)
  bug.restsOn[1] = 'exit'
  rejects(run, 'cases[0].restsOn[1]')
})

test('the frequency of a crash without a check still needs that many trials', () => {
  const run = replay()
  crash(run, [1, 2])
  const bug = run.cases[0]!
  delete bug.check
  delete bug.picture
  bug.restsOn = ['crash1', 'crash2']
  roundTrip(run)
  bug.tried = 3
  rejects(run, 'cases[0].tried')
})

test('a crash before the update happened on the original build', () => {
  const run = replay()
  run.recordings[0]!.steps[1] = { do: 'update' }
  crash(run, [1, 2])
  const bug = run.cases[0]!
  delete bug.picture
  bug.restsOn = ['crash1', 'crash2']
  roundTrip(run)
  const first = run.attempts[1]!
  first.steps.pop()
  first.failures![0]!.step = 1
  rejects(run, 'cases[0].restsOn[0]')
  run.answer = 'could not check'
  run.cases = [{ ...promise, answer: 'could not check', reason: 'does not fit', details: 'The original app stopped.', restsOn: ['crash1'] }]
  roundTrip(run)
})

test('a crash that the old build has too is an old bug, and a repaired one works', () => {
  const run = replay()
  run.expectations[0]!.basis = 'crash'
  crash(run, [0, 1, 2, 3])
  const [bug] = run.cases
  run.oldBugs = [{ ...bug!, old: true, restsOn: ['crash1', 'crash2'], before: ['crash0', 'crash3'], picture: 'files/trial1/button.png' }]
  run.cases = []
  run.answer = 'could not check'
  roundTrip(run)

  const repaired = replay()
  repaired.expectations[0]!.basis = 'crash'
  repaired.cases = [{ ...promise, answer: 'works', restsOn: ['sheet1'], before: ['sheet0'], failed: 0, tried: 1 }]
  repaired.answer = 'could not check'
  roundTrip(repaired)
  crash(repaired, [1])
  repaired.cases[0]!.restsOn = ['crash1']
  rejects(repaired, 'cases[0].restsOn[0]')
})

// The case holds, and its control stops with an error on the new build alone.
function stoppedControl(): Run {
  const run = replay()
  const control = { purpose: 'control', control: 'without the deciding step' } as const
  run.attempts.length = run.readings.length = 2
  run.files.length = 6
  const [, passing] = run.readings
  if (passing!.state === 'read') passing!.value = '["Blue","Violet"]'
  for (const build of ['after', 'before', 'after', 'before'] as const) {
    const id = 'control' + run.attempts.length
    const opened = { number: 1, result: { outcome: 'done' as const } }
    if (build === 'after') {
      run.attempts.push({
        ...control, id, build, expectation, steps: [opened], readings: [], eligible: false, reason: 'effect unknown',
        failures: [{ id: id + '-error', step: 1, kind: 'response', status: 502, place: '/studio', details: 'Bad gateway' }],
      })
      continue
    }
    run.attempts.push({ ...control, id, build, expectation, steps: [opened, { number: 3, result: { outcome: 'done', made: { job: '8' } } }], readings: [id + '-sheet'] })
    run.readings.push({
      ...promise, id: id + '-sheet', attempt: { ...control, id }, build, state: 'read', value: '["Blue"]', person: 'Rae',
      place: '/studio', record: 'Print 8', field: ['Ink'], kept: ['sheet.csv'],
    })
    run.files.push({ path: 'files/' + id + '/sheet.csv', hash: hash('5') })
  }
  run.cases = [{
    ...promise, answer: 'broken', title: '/studio answered with status 502', failed: 2, tried: 2, old: false,
    restsOn: ['control2-error', 'control4-error'], before: ['control3-sheet', 'control5-sheet'], failing: { ...run.builds.after },
  }]
  return run
}

test('an error in a control is compared with the same control on the old build', () => {
  const run = stoppedControl()
  roundTrip(run)
  const [bug] = run.cases
  // Without the step that the check reads, another check shows that the old build got to the end.
  for (const reading of run.readings) if (reading.attempt.purpose === 'control') reading.check = 'other'
  run.recordings[0]!.checks.push({ id: 'other', reading: 'sheet', says: 'Blue' })
  roundTrip(run)
  bug!.tried = 3
  rejects(run, 'cases[0].tried')
  bug!.tried = 2
  bug!.before = ['sheet0', 'control5-sheet']
  rejects(run, 'cases[0].before[0]')
  bug!.before = []
  rejects(run, 'cases[0].before')
  bug!.before = ['control3-sheet', 'control5-sheet']
  // The same error in the case itself belongs to another series.
  const second = run.attempts[4]!
  Object.assign(second, { purpose: 'again', control: undefined })
  rejects(run, 'cases[0].restsOn')
})

test('a control that leaves the update out never gets to the new build', () => {
  const run = stoppedControl()
  for (const { failures, steps } of run.attempts) if (failures) {
    steps.push({ number: 3, result: { outcome: 'unknown', because: 'The page did not answer.' } })
    failures[0]!.step = 3
  }
  roundTrip(run)
  run.recordings[0]!.steps[1] = { do: 'update', deciding: true }
  rejects(run, 'cases[0].restsOn[0]')
})

test('a repair has to know in which control an error came', () => {
  const crashed = stoppedControl()
  const run = replay()
  Object.assign(run, { id: '13', earlier: 'runs/12', answer: 'could not check' })
  run.builds.after.hash = hash('c')
  const previous = {
    run: '12', answer: 'broken', crash: true, crashTitle: '/studio answered with status 502', failed: 2, tried: 2, failing: hash('b'),
    crashedIn: 'without the deciding step',
  } as const
  const open = {
    ...promise, answer: 'could not check', reason: 'not settled', details: 'It has not run.', restsOn: [], failing: { hash: hash('b'), folder: 'builds/failing/' + hash('b') },
  } as const
  run.cases = [{ ...open, restsOn: [], previous }]
  roundTrip(run, crashed)
  for (const crashedIn of [undefined, 'as another person'] as const) {
    run.cases = [{ ...open, restsOn: [], previous: { ...previous, crashedIn } }]
    expect(() => parseRun(JSON.stringify(run), crashed)).toThrow(/previous/)
  }
})

test('an app that cannot start after an update counts, trouble around it does not', () => {
  const run = replay()
  run.recordings[0]!.steps.push({ do: 'update' })
  for (const trace of run.attempts) trace.steps.push({ number: 4, result: { outcome: 'done' } })
  for (const i of [1, 2]) {
    const { id, purpose } = run.attempts[i]!
    run.attempts[i]!.steps.pop()
    run.attempts[i]!.readings = []
    run.attempts[i]!.stop = {
      id: 'halt' + i, attempt: { id, purpose }, build: 'after', stage: 'start', command: ['node', 'studio.js'],
      exitCode: 1, cause: 'app', lastLines: ['no such column: ink'],
    }
  }
  run.readings.splice(1, 2)
  run.cases[0]!.restsOn = ['halt1', 'halt2']
  delete run.cases[0]!.picture
  roundTrip(run)
  // An attempt with an update begins on the old build
  Object.assign(run.attempts[1]!.stop!, { build: 'before' })
  rejects(run, 'cases[0].restsOn[0]')
  run.cases = [{ ...promise, answer: 'could not check', reason: 'does not start', details: 'Docker stopped.', restsOn: ['halt1'] }]
  run.answer = 'could not check'
  roundTrip(run)
  run.recordings[0]!.steps.pop()
  for (const i of [0, 3]) run.attempts[i]!.steps.pop()
  rejects(run, 'attempts[1].stop.build')
})

test('a new ability can be broken although the old build has no such control or page', () => {
  const run = replay()
  for (const i of [0, 3]) {
    run.attempts[i]!.steps.splice(1, 2, { number: 2, result: { outcome: 'not sent', because: 'There is no button “Add violet”.' } })
    run.attempts[i]!.readings = []
  }
  run.readings = run.readings.filter(r => r.build === 'after')
  run.cases[0]!.before = []
  roundTrip(run)
  run.attempts = run.attempts.filter(t => t.build === 'after')
  run.files = run.files.filter(f => /trial[12]/.test(f.path))
  rejects(run, 'cases[0].before')

  const page = replay()
  const missing = ({ value, ...reading }: Reading & { value?: string }): Reading =>
    ({ ...reading, state: 'not read', reason: 'The page answered with 404.' } as Reading)
  page.readings = page.readings.map(r => r.build === 'before' ? missing(r) : r)
  roundTrip(page)
  page.readings[1] = missing(page.readings[1]!)
  rejects(page, 'cases[0].restsOn[0]')
})

test('an open case can cite what was read in a visit', () => {
  const run = replay()
  const attempt = { id: 'visit', purpose: 'look' } as const
  run.readings.push({ ...run.readings[1]!, id: 'looked', attempt, kept: [] })
  run.attempts.push({ ...attempt, build: 'after', steps: [], readings: ['looked'] })
  run.cases = [{ ...promise, answer: 'could not check', reason: 'not settled', details: 'Only seen once.', restsOn: ['looked', 'sheet1'] }]
  run.answer = 'could not check'
  roundTrip(run)
  run.expectations.push({ ...run.expectations[0]!, id: 'other' })
  run.cases = [{ expectation: 'other', answer: 'could not check', reason: 'not settled', details: 'Only seen once.', restsOn: ['looked'] }]
  rejects(run, 'cases[0].restsOn[0]')
})

test('a visit goes on after a step that did not fit', () => {
  const run = empty()
  const press = (name: string) => ({ as: 'Rae', do: 'click', role: 'button', name }) as const
  run.attempts = [{ id: 'visit', purpose: 'look', build: 'after', readings: [], steps: [
    { number: 1, step: press('Print it'), result: { outcome: 'not sent', because: 'There is no button “Print it”. There is “Print”.' } },
    { number: 2, step: press('Print'), result: { outcome: 'done' } },
  ] }]
  roundTrip(run)
})

test('a replay cannot record a later crash after a step that stopped the sequence', () => {
  const run = replay()
  crash(run, [1, 2])
  run.cases[0]!.restsOn = ['crash1', 'crash2']
  delete run.cases[0]!.picture
  run.attempts[1]!.steps[0]!.result = { outcome: 'unknown', because: 'The page closed.' }
  rejects(run, 'attempts[1].steps[0]')
})

test('a repair can quote a page that was read in the run before it', () => {
  const original = replay()
  original.attempts[0]!.looks = [{ id: 'poster', as: 'Rae', result: { path: '/studio', text: 'Every ink is listed.', notLoaded: [] } }]
  const run = replay()
  run.id = '13'
  run.earlier = 'runs/12'
  run.answer = 'could not check'
  const source = { from: 'page', build: 'before', observation: 'poster', words: 'Every ink is listed.', run: '12' } as const
  run.expectations[0]!.sources = [source]
  run.cases = [{ ...promise, answer: 'could not check', reason: 'not settled', details: 'Not tried yet.', restsOn: [],
    previous: { run: '12', answer: 'broken' }, failing: { hash: hash('b'), folder: 'builds/failing/' + hash('b') } }]
  roundTrip(run, original)
  roundTrip(run)
  const next = structuredClone(run)
  next.id = '14'
  next.earlier = 'runs/13'
  next.cases[0]!.previous = { run: '13', answer: 'could not check' }
  roundTrip(next, run)
  next.expectations[0]!.sources = [{ ...source, observation: 'invented' }]
  expect(() => parseRun(JSON.stringify(next), run)).toThrow('observation')
  run.expectations[0]!.sources = [{ ...source, run: '99' }]
  expect(() => parseRun(JSON.stringify(run), original)).toThrow('run')
  for (const wrong of [{ observation: 'invented' }, { build: 'after' }] as const) {
    run.expectations[0]!.sources = [{ ...source, ...wrong }]
    expect(() => parseRun(JSON.stringify(run), original)).toThrow('observation')
  }
  original.expectations[0]!.sources = [{ ...source, run: '7' }]
  rejects(original, 'expectations[0].sources[0].run')
})

test('what was left out can name the promise that nobody could try', () => {
  const run = replay()
  const exclusion = { expectation, says: 'The ink dries overnight.', sources: [], reason: 'Nobody can wait for a night.' }
  run.exclusions = [exclusion, { says: 'The code has one list of inks.', sources: [], reason: 'Nobody meets that.' }]
  roundTrip(run)
  exclusion.expectation = 'dry'
  rejects(run, 'exclusions[0].expectation')
})

test('a revised check continues the case of the check that it replaces', () => {
  const original = replay()
  const run = replay()
  run.id = '13'
  run.earlier = 'runs/12'
  run.builds.after.hash = hash('c')
  const [recording] = run.recordings
  run.recordings.push({ ...recording!, checks: [{ ...recording!.checks[0]!, id: 'revised', replaces: check }] })
  for (const trace of run.attempts) trace.check = 'revised'
  for (const reading of run.readings) reading.check = 'revised'
  run.cases = [{ expectation, check: 'revised', answer: 'works', restsOn: ['sheet1'], before: ['sheet0'],
    previous: { run: '12', answer: 'broken' }, failing: { hash: hash('b'), folder: 'builds/failing/' + hash('b') } }]
  run.answer = 'could not check'
  roundTrip(run, original)
  const lost = structuredClone(run)
  delete lost.cases[0]!.previous
  delete lost.cases[0]!.failing
  expect(() => parseRun(JSON.stringify(lost), original)).toThrow('previous')
  delete run.recordings[1]!.checks[0]!.replaces
  expect(() => parseRun(JSON.stringify(run), original)).toThrow('previous')
})

test('an unfinished reading without a check does not become a crash in the next repair', () => {
  const run = replay()
  run.answer = 'could not check'
  run.cases = [{ expectation, answer: 'could not check', reason: 'not settled', details: 'It failed once.', restsOn: ['sheet1'] }]
  expect(casesByCheck(parseRun(JSON.stringify(run))).crashes.size).toBe(0)
})

test('a crash without a check goes on in a repair as a case of its own', () => {
  const crashed = replay()
  crash(crashed, [1, 2])
  const [bug] = crashed.cases
  delete bug!.check
  delete bug!.picture
  bug!.restsOn = ['crash1', 'crash2']
  roundTrip(crashed)

  const run = replay()
  run.id = '13'
  run.earlier = 'runs/12'
  run.builds.after.hash = hash('c')
  run.answer = 'could not check'
  const works = { ...promise, answer: 'works' as const, restsOn: ['sheet1'], before: ['sheet0'] }
  const previous = { run: '12', answer: 'broken' as const, crash: true as const, crashTitle: '/print answered with status 503', check }
  const failing = { hash: hash('b'), folder: 'builds/failing/' + hash('b') }
  const open = {
    expectation, answer: 'could not check' as const, reason: 'not settled' as const, details: 'It has not come back.', restsOn: [], previous, failing,
  }
  for (const cases of [[works, open], [works]]) {
    run.cases = cases
    roundTrip(run, crashed)
  }
  for (const wrong of [
    { ...works, previous, failing }, { ...open, previous: undefined }, { ...open, failing: undefined },
    { ...open, previous: { ...previous, answer: 'works' as const } },
  ]) {
    run.cases = [wrong]
    expect(() => parseRun(JSON.stringify(run), crashed)).toThrow(/previous|failing/)
  }
  for (const id of ['missing', undefined]) {
    run.cases = [{ ...open, previous: { ...previous, check: id } }]
    rejects(run, 'cases[0].previous.check')
  }
})

test('progress and versioned events preserve the exact payload and identify unknown fields', () => {
  const progress: Progress[] = [
    { kind: 'ready', elapsedMs: 20 }, { kind: 'promises', count: 1, elapsedMs: 21 },
    { kind: 'checking', title, elapsedMs: 40 }, { kind: 'broken', title, elapsedMs: 82 },
    { kind: 'done', elapsedMs: 90 },
  ]
  for (const [i, value] of progress.entries()) {
    const event = { version: 1, sequence: i + 1, kind: 'progress', progress: value }
    expect(Event.parse(event)).toEqual(event)
    expect(() => Event.parse({ ...event, version: 2 })).toThrow('version')
    expect(() => Event.parse({ ...event, progress: { ...value, remaning: 3 } })).toThrow('remaning')
  }
  const event = { version: 1, sequence: 1, kind: 'reading', reading: replay().readings[0] }
  expect(Event.parse(event)).toEqual(event)
  expect(() => Event.parse({ ...event, sequence: 0 })).toThrow('sequence')
})

test('next lists parallel work and questions, with no attempt for an empty reading', () => {
  const next = [
    { purpose: 'before', build: 'before' }, { purpose: 'again', build: 'after' },
    { purpose: 'control', build: 'after', control: 'as another person' },
    { purpose: 'control', build: 'after', control: 'with another step' },
    { purpose: 'control', build: 'after', control: 'with the app stopped' },
    { purpose: 'control', build: 'failing', control: 'on the failing build' },
    { purpose: 'control', build: 'failing', control: 'on the failing build', failing: hash('a') },
    { ask: 'second look' }, { ask: 'another recording' }, { ask: 'full recording' },
  ]
  expect(Next.parse(next)).toEqual(next)
  for (const invalid of [
    { purpose: 'control', build: 'after' }, { purpose: 'first', build: 'before' },
    { purpose: 'control', build: 'after', control: 'on the failing build' },
    { purpose: 'control', build: 'after', control: 'as another person', failing: hash('a') },
    { purpose: 'control', build: 'failing', control: 'on the failing build', failing: 'unknown' },
    { purpose: 'control', build: 'after', control: 'on an empty reading' }, { ask: 'works' },
  ]) expect(Next.safeParse([invalid]).success).toBe(false)
})

const corruptions: [string, (run: Run) => void][] = [
  ['expectations[1].id', r => r.expectations.push(r.expectations[0]!)],
  ['expectations[0].sources[1].observation', r => r.expectations[0]!.sources.push({ from: 'page', build: 'after', observation: 'sheet0', words: 'old' })],
  ['recordings[0].expectation', r => r.recordings[0]!.expectation = 'absent'],
  ['recordings[1].checks[0].id', r => r.recordings.push(r.recordings[0]!)],
  ['attempts[2].id', r => r.attempts[2]!.id = 'trial1'],
  ['attempts[1].steps[1].number', r => r.attempts[1]!.steps[1]!.number = 1],
  ['attempts[1].steps[0].step', r => r.attempts[1]!.steps[0]!.step = { do: 'open', as: 'Rae', path: '/elsewhere' }],
  ['attempts[1].steps[2].result.made', r => r.attempts[1]!.steps[2]!.result = { outcome: 'done', made: { other: '9' } }],
  ['attempts[1].steps[1].result.kept[0]', r => r.files.splice(5, 1)],
  ['attempts[0].readings[0]', r => r.attempts[0]!.readings[0] = 'unknown'],
  ['readings[1].id', r => r.readings[1]!.id = 'sheet0'],
  ['readings[1].attempt', r => r.readings[1]!.attempt = r.readings[2]!.attempt],
  ['readings[1].attempt', r => r.attempts[1]!.readings = []],
  ['readings[1].build', r => r.readings[1]!.build = 'before'],
  ['readings[1].person', r => r.readings[1]!.person = 'visitor'],
  ['readings[1].field', r => r.readings[1]!.field = ['Quantity']],
  ['readings[1].check', r => r.readings[1]!.check = 'invented'],
  ['readings[1].step', r => r.readings[1]!.step = 5],
  ['readings[1].kept[0]', r => r.files.splice(3, 1)],
  ['readings[1].kept[0]', r => r.readings[1]!.kept = ['../trial2/sheet.csv']],
  ['readings[1].kept', r => r.readings[1]!.kept = ['proof.png']],
  ['readings[1].kept', r => {
    r.recordings[0]!.readings.sheet = { as: 'Rae', file: '{job}', link: 'Proof', header: true }
    r.readings[1]!.kept = ['proof.png']
  }],
  ['files[1].path', r => r.files[1]!.path = '/tmp/proof.png'],
  ['files[1].path', r => r.files[1]!.path = 'files/../proof.png'],
  ['files[1].path', r => r.files[1]!.path = r.files[0]!.path],
  ['files[1].hash', r => r.files[1]!.hash = '50'],
  ['cases[0].picture', r => r.cases[0]!.picture = 'files/trial0/proof.png'],
  ['cases[0].picture', r => r.cases[0]!.picture = 'files/trial1/sheet.csv'],
  ['cases[0].picture', r => delete r.cases[0]!.picture],
  ['cases[0].before', r => r.cases[0]!.before = []],
  ['cases[0].before[0]', r => r.cases[0]!.before = ['sheet1']],
  ['cases[0].restsOn[1]', r => r.cases[0]!.restsOn[1] = 'unknown'],
  ['cases[0].restsOn[1]', r => r.attempts[2]!.eligible = false],
  ['cases[0].restsOn[1]', r => r.attempts[2]!.steps.pop()],
  ['cases[0].restsOn[1]', r => r.attempts[2]!.steps[2]!.result = { outcome: 'not sent', because: 'Covered' }],
  ['cases[0].failed', r => r.cases[0]!.failed = 3],
  ['cases[0].tried', r => r.cases[0]!.tried = 5],
  ['cases[0].control', r => r.cases[0]!.control = 'as another person'],
  ['cases[1].check', r => r.cases.push(r.cases[0]!)],
  ['cases[0].previous.run', r => {
    r.earlier = 'runs/7'
    r.cases[0]!.previous = { run: '8', answer: 'works' }
  }],
  ['cases[0].failing', r => r.cases[0]!.failing = r.builds.before],
  ['cases[0].failing', r => r.cases[0]!.failing!.hash = hash('e')],
  ['answer', r => r.cases = []],
  ['builds.after.folder', r => Object.assign(r.builds.after, { folder: '../other' })],
  ['seed.path', r => Object.assign(r.seed!, { path: 'builds/seed.tar' })],
  ['attempts[0].steps[0].result.after', r => Object.assign(r.attempts[0]!.steps[0]!.result.after!, { stauts: 200 })],
  ['attempts[1].steps[0].result.scan.as', r => {
    r.attempts[1]!.steps[0]!.result.scan = { state: 'complete', as: 'visitor', path: '/other', violations: [] }
  }],
]

test.each(corruptions)('a broken reference names %s', (path, corrupt) => {
  const run = replay()
  corrupt(run)
  rejects(run, path)
})
