import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Expectation, Recording } from '@vostride/protocol/cases'
import { releaseOrder } from '@vostride/protocol/timing'
import { expect, test } from 'vitest'
import { pantry, type Call } from '../../../../tests/pantry.ts'

const when = 'at the same moment'
const loan = 'Only one person can borrow the camera and the other sees Already on loan.'
const stock = 'The summary always counts all 20 lenses, also while somebody moves some.'
const promise = (id: string, says: string): Expectation => ({ version: 1, id, says, sources: [{ from: 'request', words: says }] })
const camera: Recording = {
  version: 1, expectation: 'camera', ifBroken: 'Two people can borrow the camera',
  steps: [
    { as: 'Ida', do: 'open', path: '/' },
    { as: 'Per', do: 'open', path: '/', when },
    { as: 'Ida', do: 'click', role: 'button', name: 'Borrow' },
    { as: 'Per', do: 'click', role: 'button', name: 'Borrow', when, deciding: true },
  ],
  readings: {
    first: { as: 'Ida', role: 'alert', all: true }, second: { as: 'Per', role: 'alert', all: true },
    loans: { as: 'Ida', path: '/loans', role: 'status' },
  },
  checks: [
    { id: 'warning', reading: 'first', or: 'second', says: 'Already on loan.' },
    { id: 'count', reading: 'loans', equals: '1' },
  ],
}
const summary = (expectation: string, path: string): Recording => ({
  version: 1, expectation, ifBroken: 'The summary loses lenses',
  steps: [
    { as: 'Ida', do: 'open', path: '/shelves' },
    { as: 'Ida', do: 'click', role: 'button', name: 'Move five' },
    { as: 'Per', do: 'open', path, when, deciding: true },
  ],
  readings: { lenses: { as: 'Per', role: 'status' } },
  checks: [{ id: expectation + '-total', reading: 'lenses', equals: '20' }],
})
const search: Call[] = [['promises', { entries: [], irrelevant: true, exclusions: [
  { says: 'Other equipment', reason: 'Only loans and shelves changed.', sources: [] },
] }]]

// The old build checks and lends in one go. The change writes to a file in between, and the fix checks again after that.
const server = (mode: 'at once' | 'after writing' | 'checks again') => `
import { appendFile } from 'node:fs/promises'
import { createServer } from 'node:http'
const write = () => ${mode === 'at once' ? 'undefined' : "appendFile('/tmp/journal', 'One more entry')"}
let loans = 0
const shelves = [10, 10]
createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://studio')
  const page = (html, status = 200) => res.writeHead(status, { 'Content-Type': 'text/html' })
    .end('<!doctype html><html lang="en"><title>Studio</title><main><h1>Studio</h1>' + html + '</main></html>')
  const taken = () => page('<p role="alert">Already on loan.</p>', 409)
  for await (const _ of req) { /* The whole form */ }
  const lenses = () => shelves[0] + shelves[1]
  if (pathname === '/as') return res.writeHead(303, { 'Set-Cookie': 'as=' + searchParams.get('name') + '; Path=/', Location: '/' }).end()
  if (pathname === '/borrow') {
    if (loans) return taken()
    if (${mode !== 'at once'}) await write()
    if (${mode === 'checks again'} && loans) return taken()
    loans++
    return page('<p>Collect the camera</p>')
  }
  if (pathname === '/move') {
    shelves[0] -= 5
    if (${mode === 'after writing'}) await write()
    shelves[1] += 5
    return page('<p>Moved</p>')
  }
  if (pathname === '/loans') return page('<p role="status">' + loans + '</p>')
  if (pathname === '/summary') return page('<p role="status">' + lenses() + '</p>')
  if (pathname === '/lenses') return res.end(String(lenses()))
  if (pathname === '/live-summary') return page('<p role="status">…</p><script>fetch("/lenses").then(r => r.text()).then(n => {' +
    'document.querySelector("p").textContent = n })</script>')
  if (pathname === '/shelves') return page('<form method="post" action="/move"><button>Move five</button></form>')
  page('<form method="post" action="/borrow"><button>Borrow</button></form>')
}).listen(8080, '127.0.0.1', () => console.log('Pantry is open'))
`

test('a camera lent twice shows with either person first, and its fix holds five times', { timeout: 240_000 }, async () => {
  await using app = await pantry({}, {})
  await app.build('fixed', {})
  await writeFile(join(app.path, 'old/server.mjs'), server('at once'))
  await writeFile(join(app.path, 'new/server.mjs'), server('after writing'))
  await writeFile(join(app.path, 'fixed/server.mjs'), server('checks again'))
  const first = await app.verify({ search }, { request: loan, cases: [{ expectation: promise('camera', loan), recording: camera }] })
  expect(first.exitCode, first.output).toBe(1)
  expect(first.run.cases).toMatchObject(['count', 'warning'].map(check => ({ check, answer: 'broken', failed: 5, tried: 5 })))
  expect(first.output).toMatch(/4\. At the same moment Per clicks button “Borrow”\. (Ida|Per)’s request went first\./)
  expect(first.output).toContain('Per’s request went first. Ida: ["Already on loan."] Per: []')
  expect(first.output).toContain('Ida’s request went first. Ida: [] Per: ["Already on loan."]')
  const fixed = await app.verify({ search }, { earlier: 'runs/1', after: 'fixed', message: 'Check again before lending' })
  expect(fixed.exitCode, fixed.output).toBe(0)
  expect(fixed.output).toContain('Tried five times.')

  for (const { run, output } of [first, fixed]) {
    const tries = run.attempts.filter(t => t.build === 'after' && t.purpose !== 'control')
    expect(tries.map(releaseOrder)).toEqual(['forward', 'reverse', 'forward', 'reverse', 'forward'])
    for (const { steps } of run.attempts.filter(t => t.purpose !== 'control')) {
      expect(steps.map(s => s.timing)).toEqual([undefined, steps[1]!.timing, undefined, steps[1]!.timing])
      expect(steps.map(s => s.result.scan?.as)).toEqual(['Ida', 'Per', 'Ida', 'Per'])
    }
    const journal = await readFile(join(app.path, 'runs', run.id, 'events.jsonl'), 'utf8')
    expect(output + journal + JSON.stringify(run)).not.toMatch(/"(sent|live)":/)
  }
})

test('a summary read during a move is wrong in one order only, and one that loads its number later stays open', { timeout: 180_000 }, async () => {
  await using app = await pantry({}, {})
  await writeFile(join(app.path, 'old/server.mjs'), server('at once'))
  await writeFile(join(app.path, 'new/server.mjs'), server('after writing'))
  const { run, exitCode, output } = await app.verify({ search }, { request: stock, cases: [
    { expectation: promise('summary', stock), recording: summary('summary', '/summary') },
    { expectation: promise('live', stock), recording: summary('live', '/live-summary') },
  ] })
  expect(exitCode, output).toBe(1)
  expect(run.cases).toMatchObject([
    { check: 'summary-total', answer: 'broken', failed: 3, tried: 5 },
    { check: 'live-total', answer: 'could not check', details: 'Per’s page asked for its data only after it had opened.' },
  ])
  expect(output).toContain('Seen       3 of 5 times')
  expect(output).toContain('Try a request for that data instead of opening the page.')
  for (const trace of run.attempts.filter(t => t.check === 'summary-total')) {
    const reading = run.readings.find(r => trace.readings.includes(r.id))
    const lost = trace.build === 'after' && releaseOrder(trace) === 'forward'
    expect(reading).toMatchObject({ value: lost ? '"15"' : '"20"' })
  }
})
