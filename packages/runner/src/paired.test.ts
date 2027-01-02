import { expect, test } from 'vitest'
import { assess } from '@vostride/answers/attempts'
import { compareCheck } from '@vostride/answers/compare'
import { crashId, Recording, type Check } from '@vostride/protocol/cases'
import { Run, type Reading, type SavedExpectation, type Trace } from '@vostride/protocol/facts'
import { scans } from '@vostride/protocol/scans'
import { expectations, readExtension } from './attempt/extensions.ts'
import { bugs } from './extensions/bugs.ts'
import type { Services } from './extensions/services.ts'
import { followUps } from './follow-ups.ts'
import { citedPages, previousChecks, previousFor } from './repairs/history.ts'
import { render } from './report.ts'
import { checkedVisit } from './search/visits.ts'

const entry: SavedExpectation = {
  version: 1, id: 'transfer', writtenBy: 'hand', basis: 'existing', says: 'Only one account holds the pass.', sources: [],
}
const check: Check = { id: 'holder', reading: 'api', or: 'sheet', says: 'Valid' }
const recording = Recording.parse({
  version: 1, expectation: entry.id, ifBroken: 'The same pass is valid for both accounts',
  steps: [
    { as: 'Jin', tab: 'sales', do: 'open', path: '/passes' },
    { as: 'Jin', tab: 'sales', do: 'click', role: 'button', name: 'Issue', makes: { name: 'pass', key: 'ID', where: {} } },
    { as: 'Noa', do: 'request', method: 'GET', path: '/pass', result: 'reply' },
  ],
  readings: {
    api: { as: 'Noa', result: 'reply', field: 'body' },
    sheet: { as: 'Jin', tab: 'sales', file: '{pass}', link: 'Download', column: 'State' },
  },
  readAfter: { sheet: 2 }, checks: [check],
})

function study(wrong: boolean, rule = check, ...earlier: Check[]) {
  const recordings = [...earlier, rule].map(c => ({ ...recording, checks: [c] }))
  const run: Run = {
    version: 1, id: wrong ? '1' : '2', title: 'Issue passes', message: 'Issue passes', input: 'asked.json', rules: 1, elapsedMs: 50,
    builds: {
      before: { folder: 'builds/before', hash: (wrong ? 'a' : 'b').repeat(64) },
      after: { folder: 'builds/after', hash: (wrong ? 'b' : 'c').repeat(64) },
    },
    image: 'sha256:' + 'd'.repeat(64), answer: wrong ? 'broken' : 'works', listFinished: true, lastLook: true,
    expectations: [entry], recordings: structuredClone(recordings), attempts: [], readings: [], files: [], cases: [], decisions: [],
    warnings: [], questions: [], oldBugs: [], gaps: [], omissions: [],
  }
  for (const purpose of ['first', 'before', 'again', 'before'] as const) {
    const id = 'try' + run.attempts.length
    const build = purpose === 'before' ? 'before' : 'after'
    const keys = { build, expectation: entry.id, check: rule.id } as const
    const trace: Trace = {
      id, ...keys, purpose, steps: [
        { number: 1, result: { outcome: 'done' } },
        { number: 2, result: { outcome: 'done', made: { pass: '155' } } },
        { number: 3, result: { outcome: 'done', status: 200 } },
      ], readings: [id + '-csv', id + '-reply'],
    }
    const held = (build === 'after') === wrong
    const kept = ['download.csv', 'page.png']
    const attempt = { id, purpose }
    run.readings.push({
      ...keys, id: id + '-csv', attempt, step: 2, person: 'Jin', place: '/passes', record: '155', field: ['State'], kept,
      scan: { state: 'complete', path: '/passes', as: 'Jin', step: 2, afterDownload: true, violations: [] },
      state: 'read', value: held ? '["Valid"]' : '["Transferred"]',
    }, {
      ...keys, id: id + '-reply', attempt, step: 3, person: 'Noa', place: 'GET /pass', record: '', field: ['body'],
      state: 'read', value: '"Valid"',
    })
    for (const name of kept) run.files.push({ path: 'files/' + id + '/' + name, hash: 'e'.repeat(64) })
    run.attempts.push(trace)
  }
  if (!rule.or) {
    run.readings = run.readings.filter(r => r.person === 'Jin')
    for (const trace of run.attempts) trace.readings.pop()
  }
  run.cases = assess({ expectation: entry, recording: recordings.at(-1)! }, run).cases
  return Run.parse(run)
}

test('a waiting service matters only when both sides together miss the check', () => {
  for (const wrong of [true, false]) {
    const [sheet, api] = study(wrong).readings
    const measured = new Map<string, Reading>()
    const first = expectations([check], 'sheet', measured)
    expect(first.holds).toBeUndefined()
    expect(first.expected).toEqual(['Valid'])
    measured.set('sheet', { ...sheet!, check: 'other', expected: 'Transferred' })
    expect(expectations([check], 'api', measured).holds!(api!)).toBe(!wrong)
    measured.clear()
    measured.set('api', api!)
    expect(expectations([check], 'sheet', measured).holds!(sheet!)).toBe(!wrong)
  }
})

test('a mail that is still on its way to the first of two people is waited for', async () => {
  const replies = [{ says: 'Valid' }, { equals: ['Valid'] }, { equals: [] }].map(wanted => {
    let asked = 0
    const services = {
      quiet: async () => undefined, hide: () => (text: string) => text, call: () => async () => ++asked > 4 ? [{ text: 'Valid' }] : [],
    } as unknown as Services
    return readExtension(services, new AbortController().signal, { read: 'mail sent', as: 'Noa', column: 'text' },
      { id: 'mail', expectation: entry.id, check: check.id, attempt: { id: 'try', purpose: 'first' }, build: 'after' },
      expectations([{ id: check.id, reading: 'noa', or: 'jin', ...wanted }], 'noa', new Map()))
  })
  for (const reply of await Promise.all(replies)) expect(reply).toMatchObject({ state: 'read', value: '["Valid"]' })
})

test('the companion owns the picture, file and scan even when it was read first', () => {
  const run = study(true)
  expect(run.cases[0]).toMatchObject({ answer: 'broken', picture: 'files/try0/page.png', restsOn: ['try0-reply', 'try2-reply'] })
  const output = render(run)
  expect(output).toMatch(/Noa: "Valid"\s+Jin: \["Valid"\]/)
  expect(output).toContain('runs/1/files/try0/download.csv')
  expect(output).toMatch(/Jin in tab “sales” downloads .*155.*\s+.*Noa sends GET/)
  expect(scans(run).next().value?.point).toContain('"Jin","sales",["sheet"]')
  const cited = citedPages(run, [{ version: 1, id: entry.id, says: entry.says, sources: [
    { from: 'page', build: 'after', observation: 'try0-csv', words: 'Valid' },
  ] }])
  expect(cited?.size).toBe(0)
  const csv = run.readings[0]!
  csv.step = 3
  expect(() => Run.parse(run)).toThrow('different step')
  csv.step = 2
  csv.kept = ['page.png']
  expect(() => Run.parse(run)).toThrow('downloaded file')
})

test('a correction carries both values in written order until the number of readings changes', () => {
  const history = previousChecks(study(true))
  const prior = (next: Check, ...others: Recording[]) => previousFor({ ...recording, checks: [next] }, history, [recording, ...others]).get(next.id)
  const actual = ['Valid', ['Valid']]
  expect(prior(check)?.actual).toEqual(actual)
  const fixed = study(false)
  fixed.cases[0]!.previous = prior(check)
  expect(render(fixed)).toContain('With the bug Noa: "Valid" Jin: ["Valid"], now Noa: "Valid" Jin: ["Transferred"]')
  expect(prior({ ...check, id: 'other', replaces: check.id })?.actual).toEqual(actual)
  const single = { id: 'single', reading: 'api', says: 'Valid', replaces: check.id }
  expect(prior(single)).toMatchObject({ answer: 'broken', inherited: true })
  expect(prior(single)).not.toHaveProperty('actual')
  expect(prior({ ...check, id: 'pair', replaces: single.id }, { ...recording, checks: [single] })).not.toHaveProperty('actual')
  // A crash that a correction has only just shown isn't in the earlier run, unlike the check which that one replaces.
  expect(prior({ ...check, id: 'pair', replaces: crashId(single.id, 'The app stopped') }, { ...recording, checks: [single] })).toBeUndefined()
})

test('a correction naming the two people in reverse still attributes each earlier value to its owner', () => {
  const prior = previousChecks(study(true))
  const reversed = { ...check, id: 'reversed', reading: 'sheet', or: 'api', replaces: check.id }
  const fixed = study(false, reversed, check)
  const next = fixed.recordings.at(-1)!
  fixed.cases[0]!.previous = previousFor(next, prior, fixed.recordings).get(reversed.id)
  const text = render(fixed)
  expect(text).toContain('With the bug Jin: ["Valid"] Noa: "Valid", now Jin: ["Transferred"] Noa: "Valid"')
  const changed = structuredClone(next)
  changed.readings.sheet!.as = 'Sol'
  expect(previousFor(changed, prior, fixed.recordings).get(reversed.id)).not.toHaveProperty('actual')
})

test('a passing primary cannot close a ticket without the other result', () => {
  const first = bugs(study(true)).found[0]!
  expect(first.bug.text).toContain('Jin: ["Valid"]')
  const known = [{ id: 'pass', open: true, identity: first.identity }]
  const repaired = study(false)
  expect(bugs(repaired, known).fixed).toEqual(['pass'])
  const single = structuredClone(repaired)
  single.recordings[0]!.checks = [{ id: check.id, reading: 'api', says: 'Valid' }]
  single.cases[0]!.previous = { answer: 'broken', run: '1', failing: single.builds.before.hash }
  expect(bugs(single, known).untried).toEqual(['pass'])
  const trial = repaired.readings[0]!
  if (trial.state === 'read') trial.value = '["Valid"]'
  expect(bugs(repaired, known).untried).toEqual(['pass'])
  repaired.readings.shift()
  expect(bugs(repaired, known).untried).toEqual(['pass'])
})

test('an independent search can prove the same two readings in either order', () => {
  const known = [{ id: 'pass', open: true, identity: bugs(study(true)).found[0]!.identity }]
  const fix = study(false, { ...check, id: 'reversed', reading: 'sheet', or: 'api' })
  expect(bugs(fix, known).proof.get('pass')).toEqual(['try0-csv', 'try2-csv'])
  for (const reading of fix.readings) {
    if (reading.person === 'Noa') reading.place = 'GET /pass?other'
  }
  expect(bugs(fix, known).untried).toEqual(['pass'])
})

test('a ticket closes with a reviewed correction that takes in the second person or leaves one out', () => {
  const alone: Check = { id: 'jin', reading: 'sheet', says: 'Transferred' }
  for (const [first, better] of [[alone, check], [check, alone]] as const) {
    const known = [{ id: 'pass', open: true, identity: bugs(study(true, first)).found[0]!.identity }]
    const fix = study(false, { ...better, replaces: first.id }, first)
    expect(bugs(fix, known).fixed).toEqual([])
    fix.replacements = [{ expectation: entry.id, check: better.id, answer: 'whole', why: 'The same transfer is checked.' }]
    expect(bugs(Run.parse(fix), known).fixed).toEqual(['pass'])
    fix.cases[0]!.before = []
    expect(bugs(fix, known).fixed).toEqual([])
  }
})

const form = Recording.parse({
  version: 1, expectation: entry.id, ifBroken: 'Transferring the pass lost both copies',
  steps: [
    { as: 'Noa', do: 'open', path: '/pass' },
    { as: 'Jin', do: 'open', path: '/pass' },
    { as: 'Jin', do: 'click', role: 'button', name: 'Transfer', deciding: true },
  ],
  readings: { left: { as: 'Noa', role: 'status' }, right: { as: 'Jin', role: 'status' } },
  checks: [{ id: check.id, reading: 'left', or: 'right', says: 'Valid' }],
})

function play(purpose: 'before' | 'first' | 'control' | 'look', steps = form.steps) {
  const id = crypto.randomUUID()
  const attempt = purpose === 'control' ? { id, purpose, control: 'without the deciding step' } as const : { id, purpose }
  const build = purpose === 'before' ? 'before' : 'after'
  const readings = ['Noa', 'Jin'].map((person, i): Reading => ({
    id: id + '-' + i, attempt, build, person, expectation: entry.id, check: check.id,
    step: steps.length, place: '/pass', record: '', field: ['status'], state: 'read', value: i && purpose !== 'control' ? '"Valid"' : '"Invalid"',
  }))
  const trace: Trace = {
    ...attempt, build, expectation: entry.id, check: check.id, readings: readings.map(r => r.id),
    steps: steps.map((step, i) => ({ step, number: i + 1, result: { outcome: 'done' } })),
  }
  return { trace, readings }
}

test('clearing an interrupted visit requires both effects after the interrupted action', () => {
  const { trace } = play('look')
  trace.steps[2]!.result = { outcome: 'unknown', because: 'The page did not settle.' }
  const after = play('first')
  const trials = [play('before'), after, play('control', form.steps.slice(0, 2))]
  const saved = {
    builds: study(true).builds, recordings: [form], attempts: trials.map(t => t.trace), readings: trials.flatMap(t => t.readings),
    cases: [{ expectation: entry.id, check: check.id, answer: 'works' as const, restsOn: [after.readings[0]!.id] }],
  }
  const checked = () => checkedVisit({ trace, last: [trace.steps.at(-1)!.step!] }, saved, {})
  expect(checked()).toBe(true)
  after.readings[1]!.step = 2
  expect(checked()).toBe(false)
  after.readings[1]!.step = 3
  after.trace.readings.pop()
  expect(checked()).toBe(false)
})

test('a form repeat needs both people to suggest a failed check', async () => {
  const { trace } = play('first')
  trace.steps[2]!.result = { outcome: 'done', form: { outcome: 'accepted', path: '/pass', button: 'Transfer' } }
  const repeat = (missing: boolean) => followUps({
    recording: form, trace, tried: new Set(), signal: new AbortController().signal,
    compare: (rule, readings) => compareCheck(rule, readings).result,
    async play({ recording }) {
      const trial = play('look', recording.steps)
      const other = trial.readings[1]!
      if (missing) trial.trace.readings.pop()
      else if (recording.steps[3]?.do === 'back' && other.state === 'read') other.value = '"Expired"'
      return trial
    },
  })
  expect(await repeat(true)).toEqual([])
  expect(await repeat(false)).toMatchObject([{ reading: { person: 'Noa' }, other: { person: 'Jin' } }])
})
