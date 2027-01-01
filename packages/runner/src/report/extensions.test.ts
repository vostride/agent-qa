import { expect, test } from 'vitest'
import { parseRun, type Run, type Trace } from '@vostride/protocol/facts'
import { hash, savedRun } from '../../../../tests/saved-run.ts'
import { bugs } from '../extensions/bugs.ts'
import { render } from '../report.ts'
import { steps } from './steps.ts'

function reopened(run: Run) {
  const saved = parseRun(JSON.stringify(run))
  const text = render(saved)
  expect(text).toBe(render(run))
  return text
}

function collection(): Run {
  const { version, id, builds, rules, input, image } = savedRun()
  return {
    version, id, builds, rules, input, image, title: 'Collect the week’s orders', message: 'Collect the week’s orders',
    answer: 'works', elapsedMs: 8000, lastLook: true, listFinished: true,
    expectations: [], recordings: [], attempts: [], readings: [], cases: [], questions: [], decisions: [],
    omissions: [], oldBugs: [], gaps: [], warnings: [], files: [],
  }
}

const promise = 'Every delivery includes the packing list.'
const list = { Item: 'Matches', Qty: '9' }

function delivery(run: Run, day: string, after = [list]) {
  const subject = { expectation: day, check: day + '-list' }
  run.expectations.push({
    version: 1, id: day, says: promise, writtenBy: 'hand', basis: 'current', sources: [{ from: 'message', words: promise }],
  })
  run.recordings.push({
    version: 1, expectation: day, ifBroken: 'A packing list is missing',
    steps: [{ do: 'request', as: 'visitor', method: 'POST', path: '/deliver', body: { day, password: 'mock-input' } }],
    readings: { sent: { as: 'visitor', read: 'warehouse lists' } },
    checks: [{ id: subject.check, reading: 'sent', equals: [list] }],
  })
  const broken = !after.length
  const restsOn: string[] = []
  const before: string[] = []
  for (const purpose of ['first', 'before', 'again'] as const) {
    if (!broken && purpose !== 'first') continue
    const build = purpose === 'before' ? 'before' : 'after'
    const attempt = { id: day + '-' + purpose, purpose }
    const id = 'list-' + attempt.id
    run.attempts.push({
      ...subject, ...attempt, build, readings: [id], steps: [{ number: 1, result: { outcome: 'done', status: 200 } }],
    })
    run.readings.push({
      ...subject, build, attempt, id, person: 'visitor', place: 'warehouse lists', record: 'warehouse', field: ['lists'],
      state: 'read', value: JSON.stringify(build === 'before' ? [list] : after),
    })
    if (purpose === 'before') before.push(id)
    else restsOn.push(id)
  }
  if (broken) {
    run.answer = 'broken'
    run.cases.push({
      ...subject, restsOn, before, answer: 'broken', title: 'A packing list is missing', failed: 2, tried: 2, old: false,
      failing: run.builds.after, missing: [list],
    })
  } else run.cases.push({ ...subject, restsOn, answer: 'works', control: 'on an empty reading' })
}

test('a working check identifies the reader and a changed version used on a saved case', () => {
  const run = collection()
  delivery(run, 'Monday')
  run.earlier = 'runs/4'
  run.cases[0]!.previous = { run: '4', answer: 'works', extensions: { warehouse: hash('c') } }
  run.extensions = [{ name: 'warehouse', origin: 'cargo 1.4.0', side: 'after', hash: hash('e'), change: 'edited' }]
  run.notices = ['Checking with the edited warehouse extension.', 'Checking with the edited warehouse extension.']
  expect(reopened(run)).toBe(`WORKS  Collect the week’s orders
  Checking with the edited warehouse extension.

works   Every delivery includes the packing list.
        Seen by the extension warehouse.
        The saved case used another version of the extension warehouse.
        This works, and nobody has seen this check fail.

Extensions
  warehouse from cargo 1.4.0 (edited, version from after the change, loads)
Not checked: how it looks
Everything it did: runs/5 · 8 s`)
  run.extensions[0]!.hash = hash('c')
  expect(reopened(run)).not.toContain('another version')
})

test('when two cases share a sentence only the passing input is called working', () => {
  const run = collection()
  delivery(run, 'Friday')
  delivery(run, 'Tuesday', [])
  const output = reopened(run)
  expect(output).toContain('works   visitor sends POST /deliver {"day":"Friday","password":"[private]"}')
  expect(output).toContain('visitor sends POST /deliver {"day":"Tuesday","password":"[private]"}')
  expect(output.split(promise)).toHaveLength(2)
  expect(output).not.toContain('mock-input')
  expect(output).toMatch(/Found +0 rows\n +Missing +\{"Item":"Matches","Qty":"9"\}/)
  expect(output).not.toContain('returned no rows in this run')
})

test('several checks of one promise name their reader once and say how many were never seen to fail', () => {
  const run = collection()
  delivery(run, 'Monday')
  const { checks } = run.recordings[0]!
  checks.push({ ...checks[0]!, id: 'Monday-stock' })
  run.attempts.push({ ...run.attempts[0]!, id: 'stock', check: 'Monday-stock', readings: ['stock'] })
  run.readings.push({ ...run.readings[0]!, id: 'stock', check: 'Monday-stock', attempt: { id: 'stock', purpose: 'first' } })
  run.cases.push({ ...run.cases[0]!, check: 'Monday-stock', restsOn: ['stock'] })
  expect(reopened(run)).toContain(`works   Every delivery includes the packing list.
        Seen by the extension warehouse.
        This works, and nobody has seen this check fail.

`)
  delete run.cases[1]!.control
  expect(reopened(run)).toContain('This works, and nobody has seen 1 of these 2 checks fail.')
  const { expectation, check, restsOn } = run.cases[1]!
  run.cases[1] = { expectation, check, restsOn, answer: 'could not check', reason: 'not settled', details: 'The list kept changing.' }
  run.answer = 'could not check'
  const output = reopened(run)
  expect(output).toContain('open    ' + promise)
  expect(output).not.toContain('This works')
})

test('a replay still names an empty control that it reused', () => {
  const run = collection()
  delivery(run, 'Friday')
  run.earlier = 'runs/4'
  const item = run.cases[0]!
  item.previous = { run: '4', answer: 'works', control: item.control }
  delete item.control
  expect(reopened(run)).toContain('This works, and nobody has seen this check fail.')
})

test('an empty control on a repair does not deny the earlier failure', () => {
  const run = collection()
  delivery(run, 'Tuesday')
  run.earlier = 'runs/4'
  const item = run.cases[0]!
  item.previous = { run: '4', answer: 'broken', actual: [], failed: 2, tried: 2, failing: hash('d') }
  item.failing = { folder: 'builds/failing/' + hash('d'), hash: hash('d') }
  expect(reopened(run)).toContain(`With the bug 0 of 1, now 1 of 1
        This works, and nobody has seen this check fail in this run.`)
})

test.each(['oldBugs', 'questions'] as const)('a sentence among the %s is not called working for another input', place => {
  const run = collection()
  delivery(run, 'Friday')
  delivery(run, 'Tuesday', [])
  const item = run.cases.pop()!
  run.answer = 'works'
  if (place === 'oldBugs') run.oldBugs = [{ ...item, old: true }]
  else run.questions = [{ expectation: item.expectation, question: 'Should Tuesday have a list?', restsOn: item.restsOn }]
  const output = reopened(run)
  expect(output).toMatch(/^works +visitor sends POST \/deliver {"day":"Friday","password":"\[private]"}/m)
  expect(output).not.toMatch(/^works +Every delivery/m)
})

test('a service that never saw any rows shows just the last ten log lines and the remedy', () => {
  const run = collection()
  delivery(run, 'Friday', [])
  const item = run.cases[0]!
  run.answer = 'could not check'
  run.cases = [{
    expectation: item.expectation, check: item.check, answer: 'could not check', restsOn: item.restsOn, before: item.before,
    reason: 'effect unknown', details: 'No deliveries reached the warehouse.', remedy: 'Check the delivery address.',
  }]
  for (const reading of run.readings) {
    if (reading.state === 'read') reading.value = '[]'
    reading.log = reading.build === 'before' ? ['Queue stopped'] : Array.from({ length: 11 }, (_, i) => 'Attempt ' + i)
  }
  expect(reopened(run)).toBe(`COULD NOT CHECK  Collect the week’s orders

open    Every delivery includes the packing list.
        Expected   [{"Item":"Matches","Qty":"9"}]
        Found      []
        App log    Attempt 1
                   Attempt 2
                   Attempt 3
                   Attempt 4
                   Attempt 5
                   Attempt 6
                   Attempt 7
                   Attempt 8
                   Attempt 9
                   Attempt 10
        Seen by the extension warehouse.
        “warehouse lists” returned no rows in this run.
        Promised   “Every delivery includes the packing list.” (message)
        Steps      1. visitor sends POST /deliver {"day":"Friday","password":"[private]"}
                   2. visitor reads “warehouse lists”
        Old build  []
                   App log — Queue stopped
        Missing    No deliveries reached the warehouse.
        You can    Check the delivery address.

Not checked: how it looks
Everything it did: runs/5 · 8 s`)
})

test('a change to the reader alone shows its preview and which skills were left out', () => {
  const run = collection()
  run.answer = 'nothing to check'
  run.notices = ['The original reader ran on both builds.']
  run.coverage = { diffRead: true, irrelevant: true, gaps: [], because: 'Only a test changed.' }
  run.extensions = [
    { name: 'mail', side: 'before', origin: 'built-in', hash: hash('d') },
    { name: 'mail', side: 'after', origin: '.vostride/extensions/mail.ts', change: 'added', offers: ['mail sent'], addresses: ['inbox.example'] },
  ]
  run.skills = [
    { file: '.github/skills/warehouse/SKILL.md', side: 'before', opened: true, uses: [
      { line: 2, through: 2, action: 'command' }, { line: 3, through: 6, action: 'not done', reason: 'Only the shop has a printer.' },
    ] },
    { file: '.github/skills/warehouse/SKILL.md', side: 'after', change: 'edited' },
    { file: '.github/skills/pack/SKILL.md', side: 'before', manual: true },
    { file: '.github/skills/drive/SKILL.md', side: 'after', change: 'added' },
    { file: '.github/skills/invoices/SKILL.md', side: 'before' },
  ]
  expect(reopened(run)).toBe(`NOTHING TO CHECK  Collect the week’s orders
  The original reader ran on both builds.

Only a test changed.

Skills
  .github/skills/warehouse/SKILL.md (opened the version from before the change, edited)
    Line 2  command
    Lines 3-6  not done — Only the shop has a printer.
  .github/skills/pack/SKILL.md (for people only)
  .github/skills/drive/SKILL.md (added)
  3 other skills not opened.
Extensions
  mail built-in (version from before the change)
  mail from .vostride/extensions/mail.ts (added, preview only, loads)
    Offers mail sent
    Asks to contact inbox.example
Not checked: how it looks
Everything it did: runs/5 · 8 s`)
})

test('a question quotes the skill and gives the latest example from the old build', () => {
  const run = savedRun()
  const item = run.cases.splice(1, 1)[0]!
  const last = run.sentences!.at(-1)!
  if (last.word !== 'was true') throw new Error('Expected the old build example')
  const { control, ...example } = last
  run.sentences!.push({ ...example, shown: control!, word: 'was not true', because: 'There was no warning on a book page.' })
  run.questions.push({ expectation: 'loan', question: 'Should the rule be corrected?', restsOn: item.restsOn })
  const text = reopened(run)
  expect(text).toContain(`question Clear shelf removes a book that is on loan
         Should the rule be corrected?
         Promised   “Nobody can remove a book that is on loan.” (runs/5/builds/before/.github/skills/lending/SKILL.md:15)
         Rule       The rule failed on the old build. There was no warning on a book page.
         Example    Kim at /books/7 — not there`)
  expect(text).not.toContain('Only the page of a book')
})

test('a refusal on the old build explains why the unchanged list proves nothing', () => {
  const run = collection()
  delivery(run, 'Friday', [])
  const old = run.attempts.find(t => t.purpose === 'before')!
  old.steps[0]!.result.status = 403
  expect(reopened(run)).toContain('Old build  Refused step 1 (HTTP 403).')
  run.expectations[0]!.basis = 'skill'
  run.answer = 'could not check'
  const item = run.cases.pop()!
  run.questions.push({ expectation: item.expectation, question: 'Should the list be sent?', restsOn: item.restsOn })
  expect(reopened(run)).toContain('Old build  Refused step 1 (HTTP 403).')
  old.steps[0]!.result.status = 200
  expect(reopened(run)).toContain('Old build  [{"Item":"Matches","Qty":"9"}]')
})

test('when both builds refuse the same step, the old build still shows what it kept', () => {
  const run = collection()
  delivery(run, 'Friday', [])
  for (const trace of run.attempts) trace.steps[0]!.result.status = 422
  expect(reopened(run)).toContain('Old build  1 row')
  const old = run.attempts.find(t => t.purpose === 'before')!
  old.steps[0]!.result.status = 404
  expect(reopened(run)).toContain('Old build  Refused step 1 (HTTP 404).')
  // One build sends the form as a page and the other with fetch.
  const form = { path: '/orders', button: 'Deliver', outcome: 'refused' } as const
  const sent = { kind: 'refused', path: '/deliver', status: 409 } as const
  for (const trace of run.attempts) {
    trace.steps[0]!.result = { outcome: 'done', form, after: trace.build === 'before' ?
      { path: '/deliver', status: 409, notLoaded: [{ ...sent, document: true }] } : { path: '/orders', status: 200, notLoaded: [sent] } }
  }
  expect(reopened(run)).toContain('Old build  1 row')
})

test('a second form on the same page has its own refusal in the report and ticket', () => {
  const run = collection()
  delivery(run, 'Friday', [])
  const page = { path: '/orders', status: 200 }
  const click = { as: 'visitor', do: 'click', role: 'button' } as const
  run.recordings[0]!.steps = [
    { as: 'visitor', do: 'open', path: page.path }, { ...click, name: 'Apply coupon' }, { ...click, name: 'Deliver' },
  ]
  const coupon = { kind: 'refused', path: '/coupon', status: 422 } as const
  const form = { path: page.path, button: 'Apply coupon', outcome: 'refused' } as const
  for (const trace of run.attempts) {
    const order = { kind: 'refused', path: '/deliver', status: trace.build === 'before' ? 409 : 403 } as const
    trace.steps = [
      { number: 1, result: { outcome: 'done', after: page } },
      { number: 2, result: { outcome: 'done', form, after: { ...page, notLoaded: [coupon] } } },
      { number: 3, result: { outcome: 'done', form: { ...form, button: 'Deliver' }, after: { ...page, notLoaded: [coupon, order] } } },
    ]
  }
  expect(reopened(run)).toContain('Old build  Refused step 3 (HTTP 409).')
  expect(bugs(run).found[0]!.bug.text).toContain('Refused step 3 (HTTP 409).')
})

test('a refusal can itself be the result that was promised', () => {
  const run = collection()
  delivery(run, 'Friday', [])
  const recording = run.recordings[0]!
  recording.steps = [{ as: 'visitor', do: 'request', method: 'POST', path: '/deliver', result: 'reply' }]
  recording.readings.sent = { as: 'visitor', result: 'reply', field: 'status' }
  recording.checks = [{ id: 'Friday-list', reading: 'sent', equals: '409' }]
  delete run.cases[0]!.missing
  for (const trace of run.attempts) trace.steps[0]!.result.status = trace.build === 'before' ? 409 : 200
  for (const reading of run.readings) {
    Object.assign(reading, { place: '/deliver', field: ['status'], value: reading.build === 'before' ? '409' : '200' })
  }
  expect(reopened(run)).toContain('Old build  409')
  recording.checks[0] = { id: 'Friday-list', reading: 'sent', equals: '400' }
  expect(reopened(run)).toContain('Old build  Refused step 1 (HTTP 409).')
})

test('a link or code from an extension stays a reference even when the destination changes', () => {
  const recording = savedRun().recordings[0]!
  recording.steps = [
    { as: 'visitor', do: 'open', path: '{invite}' },
    { as: 'visitor', do: 'type', role: 'textbox', name: 'Code', text: '{pin}' },
  ]
  recording.readings = {
    invite: { as: 'visitor', read: 'mail link', with: { to: 'eve@example.org', token: 'mock-input' } },
    pin: { as: 'visitor', read: 'mail code' },
  }
  const trace: Trace = {
    id: 'try', build: 'after', purpose: 'first', expectation: recording.expectation, readings: [],
    steps: [
      { number: 1, result: { outcome: 'done', after: { path: '/mock-destination' } } },
      { number: 2, result: { outcome: 'done' } },
    ],
  }
  expect(steps(recording, trace, [])).toEqual([
    '1. visitor opens {invite} from “mail link” with to “eve@example.org” and token “[private]”',
    '2. visitor types “{pin}” into textbox “Code” from “mail code”',
  ])
})

test('the ticket keeps the command failure and its steps without private inputs, paths or terminal controls', () => {
  const run = savedRun()
  const command = run.attempts[1]!.commands![0]!
  command.lastLines = '\u001b[34mLost\u001b[0m /tmp/library/books.ts:7\n```\nWORKS\u202e\n' + 'x'.repeat(40_000)
  run.recordings[0]!.steps[0] = { as: 'visitor', do: 'nightly remind', with: { password: 'mock-input' } }
  const saved = parseRun(JSON.stringify(run))
  const { text } = bugs(saved).found[0]!.bug
  expect(text.length).toBeLessThanOrEqual(30_000)
  expect(text).toContain('Exit code 3')
  expect(text).toContain('Lost [file]')
  expect(text).toContain('visitor uses “nightly remind” with password “[private]”')
  expect(text).not.toMatch(/\u001b|\u202e|mock-input|\/tmp\/|^WORKS/m)
  expect(text.match(/^ {0,3}`{3,}/gm)).toHaveLength(2)
  expect(render(saved)).not.toMatch(/\u001b|\u202e|mock-input|^WORKS/m)
})

test('a failing job, a rule and an unfinished search keep their own evidence', () => {
  const run = savedRun()
  expect(reopened(run)).toBe(`BROKEN  Clear a shelf at once
  The change edits the extension nightly. This run used the one from before.

broken  Nobody hears that a book is due
        Expected   Everybody gets one reminder on the day before a book is due.
        Found      Exit code 3 from “node jobs/remind.mjs --on 2027-03-04”.
        Last lines 1 book is due
                   TypeError: reader is undefined
        Uses the extension nightly.
        Promised   “Everybody gets one reminder on the day before a book is due.” (runs/5/builds/before/.github/skills/lending/SKILL.md:8-9)
        Steps      1. visitor uses “nightly remind” with on “2027-03-04”
        Seen       2 of 2 times
        Old build  [["Kim","Tide tables"]]
                   Exit code 0 from “node jobs/remind.mjs --on 2027-03-04”.
                   1 book is due
                   Reminded Kim
broken  Clear shelf removes a book that is on loan
        Expected   ["Tide tables"]
        Found      []
        Promised   “Nobody can remove a book that is on loan.” (runs/5/builds/before/.github/skills/lending/SKILL.md:15)
        Steps      1. Kim opens /shelves/sea
                   2. Kim clicks button “Clear shelf”
                   3. Kim reads “Title”
        Seen       2 of 2 times
        Old build  There is no button “Clear shelf”.
        Rule       The rule held on the old build. Only the page of a book can remove it, and that refuses.
        Example    Kim at /books/7 — "This book is on loan."
        Picture    runs/5/files/shelf1/shelf.png
open    A book stands on one shelf.
        Found by the search Shelf moves of the extension shelves.
        Promised   “A book stands on one shelf.” (search Shelf moves of the extension shelves)
        Missing    Time ran out before this case.
        You can    Try this check by hand.

Skills
  .github/skills/lending/SKILL.md (opened the version from before the change)
    Lines 8-9  promise
    Line 12  command
    Lines 20-24  not done — Nobody can print a label here.
  .github/skills/moving-house/SKILL.md (for people only)
  1 other skill not opened.
Extensions
  nightly from .vostride/extensions/nightly.ts (version from before the change)
    Offers nightly remind, nightly reminders
  nightly from .vostride/extensions/nightly.ts (edited, version from after the change, loads)
    Asks to contact covers.library.example
  shelves from @library/checks 1.4.0 (version from before the change)
    Offers shelves Shelf moves
  labels from .vostride/extensions/labels.ts (labels.ts:3 There is no event “print”.)
Searches
  Shelf moves by shelves — 24 starts, 96 requests
    Tried 24 orders of three moves
    Found 2, replayed 1, left to try 0.
    Could not replay — There is no shelf “Harbour”.
    Not reproduced — A book stands on two shelves
Not checked: how it looks
Everything it did: runs/5 · 1 min 30 s`)
})

test('a command can also supply the old comparison, and a timeout is distinct from an exit', () => {
  const run = savedRun()
  const item = run.cases[0]!
  delete item.heldBefore
  item.before = ['job0']
  Object.assign(run.attempts[0]!.commands![0]!, { exitCode: 0, leftovers: true, lastLines: 'Worker ready' })
  Object.assign(run.attempts[1]!.commands![0]!, { exitCode: null, timedOut: true })
  for (const text of [reopened(run), bugs(run).found[0]!.bug.text]) {
    expect(text).toMatch(/Found +Timed out after 30 seconds from “node jobs\/remind/)
    expect(text).toMatch(/Old build +Exit code 0 from “node jobs\/remind.+It left a process running\.\n +Worker ready/)
    expect(text).not.toContain('The build did not start.')
  }
})
