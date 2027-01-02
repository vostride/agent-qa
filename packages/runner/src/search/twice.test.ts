import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Recording } from '@vostride/protocol/cases'
import { expect, test } from 'vitest'
import { pantry, type Call } from '../../../../tests/pantry.ts'

const once = 'A refill is ordered only once, also if somebody clicks twice.'
const click = { as: 'Ida', do: 'click', role: 'button', name: 'Order' } as const
const recording: Recording = {
  version: 1, expectation: 'refill', ifBroken: 'A refill can be ordered twice',
  steps: [{ as: 'Ida', do: 'open', path: '/' }, click, { ...click, when: 'at the same moment' }],
  readings: { refills: { as: 'Ida', path: '/refills', role: 'status' } },
  checks: [{ id: 'one', reading: 'refills', equals: '1' }],
}
const search: Call[] = [['promises', { entries: [], irrelevant: true, exclusions: [
  { says: 'The stock list', reason: 'Only refills changed.', sources: [] },
] }]]

const server = (mode: 'button goes off' | 'accepts both' | 'refuses the second') => `
import { createServer } from 'node:http'
const forms = new Set()
let refills = 0
createServer(async (request, reply) => {
  const { pathname, searchParams } = new URL(request.url, 'http://pantry')
  const page = (html, status = 200) => reply.writeHead(status, { 'Content-Type': 'text/html' })
    .end('<!doctype html><html lang="en"><title>Pantry</title><main><h1>Pantry</h1>' + html + '</main></html>')
  let sent = ''
  for await (const part of request) sent += part
  if (pathname === '/as') return reply.writeHead(303, { 'Set-Cookie': 'as=' + searchParams.get('name') + '; Path=/', Location: '/' }).end()
  if (pathname === '/refills') return page('<p role="status">' + refills + '</p>')
  if (pathname === '/order') {
    if (${mode === 'refuses the second'} && forms.has(sent)) return page('<p role="alert">This refill is ordered already.</p>', 409)
    forms.add(sent)
    refills++
    return reply.writeHead(303, { Location: '/refills' }).end()
  }
  page('<form method="post" action="/order" ${mode === 'button goes off' ? 'onsubmit="this.lastChild.disabled = true"' : ''}>' +
    '<input type="hidden" name="form" value="' + crypto.randomUUID() + '"><button>Order</button></form>')
}).listen(8080, '127.0.0.1', () => console.log('Pantry is open'))
`

test('two quick clicks order twice without the disabled button, and a server that refuses the second order repairs it', { timeout: 240_000 }, async () => {
  await using app = await pantry({}, {})
  await app.build('fixed', {})
  await writeFile(join(app.path, 'old/server.mjs'), server('button goes off'))
  await writeFile(join(app.path, 'new/server.mjs'), server('accepts both'))
  await writeFile(join(app.path, 'fixed/server.mjs'), server('refuses the second'))
  const first = await app.verify({ search }, { request: once, cases: [{
    expectation: { version: 1, id: 'refill', says: once, sources: [{ from: 'request', words: once }] }, recording,
  }] })
  expect(first.exitCode, first.output).toBe(1)
  expect(first.run.cases).toMatchObject([{ check: 'one', answer: 'broken', failed: 5, tried: 5 }])
  expect(first.output).toContain('3. At the same moment Ida clicks button “Order” again. Two requests went out together.')
  expect(first.output).toContain('Old build  Only one request went out before the first answer. "1"')
  const fixed = await app.verify({ search }, { earlier: 'runs/1', after: 'fixed', message: 'Accept each form only once' })
  expect(fixed.exitCode, fixed.output).toBe(0)
  expect(fixed.output).toContain('Tried five times.')

  for (const { run, output } of [first, fixed]) {
    expect(run.attempts.filter(t => t.build === 'after')).toHaveLength(5)
    for (const { build, steps } of run.attempts) {
      const before = build === 'before' ? 'one request' : 'two requests'
      expect(steps).toMatchObject([{ number: 1 }, { number: 2, result: { outcome: 'done' } }, { number: 3, timing: before }])
      expect(steps.map(s => s.result.scan?.step)).toEqual([1, undefined, 3])
    }
    const journal = await readFile(join(app.path, 'runs', run.id, 'events.jsonl'), 'utf8')
    expect(output + journal + JSON.stringify(run)).not.toMatch(/"(sent|live|givenUp|unproven)":/)
  }
})
