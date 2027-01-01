import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Expectation, Recording } from '@vostride/protocol/cases'
import { pantry, type Call } from '../../../../tests/pantry.ts'

const request = 'Only one person can borrow the camera and the other sees Already on loan.'
const expectation: Expectation = { version: 1, id: 'camera', says: request, sources: [{ from: 'request', words: request }] }
const code = 'sample-locker-code'
const recording: Recording = {
  version: 1, expectation: 'camera', ifBroken: 'Two people can borrow the camera',
  steps: [
    { as: 'Ida', do: 'open', path: '/' },
    { as: 'Per', do: 'open', path: '/' },
    { as: 'Ida', do: 'type', role: 'textbox', name: 'Passcode', text: code },
    { as: 'Per', do: 'type', role: 'textbox', name: 'Passcode', text: code },
    { as: 'Ida', do: 'click', role: 'button', name: 'Borrow' },
    { as: 'Per', do: 'click', role: 'button', name: 'Borrow', deciding: true },
  ],
  readings: {
    first: { as: 'Ida', role: 'alert', all: true }, second: { as: 'Per', role: 'alert', all: true },
    loans: { as: 'Ida', path: '/loans', role: 'status' },
  },
  checks: [
    { id: 'warning', reading: 'first', or: 'second', says: 'Already on loan.' },
    { id: 'empty', reading: 'second', or: 'first', equals: [] },
    { id: 'count', reading: 'loans', equals: '1' },
  ],
}
const search: Call[] = [['promises', { entries: [], irrelevant: true, exclusions: [
  { says: 'Other equipment', reason: 'Only the camera changed.', sources: [] },
] }]]

const server = (limit: number) => `
import { createServer } from 'node:http'
let loans = 0
createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://studio')
  if (pathname === '/as') return res.writeHead(303, { 'Set-Cookie': 'person=' + searchParams.get('name'), Location: '/' }).end()
  const page = (html, status = 200) => res.writeHead(status, { 'Content-Type': 'text/html' })
    .end('<!doctype html><html lang="en"><title>Studio</title><main><h1>Camera</h1>' + html + '</main></html>')
  if (pathname === '/loans') return page('<p role="status">' + loans + '</p>')
  if (req.method === 'POST') {
    let body = ''
    for await (const part of req) body += part
    if (!req.headers.cookie || new URLSearchParams(body).get('passcode') !== '${code}') return page('Sign in', 403)
    if (loans >= ${limit}) return page('<p role="alert">Already on loan.</p>', 409)
    loans++
    return page('Collect the camera')
  }
  page('<form method="post"><label>Passcode<input type="password" name="passcode"></label><button>Borrow</button></form>')
}).listen(8080, '127.0.0.1', () => console.log('Pantry is open'))
`

test('a double loan and its repair keep both replies and reuse each alert list only in its own tab', { timeout: 180_000 }, async () => {
  await using app = await pantry({}, {})
  await writeFile(join(app.path, 'old/server.mjs'), server(1))
  await writeFile(join(app.path, 'new/server.mjs'), server(2))
  const first = await app.verify({ search }, {
    request, cases: [{ expectation, recording }],
  })
  expect(first.exitCode, first.output).toBe(1)
  expect(first.output).toMatch(/Expected +Text containing "Already on loan\." for one of Ida and Per/)
  expect(first.output).toMatch(/Found +Ida: \[\]\s+Per: \[\]/)
  expect(first.run.cases).toMatchObject(['count', 'empty', 'warning'].map(check => ({ check, answer: 'broken', failed: 2, tried: 2 })))
  for (const trace of first.run.attempts.filter(t => t.purpose === 'first' || t.purpose === 'before')) {
    const found = first.run.readings.filter(r => trace.readings.includes(r.id) && r.check !== 'count')
    expect(new Set(found.map(r => r.id)).size).toBe(4)
    for (const person of ['Ida', 'Per']) {
      const [one, two] = found.filter(r => r.person === person)
      const value = trace.build === 'before' && person === 'Per' ? '["Already on loan."]' : '[]'
      expect(one).toMatchObject({ state: 'read', value, kept: [expect.stringMatching(/\.png$/)] })
      expect(two).toMatchObject({ state: 'read', value, kept: one!.kept })
    }
  }
  const fixed = await app.verify({ search }, { earlier: 'runs/1', after: 'old', message: 'Check the loan before lending.' })
  expect(fixed.exitCode, fixed.output).toBe(0)
  expect(fixed.run.cases).toMatchObject([
    { check: 'count', answer: 'works', previous: { actual: '2' } },
    { check: 'empty', answer: 'works', previous: { actual: [[], []] } },
    { check: 'warning', answer: 'works', previous: { actual: [[], []] } },
  ])
  for (const { output, run } of [first, fixed]) {
    const journal = await readFile(join(app.path, 'runs', run.id, 'events.jsonl'), 'utf8')
    expect(output + JSON.stringify(run) + journal).not.toContain(code)
    expect(JSON.stringify(run.recordings)).toContain('[private]')
  }
})
