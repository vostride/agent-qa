import { mkdtempDisposable, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { begin, end, late, look, read, step, type LateInput } from '@vostride/protocol/worker'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import { library, start } from '../../../tests/worker-app.ts'

const server = `
import { createServer } from 'node:http'
import { setTimeout } from 'node:timers/promises'
createServer(async (request, response) => {
  const path = request.url
  if (path === '/pending') return
  if (path === '/lose') return response.writeHead(200, { 'Content-Length': 20, Connection: 'close' }).end('Partial')
  if (path === '/first') return response.end('First')
  if (path === '/second') {
    await setTimeout(400)
    return response.end('Second')
  }
  if (path === '/book') return response.writeHead(409).end('Taken')
  if (path === '/queue') return response.end('Queued')
  response.setHeader('Content-Type', 'text/html')
  function page(html) {
    response.end('<!doctype html><html lang="en"><title>Journeys</title><main><h1>Journeys</h1>' +
      '<p role="status" id="order"></p>' + html + '</main></html>')
  }
  if (path === '/journey') return page('<a href="/destination">Travel</a>')
  if (path === '/destination') {
    await setTimeout(16000)
    return page('<button onclick="order.textContent=this.textContent">Arrived</button>')
  }
  if (path === '/bookings' || path === '/one') return page(
    '<form><button>Book</button><button>Queue</button></form>' +
    '<table><thead><tr><th>Number</th><th>State</th></tr></thead><tbody id="bookings"></tbody></table>' +
    '<script>document.onsubmit = async event => {' +
    'event.preventDefault();const name = event.submitter.textContent;' +
    'const response = await fetch("/" + name.toLowerCase(), {method:"POST"});' +
    'if (!response.ok && location.pathname === "/one") return;' +
    'const row = bookings.insertRow();row.insertCell().textContent = name === "Book" ? "17" : "19";' +
    'row.insertCell().textContent = await response.text();if (!response.ok) document.querySelector("h1").style.color="#ccc"}</script>')
  if (path === '/search') return page('<label>Stop<input id="term" value="first"></label>' +
    '<button onclick="search()">Go</button><script>async function search() {' +
    'const result = await fetch("/" + term.value);order.textContent += await result.text()}</script>')
  if (path === '/typing') return page('<label>Stop<input></label><script>document.oninput = event => {' +
    'const field = event.target;field.disabled = true;setTimeout(async () => {' +
    'const result = await fetch("/" + field.value);order.textContent += await result.text();field.disabled = false}, 450)}</script>')
  if (path === '/options') return page('<button onclick="load()">Load</button>' +
    '<label>Station<select id="stopList"><option>Here</option><option disabled>Away</option></select></label>' +
    '<script>async function load() {await fetch("/first");stopList.options[1].disabled=false}' +
    'stopList.onchange=()=>order.textContent=stopList.value</script>')
  if (path === '/confirm') return page('<button onclick="load()">Load</button><label>Code<input type="password"></label>' +
    '<script>async function load() {await fetch("/first");' +
    'if(confirm("Use " + document.querySelector("input").value + "?")) order.textContent="Ready"}</script>')
  page('<button onclick="start()">Start</button><button id="next" onclick="finish()">Next</button>' +
    '<aside hidden style="position:fixed;inset:0">Loading</aside><p id="clock"></p><script>' +
    'let loading = false;const cover = document.querySelector("aside");const mode = location.pathname;' +
    'if(["/off", "/spinner", "/cover"].includes(mode)) setInterval(() => clock.textContent = performance.now(), 5);' +
    'async function start() {loading = true;next.disabled = mode.endsWith("off");next.hidden = mode === "/spinner";' +
    'cover.hidden = mode !== "/cover";const copy = next.cloneNode(true);if(mode.startsWith("/two")) next.after(copy);' +
    'if(mode === "/change") next.onmouseover = () => document.querySelector("h1").textContent = "Arrivals";' +
    'const reply = await fetch("/first");if(mode === "/leave") return location.replace("about:blank");' +
    'if(mode === "/protect") return;order.textContent += await reply.text();loading=false;' +
    'copy.remove();next.disabled = next.hidden = false;cover.hidden = true}' +
    'async function finish() {if(loading && mode === "/ignore") return;' +
    'const result = await fetch(mode === "/lost" ? "/lose" : mode === "/slow" ? "/pending" : "/second", {method:"POST"});' +
    'order.textContent += await result.text()}</script>')
}).listen(8080, '127.0.0.1', () => console.log('Library open'))`

let app: Awaited<ReturnType<typeof library>>
let worker: ReturnType<typeof start>
beforeAll(async () => {
  app = await library(server)
  worker = start()
})
beforeEach(() => { app.exchanges.clear() })
afterAll(async () => {
  await worker?.close()
  await app?.close()
})

const as = 'visitor'
const button = (name: string) => ({ as, do: 'click', role: 'button', name } as const)
const field = (text: string) => ({ as, do: 'type', role: 'textbox', name: 'Stop', text } as const)
const open = (path: string) => ({ as, do: 'open', path } as const)
const paths = () => app.exchanges.values().map(e => e.path).toArray()

async function visit(path: string) {
  await using resources = new AsyncDisposableStack()
  const { path: folder } = resources.use(await mkdtempDisposable(join(tmpdir(), 'journeys-')))
  const attempt = crypto.randomUUID()
  await worker.call(begin, {
    attempt: { id: attempt, purpose: 'look' }, build: 'after', address: app.address, folder, people: { visitor: app.people.visitor! },
  })
  resources.defer(async () => { await worker.call(end, { attempt }) })
  await worker.call(step, { attempt, step: open(path) })
  const closing = resources.move()
  return {
    attempt, folder, [Symbol.asyncDispose]: () => closing.disposeAsync(),
    play: (...inputs: LateInput[]) => worker.call(late, { attempt, inputs }),
    status: () => worker.call(read, { attempt, reading: { as, role: 'status' }, id: crypto.randomUUID() }),
  }
}

test.each(['off', 'spinner', 'cover'])('a control unavailable until delivery is used once afterwards, also beside a clock (%s)', async mode => {
  await using trial = await visit('/' + mode)
  const reply = await trial.play({ step: button('Start') }, { step: button('Next') })
  expect(reply).toMatchObject({ timing: 'waited', results: [{ outcome: 'done' }, { outcome: 'done' }] })
  expect(await trial.status()).toMatchObject({ value: '"FirstSecond"' })
  expect(paths()).toEqual(['/' + mode, '/first', '/second'])
})

test('an ignored click is never sent again and the queued reading sees the late reply', async () => {
  await using trial = await visit('/ignore')
  const reply = trial.play({ step: button('Start') }, { step: button('Next') })
  const status = trial.status()
  expect(await reply).toMatchObject({ timing: 'late', results: [{ outcome: 'done' }, { outcome: 'done' }] })
  expect(await status).toMatchObject({ value: '"First"' })
  expect(paths()).toEqual(['/ignore', '/first'])
})

test('a discarded reply cannot claim the page change made by the second action', async () => {
  await using trial = await visit('/protect')
  const reply = await trial.play({ step: button('Start') }, { step: button('Next') })
  expect(reply).toMatchObject({ timing: 'late', results: [{ changed: false }, { changed: true }] })
  expect(await trial.status()).toMatchObject({ value: '"Second"' })
})

test.each(['two', 'two-off', 'change', 'lost'])('an ambiguous or changed target or uncertain write stops the group (%s)', async mode => {
  await using trial = await visit('/' + mode)
  const reply = await trial.play({ step: button('Start') }, { step: button('Next') }, { step: button('Start') })
  expect(reply.timing).toBeUndefined()
  expect(reply.results).toMatchObject([{ outcome: 'done' }, { outcome: mode === 'lost' ? 'unknown' : 'not sent' }])
  if (mode.startsWith('two')) expect(reply.results[1]).toMatchObject({ because: 'More than one button “Next” matches.' })
  expect(paths()).toEqual(mode === 'lost' ? ['/lost', '/first', '/lose'] : ['/' + mode, '/first'])
  expect(await trial.status()).toMatchObject({ value: '"First"' })
  expect(await worker.call(step, { attempt: trial.attempt, step: button('Start') })).toMatchObject({ outcome: 'done' })
  expect(await trial.status()).toMatchObject({ value: '"FirstFirst"' })
})

test('a disabled option can be chosen after its list arrives', async () => {
  await using trial = await visit('/options')
  const reply = await trial.play({ step: button('Load') }, { step: { as, do: 'choose', role: 'combobox', name: 'Station', option: 'Away' } })
  expect(reply.timing).toBe('waited')
  expect(await trial.status()).toMatchObject({ value: '"Away"' })
})

test.each([undefined, 'withheld'] as const)('a late dialog keeps private input out of shared steps (%s)', async privateInput => {
  await using trial = await visit('/confirm')
  const first = { ...button('Load'), dialog: 'accept', result: 'prompt' } as const
  const text = 'summer pass'
  const reply = await trial.play({ step: first }, { step: { ...field(text), name: 'Code' }, privateInput })
  const dialog = { text: 'Use [private]?', answer: 'accept' }
  expect(reply).toMatchObject({ timing: 'late', results: [{ outcome: 'done', dialog }, { outcome: 'done' }] })
  expect(await trial.status()).toMatchObject({ value: '"Ready"' })
  const reading = { as, result: 'prompt', field: 'dialog' } as const
  const saved = await worker.call(read, { attempt: trial.attempt, reading, id: crypto.randomUUID() })
  expect(saved).toMatchObject({ value: JSON.stringify(privateInput ? dialog : { ...dialog, text: 'Use ' + text + '?' }) })
  const ordinary = await worker.call(step, { attempt: trial.attempt, step: { ...first, result: 'again' } })
  expect(ordinary).toMatchObject({ outcome: 'done', dialog })
})

test('leaving the app on delivery keeps the completed click even when the final page cannot be read', async () => {
  await using trial = await visit('/leave')
  const reply = await trial.play({ step: button('Start') }, { step: { ...button('Next'), deciding: true, result: 'later' } })
  expect(reply.timing).toBeUndefined()
  expect(reply.results).toMatchObject([{ outcome: 'unknown' }, { outcome: 'done' }])
  const { attempt } = trial
  const saved = await worker.call(read, { attempt, reading: { as, result: 'later', field: 'loaded' }, id: crypto.randomUUID() })
  expect(saved).toMatchObject({ state: 'read', value: 'false' })
  expect(paths()).toEqual(['/leave', '/first', '/second'])
  expect(await worker.call(step, { attempt, step: open('/start') })).toMatchObject({ outcome: 'done' })
  expect((await trial.play({ step: button('Start') }, { step: button('Next') })).timing).toBe('late')
  expect(await trial.status()).toMatchObject({ value: '"SecondFirst"' })
})

test('a link can take longer than an ordinary click to load the next page', async () => {
  await using trial = await visit('/journey')
  const reply = await trial.play({ step: { as, do: 'click', role: 'link', name: 'Travel' } }, { step: button('Arrived') })
  expect(reply).toMatchObject({ timing: 'waited', results: [{ outcome: 'done', loaded: true }, { outcome: 'done' }] })
  expect(await trial.status()).toMatchObject({ value: '"Arrived"' })
})

test('two more inputs precede one reply, including the slow second fetch', async () => {
  await using trial = await visit('/search')
  const reply = await trial.play({ step: button('Go') }, { step: field('second'), privateInput: 'withheld' }, { step: button('Go') })
  expect(reply).toMatchObject({ timing: 'late', results: [{ outcome: 'done' }, { outcome: 'done' }, { outcome: 'done' }] })
  expect(reply.results[1]).not.toHaveProperty('visibleInput')
  expect((await worker.call(look, { attempt: trial.attempt, as })).text).not.toContain('second')
  expect(await trial.status()).toMatchObject({ value: '"SecondFirst"' })
  expect(paths()).toEqual(['/search', '/first', '/second'])
})

test('the input repeated after a disabled search waits for the pause in typing and keeps its privacy', async () => {
  await using trial = await visit('/typing')
  const reply = await trial.play({ step: field('first') }, { step: field('second'), privateInput: 'hidden' })
  expect(reply).toMatchObject({ timing: 'waited', results: [{ outcome: 'done', visibleInput: true }, { outcome: 'done' }] })
  expect(reply.results[1]).not.toHaveProperty('visibleInput')
  expect((await worker.call(look, { attempt: trial.attempt, as })).text).not.toContain('second')
  expect(await trial.status()).toMatchObject({ value: '"FirstSecond"' })
  expect(paths()).toEqual(['/typing', '/first', '/second'])
})

test('two forms keep their results and rows and the final scan catches a change of colour without navigation', async () => {
  await using trial = await visit('/bookings')
  const { results, timing } = await trial.play(
    { step: { ...button('Book'), result: 'booking', makes: { name: 'bookingId', key: 'Number', where: {} } } },
    { step: { ...button('Queue'), deciding: true, result: 'queue', makes: { name: 'position', key: 'Number', where: { State: 'Queued' } } } },
  )
  expect(timing).toBe('late')
  expect(results).toMatchObject([
    { outcome: 'done', form: { button: 'Book', outcome: 'refused' }, made: { bookingId: '17' },
      after: { notLoaded: [{ kind: 'refused', path: '/book', status: 409 }] } },
    { outcome: 'done', form: { button: 'Queue', outcome: 'accepted' }, made: { position: '19' }, after: { notLoaded: [] },
      scan: { state: 'complete', violations: expect.arrayContaining([expect.objectContaining({ rule: 'color-contrast' })]) } },
  ])
  expect(results[0]!.kept).not.toEqual(results[1]!.kept)
  for (const [index, result] of ['booking', 'queue'].entries()) {
    const kept = results[index]!.kept!
    const saved = await worker.call(read, { attempt: trial.attempt, reading: { as, result, field: 'loaded' }, id: crypto.randomUUID() })
    expect(saved).toMatchObject({ value: 'false', kept })
    expect((await readFile(join(trial.folder, kept[0]!))).subarray(1, 4).toString()).toBe('PNG')
  }
  expect(paths()).toEqual(['/bookings', '/book', '/queue'])
})

test('a late reply that adds nothing cannot claim a row made by the second click', async () => {
  await using trial = await visit('/one')
  const reply = await trial.play(
    { step: { ...button('Book'), makes: { name: 'bookingId', key: 'Number', where: {} } } },
    { step: { ...button('Queue'), makes: { name: 'position', key: 'Number', where: {} } } },
  )
  expect(reply.results).toMatchObject([
    { outcome: 'unknown', mismatch: true, after: { notLoaded: [{ kind: 'refused', path: '/book', status: 409 }] } },
    { outcome: 'done', made: { position: '19' } },
  ])
  expect(reply.timing).toBeUndefined()
})

test('a direct visit with no fetch proves no timing and all inputs are checked before anything is sent', async () => {
  await using trial = await visit('/start')
  for (const step of [{ ...button('Next'), as: 'another' }, { ...button('Next'), tab: 'other' }, { as, do: 'request', method: 'GET', path: '/' }]) {
    expect(late.params.safeParse({ attempt: trial.attempt, inputs: [{ step: button('Start') }, { step }] }).success).toBe(false)
  }
  await expect(trial.play({ step: { ...button('Start'), result: 'shared' } }, { step: { ...button('Next'), result: 'shared' } })).rejects.toThrow()
  expect(paths()).toEqual(['/start'])
  const reply = await trial.play({ step: open('/start') }, { step: { ...button('Next'), tab: 'main' } })
  expect(reply.timing).toBeUndefined()
  expect(reply.results.map(result => result.outcome)).toEqual(['done', 'done'])
  expect(await trial.status()).toMatchObject({ value: '"Second"' })
})

test('cancelling while the second answer is pending drains the hold and the queue, leaving the worker usable', async () => {
  await using trial = await visit('/slow')
  const stop = new AbortController()
  const { attempt } = trial
  const results = Promise.allSettled([
    worker.call(late, { attempt, inputs: [{ step: button('Start') }, { step: button('Next') }] }, stop.signal),
    worker.call(step, { attempt, step: open('/never') }), trial.status(),
  ])
  await expect.poll(paths, { timeout: 15_000 }).toContain('/pending')
  const pending = app.exchanges.values().find(e => e.path === '/pending')!
  stop.abort()
  expect((await results).map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected'])
  await pending.settled
  expect(paths()).toEqual(['/slow', '/first', '/pending'])
  await using fresh = await visit('/start')
  expect(await worker.call(step, { attempt: fresh.attempt, step: button('Start') })).toMatchObject({ outcome: 'done' })
  expect(await fresh.status()).toMatchObject({ value: '"First"' })
})
