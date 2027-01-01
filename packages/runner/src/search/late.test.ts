import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Expectation, Recording } from '@vostride/protocol/cases'
import { expect, test } from 'vitest'
import { pantry, type Call } from '../../../../tests/pantry.ts'

const request = 'The forecast shows the last town selected.'
const expectation: Expectation = { version: 1, id: 'town', says: request, sources: [{ from: 'request', words: request }] }
const as = 'visitor'
const recording: Recording = {
  version: 1, expectation: 'town', ifBroken: 'The forecast is for the wrong town',
  steps: [
    { as, do: 'open', path: '/' },
    { as, do: 'click', role: 'link', name: 'Cove' },
    { as, do: 'click', role: 'link', name: 'Hill', when: 'before the answer', deciding: true },
  ],
  readings: { town: { as, role: 'status' } },
  checks: [{ id: 'latest', reading: 'town', equals: 'Hill' }],
}
const search: Call[] = [['promises', { entries: [], irrelevant: true, exclusions: [
  { says: 'Other forecasts', reason: 'Only the town selector changed.', sources: [] },
] }]]

function server(mode: 'links' | 'local' | 'replace' | 'ignore' | 'cancel' | 'error' | 'live' | 'partial') {
  return `
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
const mode = '${mode}'
const app = createServer((req, res) => {
  if (req.url === '/save') return res.writeHead(200, { 'Content-Length': 20, Connection: 'close' }).end('Partial')
  if (req.url.startsWith('/data/')) {
    if (mode === 'error' && req.url === '/data/Cove') res.statusCode = 503
    return res.end(req.url.slice(6))
  }
  const socket = mode === 'live' ? 'const channel = new WebSocket("ws://" + location.host);' +
    'channel.onopen = () => document.querySelector("p").textContent = "Ready";' : ''
  const script = mode === 'links' ? '' : '<script>let latest;const mode="' + mode + '";' + socket + 'document.onclick=' + select + '</script>'
  res.writeHead(200, { 'Content-Type': 'text/html' })
  res.end('<!doctype html><html lang="en"><title>Weather</title><main><h1>Weather</h1>' +
    '<a href="/Cove">Cove</a> <a href="/Hill">Hill</a><label>API key<input></label><p role="status">' +
    (mode === 'local' ? 'Ready' : req.url.slice(1)) + '</p></main>' + script + '</html>')
})
app.on('upgrade', (request, socket) => {
  const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n')
  socket.resume().on('end', () => socket.end())
})
app.listen(8080, '127.0.0.1', () => console.log('Pantry is open'))
async function select(event) {
  if (event.target.tagName !== 'A') return
  event.preventDefault()
  if (mode === 'cancel') latest?.abort()
  const current = latest = new AbortController()
  const name = event.target.textContent
  if (mode === 'live') channel.send('weather-subscription:' + name)
  const value = mode === 'local' || mode === 'live' ? name : await (await fetch('/data/' + name, { signal: current.signal })).text()
  if (mode === 'partial' && name === 'Cove') await fetch('/save', {method:'POST'}).then(r => r.text()).catch(() => {})
  if (mode !== 'ignore' || current === latest) document.querySelector('p').textContent = value
}`
}

test('the earlier forecast wins twice after replacing links, then replay ignores it on the fix', { timeout: 180_000 }, async () => {
  await using app = await pantry({}, {})
  await app.build('fixed', {})
  await writeFile(join(app.path, 'old/server.mjs'), server('links'))
  await writeFile(join(app.path, 'new/server.mjs'), server('replace'))
  await writeFile(join(app.path, 'fixed/server.mjs'), server('ignore'))
  const first = await app.verify({ search }, { request, cases: [{ expectation, recording }] })
  expect(first.exitCode, first.output).toBe(1)
  expect(first.run.cases).toMatchObject([{ check: 'latest', answer: 'broken', failed: 2, tried: 2 }])
  for (const trace of first.run.attempts) {
    const old = trace.build === 'before'
    expect(trace.steps.map(s => s.timing)).toEqual([undefined, undefined, old ? 'waited' : 'late'])
    if (old) expect(trace.steps.map(s => s.result.scan?.path)).toEqual(['/', '/Cove', '/Hill'])
    expect(first.run.readings.find(r => trace.readings.includes(r.id))).toMatchObject({
      step: 3, value: old ? '"Hill"' : '"Cove"', kept: [expect.stringMatching(/\.png$/)],
    })
  }
  const atSearch = join(app.path, 'runs/2/events.jsonl')
  const fixed = await app.verify({ search, atSearch }, { earlier: 'runs/1', after: 'fixed', message: 'Ignore outdated forecasts' })
  expect(fixed.exitCode, fixed.output).toBe(0)
  expect(fixed.run.cases).toMatchObject([{ check: 'latest', answer: 'works', previous: { actual: 'Cove' } }])
  expect(fixed.run.attempts.map(t => t.purpose).toSorted()).toEqual(['before', 'control', 'first'])
  const journal = await readFile(atSearch + '.before', 'utf8')
  for (const trace of fixed.run.attempts) {
    expect(journal).toContain(trace.id)
    const omitted = trace.control === 'without the deciding step'
    expect(trace.steps.at(-1)?.timing).toBe(omitted ? undefined : trace.build === 'before' ? 'waited' : 'late')
    expect(fixed.run.readings.find(r => trace.readings.includes(r.id))).toMatchObject({
      value: omitted ? '"Cove"' : '"Hill"',
    })
  }
})

test('cancelling the stale request passes once, and the omitted selection leaves the earlier forecast', async () => {
  await using app = await pantry({}, {})
  await writeFile(join(app.path, 'old/server.mjs'), server('local'))
  await writeFile(join(app.path, 'new/server.mjs'), server('cancel'))
  const { run, exitCode, output } = await app.verify({ search }, { request, cases: [{ expectation, recording }] })
  expect(exitCode, output).toBe(0)
  expect(run.attempts.map(t => t.purpose).toSorted()).toEqual(['before', 'control', 'first'])
  for (const trace of run.attempts) {
    const control = trace.purpose === 'control'
    expect(trace.steps.map(s => s.number)).toEqual(control ? [1, 2] : [1, 2, 3])
    expect(trace.steps.at(-1)?.timing).toBe(control ? undefined : trace.build === 'before' ? 'waited' : 'cancelled')
    expect(run.readings.find(r => trace.readings.includes(r.id))).toMatchObject({ value: control ? '"Cove"' : '"Hill"' })
  }
})

test('the first selection keeps its 503 and picture after the second succeeded', async () => {
  await using app = await pantry({}, {})
  await writeFile(join(app.path, 'old/server.mjs'), server('local'))
  await writeFile(join(app.path, 'new/server.mjs'), server('error'))
  const { run, exitCode, output } = await app.verify({ search }, { request, cases: [{ expectation, recording }] })
  expect(exitCode, output).toBe(1)
  expect(output).toContain('503')
  const fresh = run.attempts.filter(t => t.build === 'after')
  expect(fresh).toHaveLength(2)
  for (const trace of fresh) {
    const kept = trace.steps[1]!.result.kept
    expect(kept).toEqual([expect.stringMatching(/\.png$/)])
    expect(trace.failures).toMatchObject([{ step: 2, kind: 'response', status: 503, place: '/data/Cove', kept }])
    expect(trace.steps[2]).toMatchObject({ timing: 'late', result: { outcome: 'done', after: { notLoaded: [] } } })
  }
})

test('an unconfirmed write on delivery keeps the later actions, hides private input and stops the case', async () => {
  await using app = await pantry({}, {})
  await writeFile(join(app.path, 'old/server.mjs'), server('local'))
  await writeFile(join(app.path, 'new/server.mjs'), server('partial'))
  const text = 'sample-forecast-code'
  const steps = recording.steps.toSpliced(2, 0, { as, do: 'type', role: 'textbox', name: 'API key', text, when: 'before the answer' })
  steps.push({ as, do: 'open', path: '/later' })
  const { run, exitCode, output } = await app.verify({ search }, { request, cases: [{ expectation, recording: { ...recording, steps } }] })
  expect(exitCode, output).toBe(2)
  const fresh = run.attempts.filter(t => t.build === 'after')
  expect(fresh.length).toBeGreaterThan(0)
  for (const trace of fresh) {
    expect(trace.reason).toBe('effect unknown')
    expect(trace.steps.map(s => s.result.outcome)).toEqual(['done', 'unknown', 'done', 'done'])
    expect(trace.steps[1]!.result).toMatchObject({ because: expect.stringContaining('complete reply'), kept: [expect.any(String)] })
    expect(trace.steps[2]!.result).not.toHaveProperty('visibleInput')
    expect(trace.steps[3]!.result.kept).toHaveLength(1)
    expect(trace.steps.some(s => s.timing || s.missed)).toBe(false)
  }
  const journal = await readFile(join(app.path, 'runs/1/events.jsonl'), 'utf8')
  expect(output + journal + JSON.stringify(run)).not.toContain(text)
})

test('a live message and a direct visit without a fetch give distinct reasons, even when the town looks right', async () => {
  await using app = await pantry({}, {})
  await writeFile(join(app.path, 'old/server.mjs'), server('local'))
  await writeFile(join(app.path, 'new/server.mjs'), server('live'))
  const ready = { as, do: 'wait', reading: { as, role: 'status' }, is: 'Ready' } as const
  const live = { ...recording, steps: recording.steps.toSpliced(1, 0, ready) }
  const direct = { ...recording, expectation: 'initial', steps: recording.steps.toSpliced(1, 1), checks: [{ ...recording.checks[0]!, id: 'start' }] }
  const { output, run, exitCode } = await app.verify({ search }, { request, cases: [
    { expectation, recording: live }, { expectation: { ...expectation, id: 'initial' }, recording: direct },
  ] })
  expect(exitCode, output).toBe(2)
  expect(output).toContain('It comes over a live connection')
  expect(output).toContain('The first step asked for nothing that vostride can hold.')
  expect(output).toContain('Take both steps quickly yourself.')
  for (const trace of run.attempts.filter(t => t.build === 'after')) {
    expect(trace.steps.at(-1)?.missed?.details).toContain(trace.check === 'latest' ? 'live connection' : 'nothing')
    expect(run.readings.find(r => trace.readings.includes(r.id))).toMatchObject({ value: '"Hill"' })
    expect(trace.steps.some(s => 'live' in s.result || 'sent' in s.result || s.timing)).toBe(false)
  }
  const journal = await readFile(join(app.path, 'runs/1/events.jsonl'), 'utf8')
  expect(output + journal + JSON.stringify(run)).not.toContain('weather-subscription:')
})
