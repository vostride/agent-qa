import { expect, test } from 'vitest'
import { hash, savedRun } from '../../../tests/saved-run.ts'
import { explain } from './base.ts'
import { casesByCheck, parseRun, type Case, type Reading, type Run, type Trace } from './facts.ts'

function opens(run: Run, earlier?: Run) {
  expect(parseRun(JSON.stringify(run), earlier)).toStrictEqual(run)
}

function refuses(run: Run, place: string, earlier?: Run) {
  let problem = 'It opens.'
  try {
    parseRun(JSON.stringify(run), earlier)
  } catch (error) {
    problem = explain(error as Parameters<typeof explain>[0])
  }
  expect(problem).toContain('→ at ' + place)
}

test('a run holds what extensions and skills leave behind', () => {
  const run = savedRun()
  opens(run)
  expect(casesByCheck(run).crashes.size).toBe(0)
})

test.each<[string, (run: Run) => void]>([
  ['attempts[0].commands[0].step', r => r.attempts[0]!.commands![0]!.step = 2],
  ['attempts[5].commands[0].step', r => r.attempts[5]!.commands = [{ ...r.attempts[1]!.commands![0]!, id: 'other', step: 2 }]],
  ['attempts[2].commands[0].id', r => r.attempts[2]!.commands![0]!.id = 'job1'],
  ['attempts[1].lookups[0].step', r => r.attempts[1]!.lookups![0]!.step = 2],
  ['probes[1].lookups[0].step', r => r.probes![1]!.lookups![0]!.step = 1],
  ['cases[0].restsOn[1]', r => r.cases[0]!.restsOn[1] = 'job7'],
  ['cases[0].restsOn[1]', r => r.attempts[2]!.commands![0]!.exitCode = 0],
  ['cases[0].restsOn[1]', r => Object.assign(r.attempts[2]!.commands![0]!, { exitCode: 0, leftovers: true })],
  ['cases[0].tried', r => r.cases[0]!.tried = 3],
  ['cases[0].before[0]', r => r.cases[0]!.before![0] = 'job0'],
  ['cases[0].heldBefore', r => {
    for (const trace of r.attempts) trace.eligible = false
  }],
  ['cases[0].heldBefore', r => r.readings = r.readings.map((reading): Reading => {
    if (reading.state !== 'read' || reading.check !== 'once') return reading
    const { value, ...rest } = reading
    return { ...rest, state: 'not read', reason: 'The extension answered with 500.' }
  })],
  ['cases[1].restsOn[1]', r => r.cases[1]!.restsOn[1] = 'job2'],
  ['cases[1].heldBefore', r => r.cases[1]!.heldBefore = true],
  ['sentences[1].expectation', r => r.sentences![1]!.expectation = 'missing'],
  ['sentences[1].check', r => r.sentences![1]!.check = 'missing'],
  ['sentences[1].check', r => r.sentences![1]!.check = 'once'],
  ['sentences[1].sources[0].run', r => r.sentences![1]!.sources = [{ from: 'message', words: 'Clear a shelf at once', run: '4' }]],
  ['sentences[1].example.checks[0].reading', r => Object.assign(r.sentences![1]!, { example: {
    steps: [], readings: {}, checks: [{ id: 'refused', reading: 'answer', says: 'loan' }],
  } })],
  ['sentences[1].shown', r => Object.assign(r.sentences![1]!, { shown: {} })],
  ['sentences[1].shown.page', r => Object.assign(r.sentences![1]!, { shown: { answer: 'refusal', page: 'refusal' } })],
  ['sentences[1].shown.answer', r => Object.assign(r.sentences![1]!, { shown: { answer: 'sent0' } })],
  ['sentences[1].shown.answer', r => r.attempts[8]!.build = r.readings.find(({ id }) => id === 'refusal')!.build = 'after'],
  ['sentences[1].control.answer', r => Object.assign(r.sentences![1]!, { control: { answer: 'missing' } })],
  ['sentences[1].control.answer', r => Object.assign(r.sentences![1]!, { control: { answer: 'refusal' } })],
  ['searches[0].found', r => r.searches![0]!.found = 3],
  ['searches[0].unseen', r => r.searches![0]!.unseen!.push('A book stands nowhere')],
  ['searches[1].search', r => r.searches!.push(r.searches![0]!)],
  ['expectations[2].foundBy', r => delete r.expectations[2]!.foundBy],
  ['expectations[2].foundBy', r => r.searches = []],
  ['expectations[2].sources[0].search', r => Object.assign(r.expectations[2]!.sources[0]!, { search: 'returns' })],
  ['extensions[4].name', r => r.extensions!.push(r.extensions![0]!)],
  ['skills[2].file', r => r.skills!.push(r.skills![0]!)],
  ['skills[0].uses[0].through', r => r.skills![0]!.uses![0]!.through = 7],
  ['skills[0].uses[2].reason', r => delete r.skills![0]!.uses![2]!.reason],
  ['seeds.nightly.path', r => r.seeds!.nightly!.path = 'seeds/shelves.tar'],
])('a part that does not fit is refused at %s', (place, change) => {
  const run = savedRun()
  change(run)
  refuses(run, place)
})

test('what a sentence shows comes from one visit', () => {
  const run = savedRun()
  const sentence = run.sentences![1]!
  if (sentence.word !== 'was true') throw new Error('Expected the sentence that was true')
  sentence.example.steps.unshift({ as: 'Jo', do: 'open', path: '/books/7' })
  sentence.example.readings.other = { as: 'Jo', role: 'alert' }
  sentence.example.checks[0]!.or = 'other'
  refuses(run, 'sentences[1].shown')
  run.readings.push({ ...run.readings.at(-2)!, person: 'Jo', id: 'other-answer' })
  run.attempts[8]!.readings.push('other-answer')
  sentence.shown.other = 'other-answer'
  opens(run)
  sentence.shown.other = 'silence'
  refuses(run, 'sentences[1].shown.other')
})

// What the runner writes for each check behind a step that had nothing to open.
function without(link: boolean, run: Run, attempts: number[]) {
  for (const i of attempts) {
    const trace = run.attempts[i]!
    trace.steps[1]!.result = { outcome: 'not sent', because: 'The mail has no link.', ...(link && { empty: 'link' as const }) }
    run.readings = run.readings.map((reading): Reading => {
      if (reading.attempt.id !== trace.id || reading.state !== 'read') return reading
      const { value, kept, ...rest } = reading
      return { ...rest, state: 'not there', empty: true }
    })
  }
}

test('an attempt without a link to open is finished, and its failure needs no picture', () => {
  const run = savedRun()
  const bug = run.cases[1]!
  // Nobody gets to the steps behind it.
  run.recordings[1]!.steps.push({ as: 'Kim', do: 'click', role: 'button', name: 'Join' })
  without(true, run, [5, 6])
  delete bug.picture
  opens(run)
  // Its reading belongs to a step that nobody took.
  run.recordings[1]!.readAfter = { books: 3 }
  opens(run)
  const reply = savedRun()
  reply.recordings[1]!.steps.push({ as: 'Kim', do: 'request', method: 'GET', path: '/shelves/sea.json', result: 'list' })
  reply.recordings[1]!.readings.books = { as: 'Kim', result: 'list', field: 'body' }
  without(true, reply, [5, 6])
  delete reply.cases[1]!.picture
  opens(reply)

  const mixed = savedRun()
  without(true, mixed, [5])
  mixed.cases[1]!.picture = 'files/shelf2/shelf.png'
  opens(mixed)
  delete mixed.cases[1]!.picture
  refuses(mixed, 'cases[1].picture')

  run.attempts[5]!.reason = 'does not fit'
  refuses(run, 'cases[1].restsOn[0]')
})

test('only what follows a step without a link is empty, and in a replay all of it is', () => {
  const run = savedRun()
  without(false, run, [5])
  refuses(run, 'readings[2].empty')

  const earlier = savedRun()
  earlier.recordings[1]!.readAfter = { books: 1 }
  without(true, earlier, [5, 6])
  delete earlier.cases[1]!.picture
  refuses(earlier, 'readings[2].step')

  const read = savedRun()
  read.attempts[5]!.steps[1]!.result = { outcome: 'not sent', because: 'The mail has no link.', empty: 'link' }
  refuses(read, 'readings[2].empty')
  // It was read while the step before was done.
  read.recordings[1]!.readAfter = { books: 1 }
  for (const reading of read.readings) if (reading.check === 'kept') reading.step = 1
  opens(read)

  // A visit can go on and find the link later.
  const visited = savedRun()
  visited.attempts[8]!.steps[0]!.result = { outcome: 'not sent', because: 'The mail has no link.', empty: 'link' }
  opens(visited)
})

// The same check on a build in which the shelf is right again.
function repaired(change: Pick<Trace, 'control'> & Partial<Trace>, previous: Partial<Case['previous']>): Run {
  const run = savedRun()
  const failing = { hash: hash('b'), folder: 'builds/failing/' + hash('b') }
  Object.assign(run, { id: '6', earlier: 'runs/5', fix: 'Keep a book that is on loan', answer: 'could not check' })
  run.builds.after.hash = hash('9')
  run.recordings.shift()
  run.recordings.pop()
  delete run.sentences
  const trace: Trace = {
    id: 'saved', purpose: 'control', build: 'after', expectation: 'loan', readings: [],
    steps: [{ number: 1, result: { outcome: 'done' } }, { number: 2, result: { outcome: 'unknown', because: 'The app stopped.' } }], ...change,
  }
  run.attempts = [run.attempts[4]!, run.attempts[5]!, trace]
  run.readings = run.readings.filter(r => r.id === 'books1')
  run.files.pop()
  run.cases = [{
    expectation: 'loan', check: 'kept', answer: 'works', failed: 0, tried: 1, restsOn: ['books1', 'end'], before: [], control: trace.control,
    previous: { run: '5', answer: 'broken', failed: 2, tried: 2, failing: failing.hash, ...previous }, failing,
  }]
  return run
}

test('what the saved failing build ends in again is the control of its case', () => {
  const failing = { control: 'on the failing build', build: 'failing', failing: hash('b') } as const
  const failures = [{ id: 'end', kind: 'response', status: 500, place: '/shelves/sea', step: 2, details: 'Status 500' }] as const
  const crashTitle = '/shelves/sea answered with status 500'
  const saved = { ...failing, failures: [...failures] }
  opens(repaired(saved, { crash: true, crashTitle }))
  opens(repaired(saved, { crash: true }))
  refuses(repaired(saved, { crash: true, crashTitle: 'The app stopped' }), 'cases[0].restsOn[1]')
  refuses(repaired(saved, {}), 'cases[0].restsOn[1]')
  refuses(repaired({ control: 'without the deciding step', failures: [...failures] }, { crash: true }), 'cases[0].restsOn[1]')

  // A step of an extension that fails again leaves only its command.
  const commands = [{ id: 'end', step: 2, command: 'node jobs/clear.mjs', exitCode: 3, lastLines: 'The shelf is gone' }]
  const step = { as: 'visitor', do: 'nightly clear', deciding: true } as const
  const job = repaired({ ...failing, commands }, {})
  job.recordings[0]!.steps[1] = step
  opens(job)
  job.attempts[0]!.commands = [{ ...commands[0]!, id: 'old' }]
  job.cases[0]!.before = ['old']
  opens(job)
  job.cases[0]!.previous!.crash = true
  refuses(job, 'cases[0].restsOn[1]')
  const other = repaired({ control: 'with another step', commands }, {})
  other.recordings[0]!.steps[1] = step
  refuses(other, 'cases[0].restsOn[1]')
})

test('a command that is new fails on the old build', () => {
  const run = savedRun()
  const [bug] = run.cases
  for (const i of [0, 3]) {
    const { id, purpose, build } = run.attempts[i]!
    const failed = run.attempts[1]!
    run.attempts[i] = { ...failed, id, purpose, build, commands: [{ ...failed.commands![0]!, id: 'job' + i, exitCode: 1 }] }
  }
  run.readings = run.readings.filter(r => r.check !== 'once')
  bug!.before = ['job0', 'job3']
  delete bug!.heldBefore
  opens(run)
  // On the old build the shell can finish successfully while the job it started is still running.
  Object.assign(run.attempts[0]!.commands![0]!, { exitCode: 0, leftovers: true })
  Object.assign(run.attempts[3]!.commands![0]!, { exitCode: null, timedOut: true })
  opens(run)
  bug!.heldBefore = false
  refuses(run, 'cases[0].heldBefore')
})

test('with the app stopped a step can fail before anything is read', () => {
  const run = repaired({ control: 'with the app stopped' }, {})
  run.cases[0]!.restsOn = ['books1']
  opens(run)
  run.attempts.pop()
  refuses(run, 'cases[0].control')
  // Without the deciding step the page can still be read, so the case has to show what stood there.
  const omitted = repaired({ control: 'without the deciding step', steps: [{ number: 1, result: { outcome: 'done' } }] }, {})
  omitted.cases[0]!.restsOn = ['books1']
  refuses(omitted, 'cases[0].control')
})

test('a command can run in the step that a control puts in the place of another', () => {
  const run = savedRun()
  const step = { as: 'visitor', do: 'nightly remind' } as const
  run.recordings[1]!.control = { number: 2, step }
  const commands = [{ ...run.attempts[1]!.commands![0]!, id: 'other', step: 2 }]
  for (const control of ['with another step', 'with the app stopped'] as const) {
    run.attempts[10] = { ...run.attempts[5]!, id: 'other-step', purpose: 'control', control, readings: [], commands }
    opens(run)
  }
  run.attempts[5]!.commands = commands
  run.attempts.pop()
  refuses(run, 'attempts[5].commands[0].step')
})

test('a command of a skill belongs to the step that runs it', () => {
  const run = savedRun()
  run.recordings[0]!.steps = [{ do: 'run', command: 'node jobs/remind.mjs --on 2027-03-04', deciding: true }]
  opens(run)
})

test('the same crash on both builds is a comparison', () => {
  const run = savedRun()
  for (const trace of run.attempts.slice(0, 4)) {
    trace.failures = [{ id: 'crash-' + trace.id, kind: 'exit', step: 1, details: 'The app stopped.', lastLines: [] }]
    trace.readings = []
    trace.eligible = false
  }
  run.readings = run.readings.filter(r => r.check !== 'once')
  const bug = run.cases.shift()!
  if (bug.answer !== 'broken') throw new Error('Expected a failure')
  run.oldBugs = [{ ...bug, old: true, heldBefore: false, restsOn: ['crash-night1', 'crash-night2'], before: ['crash-night0', 'crash-night3'] }]
  opens(run)
})

test('a repair keeps the searches and extension versions that found a failure', () => {
  const earlier = savedRun()
  const run = savedRun()
  const failing = { hash: hash('b'), folder: 'builds/failing/' + hash('b') }
  Object.assign(run, { id: '6', earlier: 'runs/5', fix: 'Remind Kim again', answer: 'could not check', searches: [] })
  run.builds.after.hash = hash('9')
  // The search that wrote this promise need not run again.
  run.expectations[2]!.sources[0]!.run = '5'
  const open = (item: Case, extensions?: Record<string, string>): Case => ({
    expectation: item.expectation, check: item.check, answer: 'could not check', reason: 'stopped', details: 'The case was stopped.', restsOn: [],
    ...(item.answer === 'broken' && { failing, previous: { run: '5', answer: 'broken' as const, failing: failing.hash, extensions } }),
  })
  run.cases = earlier.cases.map(item => open(item, { nightly: hash('c') }))
  opens(run, earlier)
  opens(run)
  const next = structuredClone(run)
  Object.assign(next, { id: '7', earlier: 'runs/6', extensions: [] })
  for (const { previous } of next.cases) if (previous) Object.assign(previous, { run: '6', answer: 'could not check' })
  run.extensions = []
  opens(next, run)
  const changed = structuredClone(run)
  changed.expectations[2]!.foundBy!.search = 'invented'
  refuses(changed, 'expectations[2].foundBy', earlier)
  for (const [repair, prior] of [[run, earlier], [next, run]] as const) {
    const wrong = structuredClone(repair)
    Object.assign(wrong.expectations[2]!.sources[0]!, { search: 'invented' })
    refuses(wrong, 'expectations[2].sources[0].search', prior)
  }
  // This is the version of another extension.
  run.cases[1]!.previous!.extensions = { nightly: hash('e') }
  refuses(run, 'cases[1].previous.extensions.nightly', earlier)
})
