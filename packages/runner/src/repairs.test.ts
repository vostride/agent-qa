import { mkdir, mkdtempDisposable, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { assess } from '@vostride/answers/attempts'
import { decide } from '@vostride/answers/verdict'
import { crashId, type Asked, type Recording } from '@vostride/protocol/cases'
import { parseRun, type Case, type Next, type Reading, type Run, type SavedExpectation, type Trace } from '@vostride/protocol/facts'
import { openFailure } from '@vostride/protocol/occasional'
import { Job, type Remaining } from '@vostride/protocol/session'
import { omittedStep } from '@vostride/protocol/timing'
import { bugs } from './extensions/bugs.ts'
import { brief, keepHistory, replaySaved, restore, type Replay, type Restored } from './repairs.ts'
import { render } from './report.ts'
import { sessionJobs } from './search/jobs.ts'
import { loadRun, startRun } from './store.ts'
import { submitCase, type AssessCase } from './tools/cases.ts'
import { validate } from './tools/proof.ts'
import { visits, type VisitOptions } from './tools/visits.ts'

const signal = new AbortController().signal
const request = '  Show all the lamps.\r\n'
const message = 'Keep the control panel up to date.'
const decision = { title: 'A lamp is off', words: '  The hall light stays off during the day.\n' }

async function panel() {
  const { path, remove } = await mkdtempDisposable(join(tmpdir(), 'lights-'))
  const before = join(path, 'before')
  const after = join(path, 'after')
  for (const name of [before, after]) await mkdir(name)
  await writeFile(join(before, 'app.js'), 'original\n')
  await writeFile(join(after, 'app.js'), 'change\n')
  function start(options: Partial<Asked> = {}, stop = signal) {
    const input = {
      version: 1, before: 'before', after: 'after', message, request: options.earlier ? undefined : request,
      recipe: { image: 'node:24', start: ['node', 'app.js'], ready: 'On' }, ...options,
    }
    return startRun(path, JSON.stringify(input), { before, after, earlier: options.earlier && join(path, options.earlier) }, stop)
  }
  return { start, path, before, after, [Symbol.asyncDispose]: remove }
}

type Store = Awaited<ReturnType<typeof startRun>>
function result({ id, builds }: Store): Run {
  return {
    version: 1, id, builds, input: 'asked.json', rules: 1, title: message, message, request,
    image: 'sha256:' + '1'.repeat(64), answer: 'could not check', elapsedMs: 5, listFinished: true, lastLook: true,
    decisions: [], expectations: [], recordings: [], attempts: [], readings: [], files: [], cases: [], warnings: [],
    questions: [], oldBugs: [], gaps: [], omissions: ['how it looks'],
  }
}

function lamp(id: string, ifBroken = decision.title): Recording {
  return {
    version: 1, expectation: id, ifBroken, people: { visitor: { javaScript: false } },
    steps: [{ as: 'visitor', do: 'request', method: 'GET', path: '/lamps/' + id, result: 'status' }],
    readings: { light: { as: 'visitor', result: 'status', field: 'body' } },
    checks: [{ id, reading: 'light', equals: 'true', kind: 'boolean' }],
  }
}

// In an input file each ID stands only once.
const supplied = (id: string) => ({ ...lamp(id), expectation: id + '-light' })

function record(run: Run, recording: Recording) {
  const id = recording.expectation
  run.expectations.push({
    version: 1, id, says: 'The light is on in the ' + id, writtenBy: 'hand', basis: 'current',
    sources: [{ from: 'request', words: 'Show all the lamps.' }],
  })
  run.recordings.push(recording)
}

function done(steps: number): Trace['steps'] {
  return Array.from({ length: steps }, (_, i) => ({ number: i + 1, result: { outcome: 'done' } }))
}

function observe(run: Run, recording: Recording, check: string, purpose: Trace['purpose'], value: unknown,
  { build = purpose === 'before' ? 'before' : 'after', control, failing }: Partial<Trace> = {}) {
  const id = 'r' + run.readings.length
  const attempt = { id: 'a' + id, purpose, ...(control && { control }) }
  const { expectation } = recording
  const reading: Reading = {
    id, attempt, expectation, check, build, person: 'visitor', place: '/lamps', record: '', field: ['body'],
    ...value === undefined ? { state: 'not read', reason: 'The response was incomplete.' }
      : { state: 'read', value: JSON.stringify(value) },
  }
  run.readings.push(reading)
  run.attempts.push({
    ...attempt, build, expectation, check, failing, readings: [id],
    steps: purpose === 'look' ? [] : done(recording.steps.length).filter(s => s.number !== omittedStep(recording.steps, control)),
  })
  return id
}

function play(run: Run, recording: Recording, value: unknown, tried = 2): Case {
  const check = recording.checks.find(c => !c.given)!.id
  const subject = { expectation: recording.expectation, check }
  const read = (purpose: Trace['purpose'], actual: unknown) => observe(run, recording, check, purpose, actual)
  const first = read('first', value)
  const original = read('before', true)
  if (value === true) return {
    ...subject, answer: 'works', restsOn: [first], before: [original], control: 'on an empty reading', failed: 0, tried: 1,
  }
  const again = read('again', value)
  const before = [original, read('before', true)]
  while (before.length < tried) {
    read('again', true)
    before.push(read('before', true))
  }
  return {
    ...subject, answer: 'broken', title: recording.ifBroken, old: false, restsOn: [first, again], before,
    failed: 2, tried, failing: run.builds.after,
  }
}

function confirm(run: Run, recording: Recording, word: 'real' | 'explained' | 'old' = 'real', value: unknown = false) {
  const expectation = recording.expectation
  const check = recording.checks[0]!.id
  run.expectations.find(e => e.id === expectation)!.writtenBy = 'session'
  const shown = [observe(run, recording, check, 'look', value)]
  if (word === 'old') {
    shown.push(observe(run, recording, check, 'look', value))
    run.readings.at(-1)!.build = 'before'
    run.attempts.at(-1)!.build = 'before'
  }
  run.validations = [{
    version: 1, expectation, check, build: 'after', old: word === 'old', because: 'The lamp ' + (value ? 'is on, but dimmed.' : 'stayed off.'),
    shown, proof: { readings: shown }, word: word === 'old' ? 'real' : word,
  }]
}

// What the search for a fix hears once the replay is over
const told = (fix: Restored, run: Run, remaining?: Remaining) =>
  brief(fix, decide({ ...run, ...fix.saved, introduced: [], accessibility: 'warning' }), remaining)

test('two repairs use three separate comparisons and only the accepted check stays out', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const kitchen = lamp('kitchen', 'The switch has no effect')
  const hall = lamp('hall')
  const attic = lamp('attic')
  for (const r of [kitchen, hall, attic]) {
    record(initial, r)
    initial.cases.push(play(initial, r, r === attic))
  }
  confirm(initial, kitchen)
  initial.answer = 'broken'
  await first.finish(initial)
  await writeFile(join(app.after, 'app.js'), 'partial\n')
  const fix = 'The kitchen switch is meant to do nothing.'
  const second = await app.start({ message: fix, earlier: 'runs/1', decisions: [decision] })
  const restored = await restore(second, signal)
  const partial = { ...result(second), ...restored.saved }
  const calls: string[] = []
  const replay: Replay = async ({ recording, previous }) => {
    calls.push(recording.expectation)
    return [play(partial, recording, previous.get(recording.expectation)?.answer === 'broken')]
  }
  await replaySaved(restored, replay)
  const heard = await told(restored, partial)
  expect(calls).toEqual(['kitchen', 'attic'])
  expect(heard?.working).toEqual(['The light is on in the kitchen'])
  expect(heard?.related.join(' ')).toContain('The switch has no effect')
  expect(heard?.diff).toContain('-change\n+partial')
  const words = await restored.registry.initial()
  expect(words.diff).toContain('-original\n+partial')
  Job.parse({ ...words, mode: 'discover', people: ['visitor'], seconds: 120, brief: heard })
  const repaired = await second.finish({ ...partial, ...restored.saved, answer: 'broken' })
  expect(repaired.cases[0]?.previous).toMatchObject({
    run: '1', answer: 'broken', actual: false, failed: 2, tried: 2, failing: first.builds.after.hash,
    confirmation: { run: '1', check: 'kitchen', word: 'real', readings: [initial.readings.at(-1)] },
  })
  expect(repaired.cases[1]?.previous).toEqual({ run: '1', answer: 'works', control: 'on an empty reading' })
  expect(repaired.accepted).toEqual([{ expectation: 'hall', check: 'hall', title: decision.title }])
  expect(repaired.readings.every(r => r.attempt.purpose !== 'look')).toBe(true)
  expect(render(repaired)).toContain('The hall light stays off')
  await rm(first.folder, { recursive: true })
  await writeFile(join(app.after, 'app.js'), 'complete\n')
  const third = await app.start({ earlier: 'runs/2', message: '' })
  const again = await restore(third, signal)
  const complete = { ...result(third), ...again.saved }
  await replaySaved(again, async ({ recording }) => [play(complete, recording, true)])
  expect((await told(again, complete))?.diff).toContain('-partial\n+complete')
  expect((await again.registry.initial()).diff).toContain('-original\n+complete')
  expect(again.saved.messages?.map(m => m.words)).toEqual([message, fix, ''])
  expect(again.saved.request).toBe(request)
  expect(again.saved.expectations[0]?.sources[0]?.run).toBe('1')
  expect(again.saved.decisions).toEqual([decision])
  expect(again.saved.cases.map(c => [c.check, c.previous?.failing])).toEqual([
    ['kitchen', first.builds.after.hash], ['attic', second.builds.after.hash],
  ])
  await rm(second.folder, { recursive: true })
  const saved = await third.finish({ ...complete, ...again.saved })
  expect(saved.cases[0]?.previous?.confirmation?.run).toBe('1')
  expect(await loadRun(third.folder)).toEqual(saved)
  for (const [i, source] of ['change\n', 'partial\n'].entries()) {
    expect(await readFile(join(third.folder, saved.cases[i]!.failing!.folder, 'app.js'), 'utf8')).toBe(source)
  }
})

test('the search for a fix hears what holds on the new build now, not what held in the run before', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const shed = lamp('shed')
  const better = { ...shed, checks: [{ ...shed.checks[0]!, id: 'better', replaces: 'shed' }] }
  const lamps: [recording: Recording, before?: boolean, now?: boolean][] = [
    [lamp('hall'), false, true], [lamp('attic'), true, true], [lamp('porch'), undefined, true],
    [lamp('cellar'), true, false], [lamp('loft'), true], [shed], [better, true, true],
  ]
  function show(run: Run, recording: Recording, value?: boolean): Case {
    if (value !== undefined) return play(run, recording, value)
    return {
      expectation: recording.expectation, check: recording.checks[0]!.id, restsOn: [],
      answer: 'could not check', reason: 'cannot be read', details: 'It was too dark to see the lamp.',
    }
  }
  for (const [recording, before] of lamps) {
    if (recording === better) initial.recordings.push(better)
    else record(initial, recording)
    initial.cases.push(show(initial, recording, before))
  }
  initial.expectations.find(e => e.id === 'shed')!.writtenBy = 'session'
  // These two handwritten cases had been offered for a replacement during a previous repair.
  for (const id of ['hall', 'loft']) {
    Object.assign(initial.expectations.find(e => e.id === id)!, { as: 'visitor', surface: 'api', setup: '', action: 'Read /lamps/' + id })
  }
  initial.replacements = [{ expectation: 'shed', check: 'better', answer: 'whole', why: 'It sees the same lamp from the garden.' }]
  await first.finish({ ...initial, answer: 'broken' })

  const second = await app.start({ earlier: 'runs/1' })
  const fix = await restore(second, signal)
  const next = { ...result(second), ...fix.saved }
  await replaySaved(fix, async ({ recording }) => {
    const [, , now] = lamps.find(([r]) => r.checks[0]!.id === recording.checks[0]!.id)!
    return [show(next, recording, now)]
  })
  const light = (room: string) => 'The light is on in the ' + room
  expect(await told(fix, next)).toMatchObject({
    working: ['hall', 'attic', 'porch', 'shed'].map(light), untried: [light('loft')],
    related: [expect.stringContaining(light('hall'))],
  })
  // What it gets with its checks is not named a second time.
  expect((await told(fix, next, { promises: [{ id: 'loft' }], missed: [] } as unknown as Remaining))?.untried).toEqual([])
})

test('one decision accepts the checks that broke together, leaving a later failure in the same case', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const hall = lamp('hall')
  for (const id of ['side', 'timer']) {
    hall.readings[id] = { as: 'visitor', result: 'status', field: 'body', pointer: '/' + id }
    hall.checks.push({ id, reading: id, equals: 'true', kind: 'boolean' })
  }
  record(initial, hall)
  initial.cases = hall.checks.map(c => play(initial, { ...hall, checks: [c] }, c.id === 'timer'))
  await first.finish({ ...initial, answer: 'broken' })

  const second = await app.start({ earlier: 'runs/1', decisions: [decision] })
  const fix = await restore(second, signal)
  const partial = { ...result(second), ...fix.saved }
  await replaySaved(fix, async ({ recording }) => recording.checks.map(c => play(partial, { ...recording, checks: [c] }, false)))
  const { progress, ...verdict } = decide({ ...partial, introduced: [], accessibility: 'warning' })
  const saved = await second.finish({ ...partial, ...verdict })
  expect(saved.decisions).toEqual([decision])
  expect(saved.accepted?.map(a => a.check)).toEqual(['hall', 'side'])
  expect(saved.cases).toMatchObject([{ check: 'timer', answer: 'broken' }])
  expect(render(saved).match(/^intended /gm)).toHaveLength(1)
  const incomplete = { ...saved, accepted: saved.accepted?.slice(0, 1) }
  expect(() => parseRun(JSON.stringify(incomplete), second.earlier)).toThrow('Missing checks')

  const timer = { title: decision.title, words: 'The timer is disabled in daylight too.' }
  const third = await app.start({ earlier: 'runs/2', decisions: [timer] })
  const next = await restore(third, signal)
  expect(next.pending).toEqual([])
  await third.finish({ ...result(third), ...next.saved })
  const reopened = await loadRun(third.folder)
  expect(reopened.decisions).toEqual([decision, timer])
  expect(reopened.accepted?.map(a => a.check)).toEqual(['hall', 'side', 'timer'])
  const inherited = { ...reopened, decisions: [decision] }
  expect(() => parseRun(JSON.stringify(inherited), saved)).toThrow('different finding')
  await expect(app.start({ earlier: 'runs/3', decisions: [timer] })).rejects.toThrow('leave out what was accepted before')
})

test('one decision accepts a bug in every case that showed it, and a case that breaks later needs its own', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const hall = lamp('hall')
  // A search can try the same promise again under the same title.
  const side = { ...lamp('side'), expectation: hall.expectation }
  record(initial, hall)
  initial.recordings.push(side)
  for (const room of ['attic', 'office']) record(initial, lamp(room))
  initial.cases = initial.recordings.map(r => play(initial, r, r.expectation === 'office'))
  await first.finish({ ...initial, answer: 'broken' })

  const second = await app.start({ earlier: 'runs/1', decisions: [decision] })
  const fix = await restore(second, signal)
  const next = { ...result(second), ...fix.saved }
  await replaySaved(fix, async ({ recording }) => [play(next, recording, false)])
  const { progress, ...verdict } = decide({ ...next, introduced: [], accessibility: 'warning' })
  await second.finish({ ...next, ...verdict })
  const saved = await loadRun(second.folder)
  expect(saved.accepted?.map(a => a.check).toSorted()).toEqual(['attic', 'hall', 'side'])
  expect(saved.cases).toMatchObject([{ check: 'office', answer: 'broken' }])
  expect(render(saved).match(/^intended /gm)).toHaveLength(1)
})

test('different checks can receive separate decisions with the same title on successive repairs', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  for (const room of ['hall', 'attic', 'office']) {
    const r = lamp(room)
    record(initial, r)
    initial.cases.push(play(initial, r, room !== 'hall'))
  }
  await first.finish({ ...initial, answer: 'broken' })

  const second = await app.start({ earlier: 'runs/1', decisions: [decision] })
  const fix = await restore(second, signal)
  const partial = { ...result(second), ...fix.saved }
  await replaySaved(fix, async ({ recording }) => [play(partial, recording, recording.expectation !== 'attic')])
  await second.finish({ ...partial, ...fix.saved, answer: 'broken' })

  const attic = { title: decision.title, words: 'The attic light stays off while the door is shut.' }
  const third = await app.start({ earlier: 'runs/2', decisions: [attic] })
  const next = await restore(third, signal)
  const last = { ...result(third), ...next.saved }
  await replaySaved(next, async ({ recording }) => [play(last, recording, false)])
  await third.finish({ ...last, ...next.saved, answer: 'broken' })
  const saved = await loadRun(third.folder)
  expect(saved.decisions).toEqual([decision, attic])
  expect(saved.accepted?.map(a => a.check)).toEqual(['hall', 'attic'])
  expect(saved.cases).toMatchObject([{ check: 'office', answer: 'broken' }])
  expect(render(saved)).toContain(attic.words)
  expect(render(saved)).toContain(decision.words.trim())
})

test('a decision needs the exact title of an earlier finding, and the repair needs the original request and build', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  for (const name of ['office', 'hall']) {
    const r = lamp(name)
    record(initial, r)
    initial.cases.push(play(initial, r, false))
  }
  initial.answer = 'broken'
  await first.finish(initial)
  const earlier = 'runs/1'
  for (const title of [decision.title.toLowerCase(), 'Other']) {
    await expect(app.start({ earlier, decisions: [decision, { ...decision, title }] })).rejects.toThrow('no bug called “' + title)
  }
  await expect(app.start({ earlier, decisions: [decision, decision] })).rejects.toThrow(/Duplicate decision/)
  await expect(app.start({ earlier, request: request.trim() })).rejects.toThrow(/original request/)
  await writeFile(join(app.before, 'app.js'), 'edited')
  await expect(app.start({ earlier })).rejects.toThrow(/original build has changed/)
  expect(await readdir(join(app.path, 'runs'))).toEqual(['1'])
})

test('keep setup and siblings, then play a supplied case of the same name before the search', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const r = lamp('hall')
  r.checks.unshift({ id: 'present', reading: 'light', given: true, equals: 'true' })
  r.checks.push({ id: 'timer', reading: 'light', equals: 'on' })
  record(initial, r)
  initial.cases.push(play(initial, r, false))
  await first.finish({ ...initial, answer: 'broken' })
  const second = await app.start({
    earlier: 'runs/1', decisions: [decision], message: '',
    cases: [{
      expectation: { id: 'hall', version: 1, says: 'Check the basement.', sources: [{ from: 'request', words: request.trim() }] },
      recording: { ...lamp('timer'), expectation: 'hall' },
    }],
  })
  const fix = await restore(second, signal)
  const search = vi.fn()
  const seen: string[][] = []
  await replaySaved(fix, async ({ recording }) => {
    expect(search).not.toHaveBeenCalled()
    seen.push(recording.checks.map(c => c.id))
    if (seen.length === 1) throw new Error('The browser closed.')
    return []
  })
  search()
  expect(search).toHaveBeenCalledOnce()
  expect(seen).toEqual([['present', 'hall', 'timer'], ['c1']])
  expect(fix.saved.recordings[0]).toEqual(r)
  expect(fix.saved.cases).toMatchObject([
    { check: 'hall', answer: 'could not check' },
    { check: 'timer', answer: 'could not check', details: 'The browser closed.', remedy: 'Repeat the verification.' },
    { check: 'c1', answer: 'could not check', details: 'The replay returned no result for this check.', remedy: 'Repeat the verification.' },
  ])
  expect(fix.saved.cases[2]?.expectation).not.toBe('hall')
  expect(fix.saved.listFinished).toBe(false)
  expect(fix.saved.lastLook).toBe(false)
  await second.finish({ ...result(second), ...fix.saved })
})

test('a case that is still in the input file is not a second one, so what was accepted in it stays accepted', async () => {
  await using app = await panel()
  const own = (id: string) => ({
    expectation: {
      version: 1 as const, id: id + '-light', says: 'The light is on in the ' + id,
      sources: [{ from: 'request' as const, words: request.trim() }],
    },
    recording: supplied(id),
  })
  const cases = [own('hall'), own('attic')]
  const first = await app.start({ cases })
  const { saved } = await restore(first, signal)
  const initial = { ...result(first), ...saved }
  record(initial, lamp('cellar'))
  initial.expectations.at(-1)!.writtenBy = 'session'
  initial.cases = initial.recordings.map(r => play(initial, r, r.checks[0]!.id !== 'hall'))
  await first.finish({ ...initial, answer: 'broken' })

  const changed = own('porch')
  changed.expectation.says = cases[1]!.expectation.says
  const second = await app.start({ earlier: 'runs/1', cases: [...cases, changed, own('cellar')], decisions: [decision], message: '' })
  const fix = await restore(second, signal)
  // What a session has written needs a second reader. The same case by hand doesn't, so it plays as well.
  expect(fix.pending.map(p => p.recording.checks[0]!.id)).toEqual(['attic', 'cellar', 'porch', 'c1'])
  expect(fix.saved.expectations.map(e => e.writtenBy)).toEqual(['hand', 'hand', 'session', 'hand', 'hand'])
})

test('a repeated case keeps its earlier evidence and checks the new words of a fix', async () => {
  await using app = await panel()
  const says = 'The light in the hall stays on.'
  await writeFile(join(app.before, 'README.md'), says)
  const entry = { version: 1 as const, id: 'hall-light', says }
  const recording = supplied('hall')
  const first = await app.start({ cases: [{
    expectation: { ...entry, sources: [{ from: 'before', file: 'README.md', line: 1, through: 1, words: says }] }, recording,
  }] })
  const { saved } = await restore(first, signal)
  await first.finish({ ...result(first), ...saved })
  const repair = (words: string) => app.start({
    earlier: 'runs/1', message: says, cases: [{ expectation: { ...entry, sources: [{ from: 'fix', words }] }, recording }],
  })
  const fix = await restore(await repair(says), signal)
  expect(fix.pending).toHaveLength(1)
  expect(fix.saved.expectations).toMatchObject([{
    basis: 'current', sources: [{ from: 'before', run: '1' }, { from: 'fix', run: '2' }],
  }])
  await expect(restore(await repair('The lamp stays off.'), signal)).rejects.toThrow(/complete sentence/)
})

test('a stop keeps the intermittent failure, the unmeasured promise and the missing coverage for the next repair', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const lamp1 = lamp('deck')
  const lamp2 = lamp('porch')
  for (const r of [lamp1, lamp2]) record(initial, r)
  initial.cases.push(play(initial, lamp1, null, 5), play(initial, lamp2, ''))
  confirm(initial, lamp1)
  const speed = 'The lights respond faster.'
  initial.expectations.push({ ...initial.expectations[0]!, id: 'speed', says: speed })
  initial.gaps.push({ expectation: 'speed', reason: 'cannot measure', details: speed, remedy: 'Time the switch.', untried: [speed] })
  const missed = { from: 'message' as const, words: message }
  initial.coverage = { diffRead: true, irrelevant: false, gaps: [missed] }
  await first.finish({ ...initial, answer: 'broken' })

  const stop = new AbortController()
  const second = await app.start({ earlier: 'runs/1', message: '' }, stop.signal)
  const partial = await restore(second, stop.signal)
  const replay = vi.fn(async () => {
    stop.abort()
    throw stop.signal.reason
  })
  await replaySaved(partial, replay)
  expect(replay).toHaveBeenCalledOnce()
  expect(partial.saved.cases.map(c => c.previous?.actual)).toEqual([null, ''])
  expect(partial.saved.cases.every(c => c.answer === 'could not check' && c.reason === 'stopped')).toBe(true)
  expect(partial.saved.gaps).toEqual(initial.gaps)
  expect(partial.saved.coverage).toEqual({ diffRead: false, irrelevant: false, gaps: [{ ...missed, run: '1' }] })
  await second.finish({ ...result(second), ...partial.saved, stop: 'stopped' })
  await rm(first.folder, { recursive: true })

  await writeFile(join(app.after, 'app.js'), 'fix\n')
  const third = await app.start({ earlier: 'runs/2', message: '' })
  const next = await restore(third, signal)
  const last = { ...result(third), ...next.saved }
  const controls: string[] = []
  await replaySaved(next, async input => {
    play(last, input.recording, true)
    for (const attempt of assess(input, last).next) {
      if ('purpose' in attempt && attempt.purpose === 'control' && attempt.failing) {
        controls.push(attempt.failing)
        observe(last, input.recording, 'deck', 'control', controls.length === 5, attempt)
      }
    }
    return assess(input, last).cases
  })
  expect(controls).toEqual(Array.from({ length: 5 }, () => first.builds.after.hash))
  expect(next.saved.cases[0]?.previous).toMatchObject({
    run: '2', answer: 'could not check', failing: first.builds.after.hash, failed: 2, tried: 5, actual: null,
    confirmation: { run: '1', check: 'deck' },
  })
  expect(await told(next, last)).toMatchObject({ working: ['The light is on in the porch'], untried: ['The light is on in the deck', speed] })
  expect(next.saved.coverage?.gaps).toMatchObject([missed])
  expect(next.saved.cases[0]).toMatchObject({ answer: 'could not check', reason: 'never failed', failing: { hash: first.builds.after.hash } })
  await third.finish({ ...last, ...next.saved })
})

test.each(['the same step', 'different steps'])('one crash on both builds at %s keeps controls on the build with the wrong value', async where => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const recording = lamp('porch')
  recording.steps.unshift({ as: 'visitor', do: 'open', path: '/' })
  record(initial, recording)
  initial.cases.push(play(initial, recording, false, 5))
  confirm(initial, recording)
  await first.finish({ ...initial, answer: 'broken' })

  await writeFile(join(app.after, 'app.js'), 'partial\n')
  const second = await app.start({ earlier: 'runs/1' })
  const repair = await restore(second, signal)
  const partial = { ...result(second), ...repair.saved }
  for (const build of ['after', 'before'] as const) {
    const step = build === 'before' && where === 'different steps' ? 1 : 2
    partial.attempts.push({
      id: build, purpose: build === 'after' ? 'first' : 'before', build, expectation: 'porch', check: 'porch',
      steps: done(step), readings: [],
      failures: [{ id: 'busy-' + build, kind: 'response', step, status: 503, place: '/lamps/porch', details: 'Busy' }],
    })
    for (let i = 0; i < 4; i++) observe(partial, recording, 'porch', build === 'after' ? 'again' : 'before', true)
  }
  await replaySaved(repair, async input => assess(input, partial).cases)
  expect(partial.cases).toMatchObject([{ answer: 'could not check', old: where === 'the same step', failed: 1, tried: 5 }])
  await second.finish(partial)

  await writeFile(join(app.after, 'app.js'), 'fixed\n')
  const third = await app.start({ earlier: 'runs/2' })
  const next = await restore(third, signal)
  const last = { ...result(third), ...next.saved }
  const hash = first.builds.after.hash
  await replaySaved(next, async input => {
    play(last, recording, true)
    for (const trial of assess(input, last).next) {
      if ('purpose' in trial && trial.purpose === 'control' && trial.failing) {
        observe(last, recording, 'porch', 'control', trial.failing !== hash, trial)
      }
    }
    return assess(input, last).cases
  })
  const saved = await third.finish(last)
  const controls = saved.attempts.filter(t => t.purpose === 'control')
  expect(controls.map(t => t.failing)).toEqual(Array.from({ length: 5 }, () => hash))
  expect(saved.cases).toMatchObject([{
    answer: 'works', previous: { actual: false, failed: 2, tried: 5, failing: hash, confirmation: { run: '1' } },
  }])
  expect(render(saved)).toContain('In an earlier run it was false, now true')
})

test.each(['stopped', 'broken', 'passing'])('one failure in five needs five controls after a %s run', async answer => {
  await using app = await panel()
  const original = await app.start()
  const start = result(original)
  const recording = lamp('desk')
  record(start, recording)
  const expectation = start.expectations[0]!
  expectation.writtenBy = 'session'
  if (answer === 'broken') {
    start.cases.push(play(start, recording, false))
    confirm(start, recording)
    start.answer = 'broken'
  } else if (answer === 'passing') start.cases.push(play(start, recording, true))
  else {
    observe(start, recording, 'desk', 'first', null)
    start.stop = 'stopped'
    start.cases = assess({ expectation, recording }, start).cases
    expect(start.cases).toMatchObject([{ answer: 'could not check', failed: 1, tried: 1 }])
  }
  await original.finish(start)

  await writeFile(join(app.after, 'app.js'), 'partial\n')
  const first = await app.start({ earlier: 'runs/1' })
  const resumed = await restore(first, signal)
  const initial = { ...result(first), ...resumed.saved }
  for (let i = 0; i < 5; i++) {
    observe(initial, recording, 'desk', i ? 'again' : 'first', i !== 0)
    observe(initial, recording, 'desk', 'before', true)
  }
  await replaySaved(resumed, async input => assess(input, initial).cases)
  expect(resumed.saved.cases).toMatchObject([{ answer: 'could not check', failed: 1, tried: 5 }])
  await first.finish({ ...initial, ...resumed.saved })

  await writeFile(join(app.after, 'app.js'), 'fixed\n')
  const second = await app.start({ earlier: 'runs/2' })
  const fix = await restore(second, signal)
  const current = { ...result(second), ...fix.saved }
  const controls: string[] = []
  await replaySaved(fix, async input => {
    play(current, input.recording, true)
    for (const trial of assess(input, current).next) {
      if ('purpose' in trial && trial.purpose === 'control' && trial.failing) {
        controls.push(trial.failing)
        observe(current, input.recording, 'desk', 'control', false, trial)
      }
    }
    return assess(input, current).cases
  })
  const hash = first.builds.after.hash
  expect(controls).toEqual(Array.from({ length: 5 }, () => hash))
  await second.finish({ ...current, ...fix.saved })
  await rm(first.folder, { recursive: true })
  const { cases } = await loadRun(second.folder)
  expect(cases).toMatchObject([{
    answer: 'works', previous: { answer: 'could not check', actual: false, failed: 1, tried: 5, failing: hash },
  }])
  expect(cases[0]!.previous!.established).toBe(answer === 'broken' ? true : undefined)

  const third = await app.start({ earlier: 'runs/3' })
  const next = await restore(third, signal)
  const last = { ...result(third), ...next.saved }
  await replaySaved(next, async input => {
    play(last, input.recording, false)
    return assess(input, last).cases
  })
  const [item] = next.saved.cases
  expect(item?.previous?.confirmation?.run).toBe(answer === 'broken' ? '1' : undefined)
  expect(item?.next ?? []).toEqual(answer === 'broken' ? [] : [{ ask: 'second look' }])
})

test.each(['read', 'not read'])('a single crash survives a blocked replay when the final retry was %s', async state => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const recording = lamp('desk')
  record(initial, recording)
  const expectation = initial.expectations[0]!
  expectation.basis = 'idea'
  expectation.sources = []
  initial.attempts.push({
    id: 'first', purpose: 'first', build: 'after', expectation: 'desk', check: 'desk', steps: [], readings: [],
    failures: [{ id: 'crash', kind: 'exit', details: 'The app exited.', lastLines: [] }],
  })
  const restsOn = ['crash']
  for (let i = 0; i < 5; i++) {
    if (i === 4 && state === 'not read') restsOn.push(observe(initial, recording, 'desk', 'again', undefined))
    else if (i) observe(initial, recording, 'desk', 'again', true)
    observe(initial, recording, 'desk', 'before', true)
  }
  const tried = state === 'read' ? 5 : 4
  initial.cases = assess({ expectation, recording }, initial).cases
  expect(initial.cases).toMatchObject([{ answer: 'could not check', restsOn, failed: 1, tried }])
  await first.finish(initial)
  const second = await app.start({ earlier: 'runs/1' })
  const fix = await restore(second, signal)
  const saved = await second.finish({ ...result(second), ...fix.saved, stop: 'out of time' })
  expect(saved.cases[0]?.previous).toMatchObject({ crash: true, failed: 1, tried, failing: first.builds.after.hash })
})

// What the checks of a recording show in one attempt. Those without a value of their own hold.
// A stuck attempt can't take its first step. An address answers with 503.
type Answer = boolean | 'dimmed' | 'stuck' | 'exit' | 'down' | boolean[] | 502 | 503 | `/${string}`
const both: Answer[] = [false, 503, 503, false, false]
const crashes: Answer[] = [503, true, 503, true, true]
const outage = { title: '/lamps/porch answered with status 503', words: 'It restarts at noon.' }
const gateway = { title: '/lamps/porch answered with status 502', words: 'The gateway restarts too.' }
const porchError = crashId('porch', outage.title)

function twoChecks(): Recording {
  const recording = lamp('porch')
  recording.checks.push({ ...recording.checks[0]!, id: 'glow' })
  return recording
}

function correction(replaces: string) {
  const recording = lamp('porch')
  recording.checks[0]!.replaces = replaces
  return recording
}

function* inTurn(answers: Answer[]) {
  for (;;) yield* answers
}

// Plays what each assessment asks for, then saves the run and opens it again for the next repair.
// A build goes on with its answers when it comes back as a control. Without any the replay fails.
// In place of answers, the number of an earlier build tests that one again.
function repairs(
  app: Awaited<ReturnType<typeof panel>>, recordings = [lamp('porch')],
  { basis = 'current', writtenBy = 'hand' }: Partial<Pick<SavedExpectation, 'basis' | 'writtenBy'>> = {},
) {
  const builds = new Map<string, Iterator<Answer>>()
  let earlier: Run | undefined
  return async (answers: Answer[] | number, {
    old = [true], omitted = [false], omittedBefore = [false], environment = {}, decisions, reader, corrections = [], review = 'whole',
  }: {
    old?: Answer[], omitted?: Answer[], omittedBefore?: Answer[], environment?: Record<string, string>, decisions?: Asked['decisions'],
    reader?: 'real' | 'explained' | 'old', corrections?: Recording[], review?: 'whole' | 'less' | 'missing',
  } = {}) => {
    const given = typeof answers === 'number' ? undefined : answers
    await writeFile(join(app.after, 'app.js'), 'build ' + (given ? builds.size : answers) + '\n')
    const recipe: Asked['recipe'] = { image: 'node:24', start: ['node', 'app.js'], environment, ready: 'On', people: {}, startData: {} }
    const store = await app.start({ recipe, ...(earlier && { earlier: 'runs/' + earlier.id, decisions }) })
    const restored = await restore(store, signal)
    // The history of a correction looks up in the saved run what a second reader has said.
    const run: Run = Object.assign(restored.saved, { ...result(store), ...restored.saved })
    const original = inTurn(old)
    // Without the deciding step the lamp stays off.
    const skipping = { before: inTurn(omittedBefore), after: inTurn(omitted) }
    if (given) builds.set(store.builds.after.hash, inTurn(given))
    async function replay(input: Parameters<typeof assess>[0]) {
      if (given?.length === 0) throw new Error('The browser closed.')
      const { recording } = input
      const { expectation } = recording
      const check = recording.checks[0]!.id
      for (;;) {
        const { cases, next } = assess(input, run)
        const trials = next.filter(n => 'purpose' in n)
        if (!trials.length) return cases
        for (const { purpose, build, ...trial } of trials) {
          const failing = 'failing' in trial ? trial.failing : undefined
          const source = 'control' in trial && build !== 'failing' ? skipping[build]
            : build === 'before' ? original : builds.get(failing ?? store.builds.after.hash)!
          const answer = source.next().value as Answer
          const place = typeof answer === 'string' && answer.startsWith('/') ? answer : undefined
          if (answer === 'stuck') {
            const details = 'That lamp is already on.'
            run.attempts.push({
              ...trial, id: answer + run.attempts.length, purpose, build, expectation, check, readings: [], eligible: false,
              steps: [{ number: 'control' in trial && omittedStep(recording.steps, trial.control) === 1 ? 2 : 1, result: { outcome: 'not sent', because: details } }],
              reason: 'does not fit', details,
            })
          } else if (answer === 'down') {
            const id = answer + run.attempts.length
            const attempt = { id, purpose, ...('control' in trial && { control: trial.control }) }
            run.attempts.push({
              ...trial, id, purpose, build, expectation, check, readings: [], steps: [], eligible: false, reason: 'does not start', details: 'The app ended.',
              stop: { id: id + '-stop', attempt, build, stage: 'start', cause: 'app', command: ['node', 'app.js'], lastLines: [] },
            })
          } else if (typeof answer !== 'number' && answer !== 'exit' && !place) {
            const [value, ...others] = [answer].flat()
            observe(run, recording, check, purpose, value, { build, ...trial })
            const reading = run.readings.at(-1)!
            for (const [i, { id }] of recording.checks.slice(1).entries()) {
              const other = { ...reading, id: reading.id + id, check: id, value: JSON.stringify(others[i] ?? true) } as Reading
              run.readings.push(other)
              run.attempts.at(-1)!.readings.push(other.id)
            }
          } else {
            const id = 'busy' + run.attempts.length
            const error = { id: id + '-error', details: 'Unavailable.' }
            run.attempts.push({
              ...trial, id, purpose, build, expectation, check, steps: [], readings: [],
              eligible: false, reason: 'effect unknown', details: error.details,
              failures: [answer === 'exit' ? { ...error, kind: 'exit', exitCode: 1, lastLines: [] }
                : { ...error, kind: 'response', status: place ? 503 : answer as number, place: place ?? '/lamps/porch' }],
            })
          }
        }
      }
    }
    if (earlier) await replaySaved(restored, replay)
    else {
      record(run, recordings[0]!)
      run.recordings.push(...recordings.slice(1))
      const expectation = Object.assign(run.expectations[0]!, { basis, writtenBy })
      for (const recording of recordings) {
        const results = await replay({ expectation, recording })
        // A crash alone leaves the other checks without a result.
        for (const { id } of recording.checks) if (!results.some(c => c.check === id)) results.push({
          expectation: expectation.id, check: id, answer: 'could not check', restsOn: [], details: 'The recording did not finish.', reason: 'not settled',
        })
        run.cases.push(...results)
      }
    }
    if (reader) {
      const recording = recordings.at(-1)!
      const cited = run.cases.find(c => c.check === recording.checks[0]!.id)?.restsOn[0]
      const shown = run.readings.find(r => r.id === cited)
      confirm(run, recording, reader, shown?.state === 'read' ? JSON.parse(shown.value) : undefined)
    }
    if (corrections.length) {
      const entry = { ...run.expectations[0]!, as: 'visitor', surface: 'api' as const }
      const job: Job = { mode: 'discover', people: ['visitor'], seconds: 120, ...await restored.registry.initial() }
      const assessCase: AssessCase = async input => {
        const cases = await replay({ ...input, previous: restored.previousFor(input.recording) })
        const holds = cases.every(c => c.answer === 'works')
        if (holds && review !== 'missing') {
          for (const check of input.recording.checks) if (check.replaces) {
            ;(run.replacements ??= []).push({ expectation: entry.id, check: check.id, answer: review, why: 'It is the same lamp.' })
          }
        }
        return { cases }
      }
      const options = {
        ...restored, saved: run, run: store, job, signal, image: run.image, seed: undefined, assessCase, assessVisit: vi.fn(),
        worker: { call: vi.fn(), pairs: new Map() },
      }
      const issued = new Set(run.cases.flatMap(c => c.check ?? openFailure(c) ?? []))
      for (const recording of corrections) {
        const sent = submitCase(options, visits(options), entry, issued, { recording }, signal)
        if (!given || given.length) await sent
        else await expect(sent).rejects.toThrow('The browser closed.')
      }
    }
    const covered = Map.groupBy(run.readings, r => r.expectation!).entries()
      .map(([expectation, list]) => ({ expectation, restsOn: list.map(r => r.id) })).toArray()
    Object.assign(run, { listFinished: true, lastLook: true, coverage: { diffRead: true, irrelevant: false, gaps: [], covered } })
    const { progress, ...verdict } = decide({ ...run, introduced: [], accessibility: 'warning' })
    keepHistory(restored, verdict.cases)
    await store.finish({ ...run, ...verdict })
    return earlier = await loadRun(store.folder)
  }
}

function afterRooms(replaces: string) {
  const recording = lamp('porch')
  recording.steps.unshift({ as: 'visitor', do: 'request', method: 'GET', path: '/rooms', result: 'rooms' })
  recording.checks[0]!.replaces = replaces
  return recording
}

test.each(['porch', porchError])('a reviewed replacement of %s proves the crash is gone and the next repair stays clear', async replaces => {
  await using app = await panel()
  const check = repairs(app)
  const together = replaces !== 'porch'
  const first = await check([...(together ? both : [...crashes, ...Array<boolean>(10).fill(true)]), 503, 503, 503, 503, 503])
  expect(first.answer).toBe('broken')
  const open = await check([true])
  expect(open.answer).toBe('could not check')
  expect(render(open)).toContain('“/lamps/porch answered with status 503” five times')
  const fixed = await check([true], { corrections: [afterRooms(replaces)] })
  expect(fixed.answer).toBe('works')
  const matching = fixed.attempts.filter(t => t.check === 'c1' && t.failing === first.builds.after.hash)
  expect(matching).toHaveLength(5)
  const correction = fixed.cases.find(c => c.check === 'c1')!
  expect(correction).toMatchObject({
    answer: 'works', control: 'on the failing build', previous: { crash: true, tried: 5, failed: 2, run: '2' },
  })
  expect(correction.restsOn.slice(1).toSorted()).toEqual(matching.map(t => t.failures![0]!.id).toSorted())
  if (together) expect(fixed.cases.find(c => c.check === 'porch')?.previous?.actual).toBe(false)
  expect((await check([true])).answer).toBe('works')
  const changed = await check([true, false, false])
  expect(changed.cases).toMatchObject([{ check: 'c1', failed: 2 }, { check: 'porch', answer: 'works' }])
  expect((await check([true])).cases.every(c => c.check)).toBe(true)
})

test('an error that a replacement has settled begins anew when it comes back beside a wrong value', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check([...crashes, true, true, true, true, true, 503, 503, 503, 503, 503])
  expect((await check([true], { corrections: [afterRooms('porch')] })).answer).toBe('works')
  const { cases } = await check(both)
  expect(cases.map(c => [c.check, c.title, c.failed, c.previous?.crash])).toEqual([
    [undefined, outage.title, 2, undefined], [undefined, outage.title, 2, undefined],
    ['c1', decision.title, 3, undefined], ['porch', decision.title, 3, undefined],
  ])
})

test('an unconfirmed new value on a replacement keeps the original crash for the next repair', async () => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check([...both, 503, 503, 503, 503, 503])
  await check([true, false, false], { corrections: [afterRooms(porchError)] })
  const fixed = await check([true])
  expect(fixed.cases.find(c => c.check === 'c1')?.previous).toMatchObject({
    crash: true, crashTitle: '/lamps/porch answered with status 503', failing: first.builds.after.hash,
  })
})

test.each(['less', 'missing'] as const)('a crash stays open if the replacement review is %s', async review => {
  await using app = await panel()
  const check = repairs(app)
  await check([...both, 503, 503, 503, 503, 503])
  const repair = await check([true], { corrections: [afterRooms(porchError)], review })
  expect(repair).toMatchObject({ answer: 'could not check', cases: [
    { answer: 'could not check', previous: { check: 'porch', crash: true } },
    { answer: 'works', check: 'c1' }, { answer: 'works', check: 'porch' },
  ] })
})

test('a replacement that reproduces the crash does not settle the wrong value beside it', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check([...both, 503, 503, 503, 503, 503])
  const repair = await check([false, false, true], { corrections: [afterRooms(porchError)] })
  expect(repair).toMatchObject({ answer: 'broken', cases: [
    { answer: 'works', check: 'c1', previous: { crash: true } },
    { answer: 'broken', check: 'porch', previous: { actual: false } },
  ] })
})

// The controls of one case on the build that crashed.
const controls = (...answers: Answer[]) => Array.from({ length: 5 }, (_, i) => answers[i] ?? answers.at(-1)!)

test('a case that meets its own crash every time leaves nothing to show for a replacement that missed it', async () => {
  await using app = await panel()
  const check = repairs(app)
  const once = controls(503, true)
  await check([...crashes, ...once, ...once, ...controls(503), ...once])
  expect(await check([true], { corrections: [afterRooms('porch')] })).toMatchObject({
    answer: 'could not check', cases: [{ check: 'c1', answer: 'could not check' }, { check: 'porch', answer: 'could not check' }],
  })
  expect(await check([true])).toMatchObject({ answer: 'works', gaps: [], cases: [{ check: 'porch', answer: 'works' }] })
  expect((await check([true])).answer).toBe('works')
})

test('after a different outage, a case that meets its first crash every time still settles it for a replacement', async () => {
  await using app = await panel()
  const check = repairs(app)
  const once = controls(503, true)
  await check([...crashes, ...once, ...once, ...controls(503), ...once])
  await check([502])
  const crash = { check: 'porch', crashTitle: outage.title }
  expect(await check([true], { corrections: [afterRooms(porchError)] })).toMatchObject({ answer: 'could not check', cases: [
    { answer: 'could not check', previous: crash }, { check: 'c1', answer: 'could not check' }, { check: 'porch', answer: 'works' },
  ] })
  expect(await check([true])).toMatchObject({
    answer: 'works', gaps: [], cases: [{ answer: 'works', previous: crash }, { check: 'porch', answer: 'works' }],
  })
  expect((await check([true])).answer).toBe('works')
})

test('a reviewed replacement can prove its own intermittent crash fixed after another outage', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check([...crashes, ...controls(true), ...controls(503)])
  expect((await check([true], { corrections: [afterRooms('porch')] })).answer).toBe('works')

  // Only the case that visits the rooms first meets the new outage.
  const miss = controls(503, true)
  const again = await check([true, ...crashes, ...miss, ...miss, ...controls(503), ...miss])
  expect(again.cases.find(c => c.check === 'c1')).toMatchObject({ title: outage.title, failed: 2, tried: 5 })
  await check([true, 502, 502])
  const retry = correction(crashId('c1', outage.title))
  expect((await check([true], { corrections: [retry] })).answer).toBe('could not check')
  const fixed = await check([true])
  expect(fixed.attempts.filter(t => t.check === 'c1' && t.failing === again.builds.after.hash)).toHaveLength(5)
  expect(fixed).toMatchObject({ answer: 'works', gaps: [] })
})

test('a case that meets its crash every time settles it after a fix that nobody could compare', async () => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check([...crashes, ...controls(503)])
  expect(await check([false], { old: ['exit'] })).toMatchObject({ answer: 'could not check', cases: [
    { answer: 'could not check', previous: { check: 'porch' } }, { check: 'porch', answer: 'could not check', failed: 2 },
  ] })
  const fixed = await check([true])
  expect(fixed).toMatchObject({ answer: 'works', gaps: [], cases: [
    { answer: 'works', control: 'on the failing build' }, { check: 'porch', answer: 'works' },
  ] })
  expect(bugs(fixed, ticketsFor(first)).fixed).toEqual([outage.title])
})

test.each<[string, Answer[], Answer[], 'whole' | 'missing']>([
  ['has worked after a later failing build', [...controls(true), ...controls(true), ...controls(503)], [true, 503, 503, 503], 'whole'],
  ['nobody has reviewed', [...controls(true), ...controls(503), ...controls(true), ...controls(503)], [true], 'missing'],
])('a replacement that %s can still settle the crash', async (_reason, answers, second, review) => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check([...crashes, ...answers])
  await check(second, { corrections: [afterRooms('porch')], review })
  const fixed = await check([true], { corrections: [afterRooms('porch')] })
  expect(fixed).toMatchObject({ answer: 'works', gaps: [], cases: [{ check: 'c1' }, { check: 'c2', control: 'on the failing build' }] })
  expect(fixed.attempts.filter(t => t.check === 'c2' && t.failing === first.builds.after.hash)).toHaveLength(5)
})

test.each<[string, Answer[]]>([
  ['once', controls(503, true)], ['twice', crashes],
])('a crash that one correction met %s in five tries stays open although an easier one passed', async (_times, met) => {
  await using app = await panel()
  const check = repairs(app, undefined, { writtenBy: 'session' })
  const easier = correction('porch')
  easier.steps = [{ as: 'visitor', do: 'request', method: 'GET', path: '/lights/porch', result: 'status' }]
  // The first case can't be played. On each repair its correction still crashes only now and then. The last one does every time.
  await check(['stuck', ...met, true, ...met, ...met, ...controls(503)], { corrections: [correction('porch'), easier] })
  expect(await check(['stuck', true, true])).toMatchObject({ answer: 'could not check', cases: [
    { check: 'c1', answer: 'could not check', previous: { crash: true, tried: 5 } }, { check: 'c2', answer: 'works' },
  ] })
  expect((await check(['stuck', true, true, true], { corrections: [afterRooms('c1')] })).answer).toBe('works')
})

test('reproducing a crash does not settle a wrong value seen once by another correction', async () => {
  await using app = await panel()
  const check = repairs(app, undefined, { writtenBy: 'session' })
  const other = correction('porch')
  other.steps = [{ as: 'visitor', do: 'request', method: 'GET', path: '/lights/porch', result: 'status' }]
  // Both corrections pass on replay. Only the recording that opens the rooms first reproduces the crash.
  await check(['stuck', ...crashes, ...controls(false, true), ...controls(true), ...controls(true), ...controls(503)], {
    corrections: [correction('porch'), other],
  })
  const fix = await check(['stuck', true, true, true], { corrections: [afterRooms('c1')] })
  expect(fix).toMatchObject({ answer: 'could not check', cases: [
    { check: 'c2', answer: 'could not check', previous: { actual: false, failed: 1, tried: 5 } },
    { check: 'c3', answer: 'works', control: 'on the failing build', previous: { crash: true } },
  ] })
})

test.each<[string, Answer[], Run['answer']]>([
  ['the new case gets only 503s', [true, 503, 503], 'broken'],
  ['the browser closes', [], 'could not check'],
])('an unfinished correction keeps the earlier failure when %s', async (_problem, answers, verdict) => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check([false, true, true, true, true])
  const correction = twoChecks()
  correction.checks[1]!.replaces = 'porch'
  const second = await check(answers, { corrections: [correction] })
  const failing = first.builds.after.hash
  const prior = { answer: 'could not check', failed: 1, tried: 5, actual: false, unconfirmed: true, failing, recipe: first.builds.after.recipe }
  expect(second.answer).toBe(verdict)
  const other = second.cases.find(c => c.check === 'c1')
  expect(other?.answer).toBe(verdict)
  expect(other?.previous).toBeUndefined()
  if (verdict === 'broken') expect(other).toMatchObject({ failed: 2, tried: 2, failing: second.builds.after })
  expect(second.cases.find(c => c.check === 'c2')).toMatchObject({
    answer: 'could not check', previous: { ...prior, run: first.id }, failing: { hash: failing },
  })
  const third = await check([true])
  expect(third.cases.find(c => c.check === 'c2')?.previous).toEqual({ ...prior, run: second.id, inherited: true })
})

test.each(['porch', 'c2'])('a complete correction of %s settles the one that got only errors, also after a confirmed failure', async replaces => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing' })
  await check([false], { reader: 'real' })
  const attempt = twoChecks()
  attempt.checks[1]!.replaces = 'porch'
  // The second reader finds the dimmed lamp on, and the original build answers the first correction with errors too.
  const fix = await check(['dimmed', 'dimmed', 503, 503, true], {
    old: [true, true, 503, 503, true], reader: 'explained', corrections: [attempt, correction(replaces)],
  })
  expect(fix).toMatchObject({ answer: 'works', gaps: [], cases: [{ check: 'c3', answer: 'works' }], oldBugs: [{ check: 'c1' }] })
})

test.each([
  ['porch', 'at once'], ['c1', 'at once'], ['porch', 'in the next run'], ['c1', 'in the next run'],
])('a complete correction of %s %s settles the one that could not be played', async (replaces, when) => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing' })
  await check([false], { reader: 'real' })
  const corrections = [correction('porch'), correction(replaces)]
  const fix = (corrections: Recording[]) => check(['dimmed', 'dimmed', 'stuck', true], {
    old: [true, true, 'stuck', true], reader: 'explained', corrections,
  })
  if (when !== 'at once') {
    expect(await fix(corrections.splice(0, 1))).toMatchObject({ answer: 'could not check', cases: [{ check: 'c1' }, { check: 'porch' }] })
  }
  expect(await fix(corrections)).toMatchObject({ answer: 'works', gaps: [], cases: [{ check: 'c2', answer: 'works' }] })
})

test('a passing correction must reproduce a single earlier failure on the same build', async () => {
  await using app = await panel()
  const check = repairs(app, undefined, { writtenBy: 'session' })
  const other = correction('porch')
  other.steps = [{ as: 'visitor', do: 'request', method: 'GET', path: '/lights/porch', result: 'status' }]
  const once = [false, true, true, true, true]
  // On each repair the first correction still fails only once. The last one first opens the switch.
  const first = await check(['stuck', ...once, true, ...once, ...once, false, false, false, false, false], {
    corrections: [correction('porch'), other],
  })
  expect(first.answer).toBe('could not check')
  expect(first.cases.find(c => c.check === 'c1')).toMatchObject({ failed: 1, tried: 5 })

  const fix = await check(['stuck', true, true])
  expect(fix.readings.filter(r => r.build === 'failing')).toHaveLength(5)
  expect(fix).toMatchObject({ answer: 'could not check', cases: [
    { check: 'c1', reason: 'never failed', previous: { failed: 1, tried: 5 } },
    { check: 'c2', answer: 'works' },
  ] })

  const reliable = correction('c1')
  reliable.steps.unshift({ as: 'visitor', do: 'request', method: 'GET', path: '/switch' })
  const proved = await check(['stuck', true, true, true], { corrections: [reliable] })
  expect(proved.answer).toBe('works')
  expect(proved.cases.find(c => c.check === 'c3')).toMatchObject({
    control: 'on the failing build', previous: { failing: first.builds.after.hash },
  })
  expect(proved.readings.filter(r => r.check === 'c3' && r.build === 'failing')).toHaveLength(5)
})

test('a correction with a confirmed failure of its own still needs an explanation once it cannot be played', async () => {
  await using app = await panel()
  const confirmed = correction('porch')
  confirmed.checks[0]!.id = 'c1'
  const check = repairs(app, [lamp('porch'), confirmed], { basis: 'existing' })
  await check([false], { reader: 'real' })
  await expect(check(['stuck'], { old: ['stuck'], corrections: [correction('c1')] })).rejects.toThrow(
    'An observed failure needs an independent explanation before a replacement.')
})

test('a confirmed failure of a correction counts again in later repairs, as long as it shows the same', async () => {
  await using app = await panel()
  const better = correction('porch')
  better.checks[0]!.id = 'c1'
  const check = repairs(app, [lamp('porch'), better], { basis: 'existing', writtenBy: 'session' })
  const broken = { answer: 'broken', gaps: [], cases: [{ check: 'c1', answer: 'broken', previous: { actual: false, confirmation: { run: '1' } } }] }
  expect(await check(['stuck', false, false], { reader: 'real' })).toMatchObject({ answer: 'broken', cases: [{ check: 'c1' }] })
  // From here on nobody looks at it again.
  expect(await check(['stuck', false, false])).toMatchObject(broken)
  // Only the second failure matches. The first must not take its confirmation.
  expect(await check(['stuck', 'dimmed', false])).toMatchObject(broken)
  expect(await check(['stuck', 'dimmed', 'dimmed'])).toMatchObject({
    answer: 'could not check', cases: [{ check: 'c1', details: 'The failure still needs independent confirmation.' }, { check: 'porch' }],
  })
  expect(await check(['stuck', false, false])).toMatchObject(broken)
  // An easier case can't take its place, even if somebody doubts it by now.
  await expect(check(['stuck', false, false, true], { reader: 'explained', corrections: [correction('c1')] })).rejects.toThrow(
    'An observed failure needs an independent explanation before a replacement.')
})

// The light is off in two or three of five tries. Whoever has opened the rooms first finds it off every time.
const twice: Answer[] = [false, true, false, true, true]
const often: Answer[] = [false, true, false, false, true]

test.each<[string, Answer[], SavedExpectation['writtenBy'], 'real' | undefined, Run['answer']]>([
  ['confirmed after two of five tries', twice, 'session', 'real', 'broken'],
  ['that came in three of five tries and nobody confirmed', often, 'session', undefined, 'could not check'],
  ['in two of five tries of a case written by hand', twice, 'hand', undefined, 'broken'],
])('a wrong value %s is gone once a better case has shown it every time', async (_seen, off, writtenBy, reader, answer) => {
  await using app = await panel()
  const check = repairs(app, undefined, { writtenBy })
  const first = await check([...off, ...controls(true), ...controls(true), ...controls(false), ...controls(true), ...controls(false)], { reader })
  expect(first.answer).toBe(answer)
  const open = await check([true])
  expect(open).toMatchObject({ answer: 'could not check', cases: [{ check: 'porch', answer: 'could not check', reason: 'never failed' }] })
  expect(render(open)).toContain('“A lamp is off” five times on the failing build')
  expect((await check([true], { corrections: [afterRooms('porch')], review: 'missing' })).answer).toBe('could not check')
  const fixed = await check([true], { corrections: [afterRooms('porch')] })
  expect(fixed).toMatchObject({ answer: 'works', gaps: [], cases: [{ check: 'c1' }, { check: 'c2', control: 'on the failing build' }] })
  const shown = fixed.attempts.filter(t => t.check === 'c2' && t.failing === first.builds.after.hash)
  expect(shown).toHaveLength(5)
  expect((await check([true])).answer).toBe('works')
})

test('a case written by hand is played again with every fix, also after a better one has settled it', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check([...twice, ...controls(false), ...controls(true), ...controls(false)])
  // Nothing stands in for it while it can't be played.
  expect(await check(['stuck', true], { corrections: [afterRooms('porch')] })).toMatchObject({
    answer: 'could not check', cases: [{ check: 'c1', answer: 'works' }, { check: 'porch', answer: 'could not check', reason: 'does not fit' }],
  })
  expect((await check([true], { corrections: [afterRooms('porch')] })).answer).toBe('works')
  const again = await check([false, true, true, false])
  expect(again).toMatchObject({ answer: 'broken', cases: [{ check: 'c1' }, { check: 'c2' }, { check: 'porch', answer: 'broken' }] })
})

test('a better case for a promise written by hand has to name what it goes on with', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check(twice)
  await expect(check([true], { corrections: [lamp('porch')] })).rejects.toThrow('Name in “replaces” the check that yours goes on with.')
})

const right = correction('porch')
right.steps = [{ as: 'visitor', do: 'request', method: 'GET', path: '/lights/porch', result: 'status' }]
const dimmed: Answer[] = ['dimmed', true, 'dimmed', true, true]

test.each(['real', 'old'] as const)('an old dimming bug cannot settle a confirmed wrong value when the reader says %s', async reader => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing', writtenBy: 'session' })
  const original = await check([...twice, ...controls(true), ...controls(true), ...controls(false)], { old: dimmed, reader: 'real' })
  expect(original.answer).toBe('broken')
  const hash = original.builds.after.hash
  expect(await check(dimmed, { old: reader === 'real' ? dimmed : [true], reader })).toMatchObject({
    answer: 'could not check', oldBugs: [{ check: 'porch' }], cases: [{ check: 'porch', failing: { hash } }],
  })
  expect(await check([true], { old: dimmed })).toMatchObject({
    answer: 'could not check', cases: [{ previous: { actual: false, failing: hash, failed: 2, tried: 5 } }],
  })
  const fixed = await check([true], { old: dimmed, corrections: [afterRooms('porch')] })
  expect(fixed.answer).toBe('works')
  expect(fixed.attempts.filter(t => t.check === 'c1' && t.failing === hash)).toHaveLength(5)
})

test('a wrong value that comes back after its repair stays broken when the original shows it too', async () => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing', writtenBy: 'hand' })
  expect((await check([false])).answer).toBe('broken')
  expect((await check([true])).answer).toBe('works')
  expect((await check([false, true, true, true, true])).answer).toBe('could not check')
  expect((await check([false], { old: [false] })).answer).toBe('broken')
})

test.each<[string, Answer[], Answer[], boolean]>([
  ['sometimes, after a failure on every try', [false], dimmed, false],
  ['every time, after a failure on every try', [false], ['dimmed'], false],
  ['sometimes, after the repair was proved', [...twice, ...controls(false)], dimmed, true],
])('an old bug that shows %s leaves a changed build clear', async (_when, first, old, repaired) => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing', writtenBy: 'session' })
  expect((await check(first, { reader: 'real' })).answer).toBe('broken')
  if (repaired) expect((await check([true])).answer).toBe('works')
  expect(await check(old, { old, reader: 'real' })).toMatchObject({ answer: 'works', oldBugs: [{ check: 'porch' }] })
  expect((await check([true], { old })).answer).toBe('works')
})

// Nobody has to show such a failure again, but what another reader had confirmed stays open.
test.each<[string, string, Parameters<ReturnType<typeof repairs>>[]]>([
  ['at once', 'could not check, works', [[twice, { reader: 'explained' }], [[true]]]],
  ['and has a right one at once', 'works, works', [[[...twice, true], { reader: 'explained', corrections: [right] }], [[true]]]],
  ['after a fix that it passed', 'could not check, could not check, works, works', [
    [twice], [[true]], [[...twice, true], { reader: 'explained', corrections: [right] }], [[true]],
  ]],
  ['and only the next run has a right one', 'could not check, could not check, works', [
    [twice], [twice, { reader: 'explained' }], [[true], { corrections: [right] }],
  ]],
  ['after another right one that could not show it', 'could not check, could not check, works', [
    [twice], [[true], { corrections: [right] }], [[...twice, true, true], { reader: 'explained', corrections: [right] }],
  ]],
  ['about something else than what was confirmed', 'broken, could not check, could not check', [
    [twice, { reader: 'real' }], [dimmed, { reader: 'explained' }], [[true]],
  ]],
  ['about something else than what was confirmed and has a right one', 'broken, could not check, could not check', [
    [twice, { reader: 'real' }], [[...dimmed, true], { reader: 'explained', corrections: [right] }], [[true]],
  ]],
  ['after a 503 that another case shows every time', 'broken, works', [
    [[...crashes, ...controls(503)]], [[...dimmed, true, true], { reader: 'explained', corrections: [right, afterRooms(porchError)] }],
  ]],
])('a second reader finds that a check was wrong %s', async (_when, answers, rounds) => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing', writtenBy: 'session' })
  const given: string[] = []
  for (const round of rounds) given.push((await check(...round)).answer)
  expect(given.join(', ')).toBe(answers)
})

test.each([['existing', 'works'], ['current', 'could not check']] as const)(
  'a repair of a promise that is %s, after both builds had a wrong value that nobody confirmed', async (basis, answer) => {
    await using app = await panel()
    const check = repairs(app, undefined, { basis, writtenBy: 'session' })
    expect((await check(twice, { old: twice })).answer).toBe('could not check')
    expect((await check([true])).answer).toBe(answer)
  },
)

test('a repair keeps the wrong reading and a separate crash on the same recording', async () => {
  await using app = await panel()
  const check = repairs(app)
  const mixed: Answer[] = [false, 503, 503, false, true]
  const first = await check(mixed)
  const second = await check(mixed)
  const prior = { run: first.id, answer: 'broken', failing: first.builds.after.hash, recipe: first.builds.after.recipe, failed: 2 }
  expect(second.answer).toBe('broken')
  expect(second.cases).toHaveLength(2)
  expect(second.cases.find(c => c.check === 'porch')?.previous).toEqual({ ...prior, tried: 3, actual: false })
  expect(second.cases.find(c => !c.check)?.previous).toEqual({ ...prior, tried: 5, crash: true, crashTitle: outage.title, check: 'porch' })

  const third = await check([503])
  expect(third.cases).toMatchObject([
    { answer: 'broken', previous: { run: second.id, crash: true, tried: 5 } },
    { check: 'porch', answer: 'could not check', previous: { run: second.id, actual: false, tried: 3 } },
  ])
  const fourth = await check(mixed)
  expect(fourth.cases).toMatchObject([
    { answer: 'broken', previous: { run: third.id, crash: true, tried: 2 } },
    { check: 'porch', answer: 'broken', previous: { run: third.id, actual: false, tried: 3 } },
  ])
})

test.each([1, 2])('one good replay does not clear a crash that came %i of 5 times beside a wrong value', async failed => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check(failed === 1 ? [false, 503, false, false, false] : both)
  expect(first.answer).toBe('broken')
  const previous = { crash: true, failed, tried: 5, failing: first.builds.after.hash }
  for (const run of ['1', '2']) {
    const repair = await check([true, 503])
    expect(repair).toMatchObject({ answer: 'could not check', cases: [
      { answer: 'could not check', previous: { ...previous, run }, failing: { hash: previous.failing } },
      { check: 'porch', answer: 'works' },
    ] })
    expect(render(repair)).toContain(`“${outage.title}” came ${failed} of 5 times before this fix.`)
  }
  const last = await check(crashes)
  expect(last).toMatchObject({ answer: 'broken', cases: [{ answer: 'broken', previous }, { check: 'porch' }] })
})

test.each<[string, Answer[]]>([
  ['that has not come back', [true, 503]], ['that came back once', [false, 503, false, false, false]],
])('accepting a wrong value does not accept the crash beside it %s', async (_name, answers) => {
  await using app = await panel()
  const check = repairs(app)
  await check(both)
  const second = await check(answers, { decisions: [decision] })
  expect(second.cases).toMatchObject([{ answer: 'could not check', previous: { crash: true, failed: 2, tried: 5 } }])
  const third = await check([503])
  expect(third.cases).toMatchObject([{ answer: 'broken', failed: 2, tried: 2, previous: { crash: true, tried: 5 } }])
  // A replay that never got there says nothing. A good one settles what came every time.
  expect((await check([])).cases).toMatchObject([{ answer: 'could not check', previous: { failed: 2, tried: 2 } }])
  expect((await check([true])).cases).toEqual([])
})

test('accepting an occasional crash leaves both readings to be checked on every repair', async () => {
  await using app = await panel()
  const check = repairs(app, [twoChecks()])
  const first = await check(crashes)
  const clean = await check([true], { decisions: [outage] })
  const link = clean.accepted![0]!
  expect(() => parseRun(JSON.stringify({ ...clean, accepted: [{ ...link, check: 'glow' }] }))).toThrow('first effect')
  expect(() => parseRun(JSON.stringify({ ...clean, accepted: [{ ...link, crash: undefined }] }), first)).toThrow('different finding')
  await rm(join(app.path, 'runs/1'), { recursive: true })
  for (const run of [clean, await check([true]), await check([503, true, true, true, true]), await check(crashes)]) {
    expect(run.answer).toBe('works')
    expect(run.cases).toMatchObject([{ check: 'glow', answer: 'works' }, { check: 'porch', answer: 'works' }])
    expect(run.attempts.some(t => t.build === 'failing')).toBe(false)
    expect(render(run).split(outage.words)).toHaveLength(2)
  }
})

test.each<[string, Answer[]]>([
  ['a wrong value', [false]], ['the crash and a wrong value', both],
])('an accepted crash is not open again after a repair that showed %s', async (_name, answers) => {
  await using app = await panel()
  const check = repairs(app, [twoChecks()])
  await check(crashes)
  const second = await check(answers, { decisions: [outage] })
  expect(second.cases.filter(c => c.answer === 'broken')).toMatchObject([{ check: 'porch', title: decision.title }])
  expect(await check([true])).toMatchObject({ answer: 'works', cases: [{ check: 'glow' }, { check: 'porch' }] })
})

test('a crash beside a wrong value can be accepted separately, then the value can be accepted too', async () => {
  await using app = await panel()
  const check = repairs(app, [twoChecks()])
  const first = await check(both)
  const second = await check(both, { decisions: [outage] })
  expect(second.cases.filter(c => c.answer === 'broken')).toMatchObject([{
    check: 'porch', title: decision.title, previous: { actual: false, failing: first.builds.after.hash },
  }])
  const third = await check([true], { decisions: [decision] })
  expect(third).toMatchObject({ answer: 'works', decisions: [outage, decision], cases: [{ check: 'glow' }] })
  expect(render(third)).toContain(outage.words)
  expect(render(third)).toContain(decision.words.trim())
  await expect(check([true], { decisions: [outage] })).rejects.toThrow('leave out what was accepted before')
})

test.each([decision.title, outage.title])('after accepting a crash a single check can still find “%s”', async title => {
  await using app = await panel()
  const check = repairs(app, [lamp('porch', title)])
  await check([503])
  expect(await check([false], { decisions: [outage] })).toMatchObject({
    answer: 'broken', cases: [{ check: 'porch', title, failed: 2 }],
  })
  const value = { ...decision, title }
  expect((await check([false], { decisions: [value] })).decisions).toEqual([outage, value])
  expect(await check([502])).toMatchObject({
    answer: 'broken', cases: [{ title: '/lamps/porch answered with status 502', failed: 2 }],
  })
})

test('a different status at the same address needs its own evidence and decision', async () => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing' })
  await check(crashes)
  const second = await check([503, 502, true, 502, true], { decisions: [outage], old: [503, true, true, true, true] })
  expect(second).toMatchObject({ answer: 'broken', cases: [{ title: gateway.title, failed: 2, old: false }] })
  const third = await check([true], { decisions: [gateway] })
  expect(third).toMatchObject({ answer: 'works', decisions: [outage, gateway] })
  expect(() => parseRun(JSON.stringify({ ...third, accepted: third.accepted?.slice(1) }), second)).toThrow('Missing checks')
})

test.each([
  ['the 503', [outage], [gateway.title]], ['the 502', [gateway], [outage.title]], ['both', [outage, gateway], []],
])('two different errors seen once each are both reported, and accepting %s settles nothing else', async (_name, decisions, open) => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check([503, true, 502, true, true])
  expect(first).toMatchObject({ answer: 'broken', cases: [
    { title: gateway.title, seen: 1, tried: 5 }, { check: 'porch', title: outage.title, seen: 1, tried: 5 },
  ] })
  expect(render(first).match(/Seen +1 of 5 times/g)).toHaveLength(2)
  const fix = await check([true], { decisions })
  expect(fix.answer).toBe(open.length ? 'could not check' : 'works')
  expect(fix.cases.flatMap(c => c.previous?.crashTitle ?? [])).toEqual(open)
})

test('a 503 on both builds cannot turn two new 502s at the same step into an old bug', async () => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing' })
  const first = await check([503, true, 502, 502, true], { old: [503, true, true, true, true] })
  expect(first.answer).toBe('broken')
  expect(first.cases.find(c => c.answer === 'broken')).toMatchObject({ title: gateway.title, failed: 2, tried: 5, old: false })
  expect((await check([true])).answer).toBe('could not check')
})

function ticketsFor(run: Run) {
  return bugs(run).found.map(({ identity, bug }) => ({ id: bug.title, identity, open: true }))
}

test('proving one error fixed leaves the ticket of an accepted error untried', async () => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check([503, true, 502, true, true, ...Array<boolean>(5).fill(true), 503, 503, 503, 503, 503])
  const fix = await check([true], { decisions: [gateway], corrections: [afterRooms('porch')] })
  expect(fix.answer).toBe('works')
  expect(bugs(fix, ticketsFor(first))).toMatchObject({ fixed: [outage.title], untried: [gateway.title] })
})

test.each([
  [outage, gateway], [gateway, outage],
])('a clean replay fixes only the other error after accepting %o', async (accepted, other) => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check([503, 502, 503, 502, 503])
  const fix = await check([true], { decisions: [accepted] })
  expect(fix.answer).toBe('works')
  expect(bugs(fix, ticketsFor(first))).toMatchObject({ fixed: [other.title], untried: [accepted.title] })
})

test('accepting one of two errors leaves the other one open beside a value that was accepted before', async () => {
  await using app = await panel()
  const check = repairs(app, [twoChecks()])
  await check([false])
  const down = await check([503, 502, 503, 502, 503], { decisions: [decision] })
  expect(down.cases.filter(c => c.answer === 'broken').map(c => c.title)).toEqual([outage.title, gateway.title])
  const fix = await check([503], { decisions: [outage] })
  expect(fix).toMatchObject({ answer: 'could not check', cases: [{ previous: { crashTitle: gateway.title, failed: 5, tried: 5 } }] })
  expect(render(fix)).toContain(`“${gateway.title}” came 2 of 5 times before this fix.`)
  const half = await check([true, 502, true, 502, true])
  expect(half.cases.filter(c => c.answer === 'broken')).toMatchObject([{ title: gateway.title, failed: 2, tried: 5 }])
})

test('decisions for occasional errors do not keep their tickets open after a total outage is fixed', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check([503, true, 502, true, true])
  const down = await check([503, 502, 503, 502, 503], { decisions: [outage, gateway] })
  const tickets = ticketsFor(down)
  expect(tickets).toHaveLength(2)
  const fix = await check([true])
  expect(fix.answer).toBe('works')
  expect(bugs(fix, tickets).fixed).toEqual(tickets.map(t => t.id))
})

test('each of two errors stays open until a case of its own reproduces it', async () => {
  await using app = await panel()
  const check = repairs(app)
  const five = (answer: Answer) => Array<Answer>(5).fill(answer)
  await check([503, true, 502, true, true, ...five(true), ...five(503), ...five(502)])
  const half = await check([true], { corrections: [afterRooms('porch')] })
  expect(half.answer).toBe('could not check')
  expect(render(half)).toContain(`“${gateway.title}” came 1 of 5 times before this fix.`)
  expect(half.cases.filter(c => c.answer !== 'works')).toMatchObject([{ previous: { crashTitle: gateway.title, seen: 1 } }])
  const fixed = await check([true], { corrections: [afterRooms(crashId('porch', gateway.title))] })
  expect(fixed.answer).toBe('works')
  expect((await check([true])).answer).toBe('works')
})

// Turns the lamp on first, so a passing case is tried once more without that step.
function turnedOn(): Recording {
  const recording = lamp('porch')
  recording.steps.unshift({ as: 'visitor', do: 'request', method: 'POST', path: '/lamps/porch', deciding: true })
  return recording
}

test('an error that came once in the control stays open until a case of its own reproduces it', async () => {
  await using app = await panel()
  const check = repairs(app, [turnedOn()])
  const first = await check([true, ...controls(503), ...controls(503)], { omitted: [503, false, false, false, false] })
  expect(first).toMatchObject({ answer: 'could not check', cases: [{ check: 'porch', failed: 1, tried: 5 }] })
  expect(render(first)).toContain(`“${outage.title}” came 1 of 5 times without the deciding step.`)
  const open = await check([true])
  expect(open).toMatchObject({ answer: 'could not check', cases: [{ previous: { crashedIn: 'without the deciding step', failed: 1 } }] })
  expect(open.attempts.some(t => t.build === 'failing')).toBe(false)
  expect(render(open)).toContain(`“${outage.title}” came 1 of 5 times without the deciding step before this fix. One good replay does not show`)
  expect((await check([true], { corrections: [afterRooms('porch')], review: 'less' })).answer).toBe('could not check')
  const fixed = await check([true], { corrections: [afterRooms('porch')] })
  expect(fixed).toMatchObject({ answer: 'works', cases: [{ check: 'c1' }, { check: 'c2', control: 'on the failing build' }] })
  expect((await check([true])).answer).toBe('works')
})

test('an error in each control is broken, and one that shows the difference again settles it', async () => {
  await using app = await panel()
  const check = repairs(app, [turnedOn()])
  const first = await check([true], { omitted: [503] })
  expect(first).toMatchObject({ answer: 'broken', cases: [{ check: 'porch', title: outage.title, failed: 2, tried: 2, old: false }] })
  const tickets = ticketsFor(first)
  const half = await check([true], { omitted: [502] })
  expect(half).toMatchObject({
    answer: 'broken', cases: [{ previous: { crashTitle: outage.title } }, { check: 'porch', title: gateway.title, failed: 2, tried: 2 }],
  })
  const stuck = await check(['stuck'])
  expect(stuck.answer).toBe('could not check')
  expect(bugs(stuck, tickets).fixed).toEqual([])
  const fixed = await check([true])
  expect(fixed).toMatchObject({ answer: 'works', cases: [{ check: 'porch', control: 'without the deciding step' }] })
  expect(bugs(fixed, ticketsFor(half)).fixed).toEqual([gateway.title])
})

test('alternating errors need five completed controls before a repair passes', async () => {
  await using app = await panel()
  const check = repairs(app, [turnedOn()])
  const broken = await check([true], { omitted: [503, 502] })
  expect(broken.cases).toHaveLength(2)
  const partial = await check([true], { omitted: [false, 'stuck'] })
  expect(partial.answer).toBe('could not check')
  expect(partial.cases.map(c => c.previous?.crashTitle).toSorted()).toEqual([gateway.title, outage.title])
  expect(bugs(partial, ticketsFor(broken)).fixed).toEqual([])
  const complete = await check([true])
  expect(complete.answer).toBe('works')
  expect(complete.attempts.filter(t => t.control)).toHaveLength(5)
})

test('on the same build only a finished control counts for its error, and not the case that passes', async () => {
  await using app = await panel()
  const check = repairs(app, [turnedOn()])
  await check([true], { omitted: [503] })
  expect((await check(0, { omitted: ['stuck'] })).answer).toBe('could not check')
  expect(await check([true])).toMatchObject({ answer: 'works', cases: [{ previous: { failed: 2, tried: 2 } }] })
  // Once it is settled, the old build plays only the case itself.
  expect((await check(0)).answer).toBe('could not check')
  expect((await check(1)).answer).toBe('works')
})

test('errors that took turns in the control count the same passes of their build', async () => {
  await using app = await panel()
  const check = repairs(app, [turnedOn()])
  await check([true], { omitted: [503, 502] })
  await check(0)
  expect((await check([true])).cases.map(c => c.previous)).toMatchObject([{ seen: 2, tried: 10 }, { seen: 3, tried: 10 }])
})

test.each([
  [503, outage, gateway], [502, gateway, outage],
] as const)('an accepted %i that still stops some controls does not hold up the repair of the other error', async (status, accepted, other) => {
  await using app = await panel()
  const check = repairs(app, [turnedOn()])
  const broken = await check([true], { omitted: [503, 502] })
  const fix = await check([true], { decisions: [accepted], omitted: [status, false] })
  expect(fix.answer).toBe('works')
  expect(bugs(fix, ticketsFor(broken)).fixed).toEqual([other.title])
})

test.each([
  ['exit', 'The app stopped with exit code 1'], ['down', 'The new build does not start'],
] as const)('neither an interrupted control nor one that an accepted error stops shows that other errors are gone (%s)', async (stop, title) => {
  await using app = await panel()
  const check = repairs(app, [turnedOn()])
  await check([true], { omitted: [stop] })
  const tickets = ticketsFor(await check([true], { decisions: [{ title, words: 'It needs a second try.' }], omitted: [503, 502] }))
  for (const omitted of [[stop], [stop, 'stuck', false]] satisfies Answer[][]) {
    const open = await check([true], { omitted })
    expect(open.answer).toBe('could not check')
    expect(open.cases.map(c => c.previous?.crashTitle).toSorted()).toEqual([gateway.title, outage.title])
    expect(bugs(open, tickets).fixed).toEqual([])
  }
  const fix = await check([true], { omitted: [stop, false] })
  expect(fix.answer).toBe('works')
  expect(bugs(fix, tickets).fixed.toSorted()).toEqual([gateway.title, outage.title])
})

test('an error of the control stays open while the case itself fails and while the control cannot be played', async () => {
  await using app = await panel()
  const check = repairs(app, [turnedOn()])
  const open = { answer: 'could not check', previous: { check: 'porch', crashTitle: outage.title, crashedIn: 'without the deciding step' } }
  await check([true], { omitted: [503] })
  expect((await check([false])).cases).toMatchObject([open, { check: 'porch', answer: 'broken', title: decision.title }])
  expect((await check([true], { omitted: ['stuck'] })).cases).toMatchObject([open, { check: 'porch', answer: 'could not check' }])
  expect((await check([true])).answer).toBe('works')
})

test('an error of the control that the old build shows later still counts if it was confirmed, and is an old bug otherwise', async () => {
  for (const [often, answer] of [[[503], 'broken'], [[503, false, false, false, false], 'could not check']] satisfies [Answer[], Run['answer']][]) {
    await using app = await panel()
    const check = repairs(app, [turnedOn()])
    expect((await check([true], { omitted: often })).answer).toBe(answer)
    const both = await check([true], { omitted: [503], omittedBefore: [503] })
    const error = { title: outage.title, failed: 2, old: true }
    expect(both).toMatchObject(answer === 'broken' ? { answer, cases: [{ ...error, check: 'porch' }], oldBugs: [] }
      : { answer, cases: [{ check: 'porch', details: 'The control stopped before the result could be checked.' }], oldBugs: [error] })
    const clean = await check([true])
    expect([clean.answer, clean.cases[0]!.previous?.crashTitle]).toEqual(['works', answer === 'broken' ? outage.title : undefined])
  }
})

test('an error that comes now and then in the control on both builds does not hold up the next fix', async () => {
  await using app = await panel()
  const check = repairs(app, [turnedOn()])
  const rare: Answer[] = [503, false, false, false, false]
  const both = await check([true], { omitted: rare, omittedBefore: rare })
  expect(both).toMatchObject({ answer: 'could not check', cases: [{ failed: 1, tried: 5, old: true }, { check: 'porch', answer: 'works' }] })
  expect((await check([true])).answer).toBe('works')
})

test('errors that take turns in the control do not confirm one that the old build shows too', async () => {
  await using app = await panel()
  const check = repairs(app, [turnedOn()])
  const turns: Answer[] = [502, 503, 503, 503, 503]
  const mixed = await check([true], { omitted: turns, omittedBefore: [503] })
  expect(mixed).toMatchObject({ answer: 'could not check', oldBugs: [{ title: outage.title, failed: 4 }] })
  expect(mixed.cases.map(c => 'details' in c && c.details)).toEqual([`“${gateway.title}” came 1 of 5 times without the deciding step.`])
})

test('another error of the control does not make the one of the case itself one of the control', async () => {
  await using app = await panel()
  const check = repairs(app, [turnedOn()])
  await check([503])
  // The old build stops there in its own way, so nobody can tell whether the other error is new.
  expect(await check([true], { omitted: [502], omittedBefore: ['exit'] })).toMatchObject({ answer: 'could not check', cases: [{ failed: 2, old: false }] })
  const { answer, cases: [item] } = await check([true])
  expect([answer, item!.previous!.crashTitle, item!.previous!.crashedIn]).toEqual(['works', outage.title, undefined])
})

test('accepting an error of the control says nothing about the case itself or another error there', async () => {
  for (const [answers, omitted, title] of [[[503], [false], outage.title], [[true], [502], gateway.title]] satisfies [Answer[], Answer[], string][]) {
    await using app = await panel()
    const check = repairs(app, [turnedOn()])
    await check([true], { omitted: [503] })
    const accepted = await check([true], { decisions: [outage], omitted: [503] })
    expect(accepted.accepted).toEqual([{ expectation: 'porch', check: 'porch', title: outage.title, crash: 'always', control: 'without the deciding step' }])
    expect(accepted.cases).toEqual([])
    expect(await check(answers, { omitted })).toMatchObject({ answer: 'broken', cases: [{ check: 'porch', title }] })
    if (title === gateway.title) continue
    const both = await check(answers, { decisions: [outage] })
    expect(both.accepted!.map(a => [a.title, a.control])).toEqual([[title, 'without the deciding step'], [title, undefined]])
  }
})

test('an accepted occasional error may return in the control, and another one there is still broken', async () => {
  for (const answers of [[503, false], [503, 502]] satisfies Answer[][]) {
    await using app = await panel()
    const check = repairs(app, [turnedOn()])
    await check(crashes)
    const next = await check([true], { decisions: [outage], omitted: answers })
    expect(next).toMatchObject(answers[1] === false ? { answer: 'works', cases: [{ check: 'porch', control: 'without the deciding step' }] }
      : { answer: 'broken', cases: [{ title: gateway.title, old: false }] })
  }
})

test('a correction leaves an inherited error where it came from, also once its own error is accepted', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check(crashes)
  expect((await check([true, 502, 502], { corrections: [afterRooms('porch')] })).cases).toMatchObject([
    { check: 'c1', answer: 'broken', title: gateway.title }, { check: 'porch', answer: 'could not check' },
  ])
  const { cases } = await check([false], { decisions: [gateway] })
  expect(cases.map(c => [c.check, c.failed, c.previous?.crashTitle])).toEqual([
    [undefined, undefined, outage.title], ['c1', 2, outage.title], ['porch', 2, outage.title],
  ])
})

test('five good replays settle errors that took turns on every attempt', async () => {
  await using app = await panel()
  const check = repairs(app)
  expect((await check([503, 502, 503, 502, 503])).cases).toMatchObject([
    { title: gateway.title, failed: 5, seen: 2, tried: 5 }, { title: outage.title, failed: 5, seen: 3, tried: 5 },
  ])
  for (const tried of [5, 1]) {
    expect(await check([true])).toMatchObject({ answer: 'works', cases: [{ check: 'porch', answer: 'works', tried }] })
  }
})

test.each([[], [outage], [gateway]].map(decisions => ({ decisions })))(
  'five passes on the same build leave each unaccepted error open after $decisions', async ({ decisions }) => {
    await using app = await panel()
    const check = repairs(app)
    const first = await check([503, 502, 503, 502, 503, ...controls(true)])
    const again = await check(0, { decisions })
    expect(again.answer).toBe('could not check')
    expect(again.cases.map(c => c.previous?.crashTitle)).toEqual(
      [gateway, outage].filter(error => !decisions.includes(error)).map(error => error.title),
    )
    expect(bugs(again, ticketsFor(first)).fixed).toEqual([])
  })

test('a good first replay does not hide the error that half a fix has left', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check([503, 502, 503, 502, 503])
  const half = await check([true, 502, true, 502, true])
  expect(half.cases.filter(c => c.answer === 'broken')).toMatchObject([{ title: gateway.title, failed: 2, tried: 5 }])
})

test('after a different outage, an occasional error must still repeat five times on its own build', async () => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check([
    ...crashes,
    503, 503, 503, 503, 502,
    503, 503, 503, 503, 503,
  ])
  const failing = first.builds.after.hash
  const open = { answer: 'could not check', previous: { crashTitle: outage.title, failed: 2, tried: 5, failing } }
  const second = await check([502])
  expect(second.cases).toMatchObject([open, { check: 'porch', title: gateway.title, failed: 2, tried: 2 }])
  const third = await check([true, 503])
  expect(third).toMatchObject({ answer: 'could not check', cases: [open, { check: 'porch', answer: 'works', tried: 1 }] })
  expect(third.attempts.filter(t => t.failing === failing)).toHaveLength(5)
  expect(render(third)).toContain(`“${outage.title}” came 2 of 5 times before this fix.`)
  expect(bugs(third, [...ticketsFor(first), ...ticketsFor(second)])).toMatchObject({ fixed: [gateway.title], untried: [outage.title] })

  const fixed = await check([true])
  expect(fixed.answer).toBe('works')
  expect(fixed.attempts.filter(t => t.failing === failing)).toHaveLength(5)
  expect(bugs(fixed, ticketsFor(first)).fixed).toEqual([outage.title])
})

test('accepting the later error still lets the case prove the first one fixed', async () => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check([...crashes, 503, 503, 503, 503, 503])
  const second = await check([502])
  const fixed = await check([true], { decisions: [gateway] })
  expect(fixed.answer).toBe('works')
  expect(bugs(fixed, [...ticketsFor(first), ...ticketsFor(second)])).toMatchObject({ fixed: [outage.title], untried: [gateway.title] })
})

test('an accepted response cannot confirm a different error seen once or clear it on the next repair', async () => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing' })
  await check(crashes)
  const once = await check([503, 502, false, false, false], { decisions: [outage], old: [503, true, true, true, true] })
  expect(once.cases).toMatchObject([{ answer: 'could not check', failed: 1, tried: 5, old: false }, { answer: 'broken' }])
  expect(render(once)).toContain('HTTP 502')
  expect(await check([true])).toMatchObject({
    answer: 'could not check', cases: [
      { previous: { crash: true, failed: 1, tried: 5, failing: once.builds.after.hash } }, { answer: 'works' },
    ],
  })
})

// Two cases that open the same page. The second one goes on with the answers where the first has finished.
function samePage() {
  const recording = lamp('porch')
  return [recording, { ...recording, checks: [{ ...recording.checks[0]!, id: 'dusk' }] }]
}

test.each<[string, Answer[], Answer[]]>([
  ['meets it as often', [...crashes, true], [true, ...crashes]],
  ['meets it once', [...crashes, true], [true, 503, true, true, true, true]],
  ['had met it once before', [...crashes, 503, true, true, true, true], [true]],
  ['had met it once before while the first met it every time', [503, 503, 503, true, true, true, true], [true]],
])('an accepted error does not hold a fix back when another case on its page %s', async (_name, first, fix) => {
  await using app = await panel()
  const check = repairs(app, samePage())
  expect((await check(first)).answer).toBe('broken')
  for (const run of [await check(fix, { decisions: [outage] }), await check([true])]) {
    expect(run).toMatchObject({ answer: 'works', gaps: [], cases: [{ check: 'dusk', answer: 'works' }, { check: 'porch', answer: 'works' }] })
    expect(run.attempts.some(t => t.build === 'failing')).toBe(false)
  }
})

test('an error can be accepted one fix later, also for a case that has not shown it since', async () => {
  await using app = await panel()
  const check = repairs(app, samePage())
  const first = await check([...crashes, ...crashes])
  const second = await check([...crashes, true])
  expect(second.cases).toMatchObject([
    { check: 'dusk', answer: 'could not check', previous: { crash: true, crashTitle: outage.title } }, { check: 'porch', answer: 'broken' },
  ])
  const third = await check([true], { decisions: [outage] })
  expect(third).toMatchObject({ answer: 'works', gaps: [], cases: [{ check: 'dusk' }, { check: 'porch' }] })
  const other = structuredClone(second)
  other.cases[0]!.previous!.crashTitle = '/lamps/hall answered with status 503'
  expect(() => parseRun(JSON.stringify(other), first)).toThrow('same check')
})

test('an accepted error counts again where it stops every attempt, and somebody can accept that too', async () => {
  await using app = await panel()
  const check = repairs(app, samePage())
  await check([...crashes, true])
  const down = await check([503], { decisions: [outage] })
  expect(down).toMatchObject({ answer: 'broken', cases: [
    { check: 'dusk', title: outage.title, failed: 5, tried: 5 }, { check: 'porch', title: outage.title, failed: 5, tried: 5 },
  ] })
  const closed = { ...outage, words: 'It is switched off this week.' }
  const third = await check([503], { decisions: [closed] })
  expect(third).toMatchObject({ cases: [], decisions: [outage, closed], accepted: [
    { check: 'porch', crash: 'sometimes' }, { check: 'dusk', crash: 'always' }, { check: 'porch', crash: 'always' },
  ] })
  expect(await check([true])).toMatchObject({ answer: 'works', cases: [{ check: 'dusk' }, { check: 'porch' }] })
})

test.each([
  ['/lamps/west-wing-monthly-report-v2', '/lamps/east-wing-monthly-report-v2'],
  ['/lamps/west-wing-b2b-order-report', '/lamps/east-wing-b2b-order-report'],
  ['/lamps/West_Wing_Monthly_Report_2026', '/lamps/East_Wing_Monthly_Report_2026'],
] as const)('an accepted 503 at %s cannot excuse one at %s', async (west, east) => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check([west, true, west, true, true])
  const decisions = [{ title: first.cases[0]!.title!, words: 'The west wing is closed.' }]
  const fix = await check([east, true, east, true, true], { decisions })
  expect(fix).toMatchObject({ answer: 'broken', cases: [{ title: east + ' answered with status 503', failed: 2, tried: 5 }] })
  expect(first.cases[0]!.title).toBe(west + ' answered with status 503')
})

test.each([
  ['…', '3b241101-e2bb-4255-8caf-4136c566a962', '91ab7c55-0c1d-4b7e-9a51-7de0f1f0b2aa', '657809abcde0000000000001'],
  ['…', 'V1StGXR8_Z5jdHi6B-myT', 'q7Rk2LmNwPz-4sTbYcVxE', 'lamp-b8XnD_3fGhJkQ5rStUvWz'],
  ['lamp-…', 'lamp-3b241101-e2bb-4255-8caf-4136c566a962', 'lamp-91ab7c55-0c1d-4b7e-9a51-7de0f1f0b2aa', 'lamp-657809abcde0000000000001'],
  ['lamp_…', 'lamp_01h455vb4pex5vsknk084sn02q', 'lamp_01h455vb4pe0a7qkzn3w8xj5dm', 'lamp_1767193432123'],
])('an accepted error keeps its title when every attempt makes another record, %s for %s', async (left, first, second, third) => {
  await using app = await panel()
  const check = repairs(app)
  const page = (id: string) => `/lamps/${id}/edit` as const
  const title = page(left) + ' answered with status 503'
  expect((await check([page(first), true, page(second), true, true])).cases).toMatchObject([{ answer: 'broken', title }])
  const fix = await check([page(third), true, page(first), true, true], { decisions: [{ ...outage, title }] })
  expect(fix).toMatchObject({ answer: 'works', cases: [{ answer: 'works' }] })
  expect(await check(['/lamps/porch/edit'])).toMatchObject({ answer: 'broken', cases: [{ title: '/lamps/porch/edit answered with status 503' }] })
})

test('a crash alone is not taken for the accepted value of its check', async () => {
  await using app = await panel()
  const check = repairs(app, [twoChecks()])
  await check([false])
  await check([false], { decisions: [decision] })
  const crash = { crash: true, failed: 2, tried: 5 }
  expect(await check(crashes)).toMatchObject({ answer: 'broken', cases: [{ answer: 'broken', failed: 2, tried: 5 }, { check: 'glow' }] })
  expect(await check([true, 503])).toMatchObject({ answer: 'could not check', cases: [{ previous: crash }, { check: 'glow', answer: 'works' }] })
})

test('accepting a wrong value keeps a single shared crash open when the change promised to fix it', async () => {
  await using app = await panel()
  const check = repairs(app, [twoChecks()])
  await check([false])
  const repair = await check([503, true, true, true, true], { old: [true, true, 503, true, true], decisions: [decision] })
  expect(render(repair)).toContain('HTTP 503')
  const previous = { crash: true, failed: 1, tried: 5, failing: repair.builds.after.hash }
  expect(await check([true])).toMatchObject({ answer: 'could not check', cases: [{ previous }, { check: 'glow', answer: 'works' }] })
})

test('a check lets go of a crash that has moved to a case of its own', async () => {
  await using app = await panel()
  const check = repairs(app, [twoChecks()])
  expect((await check(crashes)).cases).toMatchObject([{ check: 'glow' }, { check: 'porch', answer: 'broken', failed: 2, tried: 5 }])
  const wrong = [true, false]
  const second = await check([wrong, 503, 503, wrong, wrong])
  expect(second.cases.map(c => [c.check, c.answer, c.previous?.failed])).toEqual([
    [undefined, 'broken', 2], ['glow', 'broken', undefined], ['porch', 'could not check', 2],
  ])
  await check([503])
  expect(await check([true])).toMatchObject({ answer: 'works', cases: [{ check: 'glow' }, { check: 'porch' }] })
})

test.each<[string, Answer[], Answer]>([
  ['in the only attempt without it', [503, false, 503, 503, 503], true],
  ['that the old build shows too', [503, 'dimmed', 503, 503, true], 'dimmed'],
])('a check also lets go of its crash after a wrong value %s', async (_where, answers, old) => {
  await using app = await panel()
  for (const decisions of [[], [outage]]) {
    const check = repairs(app, undefined, { basis: 'existing', writtenBy: 'session' })
    await check(crashes)
    const { cases } = await check(answers, { old: [true, old, true, true, true] })
    expect(cases).toMatchObject([{ title: outage.title, answer: 'broken' }, { check: 'porch', failed: 1 }])
    const next = await check([answers[1]!], { old: [old], decisions })
    expect(next.cases.filter(c => !c.check).map(c => c.previous?.run)).toEqual(decisions.length ? [] : ['2'])
  }
})

test.each<[string, Answer, string]>([['wrong value', false, 'it failed'], ['crash', 503, '“/lamps/porch answered with status 503”']])(
  'a %s stays open if the same build passes once, and its fix then needs five controls', async (_kind, wrong, failure) => {
    await using app = await panel()
    const check = repairs(app)
    const first = await check([wrong, wrong, true, ...controls(wrong)])
    expect(first.answer).toBe('broken')
    const again = await check(0)
    expect(again).toMatchObject({ answer: 'could not check', cases: [{
      failed: 0, tried: 1, failing: { hash: first.builds.after.hash }, previous: { answer: 'broken', failed: 2, tried: 2 },
    }] })
    // It cannot be its own control.
    expect(again.attempts.map(t => t.build)).toEqual(['after', 'before'])
    expect(render(again)).toContain(`The build has not changed since ${failure}, so this can happen again.`)
    const fixed = await check([true])
    expect(fixed).toMatchObject({ answer: 'works', cases: [{ control: 'on the failing build', previous: { failed: 2, tried: 3 } }] })
    const tickets = bugs(first).found.map(({ identity }) => ({ id: 'porch', identity, open: true }))
    expect([again, fixed].map(run => bugs(run, tickets).fixed)).toEqual([[], ['porch']])
  })

test('a pass counts for the fix even if the same build fails again after it', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check([false, false, true, ...twice.with(1, false), true])
  expect((await check(0)).answer).toBe('could not check')
  expect((await check(0)).cases).toMatchObject([{ answer: 'broken', failed: 2, tried: 2 }])
  expect(await check([true])).toMatchObject({ answer: 'could not check', cases: [
    { details: 'The check also passed on the build that had the bug.', previous: { failed: 2, tried: 3 } },
  ] })
})

test.each<[string, boolean, Answer[]]>([
  ['a wrong value', false, [false, false, true, ...controls(false)]],
  // Only the failing build can show what this case is worth, and it passes now and then.
  ['an occasional crash', true, [...crashes, ...controls(503), true, true]],
])('the build that had %s is no fix after the real one either, which still works', async (_kind, deciding, answers) => {
  await using app = await panel()
  const recording = lamp('porch')
  if (deciding) recording.steps.unshift({ as: 'visitor', do: 'request', method: 'GET', path: '/rooms', result: 'rooms', deciding })
  const check = repairs(app, [recording])
  const runs = [await check(answers), await check([true]), await check(0), await check(1)]
  expect(runs.map(r => r.answer)).toEqual(['broken', 'works', 'could not check', 'works'])
})

test.each<[string, Answer[], Run['answer']]>([
  ['every time', [false, false, true, true], 'works'], ['only sometimes', [...twice, true, true], 'could not check'],
])('another variable can fix a build that failed %s: %s', async (_often, answers, answer) => {
  await using app = await panel()
  const check = repairs(app)
  await check(answers)
  const environment = { LAMPS: 'on' }
  expect((await check(0, { environment })).answer).toBe(answer)
  expect((await check(0)).answer).toBe('could not check')
})

test('another variable cannot fix the old files after a repair proved an occasional crash gone', async () => {
  await using app = await panel()
  const check = repairs(app)
  expect((await check([...crashes, ...controls(503), true])).answer).toBe('broken')
  expect((await check([true])).answer).toBe('works')
  expect((await check(0, { environment: { LAMPS: 'steady' } })).answer).toBe('could not check')
  expect((await check(1)).answer).toBe('works')
})

test('a failure goes on with the recipe that showed it last', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check([false, false, true])
  const environment = { LAMPS: 'on' }
  await check([false, false, true], { environment })
  expect((await check(1, { environment })).answer).toBe('could not check')
})

test('checks that failed on the same files keep their own recipes', async () => {
  await using app = await panel()
  const check = repairs(app, [twoChecks()])
  const porch = [false, true]
  const glow = [true, false]
  const first = await check([porch, porch, glow, glow, true])
  const environment = { LAMPS: 'steady' }
  const second = await check(0, { environment })
  expect(first.builds.after.hash).toBe(second.builds.after.hash)
  expect((await check(0, { environment })).cases).toMatchObject([
    { check: 'glow', answer: 'could not check', failing: { recipe: second.builds.after.recipe } },
    { check: 'porch', answer: 'works', failing: { recipe: first.builds.after.recipe } },
  ])
})

test('changing a recorded recipe cannot turn the failing build into a fix', async () => {
  await using app = await panel()
  const check = repairs(app)
  const first = await check([false, false, true])
  const second = await check([])
  first.cases[0]!.failing!.recipe = 'a'.repeat(64)
  second.cases[0]!.previous!.recipe = 'a'.repeat(64)
  for (const run of [first, second]) {
    const folder = join(app.path, 'runs', run.id)
    await writeFile(join(folder, 'run.json'), JSON.stringify(run))
    await expect(loadRun(folder)).rejects.toThrow(/run\.json.*failing/s)
  }
})

test('installing the packages of the same build again is no fix', async () => {
  await using app = await panel()
  const record = 'node_modules/.modules.yaml'
  await mkdir(join(app.after, 'node_modules'))
  await writeFile(join(app.after, record), 'prunedAt: first')
  const check = repairs(app)
  const { builds } = await check([false, false, true])
  await writeFile(join(app.after, record), 'prunedAt: second')
  const again = await check(0)
  expect(again).toMatchObject({ answer: 'could not check', builds })
  expect(await readFile(join(app.path, 'runs', again.id, builds.after.folder, record), 'utf8')).toBe('prunedAt: first')
})

test.each([[undefined, 'could not check'], ['explained', 'works']] as const)(
  'a failure that nobody confirmed stays open on the same build unless a reader explains it: %s', async (reader, answer) => {
    await using app = await panel()
    const check = repairs(app, undefined, { writtenBy: 'session' })
    expect((await check([false, false, true], { reader })).answer).toBe('could not check')
    expect((await check(0)).answer).toBe(answer)
  })

test.each<[string, Answer[], boolean, Run['answer']]>([
  ['a new one stays open if its build passes', ['dimmed', 'dimmed', true], false, 'could not check'],
  ['a new one is gone once a reader explains it', ['dimmed', 'dimmed', 'dimmed', 'dimmed', true], true, 'works'],
  ['the same one, even seen only once, stays open whatever a reader explains', [false, ...controls(true), true], true, 'could not check'],
])('after a repaired failure %s', async (_name, answers, explained, answer) => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing', writtenBy: 'session' })
  await check([false, false, true], { reader: 'real' })
  expect((await check([true])).answer).toBe('works')
  expect((await check(answers)).answer).toBe('could not check')
  expect((await check(2, explained ? { reader: 'explained', corrections: [right] } : {})).answer).toBe(answer)
})

test('the fix works once a reader has explained what the same build showed before and after a pass', async () => {
  await using app = await panel()
  const check = repairs(app, undefined, { writtenBy: 'session' })
  await check([false, false, true, false, false])
  expect((await check(0)).answer).toBe('could not check')
  await check(0, { reader: 'explained' })
  expect((await check([true])).answer).toBe('works')
})

test('a reader who explains something else on the same build takes nothing back that another one confirmed', async () => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing', writtenBy: 'session' })
  expect((await check([false, false, 'dimmed', 'dimmed', true], { reader: 'real' })).answer).toBe('broken')
  const again = await check(0, { reader: 'explained', corrections: [right] })
  expect(again).toMatchObject({ answer: 'could not check', cases: [{ check: 'c1', answer: 'works' }, { check: 'porch' }] })
})

test('an old bug that the same build shows next takes nothing back that a reader confirmed', async () => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing', writtenBy: 'session' })
  await check([false, false, 'dimmed', 'dimmed', true], { reader: 'real' })
  expect(await check(0, { old: ['dimmed'], reader: 'real' })).toMatchObject({
    answer: 'could not check', oldBugs: [{ check: 'porch' }], cases: [{ check: 'porch', previous: { actual: false } }],
  })
  expect((await check(0)).answer).toBe('could not check')
})

test('a crash stays open beside the wrong value that the same build shows next', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check([503, 503, false, false, true])
  const crash = { answer: 'could not check', failed: 0, previous: { crash: true, failed: 2 } }
  expect((await check(0)).cases).toMatchObject([{ ...crash, tried: 2 }, { answer: 'broken', check: 'porch', failed: 2 }])
  const again = await check(0)
  expect(again.cases).toMatchObject([{ ...crash, tried: 1, previous: { tried: 4 } }, { answer: 'could not check', previous: { failed: 2 } }])
  expect(render(again)).toContain('2 of 4 times before this fix. The build has not changed since it failed')
})

test('a crash stays open if the same build answers but its check cannot be read', async () => {
  await using app = await panel()
  const check = repairs(app, [twoChecks()])
  await check([false, false, true])
  const { id } = await check([503, 503])
  const again = await restore(await app.start({ earlier: 'runs/' + id, message: '' }), signal)
  await replaySaved(again, async () => [
    { expectation: 'porch', check: 'porch', answer: 'could not check', restsOn: [], details: 'The page kept loading.', reason: 'not settled' },
    { expectation: 'porch', check: 'glow', answer: 'works', restsOn: [], failed: 0, tried: 1 },
  ])
  expect(again.saved.cases).toMatchObject([
    { check: 'porch' }, { check: 'glow' }, { answer: 'could not check', previous: { crash: true, failed: 2, tried: 2 } },
  ])
})

test('a check that held beside the failure still holds when the same build passes', async () => {
  await using app = await panel()
  const check = repairs(app, [twoChecks()])
  await check([false, false, true])
  const again = await check(0)
  expect(again.cases).toMatchObject([{ check: 'glow', answer: 'works' }, { check: 'porch', answer: 'could not check' }])
  expect(again.gaps).toHaveLength(1)
})

test('a wrong value and a crash both survive a repair that ended early', async () => {
  await using app = await panel()
  const check = repairs(app)
  await check(both)
  for (const run of ['1', '2']) {
    expect((await check([])).cases).toMatchObject([
      { answer: 'could not check', previous: { run, crash: true, failed: 2, tried: 5 } },
      { check: 'porch', answer: 'could not check', previous: { run, actual: false, failed: 3, tried: 3 } },
    ])
  }
  expect(await check([true, 503])).toMatchObject({ answer: 'could not check', cases: [
    { answer: 'could not check', previous: { run: '3', crash: true, failed: 2, tried: 5 } }, { check: 'porch', answer: 'works' },
  ] })
})

test.each([
  ['wrong value', 'The replay returned no result for this check.'], ['crash', 'One good replay does not show that this is gone.'],
])('a %s that came only sometimes stays open after a repair that showed only the other', async (kind, missing) => {
  await using app = await panel()
  const check = repairs(app)
  const wrong = kind === 'crash' ? 503 : false
  const first = await check([wrong, true, wrong, true, true])
  expect(first.cases).toMatchObject([{ check: 'porch', answer: 'broken', failed: 2, tried: 5 }])
  const open = { answer: 'could not check', previous: { failed: 2, tried: 5, failing: first.builds.after.hash } }
  const second = await check([kind === 'crash' ? false : 503])
  expect(second.answer).toBe('broken')
  expect(render(second)).toContain(missing)
  expect(second.cases).toHaveLength(2)
  expect(second.cases).toContainEqual(expect.objectContaining({ ...open, previous: expect.objectContaining(open.previous) }))
  const third = await check([true])
  expect(third).toMatchObject({ answer: 'could not check' })
  expect(third.cases).toContainEqual(expect.objectContaining({ ...open, previous: expect.objectContaining(open.previous) }))
})

test('crashes that have not come back stay with their own recordings of the same promise', async () => {
  await using app = await panel()
  const night = lamp('porch')
  night.checks[0]!.id = 'night'
  const check = repairs(app, [lamp('porch'), night])
  await check([...both, false, 503, false, false, false, 503, 503, 503, 503, 503])
  for (const run of ['1', '2']) {
    const repair = await check([true])
    expect(repair.cases.filter(c => !c.check).map(c => c.previous)).toMatchObject([
      { run, check: 'porch', failed: 2, tried: 5 }, { run, check: 'night', failed: 1, tried: 5 },
    ])
  }
  const repaired = await check([true], { corrections: [afterRooms(porchError)] })
  expect(repaired.answer).toBe('could not check')
  expect(repaired.cases.filter(c => !c.check)).toMatchObject([{ previous: { check: 'night', failed: 1, tried: 5 } }])
})

test.each([[503, 'works'], [502, 'could not check'], ['exit', 'could not check']] as const)('a single 503 only matches the same error on the old build (%o)', async (old, answer) => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing' })
  expect((await check([false, 503, false, false, false], { old: [true, true, old, true, true] })).answer).toBe('broken')
  expect(await check([true])).toMatchObject({ answer })
})

test('a crash never confirms a different failure on the same recording', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const r = lamp('desk')
  record(initial, r)
  initial.expectations[0]!.writtenBy = 'session'
  const before = observe(initial, r, 'desk', 'before', true)
  for (const purpose of ['first', 'again'] as const) {
    initial.attempts.push({
      id: purpose, purpose, build: 'after', expectation: 'desk', check: 'desk', readings: [], steps: [],
      failures: [{ id: 'crash-' + purpose, kind: 'exit', details: 'The app exited.', lastLines: [] }],
    })
  }
  initial.cases.push({
    expectation: 'desk', check: 'desk', answer: 'broken', old: false, title: 'The app stopped', before: [before],
    restsOn: ['crash-first', 'crash-again'], failed: 2, tried: 2, failing: first.builds.after,
  })
  await first.finish({ ...initial, answer: 'broken' })
  const second = await app.start({ earlier: 'runs/1', message: '' })
  const repair = await restore(second, signal)
  const current = { ...result(second), ...repair.saved }
  const requests: Next = []
  await replaySaved(repair, async input => {
    play(current, input.recording, false)
    const { cases, next } = assess(input, current)
    requests.push(...next)
    return cases
  })
  expect(requests).toEqual([{ ask: 'second look' }])
  expect(repair.saved.cases[0]).toMatchObject({
    previous: { crash: true, failing: first.builds.after.hash }, next: [{ ask: 'second look' }],
  })
})

test.each([false, 'dimmed'] as const)('a message cannot withdraw a confirmed bug after a partial fix that showed %o only once', async value => {
  await using app = await panel()
  const check = repairs(app, undefined, { basis: 'existing' })
  const broken = await check([false], { reader: 'real' })
  expect(broken.answer).toBe('broken')
  const tickets = bugs(broken).found.map(({ identity }) => ({ id: 'porch', identity, open: true }))
  const partial = await check([value, true, true, true, true, ...Array<Answer>(5).fill(value)])
  expect(partial.cases).toMatchObject([{ answer: 'could not check', failed: 1, tried: 5 }])

  const words = 'The porch light stays off.'
  const store = await app.start({ earlier: 'runs/2', message: words })
  const repair = await restore(store, signal)
  const saved = { ...result(store), ...repair.saved }
  await replaySaved(repair, async input => {
    play(saved, input.recording, value)
    return assess(input, saved).cases
  })
  const item = saved.cases[0]!
  expect(item).toMatchObject({ answer: 'broken', failed: 2, tried: 2 })
  // Only the value that the second reader saw is confirmed.
  expect(item.next).toEqual(value === false ? undefined : [{ ask: 'second look' }])
  const doubt = { expectation: saved.expectations[0]!, recording: saved.recordings[0]!, item }
  const job = await sessionJobs({ run: store, registry: repair.registry, saved }).challenge(doubt, 120)
  const options = { run: store, job, saved } as unknown as VisitOptions
  await expect(validate(job, options, visits(options), repair.registry, {
    word: 'explained', old: false, because: 'The message says so.', proof: { sources: [{ from: 'fix', words }] },
  })).rejects.toThrow('cannot be withdrawn')

  expect(bugs(await check([true]), tickets).fixed).toEqual(['porch'])
})

test('a replacement can use the failing build but cannot borrow a confirmation or a control from another check', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const r = lamp('yard')
  const porch = lamp('porch')
  record(initial, r)
  record(initial, porch)
  initial.cases.push(play(initial, r, false), play(initial, porch, true))
  confirm(initial, r)
  await first.finish({ ...initial, answer: 'broken' })
  const second = await app.start({ earlier: 'runs/1', message: '' })
  const fix = await restore(second, signal)
  const replacement = { ...r, checks: [{ id: 'other', reading: 'light', equals: 'on', replaces: 'yard' }] }
  const prior = fix.previousFor(replacement).get('other')
  expect(prior?.failing).toBe(first.builds.after.hash)
  expect(prior?.confirmation).toBeUndefined()
  // A correction of the correction still belongs to the check of the earlier run.
  fix.saved.recordings.push(replacement)
  const better = { ...r, checks: [{ id: 'better', reading: 'light', says: 'on', replaces: 'other' }] }
  expect(fix.previousFor(better).get('better')).toEqual(prior)
  expect(fix.previousFor(porch).get('porch')).toEqual({ run: '1', answer: 'works', control: 'on an empty reading' })
  const other = { ...porch, checks: [{ id: 'new', reading: 'light', equals: 'on', replaces: 'porch' }] }
  expect(fix.previousFor(other).get('new')).toEqual({ run: '1', answer: 'works', inherited: true })
  expect(fix.previousFor({ ...replacement, expectation: 'loft' }).size).toBe(0)
  expect(fix.previousFor(lamp('loft')).size).toBe(0)
})

test('even if startup blocks replay, a later attempt can still find the failure', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const r = lamp('garage')
  record(initial, r)
  initial.cases.push(play(initial, r, false))
  await first.finish({ ...initial, answer: 'broken' })
  const second = await app.start({ earlier: 'runs/1' })
  const fix = await restore(second, signal)
  const saved = await second.finish({ ...result(second), ...fix.saved, stop: 'out of time' })
  expect(saved.cases[0]).toMatchObject({ answer: 'could not check', failing: { hash: first.builds.after.hash } })
})

test('a new case can quote a page seen on the prior build without importing the visit as a trial', async () => {
  await using app = await panel()
  const first = await app.start()
  const initial = result(first)
  const words = 'The night light stays on until dawn.'
  const attempt = { id: 'visit', purpose: 'look' as const }
  initial.attempts.push({
    ...attempt, build: 'after', steps: [], readings: ['notice', 'response'],
    looks: [{ as: 'visitor', id: 'view', result: {
      path: '/desk', text: [
        'path "/desk"', 'heading "Desk" [level=2]', 'paragraph', '  text "The night light stays on"',
        '  strong "until dawn."', 'paragraph', '  text "The timer works"', '  link "only at night" [url="/hours"]',
        '    text "only"', '    emphasis "at night"', '  text "."',
        'paragraph', '  text "You can set"', '  link "timers"', '  link "only at home"', '  text "."',
        'link "Home"', 'link "Settings"',
        'textbox [value="A draft."]', 'script error "A problem."',
      ].join('\n'), notLoaded: [],
    } }],
  })
  initial.readings.push({
    id: 'notice', build: 'after', attempt, person: 'visitor', place: '/desk', field: ['text'], record: '',
    state: 'read', value: JSON.stringify(words),
  })
  initial.readings.push({ ...initial.readings[0]!, id: 'response', place: 'GET /desk', field: ['body'] })
  await first.finish(initial)
  function citing(observation: string, quote = words) {
    return app.start({ earlier: 'runs/1', cases: [{
      expectation: {
        version: 1, id: 'desk-light', says: words,
        sources: [{ from: 'page', build: 'after', observation, words: quote }],
      },
      recording: supplied('desk'),
    }] })
  }
  for (const observation of ['view', 'notice']) {
    const second = await citing(observation)
    const fix = await restore(second, signal)
    const saved = await second.finish({ ...result(second), ...fix.saved })
    expect(saved.expectations[0]?.sources).toMatchObject([{ from: 'page', run: '1', observation, words }])
    expect(saved.attempts).toEqual([])

    const third = await app.start({ earlier: 'runs/' + saved.id, cases: second.asked.cases })
    const repeated = await restore(third, signal)
    expect(repeated.saved.expectations).toEqual(saved.expectations)
    expect(repeated.saved.recordings).toEqual(saved.recordings)
    await third.finish({ ...result(third), ...repeated.saved })
  }
  for (const quote of ['The timer works only at night.', 'You can set timers only at home.', 'Home', 'Settings']) {
    await expect(restore(await citing('view', quote), signal)).resolves.toBeDefined()
  }
  for (const quote of [
    'The night light stays on', 'The timer works', 'Desk The night light stays on until dawn.',
    'You can set timers', 'Home Settings', '/desk', '/hours', 'A draft.', 'A problem.',
  ]) {
    await expect(restore(await citing('view', quote), signal)).rejects.toThrow(/complete sentence/)
  }
  await expect(restore(await citing('response'), signal)).rejects.toThrow(/observation/)
})
