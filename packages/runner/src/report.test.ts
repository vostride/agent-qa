import { expect, test } from 'vitest'
import type { Expected } from '@vostride/protocol/cases'
import { parseRun, type Progress, type Run, type Trace, type Violation } from '@vostride/protocol/facts'
import { bugs } from './extensions/bugs.ts'
import { exitCode, progress, render, unsaved } from './report.ts'

const hash = 'a'.repeat(64)
const subject = { expectation: 'packing', check: 'packets' }
const defect = 'The packing list skips two packets'
const promise = 'The list includes every packet'
const words = 'Pack a row for each packet, including free samples.'
const packets = [['Lime\nmint', '2'], ['Basil', '1'], ['Basil', '1']]
const facts = (run: Run) => render(parseRun(JSON.stringify(run)))

function empty(): Run {
  return {
    version: 1, id: '7', input: 'asked.json', title: 'Print seed orders', message: 'Print seed orders\n\nUse the new printer.',
    decisions: [], image: 'sha256:' + hash, rules: 1, elapsedMs: 131_000,
    builds: { before: { folder: 'builds/before', hash }, after: { folder: 'builds/after', hash: 'b'.repeat(64) } },
    answer: 'could not check', listFinished: false, lastLook: false,
    expectations: [], recordings: [], attempts: [], readings: [], files: [], cases: [],
    warnings: [], questions: [], oldBugs: [], gaps: [], omissions: [],
  }
}

function packing() {
  const run = empty()
  run.expectations.push({
    version: 1, id: 'packing', says: promise, basis: 'existing', writtenBy: 'hand',
    sources: [{ from: 'before', file: 'README.md', words, line: 8, through: 8 }],
  })
  run.recordings.push({
    version: 1, expectation: 'packing', ifBroken: defect, values: { order: { startData: 'Spring' } },
    steps: [
      { do: 'open', as: 'Ivy', path: '/orders/{order}' },
      { do: 'click', as: 'Ivy', role: 'button', name: 'Add samples', in: { record: '{order.name}' }, deciding: true },
      { do: 'open', as: 'Bo', path: '/lists' },
      { do: 'click', as: 'Bo', role: 'button', name: 'Print', makes: { name: 'list', key: 'Id', where: {} } },
      { do: 'wait', as: 'Bo', row: '{list}', column: 'State', is: 'Ready' },
    ],
    readings: { csv: { as: 'Bo', file: '{list}', link: 'List', column: ['Herb', 'Weight'] } },
    checks: [{ id: 'packets', reading: 'csv', equals: packets }],
  })
  for (const [i, purpose] of (['before', 'first', 'again', 'before'] as const).entries()) {
    const id = 't' + i
    const build = purpose === 'before' ? 'before' : 'after'
    const reading = 'r' + i
    run.attempts.push({
      id, build, purpose, expectation: 'packing', readings: [reading],
      steps: [
        { number: 1, result: { outcome: 'done', after: { path: '/orders/42' } } },
        { number: 2, result: { outcome: 'done' } },
        { number: 3, result: { outcome: 'done' } },
        { number: 4, result: { outcome: 'done', made: { list: String(i + 10) } } },
        { number: 5, result: { outcome: 'done' } },
      ],
    })
    const kept = ['packing.csv', 'list.png']
    run.readings.push({
      ...subject, id: reading, attempt: { id, purpose }, build, person: 'Bo', place: '/lists', field: ['Herb', 'Weight'],
      record: 'Shipment', state: 'read', value: JSON.stringify(build === 'after' ? packets.slice(0, 1) : packets), kept,
    })
    for (const name of kept) run.files.push({ path: `files/${id}/${name}`, hash })
  }
  run.answer = 'broken'
  run.cases.push({
    ...subject, title: defect, answer: 'broken', failed: 2, tried: 2, old: false,
    restsOn: ['r2', 'r1'], before: ['r0', 'r3'], picture: 'files/t1/list.png',
    missing: packets.slice(1), tooMuch: [], failing: run.builds.after,
  })
  return run
}

function fixed() {
  const run = packing()
  run.id = '8'
  run.earlier = 'runs/7'
  run.answer = 'works'
  run.listFinished = run.lastLook = true
  run.readings[1] = { ...run.readings[1]!, state: 'read', value: JSON.stringify(packets) }
  const control = { id: 't2', purpose: 'control', control: 'without the deciding step' } as const
  Object.assign(run.attempts[2]!, control)
  run.attempts[2]!.steps.splice(1, 1)
  run.readings[2]!.attempt = control
  run.cases = [{
    ...subject, title: defect, answer: 'works', restsOn: ['r2', 'r1'], control: control.control, before: ['r0'],
    failed: 0, tried: 1, previous: { run: '7', answer: 'broken', actual: packets.slice(0, 1) },
    failing: { folder: 'builds/failing/' + hash, hash },
  }]
  return run
}

// Bo asks an API that spreads its reply over many lines.
function reply(check: { equals: Expected, inOrder?: boolean } | { says: string }, old: unknown, found: unknown, pointer?: string) {
  const run = packing()
  const recording = run.recordings[0]!
  recording.steps = [{ as: 'Bo', do: 'request', method: 'GET', path: '/orders', result: 'order' }]
  recording.readings = { list: { as: 'Bo', result: 'order', field: 'body', pointer } }
  recording.checks = [{ id: 'packets', reading: 'list', ...check }]
  for (const attempt of run.attempts) attempt.steps = [{ number: 1, result: { outcome: 'done' } }]
  for (const reading of run.readings) {
    reading.kept = []
    if (reading.state === 'read') reading.value = JSON.stringify(reading.build === 'before' ? old : found, null, 2)
  }
  const item = run.cases[0]!
  delete item.picture
  return { run, item }
}

function pale(run: Run, severity: 'warnings' | 'errors') {
  const scan = { as: 'Ivy', path: '/orders/42', state: 'complete' } as const
  const node = { rule: 'color-contrast', text: 'Café blend', target: ['.price'], actual: 2.18, required: 4.5 }
  run.attempts[0]!.steps[0]!.result.scan = { ...scan, id: 'old', violations: [] }
  run.readings[1]!.scan = { ...scan, as: 'Bo', path: '/lists', id: 'other', violations: [node] }
  run.attempts[1]!.looks = [{
    id: 'view', as: 'Ivy', step: 1, result: {
      path: scan.path, text: node.text, notLoaded: [], kept: ['list.png'],
      scan: { ...scan, id: 'new', violations: [{ ...node, text: 'Already pale' }, node] },
    },
  }]
  run[severity] = [{ scan: 'new', violation: 1, before: 'old', picture: 'files/t1/list.png' }]
}

test('the failing attempt supplies the exact rows, step bindings, original promise and pictures', () => {
  const run = packing()
  run.attempts = run.attempts.toReversed()
  run.readings = run.readings.toReversed()
  expect(facts(run)).toBe(`BROKEN  Print seed orders

broken  The packing list skips two packets
        Expected   3 rows
        Found      1 row
        Missing    ["Basil","1"]
                   ["Basil","1"]
        Promised   “${words}” (runs/7/builds/before/README.md:8)
        Steps      1. Ivy opens /orders/42
                   2. Ivy clicks button “Add samples” in “Spring”
                   3. Bo opens /lists
                   4. Bo clicks button “Print”
                   5. Bo waits for “State” in row “11” to be “Ready”
                   6. Bo downloads “List” from row “11” and reads “Herb”, “Weight”
        Seen       2 of 2 times
        Old build  3 rows
        Picture    runs/7/files/t1/list.png
        File       runs/7/files/t1/packing.csv

Not checked: how it looks
Everything it did: runs/7 · 2 min 11 s`)
})

test('a value that the failing attempt saved stands in the report, not its name', () => {
  const run = packing()
  run.recordings[0]!.checks = [{ id: 'packets', reading: 'csv', equals: [['{list}', '2']] }]
  run.readings = run.readings.map((r, i) => ({ ...r, state: 'read', value: '[["9","2"]]', expected: [[String(i + 10), '2']] }))
  Object.assign(run.cases[0]!, { missing: [], tooMuch: [] })
  expect(facts(run)).toContain('Expected   [["11","2"]]\n        Found      [["9","2"]]')
})

test('a comparison that had no type names its limitation where it failed, and a passing check takes one line', () => {
  const limitation = 'Compared the quantities as text.'
  const run = packing()
  run.cases[0]!.limitation = limitation
  expect(facts(run)).toContain('Comparison ' + limitation)

  const repaired = fixed()
  const item = repaired.cases[0]!
  item.limitation = limitation
  expect(facts(repaired)).toContain('With the bug 1 of 3, now 3 of 3')
  expect(facts(repaired)).not.toContain(limitation)
  delete item.previous
  delete item.failing
  expect(facts(repaired)).not.toContain(limitation)
})

test('the successful replay is compared with the failing build, not with its control', () => {
  const run = fixed()
  run.elapsedMs = 80_000
  run.decisions.push({ title: 'The printer skips a blank page', words: 'I want the first page to say “Seeds”.' })
  run.omissions.push('taxes', 'how it looks')
  expect(facts(run)).toBe(`WORKS  Print seed orders

works    The list includes every packet
         With the bug 1 of 3, now 3 of 3

intended The printer skips a blank page
         “I want the first page to say “Seeds”.”
Not checked: taxes
             how it looks
Everything it did: runs/8 · 1 min 20 s`)
})

test('a promise with the same words for somebody else takes no second line', () => {
  const run = fixed()
  const [{ checks: [check], ...recording }, expectation] = [run.recordings[0]!, run.expectations[0]!]
  run.expectations.push({ ...expectation, id: 'more' })
  run.recordings.push({ ...recording, expectation: 'more', checks: [{ ...check!, id: 'others' }] })
  run.cases.push({ expectation: 'more', check: 'others', answer: 'works', restsOn: ['r1'] })
  expect(render(run).split(promise)).toHaveLength(2)
})

test.each([
  ['a missing row', 'broken', packets.slice(0, 1), 'With the bug 1 of 3, now 3 of 3'],
  ['a wrong cell in as many rows', 'broken', packets.with(2, ['Basil', '7']), 'With the bug 2 of 3, now 3 of 3'],
  ['a row too many', 'broken', [...packets, ['Dill', '1']], 'With the bug 4 rows, now 3 rows'],
  ['a crash, which has no value', 'broken', undefined, 'In run 7 it was broken, now it works'],
  ['a failure that was not settled', 'could not check', packets.slice(0, 1), 'In run 7 it was 1 of 3, now 3 of 3'],
  ['nothing, because it worked before too', 'works', packets, ''],
] satisfies [string, Run['answer'], string[][] | undefined, string][])('a fix is compared with %s', (_name, answer, actual, line) => {
  const run = fixed()
  run.cases[0]!.previous = { run: '7', answer, actual }
  expect(facts(run)).toContain('works   The list includes every packet\n' + (line && ' '.repeat(8) + line + '\n') + '\nNot checked')
})

test('a bug that the fix has left is not shown as gone', () => {
  const run = packing()
  run.id = '8'
  run.earlier = 'runs/7'
  const item = run.cases[0]!
  item.previous = { run: '7', answer: 'broken', actual: [] }
  expect(facts(run)).toContain('        In run 7 it was 0 of 3, now 1 of 3\n')
  item.previous.actual = packets.slice(1, 2)
  expect(facts(run)).toContain('        In run 7 it was 1 of 3, now 1 of 3\n')

  const more = [...packets, ['Dill', '1']]
  for (const reading of run.readings) if (reading.state === 'read' && reading.build === 'after') reading.value = JSON.stringify(more)
  item.missing = []
  item.tooMuch = more.slice(3)
  item.previous.actual = more
  expect(facts(run)).toContain('        In run 7 it was 4 rows, now 4 rows\n')
})

test('a new regression has no repair summary for the earlier success', () => {
  const run = packing()
  run.id = '8'
  run.earlier = 'runs/7'
  run.cases[0]!.previous = { run: '7', answer: 'works', actual: packets }
  const output = facts(run)
  expect(output).toContain('Old build  3 rows')
  expect(output).not.toContain('In run 7')
})

test('a quote from the original build leads to the copy in this run, also when the run before is gone', () => {
  const run = fixed()
  run.answer = 'could not check'
  run.cases = [{ ...subject, answer: 'could not check', reason: 'not settled', details: 'It passed once.', restsOn: ['r1'] }]
  const source = { file: 'README.md', words, line: 8, through: 9, run: '7' }
  run.expectations[0]!.sources = [{ ...source, from: 'before' }, { ...source, from: 'after' }]
  expect(facts(run)).toContain(`“${words}” (runs/8/builds/before/README.md:8-9)\n                   “${words}” (run 7, runs/7/builds/after/README.md:8-9)`)
})

test('a page quoted from the run before is not mistaken for one of this run', () => {
  const run = packing()
  run.id = '8'
  run.earlier = 'runs/7'
  const source = { from: 'page', build: 'before', observation: 'r0', words: 'Every packet is on the list.' } as const
  run.expectations[0]!.sources = [source, { ...source, run: '7' }]
  const output = facts(run)
  expect(output).toContain('list.” (before page /lists)')
  expect(output).toContain('list.” (run 7, before page)')
})

test('all gaps and remedies precede successes, even with a passing replay and no model', () => {
  const run = fixed()
  run.answer = 'could not check'
  run.expectations.push({ version: 1, id: 'speed', says: 'The printer starts faster', writtenBy: 'session', basis: 'current', sources: [] })
  const speed = { expectation: 'speed', reason: 'cannot measure', details: 'Speed was not measured.', remedy: 'Time both printers.' } as const
  run.cases.push({ ...speed, answer: 'could not check', restsOn: [] })
  run.gaps.push({ ...speed, untried: ['a large order'] }, {
    reason: 'no model', untried: ['final review'], details: 'Claude is unavailable.', remedy: 'Sign in to Claude.',
  })
  const output = facts(run)
  expect(output).toMatch(/^COULD NOT CHECK .+[\s\S]*Final review\n +Missing +Claude is unavailable.\n +You can +Sign in to Claude./)
  expect(output).toMatch(/open +The printer starts faster\n +Untried +a large order\n +Missing +Speed was not measured.\n +You can +Time both printers.\nworks /)
  expect(output.match(/Time both printers/g)).toHaveLength(1)
})

test('an unpromised observation retains the question without changing the result', () => {
  const run = fixed()
  run.expectations.push({ version: 1, id: 'copies', says: 'A reprint gets a new number', writtenBy: 'session', basis: 'idea', sources: [] })
  run.attempts.push({
    id: 'visit', purpose: 'look', build: 'after', expectation: 'copies', steps: [], readings: [],
    looks: [{ as: 'Bo', id: 'copy', result: { path: '/lists', text: 'No. 27', notLoaded: [] } }],
  })
  run.questions.push({ expectation: 'copies', restsOn: ['copy'], question: 'Should it keep the original number?' })
  expect(facts(run)).toMatch(/^WORKS .+\n\nnobody said +A reprint gets a new number\n +Should it keep the original number\?\nworks /)
})

test.each(['warnings', 'errors'] as const)('new accessibility %s point to the exact scan and node', severity => {
  const run = fixed()
  pale(run, severity)
  if (severity === 'errors') run.answer = 'broken'
  const output = facts(run)
  expect(output).toContain(severity === 'warnings' ? 'WORKS  Print seed orders\n\nwarning ' : 'BROKEN  Print seed orders\n\nbroken ')
  expect(output).toMatch(/Text is too pale . “Café blend”\n +Contrast +2.18, it should be 4.5\n +Page +\/orders\/42, as Ivy\n +Picture +runs\/8\/files\/t1\/list.png\nworks /)
  expect(output).not.toContain('Already pale')
})

test('one warning names everyone who saw the same problem and keeps their pictures', () => {
  const run = fixed()
  const price = { rule: 'color-contrast', text: 'Reduced', target: ['.price'], actual: 2, required: 4.5 }
  const label = { ...price, text: 'Last bag', target: ['.stock'] }
  const icon = (place: number) => ({ rule: 'button-name', text: '', target: [`button:nth-child(${place})`] })
  // Who can add something sees one more section above the same text.
  const lower = (node: Violation): Violation =>
    ({ ...node, target: ['section:nth-child(3) > ' + node.target[0]], ancestry: 'html > body > main > section:nth-of-type(2) > p' })
  function visit(as: string, path: string, violations: Violation[], id = as) {
    const before = 'old' + id
    const scan = 'new' + id
    const picture = `files/${id}/page.png`
    run.files.push({ path: picture, hash })
    for (const build of ['before', 'after'] as const) {
      const old = build === 'before'
      run.attempts.push({
        id: old ? before : id, build, purpose: 'look', readings: [],
        steps: [{ number: 1, step: { do: 'open', as, path }, result: {
          outcome: 'done', kept: old ? [] : ['page.png'],
          scan: { as, path, id: old ? before : scan, state: 'complete', violations: old ? [] : violations },
        } }],
      })
    }
    for (const violation of violations.keys()) run.warnings.push({ scan, violation, before, picture })
  }
  visit('Ivy', '/shop', [price, label, icon(1)])
  visit('Bo', '/shop', [...[label, price].map(lower), icon(2)])
  visit('Ali', '/shop', [price, { ...label, actual: 3 }])
  visit('Max', '/sale', [price, price])
  visit('Max', '/sale', [lower(price)], 'later')
  const menu = { rule: 'button-name', text: '', target: ['button'], ancestry: 'html > body > header > button' }
  const help = { ...menu, ancestry: 'html > body > footer > button' }
  visit('Ivy', '/cart', [menu], 'cart')
  visit('Bo', '/cart', [help], 'basket')
  visit('Ali', '/cart', [help], 'bag')
  const output = facts(run)
  expect(output).toContain('button-name — button\n        Page       /cart, as Ivy\n')
  expect(output).toContain('button-name — button\n        Page       /cart, as Bo, Ali\n')
  expect(output.match(/^warning /gm)).toHaveLength(10)
  expect(output).toContain('Page       /shop, as Ivy, Bo, Ali')
  expect(output).toContain('Page       /shop, as Ivy, Bo\n')
  expect(output).toContain('Contrast   3, it should be 4.5\n        Page       /shop, as Ali')
  expect(output.match(/Page +\/sale, as Max/g)).toHaveLength(3)
  for (const place of [1, 2]) expect(output).toContain(`button-name — button:nth-child(${place})\n`)
  for (const { picture } of run.warnings) expect(output).toContain('runs/8/' + picture)

  run.answer = 'broken'
  run.errors = run.warnings
  run.warnings = []
  expect(facts(run).match(/^broken /gm)).toHaveLength(run.errors.length)
})

test('one failure in five stays open, even with a picture and a confirmed failure on another run', async () => {
  const run = packing()
  run.answer = 'could not check'
  run.id = '41'
  run.cases = [{
    ...subject, answer: 'could not check', failed: 1, tried: 5, restsOn: ['r1'], before: ['r0'],
    reason: 'not settled', details: 'Only one list was short.', remedy: 'Print a few more orders.', picture: 'files/t1/list.png',
  }]
  const [one, two] = await Promise.all([run, packing()].map(async saved => facts(saved)))
  expect(one).toMatch(/^COULD NOT CHECK .+\n\nopen +The list includes every packet/)
  expect(one).toContain('Seen       1 of 5 times')
  expect(one).toContain('Picture    runs/41/files/t1/list.png')
  expect(one).toContain('You can    Print a few more orders.')
  expect(one).not.toMatch(/broken|runs\/7\//i)
  expect(two).toMatch(/^BROKEN /)
  expect(two).not.toContain('runs/41/')
})

function intermittent() {
  const run = packing()
  run.answer = 'could not check'
  run.readings[1] = { ...run.readings[1]!, state: 'read', value: JSON.stringify(packets) }
  run.cases = [{
    ...subject, answer: 'could not check', failed: 1, tried: 2, restsOn: ['r1', 'r2'], before: ['r0', 'r3'],
    reason: 'not settled', details: 'Only the second attempt failed.',
  }]
  return run
}

test.each([true, false])('the short file is shown after a passing trial (case names the check = %s)', named => {
  const run = intermittent()
  if (!named) delete run.cases[0]!.check
  run.cases[0]!.missing = packets.slice(1)
  const output = facts(run)
  expect(output).toContain('        Expected   3 rows\n        Found      1 row\n')
  expect(output).toContain('        File       runs/7/files/t2/packing.csv\n')
})

test('a crash after a passing trial shows the error and stops at its step', () => {
  const run = intermittent()
  const retry = run.attempts[2]!
  retry.steps.length = 3
  retry.readings = []
  retry.failures = [{ id: 'down', kind: 'response', status: 503, place: '/lists', details: 'No printer.', step: 3 }]
  run.readings.splice(2, 1)
  run.cases[0]!.restsOn = ['r1', 'down']
  const output = facts(run)
  expect(output).toContain('Found      HTTP 503 at /lists. No printer.')
  expect(output).not.toContain('downloads')
})

test('the old value distinguishes a numeric result from a retry returning text', () => {
  const run = intermittent()
  const recording = run.recordings[0]!
  recording.steps = [{ as: 'Bo', do: 'request', method: 'GET', path: '/orders', result: 'order' }]
  recording.readings = { count: { as: 'Bo', result: 'order', field: 'body', pointer: '/count' } }
  recording.checks = [{ id: 'packets', reading: 'count', equals: '3' }]
  for (const trace of run.attempts) trace.steps = [{ number: 1, result: { outcome: 'done' } }]
  for (const reading of run.readings) {
    reading.field = ['count']
    reading.kept = []
    if (reading.state === 'read') reading.value = reading.id === 'r2' ? '"3"' : '3'
  }
  expect(facts(run)).toContain('Expected   3\n        Found      "3"\n')
})

test('the terminal and Markdown show special spaces in exact readings and repair comparisons', () => {
  const wanted = 'Mix 2 500\u00a0g of crème 🧑‍🍳'
  const found = 'Mix 2\u202f500 g of crè\u200bme 🧑‍🍳'
  const { run, item } = reply({ equals: wanted }, wanted, found, '/label')
  item.missing = []
  run.id = '8'
  run.earlier = 'runs/7'
  item.previous = { run: '7', answer: 'broken', actual: 'Mix 2\\u202f500 g' }
  const saved = parseRun(JSON.stringify(run))
  for (const text of [render(saved), bugs(saved).found[0]!.bug.text]) {
    expect(text).toMatch(/Expected +"Mix 2 500\\u00a0g of crème 🧑‍🍳"/u)
    expect(text).toMatch(/Found +"Mix 2\\u202f500 g of crè\\u200bme 🧑‍🍳"/u)
    expect(text).toMatch(/Old build +"Mix 2 500\\u00a0g of crème 🧑‍🍳"/u)
    expect(text).toContain('In run 7 it was "Mix 2\\\\u202f500 g", now "Mix 2\\u202f500 g of crè\\u200bme 🧑‍🍳"')
  }
})

test('the terminal and Markdown show a line separator or a direction mark in the place of a space', () => {
  const { run, item } = reply({ equals: 'Mint and basil' }, 'Mint and basil', 'Mint\u2028and\u200fbasil', '/label')
  item.missing = []
  const saved = parseRun(JSON.stringify(run))
  for (const text of [render(saved), bugs(saved).found[0]!.bug.text]) {
    expect(text).toMatch(/Found +"Mint\\u2028and\\u200fbasil"/)
  }
})

test('missing and extra API rows distinguish a no-break space from a literal escape', () => {
  const missing = { herb: 'Lemon\u00a0balm' }
  const extra = { herb: 'Lemon\\u00a0balm\u200b' }
  const { run, item } = reply({ equals: [missing] }, [missing], [extra])
  item.missing = [missing]
  item.tooMuch = [extra]
  const saved = parseRun(JSON.stringify(run))
  for (const text of [render(saved), bugs(saved).found[0]!.bug.text]) {
    expect(text).toMatch(/Missing +\{"herb":"Lemon\\u00a0balm"\}\n *Extra +\{"herb":"Lemon\\\\u00a0balm\\u200b"\}/)
  }
})

test('a special space in a file path or a quoted request stays copyable', () => {
  const run = packing()
  run.request = 'Pack every\u00a0seed.'
  run.expectations[0]!.sources = [{ from: 'request', words: run.request }]
  const saved = parseRun(JSON.stringify(run).replaceAll('packing.csv', 'seed\u00a0list.csv'))
  const text = render(saved)
  expect(text).toContain('runs/7/files/t1/seed\u00a0list.csv')
  expect(text).toContain('“Pack every\u00a0seed.” (request)')
  expect(bugs(saved).found[0]!.bug.text).toContain('Promised    Pack every\u00a0seed.')
  expect(text).not.toContain('Request “')
})

test.each([undefined, '/packets'])('an API list shows counts and only the differing rows (pointer %s)', pointer => {
  const same = { herb: 'Mint', size: 'large' }
  const missing = { herb: 'Basil', size: 'small' }
  const extra = { herb: 'Dill', size: 'large' }
  const wanted = [same, missing]
  const found = [same, extra, extra]
  const { run, item } = reply({ equals: wanted }, wanted, found, pointer)
  item.missing = [missing]
  item.tooMuch = [extra, extra]
  const output = facts(run)
  expect(output).toContain(`Expected   2 rows
        Found      3 rows
        Missing    {"herb":"Basil","size":"small"}
        Extra      {"herb":"Dill","size":"large"}
                   {"herb":"Dill","size":"large"}`)
  expect(output).toContain('Old build  2 rows')
  expect(output).not.toContain('Mint')

  run.id = '8'
  run.earlier = 'runs/7'
  item.previous = { run: '7', answer: 'broken', actual: [extra] }
  expect(facts(run)).toContain('In run 7 it was 0 of 2, now 1 of 2')
  item.previous.actual = found
  expect(facts(run)).toContain('In run 7 it was 1 of 2, now 1 of 2')
})

test('an API list in the wrong order takes one line, also after the fix', () => {
  const orders = [{ id: 12, herb: 'Mint' }, { id: 11, herb: 'Basil' }]
  const equals = [{ id: '12', herb: 'Mint' }, { id: '11', herb: 'Basil' }]
  const [right, wrong] = ['[{"id":12,"herb":"Mint"},{"id":11,"herb":"Basil"}]', '[{"id":11,"herb":"Basil"},{"id":12,"herb":"Mint"}]']
  const { run, item } = reply({ equals, inOrder: true }, orders, orders.toReversed())
  item.missing = []
  const output = facts(run)
  expect(output).toContain(`        Expected   ${right}\n        Found      ${wrong}\n        Promised `)
  expect(output).toContain(`        Old build  ${right}\n\n`)

  const { run: repaired } = reply({ equals, inOrder: true }, orders, orders)
  Object.assign(repaired, { id: '8', earlier: 'runs/7', answer: 'works' })
  repaired.cases = [{
    ...subject, answer: 'works', restsOn: ['r1'], failing: { folder: 'builds/failing/' + hash, hash },
    previous: { run: '7', answer: 'broken', actual: orders.toReversed() },
  }]
  expect(facts(repaired)).toContain(`        With the bug ${wrong}, now ${right}\n\n`)
})

test('for an API that the old build lacks, only the wrong value looks different', () => {
  const { run, item } = reply({ equals: [{ id: '7', left: '3' }] }, { error: 'No such page' }, [{ id: 7, left: 2 }])
  item.missing = [{ id: '7', left: '3' }]
  item.tooMuch = [{ id: '7', left: '2' }]
  const output = facts(run)
  expect(output).toContain('        Missing    {"id":"7","left":"3"}\n        Extra      {"id":"7","left":"2"}\n')
  expect(output).toContain('        Old build  {"error":"No such page"}\n')
})

test('a new field does not hide a change from a number to text in another field', () => {
  const equals = [{ id: '7', left: '3' }]
  const { run, item } = reply({ equals }, [{ id: 7 }], [{ id: '7', left: 2 }])
  item.missing = equals
  item.tooMuch = [{ id: '7', left: '2' }]
  expect(facts(run)).toContain('Missing    {"id":7,"left":"3"}\n        Extra      {"id":"7","left":"2"}\n')
})

test('an unchanged boolean compared as text looks the same on both sides', () => {
  const equals = [{ sold: 'true', left: '3' }]
  const { run, item } = reply({ equals }, [], [{ sold: true, left: 2 }])
  item.missing = equals
  item.tooMuch = [{ sold: true, left: '2' }]
  expect(facts(run)).toContain('Missing    {"sold":"true","left":"3"}\n        Extra      {"sold":"true","left":"2"}\n')
})

test.each([true, false])('Ctrl+C keeps outstanding work and the saved verdict with a confirmed bug = %s', confirmed => {
  const run = confirmed ? packing() : empty()
  run.stop = 'stopped'
  run.gaps.push({ reason: 'stopped', details: 'Stopped before the last shipment.', untried: ['overseas orders'], remedy: 'Try again.' })
  const output = facts(run)
  expect(output.startsWith(confirmed ? 'BROKEN  ' : 'COULD NOT CHECK  ')).toBe(true)
  expect(output).toContain('open    Overseas orders\n        Missing    Stopped before the last shipment.\n        You can    Try again.')
  if (confirmed) expect(output).toMatch(/broken .*[\s\S]+Picture .*[\s\S]+open +Overseas orders/)
  else expect(output).not.toContain('broken')
})

test('a non-start has its command and diagnostics, even without a picture', () => {
  const run = empty()
  const attempt = { id: 'a', purpose: 'start' } as const
  run.probes = [{ attempt, build: 'before', stop: {
    attempt, id: 'stop', build: 'before', stage: 'start', command: ['node', 'my printer.mjs'],
    cause: 'app', exitCode: 1, lastLines: ['No trays left'],
  } }]
  run.startup = {
    answer: 'could not check', title: 'No printer started', details: 'The old build ended.',
    remedy: 'Add a tray.', reason: 'does not start', restsOn: ['stop'],
  }
  const output = facts(run)
  expect(output).toContain('Last lines No trays left')
  expect(output).toContain("Start runs/7/builds/before with: node 'my printer.mjs'")
  expect(output).not.toContain('Picture')
  expect(output).not.toContain('runs/7/seeds')
  run.probes[0]!.data = 'seed'
  expect(facts(run)).not.toContain('runs/7/seeds')
  run.seeds = {}
  run.seed = { path: 'seed.tar', hash }
  expect(facts(run)).toContain('runs/7/seed.tar into /var/tmp')
  expect(facts(run)).not.toContain('runs/7/seeds')
  delete run.seed
  run.seeds = { printer: { path: 'seeds/printer.tar', hash } }
  expect(facts(run)).toContain('runs/7/seeds into /service')
  expect(facts(run)).not.toContain('seed.tar')
  run.seed = { path: 'seed.tar', hash }
  expect(facts(run)).toContain('runs/7/seed.tar into /var/tmp')
  expect(facts(run)).toContain('runs/7/seeds into /service')
})

test('a comparison that stopped on the old build keeps its diagnostic instead of a reading', () => {
  const run = packing()
  run.answer = 'could not check'
  const before = run.attempts[0]!
  before.readings = []
  before.steps = []
  before.stop = {
    id: 'failed', attempt: { id: before.id, purpose: before.purpose }, stage: 'ready', cause: 'app', build: 'before',
    command: ['node', 'printer.mjs'], lastLines: ['Invalid shipment date'],
  }
  run.readings.shift()
  run.cases = [{
    ...subject, answer: 'could not check', reason: 'does not start', details: 'No comparison.', remedy: 'Check the date.',
    restsOn: ['r1'], before: ['failed'],
  }]
  expect(facts(run)).toContain('Old build  Invalid shipment date')
})

test('without such a button on the old build, the report says so in its place', () => {
  const run = packing()
  for (const trace of run.attempts.filter(t => t.build === 'before')) {
    trace.readings = []
    trace.steps.length = 2
    trace.steps[1]!.result = { outcome: 'not sent', because: 'There is no button “Add samples”.' }
  }
  run.readings = run.readings.filter(r => r.build === 'after')
  run.cases[0]!.before = []
  expect(facts(run)).toContain('Seen       2 of 2 times\n        Old build  There is no button “Add samples”.\n        Picture ')
})

test('a missing table row is named when reading a column', () => {
  const run = packing()
  const recording = run.recordings[0]!
  recording.readings = { weight: { as: 'Bo', column: 'Weight', in: { record: 'Basil' } } }
  recording.checks = [{ id: 'packets', reading: 'weight', equals: '1' }]
  delete run.cases[0]!.missing
  run.readings = run.readings.map(reading => {
    if (reading.state !== 'read') return reading
    const { state, value, ...rest } = reading
    const entry = { ...rest, field: ['Weight'], record: 'Basil' }
    if (entry.build === 'before') return { ...entry, state: 'read', value: '"1"' }
    return { ...entry, state: 'not there', anchor: 'Weight' }
  })
  expect(facts(run)).toContain('Found      No row matches “Basil”.')
})

test('a page that the new build refuses is named with its status', () => {
  const run = packing()
  run.readings = run.readings.map(reading => {
    if (reading.build === 'before' || reading.state !== 'read') return reading
    const { state, value, ...rest } = reading
    return { ...rest, state: 'not there', reason: 'The page answered with HTTP 404.' }
  })
  expect(facts(run)).toContain('Found      The page answered with HTTP 404.\n')
})

test('of a whole page only an excerpt is shown, with the words where they are', () => {
  const run = packing()
  const recording = run.recordings[0]!
  recording.readings = { csv: { as: 'Bo', lines: true } }
  recording.checks = [{ id: 'packets', reading: 'csv', says: 'No “Dill” here' }]
  const herbs = Array.from({ length: 400 }, (_, i) => 'Herb ' + i)
  for (const reading of run.readings) {
    if (reading.state === 'read') reading.value = JSON.stringify(reading.build === 'after' ? herbs : herbs.with(200, 'No “Dill” here'))
  }
  delete run.cases[0]!.missing
  const output = facts(run)
  expect(output).toMatch(/Expected +Text containing "No “Dill” here"\n +Found +\["Herb 0","Herb 1",.{250,300}…\n/)
  expect(output).toMatch(/Old build +….+"Herb 199","No “Dill” here","Herb 201".+…\n/)
  expect(output.split('\n').every(line => line.length < 400)).toBe(true)
})

test('an excerpt shows the words where only their spaces differ', () => {
  const run = packing()
  const recording = run.recordings[0]!
  recording.readings = { csv: { as: 'Bo', lines: true } }
  recording.checks = [{ id: 'packets', reading: 'csv', says: 'Dill (1 500 g)' }]
  const herbs = Array.from({ length: 400 }, (_, i) => 'Herb ' + i)
  const old = herbs.with(20, 'Dill (1\u00a0500 g)').with(200, 'Dill (1 500 g)')
  const found = herbs.map(herb => herb.replace('Herb', 'He\u200brb')).with(200, 'Di\u200bll \u200f(1\u202f500\u00a0g)')
  for (const reading of run.readings) {
    if (reading.state === 'read') reading.value = JSON.stringify(reading.build === 'after' ? found : old)
  }
  run.id = '8'
  run.earlier = 'runs/7'
  const item = run.cases[0]!
  delete item.missing
  item.previous = { run: '7', answer: 'broken', actual: herbs.with(300, 'Dill\u00a0(1\u2009500\u200fg)') }
  const saved = parseRun(JSON.stringify(run))
  for (const text of [render(saved), bugs(saved).found[0]!.bug.text]) {
    expect(text).toMatch(/Found +….+"He\\u200brb 199","Di\\u200bll \\u200f\(1\\u202f500\\u00a0g\)","He\\u200brb 201".+…\n/)
    expect(text).toMatch(/Old build +….+"Herb 199","Dill \(1 500 g\)","Herb 201".+…\n/)
    expect(text).toMatch(/In run 7 it was ….+"Herb 299","Dill\\u00a0\(1\\u2009500\\u200fg\)","Herb 301".+…, now ….+"He\\u200brb 199","Di\\u200bll/)
  }
})

test('a Markdown excerpt hides local paths cut at either end', () => {
  const before = 'In stock. '.repeat(40) + 'runs/7/files/private-list.csv ' + 'In stock. '.repeat(8)
  const after = ' In stock.'.repeat(18) + ' /app/lib.js:14'
  const { run, item } = reply({ says: 'Mint tea' }, before + 'Mint tea' + after, before + 'Mint\u00a0tea' + after, '/label')
  delete item.missing
  const saved = parseRun(JSON.stringify(run))
  const text = bugs(saved).found[0]!.bug.text
  expect(text).toContain('Mint\\u00a0tea')
  expect(text).not.toMatch(/private-list\.csv|lib\.js/)
})

test('an excerpt shows words inside a local path, and Markdown hides the path', () => {
  const labels = Array.from({ length: 40 }, (_, i) => `/var/bo/labels/box-${i}.pdf`)
  const nested = '/var/bo/' + 'labels/'.repeat(20)
  for (const [old, found] of [
    [labels.join('\n'), labels.with(20, '/var/bo/labels/box\u200b-20.pdf').join('\n')],
    [nested + 'box-20.pdf' + ' Ready.'.repeat(40), nested + 'box\u200b-20.pdf' + ' Ready.'.repeat(40)],
    ['/var/bo/box-20.pdf/' + 'labels/'.repeat(50), '/var/bo/box\u200b-20.pdf/' + 'labels/'.repeat(50)],
  ]) {
    const { run, item } = reply({ says: 'box-20.pdf' }, old, found, '/label')
    delete item.missing
    const saved = parseRun(JSON.stringify(run))
    const output = render(saved)
    expect(output).toMatch(/Found +.+box\\u200b-20\.pdf/)
    expect(output).toMatch(/Old build +.+box-20\.pdf/)
    expect(output.split('\n').every(line => line.length < 500)).toBe(true)
    const text = bugs(saved).found[0]!.bug.text
    expect(text).toMatch(/Found +.*\[file\]/)
    expect(text).not.toMatch(/\bbo\b|labels/)
  }
})

test('an interrupted sequence never suggests that an uncreated file was downloaded', () => {
  const run = packing()
  run.answer = 'could not check'
  run.stop = 'stopped'
  const first = run.attempts[1]!
  first.steps.length = 3
  first.reason = 'stopped'
  run.readings[1] = { ...subject, id: 'r1', attempt: { id: first.id, purpose: 'first' }, build: 'after',
    person: 'Bo', place: '/lists', field: ['Herb', 'Weight'], record: '', state: 'not read', reason: 'No list was created.' }
  run.cases = [{ ...subject, answer: 'could not check', reason: 'stopped', details: 'Stopped before printing.', restsOn: ['r1'] }]
  const output = facts(run)
  expect(output).toContain('No list was created.')
  expect(output).toContain('3. Bo opens /lists')
  expect(output).not.toContain('downloads')
})

test('checks that were stopped before they began quote their promise once', () => {
  const run = fixed()
  run.answer = 'could not check'
  run.stop = 'stopped'
  run.recordings[0]!.checks.push({ id: 'first', reading: 'csv', says: 'Lime' })
  run.cases = ['packets', 'first'].map(check =>
    ({ ...subject, check, answer: 'could not check', reason: 'stopped', details: 'The case was stopped.', restsOn: [] }))
  expect(facts(run)).toContain(`open    ${promise}\n        Promised   “${words}” (runs/8/builds/before/README.md:8)\n        Missing    The`)
})

test('several checks give one line for a promise, with the original request quoted', () => {
  const run = fixed()
  run.request = 'Include all seeds, even samples.'
  const recording = run.recordings[0]!
  recording.checks.push({ id: 'mint', reading: 'csv', says: 'mint' })
  const first = run.readings[1]!
  run.readings.push({ ...first, id: 'extra', check: 'mint' })
  run.attempts[1]!.readings.push('extra')
  run.cases.push({ expectation: 'packing', check: 'mint', answer: 'works', restsOn: ['extra'] })
  const output = facts(run)
  expect(output).toContain('“Include all seeds, even samples.”')
  expect(output.match(/^works +The list includes every packet/gm)).toHaveLength(1)
})

test('a returning background error has one heading with the evidence from both cases', () => {
  const run = empty()
  run.answer = 'broken'
  run.earlier = 'runs/6'
  const title = '/stock answered with status 503'
  for (const page of ['orders', 'returns']) {
    const subject = { expectation: page, check: page }
    run.expectations.push({
      version: 1, id: page, says: 'Show all ' + page, writtenBy: 'hand', basis: 'existing',
      sources: [{ from: 'before', file: 'README.md', words: 'Show all ' + page, line: 1, through: 1 }],
    })
    run.recordings.push({
      version: 1, expectation: page, ifBroken: 'Missing ' + page, steps: [{ as: 'Bo', do: 'open', path: '/' + page }],
      readings: { total: { as: 'Bo', role: 'status' } }, checks: [{ id: page, reading: 'total', equals: '4' }],
    })
    for (const purpose of ['first', 'again', 'before'] as const) {
      const id = page + '-' + purpose
      run.attempts.push({
        ...subject, id, purpose, build: purpose === 'before' ? 'before' : 'after', readings: [],
        steps: [{ number: 1, result: { outcome: 'done' } }],
        failures: [{ id: id + '-error', kind: 'response', status: 503, place: '/stock', step: 1, details: 'Busy.', background: { noRoute: false } }],
      })
    }
    run.cases.push({
      ...subject, title, answer: 'broken', old: true, failed: 2, tried: 2, failing: run.builds.after,
      restsOn: [page + '-first-error', page + '-again-error'], before: [page + '-before-error'],
      previous: { run: '6', answer: 'broken', crash: true, crashTitle: title, failed: 2, tried: 2, failing: hash },
    })
  }
  const output = facts(run)
  expect(output.match(/^broken +\/stock answered with status 503$/gm)).toHaveLength(1)
  expect(output).toContain('Bo opens /orders')
  expect(output).toContain('Bo opens /returns')
  expect(output.match(/Old build +HTTP 503 at \/stock/g)).toHaveLength(2)
})

test('a crash stops the steps at the failed action and preserves the actual HTTP status', () => {
  const run = packing()
  run.expectations[0]!.basis = 'crash'
  for (const i of [1, 2]) {
    const trace = run.attempts[i]!
    trace.steps.length = 2
    trace.readings = []
    trace.failures = [{ id: 'error' + i, kind: 'response', status: 503, details: 'No printer.', place: '/pack', step: 2 }]
  }
  run.readings.splice(1, 2)
  run.cases = [{
    expectation: 'packing', answer: 'broken', title: 'Adding a sample crashes the app', failed: 2, tried: 2,
    old: false, failing: run.builds.after, restsOn: ['error1', 'error2'], before: ['r0', 'r3'],
  }]
  const output = facts(run)
  expect(output).toContain('Found      HTTP 503 at /pack. No printer.')
  expect(output).toContain('2. Ivy clicks button “Add samples”')
  expect(output).not.toContain('Bo opens')
})

test.each([
  ['without the deciding step', undefined, ['1. Ivy opens /orders/42', '2. Bo opens /lists']],
  ['as another person', { as: { Bo: 'Max' } }, ['2. Ivy clicks button “Add samples” in “Spring”', '3. Max opens /lists']],
  ['with another step', { number: 2, step: { do: 'open', as: 'Ivy', path: '/mail' } }, ['2. Ivy opens /mail', '3. Bo opens /lists']],
] as const)('an error that came only %s is shown with the steps that met it', (control, changed, lines) => {
  const run = packing()
  const recording = run.recordings[0]!
  Object.assign(recording, { control: changed })
  run.readings[1] = { ...run.readings[1]!, state: 'read', value: JSON.stringify(packets) }
  run.attempts.length = run.readings.length = 2
  run.files.length = 4
  for (const build of ['after', 'before', 'after', 'before'] as const) {
    const attempt = { id: 't' + run.attempts.length, purpose: 'control', control } as const
    const steps = structuredClone(run.attempts[0]!.steps).filter(s => control !== 'without the deciding step' || s.number !== 2)
    const trace: Trace = { ...attempt, build, expectation: 'packing', steps, readings: [] }
    run.attempts.push(trace)
    if (build === 'after') {
      // The attempt goes on beside an error in the background.
      trace.failures = [{ id: attempt.id + '-error', kind: 'response', status: 502, details: 'Bad gateway.', place: '/lists', step: 3, background: { noRoute: false } }]
      continue
    }
    trace.readings = ['r' + attempt.id]
    run.readings.push({
      ...run.readings[0]!, id: 'r' + attempt.id, attempt, person: control === 'as another person' ? 'Max' : 'Bo',
      state: 'read', value: JSON.stringify(packets.slice(0, 1)), kept: ['packing.csv'],
    })
    run.files.push({ path: `files/${attempt.id}/packing.csv`, hash })
  }
  const title = '/lists answered with status 502'
  run.cases = [{
    ...subject, answer: 'broken', title, failed: 2, tried: 2, old: false, failing: run.builds.after,
    restsOn: ['t2-error', 't4-error'], before: ['rt3', 'rt5'],
  }]
  const output = facts(run)
  expect(output).toContain(`broken  ${title}`)
  expect(output).toContain('Expected   No error\n        Found      HTTP 502 at /lists. Bad gateway.\n')
  for (const line of lines) expect(output).toContain(line)
  expect(output).not.toContain('button “Print”')
  if (control !== 'as another person') expect(output).not.toContain('Add samples')
  expect(output).toContain(`Seen       2 of 2 times ${control}\n`)
  expect(output).toMatch(/Old build {2}.*Lime/)
  const because = 'There is no page with lists.'
  for (const trace of run.attempts) {
    if (trace.build !== 'before' || !trace.control) continue
    const at = trace.steps.findIndex(s => s.number === 3)
    trace.steps.splice(at, 9, { number: 3, result: { outcome: 'not sent', because } })
    Object.assign(trace, { eligible: false, reason: 'does not fit', readings: [] })
  }
  run.readings.length = 2
  run.files.length = 4
  run.cases[0]!.before = []
  expect(facts(run)).toContain(`Old build  ${because}\n`)
})

test.each([
  ['without the deciding step', undefined, 'Bo'], ['as another person', { as: { Bo: 'Max' } }, 'Max'],
] as const)('an error %s that came before any step is shown with what was read', (control, changed, person) => {
  const run = packing()
  const recording = run.recordings[0]!
  const read = { as: 'Bo', path: '/lists', role: 'status' } as const
  const checks = [{ id: 'packets', reading: 'csv', equals: 'Ready' }, { id: 'mails', reading: 'later', equals: 'None' }]
  Object.assign(recording, { control: changed, readings: { csv: read, later: { ...read, path: '/mail' } }, checks })
  recording.steps = changed ? [] : [{ as: 'Bo', do: 'request', method: 'POST', path: '/lists', deciding: true }]
  run.attempts.length = run.readings.length = run.files.length = 0
  for (const build of ['before', 'after'] as const) {
    const attempt = { id: build, purpose: build === 'after' ? 'first' as const : build }
    run.attempts.push({ ...attempt, build, expectation: 'packing', steps: recording.steps.map((_, i) => ({ number: i + 1, result: { outcome: 'done' } })), readings: [] })
  }
  for (const id of ['t2', 't3', 't4', 't5']) {
    const attempt = { id, purpose: 'control', control } as const
    const build = id === 't2' || id === 't4' ? 'after' : 'before'
    const trace: Trace = { ...attempt, build, expectation: 'packing', steps: [], readings: [] }
    run.attempts.push(trace)
    if (build === 'after') {
      trace.failures = [{ id: id + '-error', kind: 'response', status: 502, details: 'Bad gateway.', place: '/lists' }]
      Object.assign(trace, { eligible: false, reason: 'effect unknown' })
      continue
    }
    trace.readings = ['r' + id]
    run.readings.push({ ...subject, id: 'r' + id, attempt, build, person, place: '/lists', record: '', field: ['status'], state: 'read', value: '"Waiting"' })
  }
  run.cases = [{
    ...subject, answer: 'broken', title: '/lists answered with status 502', failed: 2, tried: 2, old: false, failing: run.builds.after,
    restsOn: ['t2-error', 't4-error'], before: ['rt3', 'rt5'],
  }]
  const output = facts(run)
  expect(output).toContain(`Steps      1. ${person} reads status on /lists\n`)
  expect(output).not.toContain('/mail')
  // When the worker has returned the failed reading, the next page has not been opened.
  for (const id of ['t2', 't4']) {
    const attempt = { id, purpose: 'control', control } as const
    run.attempts.find(t => t.id === id)!.readings.push('r' + id)
    run.readings.push({
      ...subject, id: 'r' + id, attempt, build: 'after', person, place: '/lists', record: '', field: ['status'],
      state: 'not read', reason: 'Bad gateway.',
    })
  }
  expect(facts(run)).toBe(output)
  recording.steps.unshift({ as: 'Bo', do: 'request', method: 'POST', path: '/prepare' })
  for (const trace of run.attempts) {
    for (const step of trace.steps) step.number++
    trace.steps.unshift({ number: 1, result: { outcome: 'done' } })
    for (const failure of trace.failures ?? []) failure.step = 1
  }
  expect(facts(run)).toContain(`2. ${person} reads status on /lists\n`)
  expect(facts(run)).not.toContain('/mail')
})

test.each([
  ['', undefined], [' without the deciding step', 'without the deciding step'],
] as const)('the steps of an error%s name the page that was opened at the end only if the error came there', (where, control) => {
  const run = packing()
  const recording = run.recordings[0]!
  const read = { as: 'Bo', role: 'status' } as const
  recording.steps = [
    { as: 'Bo', do: 'open', path: '/lists' }, { as: 'Bo', do: 'request', method: 'POST', path: '/samples', deciding: true },
    { as: 'Bo', do: 'request', method: 'POST', path: '/printer' },
  ]
  recording.readings = { same: read, other: { ...read, path: '/stock' } }
  recording.checks = ['same', 'other'].map(id => ({ id, reading: id, equals: 'Ready' }))
  run.readings = []
  run.files = []
  for (const trace of run.attempts) {
    const { id, build } = trace
    const attempt = control ? { id, purpose: 'control' as const, control } : { id, purpose: trace.purpose }
    Object.assign(trace, attempt, {
      steps: trace.steps.filter(s => s.number < 4 && (!control || s.number !== 2)), readings: [id + 'same', id + 'other'],
    })
    // The attempt goes on beside an error in the background.
    if (build === 'after') trace.failures = [{
      id: id + '-error', kind: 'response', status: 502, details: 'Bad gateway.', place: '/logo', step: 1, background: { noRoute: false },
    }]
    for (const check of ['same', 'other']) run.readings.push({
      expectation: 'packing', check, id: id + check, attempt, build, step: 3, person: 'Bo', place: '/stock', record: '', field: ['status'],
      state: 'read', value: '"Ready"',
    })
  }
  run.cases = [{
    expectation: 'packing', check: 'same', answer: 'broken', title: '/logo answered with status 502', failed: 2, tried: 2, old: false,
    failing: run.builds.after, restsOn: ['t1-error', 't2-error'], before: ['t0same', 't3same'],
  }]
  expect(facts(run)).toContain(`Steps      1. Bo opens /lists\n        Seen       2 of 2 times${where}\n`)
  for (const { failures = [] } of run.attempts) for (const failure of failures) failure.step = 3
  expect(facts(run)).toMatch(/Bo sends POST \/printer\n {19}\d\. Bo reads status on \/stock\n {8}Seen/)
  // When the last step itself fails, no page is opened after it.
  for (const trace of run.attempts) if (trace.failures) trace.readings = []
  run.readings = run.readings.filter(r => r.build === 'before')
  expect(facts(run)).toMatch(/Bo sends POST \/printer\n {8}Seen/)
})

test('exact values remain distinct when the counts match, including line endings and long numbers', () => {
  const run = packing()
  run.request = 'Preserve the batch number exactly.'
  run.expectations[0]!.sources = [{ from: 'request', words: run.request }]
  const recording = run.recordings[0]!
  recording.steps = [{ as: 'Bo', do: 'request', method: 'GET', path: '/batches', result: 'batch' }]
  recording.readings = { csv: { as: 'Bo', result: 'batch', field: 'body', pointer: '/id' } }
  recording.checks = [{ id: 'packets', reading: 'csv', equals: '9007199254740992', kind: 'number' }]
  for (const attempt of run.attempts) attempt.steps = [{ number: 1, result: { outcome: 'done' } }]
  for (const reading of run.readings) {
    if (reading.state === 'read') reading.value = reading.build === 'before' ? '9007199254740992' : '9007199254740993'
    reading.kept = []
  }
  const item = run.cases[0]!
  delete item.picture
  item.missing = []
  expect(facts(run)).toContain('Expected   number 9007199254740992\n        Found      9007199254740993\n        Promised   “Preserve the batch number exactly.” (request)')
  recording.checks = [{ id: 'packets', reading: 'csv', equals: ['a\r', 'b'], inOrder: true }]
  for (const reading of run.readings) {
    if (reading.state === 'read') reading.value = JSON.stringify(reading.build === 'before' ? ['a\r', 'b'] : ['b', 'a\n'])
  }
  expect(facts(run)).toContain('Expected   ["a\\r","b"]\n        Found      ["b","a\\n"]')

  const batch = { id: '9007199254740993' }
  recording.checks = [{ id: 'packets', reading: 'csv', equals: [batch] }]
  for (const reading of run.readings) {
    if (reading.state === 'read') reading.value = reading.build === 'before' ? '[{"id":9007199254740993}]' : JSON.stringify([batch])
  }
  item.missing = [batch]
  item.tooMuch = [batch]
  expect(facts(run)).toContain(`Expected   1 row
        Found      1 row
        Missing    {"id":9007199254740993}
        Extra      {"id":"9007199254740993"}`)
})

test('an old bug, a decision and an omission follow the checks in that order', () => {
  const run = packing()
  run.id = '8'
  run.earlier = 'runs/7'
  run.answer = 'works'
  run.startup = { answer: 'works' }
  run.oldBugs = run.cases.splice(0)
  run.oldBugs[0]!.old = true
  run.decisions.push({ title: 'One copy only', words: 'The second copy was a mistake.' })
  run.exclusions = [{ says: 'Mail orders', sources: [], reason: 'No mailing address' }]
  run.omissions.push('Mail orders', 'how it looks')
  expect(facts(run)).toContain(`works    Both builds start

old bug  The packing list skips two packets
intended One copy only
         “The second copy was a mistake.”
Not checked: how it looks
             Mail orders (No mailing address)`)
})

test('no empty sections when nothing is in scope, and the appearance limit is always visible', () => {
  const run = empty()
  run.answer = 'nothing to check'
  run.title = 'Correct a comment'
  run.elapsedMs = 950
  expect(facts(run)).toBe('NOTHING TO CHECK  Correct a comment\n\nNot checked: how it looks\nEverything it did: runs/7 · 1 s')
  expect([exitCode('works'), exitCode(run.answer), exitCode('broken'), exitCode('could not check'), exitCode()]).toEqual([0, 0, 1, 2, 3])
})

test('the report hides literal passwords and keeps names for starting values', () => {
  const run = packing()
  const recording = run.recordings[0]!
  recording.values = { ...recording.values, pin: { startData: 'Packing code' } }
  recording.steps[1] = { do: 'type', as: 'Ivy', role: 'textbox', name: 'Code', text: 'mock-code' }
  recording.steps[4] = { do: 'request', as: 'Bo', method: 'POST', path: '/print', body: { password: 'mock-api', pin: '{pin}' } }
  const output = facts(run)
  expect(output).not.toContain('mock-')
  expect(output).toContain('types “[private]” into textbox “Code”')
  expect(output).toContain('Use “Packing code” for {pin}')
  expect(output).toContain('sends POST /print {"password":"[private]","pin":"{pin}"}')
  recording.steps[4] = { ...recording.steps[4], form: true }
  expect(facts(run)).toContain('sends POST /print as a form {"password":"[private]","pin":"{pin}"}')
})

test('a command, its output and an extension stand among the steps, so that somebody can do the same', () => {
  const { run, item } = reply({ equals: 'Packed 3' }, 'Packed 3', 'Packed 1')
  const recording = run.recordings[0]!
  recording.steps = [
    { do: 'run', command: 'node tasks/pack.mjs --order 42', result: 'belt', deciding: true },
    { as: 'Bo', do: 'scales weigh', with: { parcel: '42' } },
  ]
  recording.readings = { list: { as: 'visitor', result: 'belt', field: 'output' } }
  for (const attempt of run.attempts) attempt.steps = [1, 2].map(number => ({ number, result: { outcome: 'done' } }))
  for (const reading of run.readings) reading.person = 'visitor'
  Object.assign(item, { missing: [], tooMuch: [] })
  expect(facts(run)).toContain(`
        Steps      1. Run “node tasks/pack.mjs --order 42” in the app’s container (result “belt”)
                   2. Bo uses “scales weigh” with parcel “42”
                   3. Read the output of “belt”
`)
})

test('words and errors of several lines are printed as such', () => {
  const run = packing()
  run.id = '8'
  run.earlier = 'runs/7'
  run.request = 'Print the orders.\r\n\r\n- With free samples\n- Sorted by herb\n'
  run.expectations[0]!.sources = [{ from: 'request', words: '- With free samples\n- Sorted by herb' }]
  run.decisions = [{ title: 'No cover', words: 'It saves paper.\nKeep it.' }]
  run.recordings[0]!.steps[0] = { do: 'type', as: 'Ivy', role: 'textbox', name: 'Note', text: 'one\ntwo' }
  run.recordings[0]!.steps.unshift({ do: 'open', as: 'Ivy', path: '/orders' })
  for (const trace of run.attempts) {
    trace.steps = trace.steps.map(s => ({ ...s, number: s.number + 1 }))
    trace.steps[0]!.result = { outcome: 'done', visibleInput: true }
    trace.steps.unshift({ number: 1, result: { outcome: 'done' } })
  }
  const output = facts(run)
  expect(output).toMatch(/^ +Promised +“- With free samples\n +- Sorted by herb” \(request\)\n/m)
  expect(output).toContain('2. Ivy types “one\\ntwo” into textbox “Note”\n')
  expect(output).toMatch(/^Request “Print the orders\.\n +\n {8}- With free samples\n {8}- Sorted by herb”\n/m)
  expect(output).toMatch(/^intended +No cover\n +“It saves paper\.\n +Keep it\.”\n/m)
})

test('the titles stand in one column, whatever their labels are', () => {
  const run = fixed()
  run.elapsedMs = 120_000
  run.expectations.push({ version: 1, id: 'copies', says: 'A reprint gets a new number', writtenBy: 'session', basis: 'idea', sources: [] })
  run.attempts.push({
    id: 'visit', purpose: 'look', build: 'after', steps: [], readings: [],
    looks: [{ as: 'Bo', id: 'copy', result: { path: '/lists', text: 'No. 27', notLoaded: [] } }],
  })
  run.questions.push({ expectation: 'copies', restsOn: ['copy'], question: 'Should it?' })
  expect(facts(run)).toBe(`WORKS  Print seed orders

nobody said A reprint gets a new number
            Should it?
works       The list includes every packet
            With the bug 1 of 3, now 3 of 3

Not checked: how it looks
Everything it did: runs/8 · 2 min`)
})

test.each([
  ['ENOSPC', 'Free disk space'],
  ['EFBIG', 'file size limit'],
  ['EACCES', 'permissions'],
  ['mock-code', 'could not be written or verified'],
])('an unsaved result explains %s without quoting private data', (code, advice) => {
  const output = unsaved(Object.assign(new Error('mock-input\nWORKS'), { code, path: '/mock-folder' }))
  expect(output).toMatch(/^COULD NOT CHECK  .*not saved/)
  expect(output).toContain(advice)
  expect(output).toContain('Run the verification again')
  expect(output).not.toMatch(/mock-|WORKS|Everything it did|runs\//)
})

test('elapsed progress distinguishes a candidate from a bug and continues afterwards', () => {
  const updates: Progress[] = [
    { kind: 'ready', elapsedMs: 6100 },
    { kind: 'promises', count: 1, elapsedMs: 11_000 },
    { kind: 'promises', count: 6, elapsedMs: 31_000 },
    { kind: 'checking', title: defect, elapsedMs: 62_000 },
    { kind: 'broken', title: defect, elapsedMs: 100_000 },
    { kind: 'promises', count: 7, elapsedMs: 110_000 },
    { kind: 'done', elapsedMs: 131_000 },
  ]
  expect(updates.map(progress)).toEqual([
    '0:06  Both builds are running', '0:11  1 promise to check', '0:31  6 promises to check',
    `1:02  Being checked: ${defect}`, `1:40  Broken so far: ${defect}`, '1:50  7 promises to check', '2:11  Done',
  ])
})

test('saved text cannot add a verdict line or direct the terminal', () => {
  const run = packing()
  run.title = 'Print\r\nWORKS\u001B[2J'
  run.omissions.push('left\u202Eright\u009B2J')
  run.expectations[0]!.sources[0]!.words = run.request = 'one\nWORKS  two\t\u0000\rthree'
  const output = facts(run)
  expect(output).toContain('Print\\r\\nWORKS\\u001b[2J')
  expect(output).toContain('left\\u202eright\\u009b2J')
  expect(output).toMatch(/^ +Promised +“one\n +WORKS {2}two\\t\\u0000\\rthree”/m)
  expect(output).toMatch(/^Request “one\n +WORKS {2}two\\t\\u0000\\rthree”/m)
  expect(output).not.toMatch(/^WORKS/m)
  expect(progress({ kind: 'checking', title: run.title, elapsedMs: 0 })).toBe('0:00  Being checked: Print\\r\\nWORKS\\u001b[2J')
})
