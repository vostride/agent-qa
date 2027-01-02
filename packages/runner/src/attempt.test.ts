import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scheduler } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Recipe } from '@vostride/protocol/base'
import { Recording, type Step } from '@vostride/protocol/cases'
import { talk } from '@vostride/protocol/talk'
import { expect, test, vi } from 'vitest'
import { openAttempt, play } from './attempt.ts'
import { prepareBuilds } from './rooms/builds.ts'
import { docker, findImage } from './rooms/docker.ts'
import { loadRun, startRun } from './store.ts'

const recipe = Recipe.parse({
  image: 'node:24', start: ['node', 'shop.mjs', '{data}'], ready: 'Shop open',
  people: { Ria: '/enter/Ria', Quinn: '/enter/Quinn' }, startData: { Canvas: '12' },
})
const shop = (edition: string) => `
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
const data = process.argv[2]
const file = data + '/stock'
const edition = '${edition}'
mkdirSync(data, { recursive: true })
if (!existsSync(file)) writeFileSync(file, edition)
if (edition === 'after' && readFileSync(file, 'utf8') === 'Pending') { console.error('Sale still pending'); process.exit(3) }
let answering = true
let explained = false
let closed = false
let lived = 0
let cached
createServer((request, response) => {
  const { socket } = request
  // The app joins its addresses itself, and one slash too many changes nothing.
  if (request.url.startsWith('/to/')) return response.writeHead(302, { Location: 'http://127.0.0.1:8080' + request.url.slice(3) }).end()
  const url = request.url.replace('//', '/')
  const buyer = request.headers.cookie ?? 'guest'
  if (url.startsWith('/enter/')) response.setHeader('Set-Cookie', 'buyer=' + url.slice(7) + '; Path=/')
  if (url === '/sell/12' && request.method === 'POST' && buyer === 'buyer=Ria') writeFileSync(file, 'Sold')
  if (url === '/hold') writeFileSync(file, 'Pending')
  if (url === '/stock') return response.end(JSON.stringify([edition, readFileSync(file, 'utf8'), buyer]))
  if (url.startsWith('/receipt/')) return response.end(edition + ',' + url.slice(9))
  if (url === '/exit') { console.error('Lost the basket'); process.exit(4) }
  if (url === '/full') { console.error('ENOSPC'); process.exit(2) }
  // A pending lookup is cancelled on leaving the page. The next one fails immediately.
  if (url === '/retry-rates' && !explained) return
  if (url === '/rates' || url === '/retry-rates') { console.error('ENOTFOUND'); return response.end('Cached rate') }
  if (url === '/reserve') process.once('SIGTERM', () => { console.error('Reservation lost'); process.exit(4) })
  // A failed lookup at /paused invalidates the cached rate.
  if (url === '/saved-rate' && !explained) return response.end('Cached rate')
  if (url === '/offline' || url === '/saved-rate') { console.error('ENOTFOUND'); return response.writeHead(503).end('Rate unavailable') }
  if (url === '/slow-rates') {
    const timer = setTimeout(() => { console.error('ENOTFOUND'); response.end('Cached rate') }, 700)
    return response.on('close', () => clearTimeout(timer))
  }
  // These lookups finish on the first replay but stop when the next one leaves early.
  if (url.startsWith('/rate/')) {
    const began = Date.now()
    if (!lived) return response.on('close', () => { lived = Math.max(lived, Date.now() - began) })
    const timer = setTimeout(() => { console.error('ENOTFOUND'); response.end('Cached rate') }, lived * 0.75)
    return response.on('close', () => clearTimeout(timer))
  }
  if (url === '/late-rates') return setTimeout(() => { console.error('ENOTFOUND'); response.end('Cached rate') }, 1500)
  // Done just as its page is left. Asked again, it is a little faster and goes on without the browser.
  if (url === '/almost') {
    const began = Date.now()
    const answer = () => { console.error('ENOTFOUND'); response.end('Cached rate') }
    if (lived) return setTimeout(answer, lived * 0.9)
    return response.on('close', () => { lived = Math.max(lived, Date.now() - began); answer() })
  }
  if (url === '/cached') {
    console.error('ENOTFOUND')
    // Both lookups have logged their warnings but are still in progress when the next step starts.
    if (!explained) return cached.push(response)
    return response.end('Cached rate')
  }
  if (url === '/busy') {
    console.error('ENOTFOUND')
    return setTimeout(() => response.end('Cached rate'), 300)
  }
  if (url === '/refresh' || url === '/slow-refresh') {
    const answer = () => {
      response.end('Cached rate')
      setTimeout(() => console.error('ENOTFOUND'), 100)
    }
    if (url === '/refresh') return answer()
    response.writeHead(200, { Connection: 'close' }).flushHeaders()
    return setTimeout(answer, 350)
  }
  if (url === '/feed') {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const timer = setInterval(() => { console.error('ENOTFOUND'); response.write('data: Cached rate\\n\\n') }, 100)
    return response.on('close', () => clearInterval(timer))
  }
  if (url === '/closed' || url === '/quote') {
    if (request.headers['sec-fetch-dest'] === 'empty') {
      if (closed && url === '/closed') console.error('ENOTFOUND')
      return response.writeHead(closed ? 503 : 200).end('Checking')
    }
    closed = true
    if (url === '/quote') console.error('ENOTFOUND')
    return request.resume().on('end', () => setTimeout(() => response.writeHead(503).end('Out of order'), 350))
  }
  if (url === '/paused') {
    if (cached) {
      if (cached.length !== 2) return response.end('Expected two rate lookups')
      for (const lookup of cached) lookup.end('Cached rate')
      cached = undefined
    }
    if (!explained) console.error('ENOTFOUND')
    explained = true
    return setTimeout(() => response.writeHead(503).end('Rate unavailable'), 350)
  }
  if (url === '/down') answering = false
  if (!answering || url === '/cut') return socket.destroy()
  if (url === '/fail') return response.writeHead(503).end('Out of order')
  if (url === '/slow-fail') {
    setTimeout(() => response.writeHead(503).end('Out of order'), closed ? 0 : 5500)
    closed = true
    return
  }
  response.setHeader('Content-Type', 'text/html')
  if (url === '/blank') return response.end('<script>throw Error()</script>')
  if (url === '/live/feed') return response.end('<p>Sales</p><script>new EventSource("/feed")</script>')
  if (url === '/live/cached') {
    cached = []
    return response.end('<p>Sales</p><script>const poll = () => fetch("/cached", { cache: "no-store" }); poll(); setTimeout(poll, 500)</script>')
  }
  if (url.startsWith('/live')) {
    const polls = JSON.stringify((url.slice('/live'.length) || '/stock').split('+'))
    return response.end('<p>Sales</p><script>setInterval(() => ' + polls + '.map(path => fetch(path).catch(() => {})), 100)</script>')
  }
  if (url === '/external') return response.end('<script src="https://assets.invalid/file.js"></script><script>throw Error()</script>')
  response.end('<p>' + edition + ' ' + buyer + '</p><script>document.querySelector("p").textContent = "Changed"</script>')
}).listen(8080, '127.0.0.1', () => console.log('Shop open'))`

async function setup(prepare = false) {
  await using resources = new AsyncDisposableStack()
  const { path } = resources.use(await mkdtempDisposable(join(tmpdir(), 'shop-')))
  const folders = { before: join(path, 'old'), after: join(path, 'new') }
  for (const [edition, folder] of Object.entries(folders)) {
    await mkdir(folder)
    await writeFile(join(folder, 'shop.mjs'), shop(edition))
  }
  const { signal } = new AbortController()
  const message = 'Keep sales after updating'
  const input = JSON.stringify({ version: 1, before: 'old', after: 'new', recipe, message })
  const run = await startRun(path, input, folders, signal)
  const image = await findImage(recipe.image, signal, () => {})
  const seed = prepare ? (await prepareBuilds({ run, recipe, image, signal })).seed : undefined
  const script = new URL('../../../tests/attempt-worker.ts', import.meta.url)
  const child = spawn(process.execPath, [fileURLToPath(script)], { stdio: ['pipe', 'pipe', 'inherit'], detached: true })
  const ended = once(child, 'close')
  const worker = { ...talk({ input: child.stdout, output: child.stdin }), pairs: new Map() }
  resources.defer(async () => {
    await worker.close()
    await ended
    expect(await docker(['ps', '--all', '--filter', 'label=vostride.run=' + run.folder, '--format', '{{.Names}}'])).toBe('')
  })
  const saved = resources.move()
  return {
    run, signal, image, seed, worker, message, [Symbol.asyncDispose]: () => saved.disposeAsync(),
    pending: (id: string, name: string) => join(run.folder, 'pending', id, name),
  }
}

const open = { do: 'open', as: 'Quinn', path: '/' } as const
const create = {
  as: 'Quinn', do: 'click', name: 'Print', role: 'button', makes: { name: 'copy', key: 'Number', where: {} },
} as const
const receipt = { as: 'Quinn', file: '{copy}', link: 'Receipt', column: 'Number' }
const sale = Recording.parse({
  version: 1, expectation: 'stock', ifBroken: 'Sales disappear', values: { item: { startData: 'Canvas' } },
  people: { Quinn: { javaScript: false } },
  steps: [
    open, { as: 'Ria', do: 'request', method: 'POST', path: '/sell/{item}', deciding: true },
    { do: 'restart' }, { do: 'update' },
    { as: 'Quinn', do: 'request', method: 'GET', path: '/stock', result: 'remaining' },
    create, { as: 'Quinn', do: 'wait', row: '{copy}', column: 'Printed', is: 'yes' },
  ],
  readings: { stock: { as: 'Quinn', result: 'remaining', field: 'body' }, tab: { as: 'Quinn', lines: true }, receipt },
  checks: [
    { id: 'amount', reading: 'stock', says: 'Sold' }, { id: 'page', reading: 'tab', says: 'Quinn' },
    { id: 'download', reading: 'receipt', says: 'copy' },
  ],
})
const first = { purpose: 'first', build: 'after' } as const
const visit = { purpose: 'look', build: 'after' } as const

test('an update keeps sales, sign-in and the old tab while the control starts on an independent copy', { timeout: 120_000 }, async () => {
  await using setupRun = await setup(true)
  const { run, image, seed, message, pending } = setupRun
  expect(seed).toBeDefined()
  const shared = { ...setupRun, recording: sale }
  const results = await Promise.all([
    play({ ...shared, ...first }),
    play({ ...shared, purpose: 'before', build: 'before' }),
    play({ ...shared, purpose: 'control', build: 'after', control: 'without the deciding step' }),
  ])
  for (const [i, { trace, readings }] of results.entries()) {
    expect(trace.reason, JSON.stringify(trace)).toBeUndefined()
    expect(trace.eligible).toBe(true)
    expect(trace.check).toBe('amount')
    expect(trace.steps.map(s => s.number)).toEqual(i === 2 ? [1, 3, 4, 5, 6, 7] : [1, 2, 3, 4, 5, 6, 7])
    expect(trace.steps[0]!.result.scan).toMatchObject({ step: 1, id: expect.not.stringMatching(/^local$/) })
    expect(trace.readings).toEqual(readings.map(r => r.id))
    expect(readings[0]).toMatchObject({ step: 5, value: JSON.stringify([trace.build, i === 2 ? 'before' : 'Sold', 'buyer=Quinn']) })
    expect(readings[1]).toMatchObject({ value: '["before buyer=Quinn"]' })
    expect(readings[2]).toMatchObject({ value: JSON.stringify([trace.id]), kept: ['receipt.csv'] })
    const sent = await readFile(pending(trace.id, 'actions'), 'utf8')
    expect(sent).toContain('"row":"' + trace.id + '"')
    expect(sent.includes('/sell/12')).toBe(i !== 2)
    expect(await readFile(pending(trace.id, 'ended'), 'utf8')).toBe('once')
    const people = JSON.parse(await readFile(pending(trace.id, 'people'), 'utf8'))
    expect(people.visitor).toEqual({ proxy: expect.stringMatching(/^socks5:/), javaScript: true })
  }
  const saved = await run.finish({
    version: 1, id: run.id, input: 'asked.json', message, title: message, decisions: [], builds: run.builds, image, seed,
    rules: 1, elapsedMs: 1, answer: 'could not check', listFinished: false, lastLook: false,
    expectations: [{ version: 1, id: 'stock', says: message, sources: [], basis: 'existing', writtenBy: 'hand' }],
    recordings: [sale], attempts: results.map(r => r.trace), readings: results.flatMap(r => r.readings),
    files: [], cases: [], warnings: [], questions: [], oldBugs: [], gaps: [], omissions: [],
  })
  expect(await loadRun(run.folder)).toEqual(saved)
  expect(saved.files).toHaveLength(3)
  for (const { trace } of results) {
    expect(await readFile(join(run.folder, 'files', trace.id, 'receipt.csv'), 'utf8')).toBe(trace.build + ',' + trace.id)
  }
})

function check(steps: Step[], term = 'notice'): Recording {
  return {
    version: 1, expectation: 'payment', ifBroken: 'The payment is missing', steps,
    readings: { notice: { as: 'Quinn', path: '/', term } }, checks: [{ id: 'paid', reading: 'notice', says: 'Paid' }],
  }
}

const request = (path: string): Step => ({ do: 'request', as: 'visitor', method: 'GET', path })
const click = (name: string): Step => ({ do: 'click', as: 'Quinn', role: 'button', name })

test('five attempts keep refusals, stop at ambiguous or unknown effects and reject mismatched replies', async () => {
  await using shared = await setup()
  const tryCase = (recording: Recording) => play({ ...shared, ...first, recording })
  const [refused, missing, unknown, wrongKey, wrongReading] = await Promise.all([
    tryCase(check([open, click('Reserve')])),
    tryCase(check([open, click('Remove'), click('Reserve')])),
    tryCase(check([open, click('Pay'), click('Pay')])),
    tryCase(check([open, { ...create, name: 'Wrong key' }, click('Pay')])),
    tryCase(check([], 'other')),
  ])
  expect(refused.trace).toMatchObject({ eligible: true, steps: [
    { number: 1 }, { number: 2, result: { form: { outcome: 'refused' }, status: 409 } },
  ] })
  expect(refused.readings[0]).toMatchObject({ value: '"Already reserved"' })
  expect(missing.trace).toMatchObject({ eligible: false, reason: 'does not fit' })
  expect(unknown.trace).toMatchObject({ eligible: false, reason: 'effect unknown' })
  for (const { trace } of [missing, unknown, wrongKey]) {
    expect(trace.steps).toHaveLength(2)
    expect((await readFile(shared.pending(trace.id, 'actions'), 'utf8')).trim().split('\n')).toHaveLength(2)
  }
  for (const { trace } of [wrongKey, wrongReading]) expect(trace.failures).toMatchObject([{ kind: 'worker' }])
  for (const { trace, readings } of [missing, unknown, wrongKey, wrongReading]) {
    expect(readings).toEqual([])
    expect(await readFile(shared.pending(trace.id, 'ended'), 'utf8')).toBe('once')
  }
})

test('person and replacement controls change only what the case specified', async () => {
  await using shared = await setup()
  const control = { ...shared, purpose: 'control', build: 'after' } as const
  const original = check([
    open, { ...create, deciding: true },
    { do: 'wait', as: 'Quinn', reading: { as: 'Quinn', term: 'Printed' }, is: 'yes' },
  ])
  const [person, step] = await Promise.all([
    play({ ...control, control: 'as another person', recording: { ...original, control: { as: { Quinn: 'visitor' } } } }),
    play({ ...control, control: 'with another step', recording: { ...original, control: { number: 2, step: click('Reserve') } } }),
  ])
  expect(person.readings[0]).toMatchObject({ person: 'visitor', step: 3 })
  expect(await readFile(shared.pending(person.trace.id, 'actions'), 'utf8')).not.toContain('Quinn')
  expect(step.trace.steps[1]).toMatchObject({ number: 2, result: { status: 409 } })
  expect(step.readings[0]).toMatchObject({ person: 'Quinn', step: 3 })
})

test('a reply goes with its step in one control, and to whoever sends another request in the other', async () => {
  await using shared = await setup()
  const control = { ...shared, purpose: 'control', build: 'after' } as const
  const stock = { do: 'request', as: 'Ria', method: 'GET', path: '/stock', result: 'stock' } as const
  const original = check([open, { ...stock, deciding: true }])
  const recording = {
    ...original, readings: { ...original.readings, stock: { as: 'Ria', result: 'stock', field: 'body' } },
    checks: [...original.checks, { id: 'buyer', reading: 'stock', says: 'Ria' }], control: { number: 2, step: { ...stock, as: 'Quinn' } },
  } satisfies Recording
  const [without, other] = await Promise.all([
    play({ ...control, control: 'without the deciding step', recording }), play({ ...control, control: 'with another step', recording }),
  ])
  expect(without.trace.reason, without.trace.details).toBeUndefined()
  expect(without.readings.map(r => r.check)).toEqual(['paid'])
  expect(other.readings.find(r => r.check === 'buyer')).toMatchObject({ person: 'Quinn', step: 2, value: expect.stringContaining('buyer=Quinn') })
})

test('the app must fail a separate probe before a lost connection counts as no response', async () => {
  await using shared = await setup()
  const run = (path: string) => play({ ...shared, ...first, recording: check([request(path), open]) })
  const [exit, full, lost, cut, error] = await Promise.all(['/exit', '/full', '/down', '/cut', '/fail'].map(run))
  expect(exit!.trace.failures).toMatchObject([{ kind: 'exit', step: 1, exitCode: 4, lastLines: expect.arrayContaining(['Lost the basket']) }])
  expect(full!.trace.failures).toMatchObject([{ kind: 'host', step: 1 }])
  expect(lost!.trace.failures).toMatchObject([{ kind: 'no response', step: 1 }])
  expect(cut!.trace.failures).toBeUndefined()
  expect(error!.trace.failures).toMatchObject([{ kind: 'response', step: 1, status: 503, place: '/fail' }])
  for (const result of [exit, full, lost, cut, error]) {
    expect(result!.trace.steps).toHaveLength(1)
    expect(result!.trace.eligible).toBe(false)
  }
})

test('a failed page visit distinguishes an exit, a silent app and a single lost reply', async () => {
  await using shared = await setup()
  const visitPage = (path: string) => play({ ...shared, ...first, recording: check([{ ...open, path }, open]) })
  const recording = check([])
  recording.readings.notice = { as: 'Quinn', path: '/down', lines: true }
  const [exit, down, cut, read] = await Promise.all([
    visitPage('/exit'), visitPage('/down'), visitPage('/cut'), play({ ...shared, ...first, recording }),
  ])
  for (const { trace } of [exit, down, cut]) expect(trace.steps).toMatchObject([{ result: { outcome: 'unknown' } }])
  expect(exit.trace.failures).toMatchObject([{ kind: 'exit', step: 1, exitCode: 4 }])
  expect(down.trace.failures).toMatchObject([{ kind: 'no response', step: 1, place: '/down' }])
  expect(read.trace.failures).toMatchObject([{ kind: 'no response', place: '/down' }])
  expect(cut.trace.failures).toMatchObject([{ kind: 'worker', step: 1 }])
})

test('a network warning on a successful request does not explain a later server or shutdown error', async () => {
  await using shared = await setup()
  const [unrelated, offline, restart] = await Promise.all([
    play({ ...shared, ...first, recording: check([request('/rates'), request('/fail')]) }),
    play({ ...shared, ...first, recording: check([request('/offline')]) }),
    play({ ...shared, ...first, recording: check([request('/rates'), request('/reserve'), { do: 'restart' }]) }),
  ])
  expect(offline.trace.failures).toMatchObject([{ kind: 'network', step: 1 }])
  expect(unrelated.trace.failures).toMatchObject([{ kind: 'response', step: 2, status: 503, place: '/fail' }])
  expect(restart.trace.stop).toMatchObject({
    cause: 'app', stage: 'data', exitCode: 4, lastLines: expect.arrayContaining(['ENOTFOUND', 'Reservation lost']),
  })
})

test('a network warning of a background request does not explain a 503 that comes at the same time', { timeout: 120_000 }, async () => {
  await using shared = await setup()
  const beside = (poll: string, step: Step) => play({ ...shared, ...first, recording: check([{ ...open, path: '/live' + poll }, step]) })
  const visit = (path: string) => ({ ...open, path, tab: 'second' })
  const results = await Promise.all([
    beside('/rates', visit('/closed')),
    beside('/rates', visit('/to//closed')),
    beside('/slow-rates', { as: 'Quinn', do: 'request', method: 'POST', path: '/closed', body: { seat: '7' } }),
    beside('/feed', visit('/closed')),
    // Sent again, the stream needs more than five seconds to print as much as beside this page.
    beside('/feed', visit('/slow-fail')),
    beside('/rates', visit('/offline')),
    beside('', visit('/paused')),
  ])
  expect(results.map(({ trace }) => trace.failures)).toMatchObject([
    [{ kind: 'response', step: 2, place: '/closed', status: 503 }],
    [{ kind: 'response', step: 2, place: '//closed', status: 503 }],
    [{ kind: 'response', step: 2, place: '/closed', status: 503 }],
    [{ kind: 'response', step: 2, place: '/closed', status: 503 }],
    [{ kind: 'response', step: 2, place: '/slow-fail', status: 503 }],
    [{ kind: 'network', step: 2, place: '/offline' }],
    [{ kind: 'network', step: 2, place: '/paused' }],
  ])
})

test('a line that arrives late still counts to the request that printed it', { timeout: 120_000 }, async ({ onTestFinished }) => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'docker-'))
  const real = execFileSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim()
  // As on a busy computer, the log is far behind the answers.
  await writeFile(join(folder.path, 'late.mjs'), `
import { spawn } from 'node:child_process'
const client = spawn('${real}', process.argv.slice(2), { stdio: ['ignore', 'pipe', 'pipe'] })
for (const name of ['stdout', 'stderr']) client[name].on('data', lines => setTimeout(() => process[name].write(lines), 400))
client.on('close', code => setTimeout(() => process.exit(code), 500))`)
  const late = `[ "$1" = start ] && exec '${process.execPath}' '${folder.path}/late.mjs' "$@"`
  await writeFile(join(folder.path, 'docker'), `#!/bin/sh\n${late}\nexec '${real}' "$@"\n`, { mode: 0o755 })
  vi.stubEnv('PATH', `${folder.path}:${process.env.PATH}`)
  onTestFinished(() => { vi.unstubAllEnvs() })

  await using shared = await setup()
  const run = (...steps: Step[]) => play({ ...shared, ...first, recording: check(steps) })
  const prices = { ...open, path: '/live/rates' }
  const [closed, paused, offline, exit, restart, update] = await Promise.all([
    run(prices, { ...open, path: '/closed', tab: 'second' }), run(prices, { ...open, path: '/paused', tab: 'second' }),
    run(request('/offline')), run(request('/rates'), request('/exit')),
    run(request('/reserve'), request('/rates'), { do: 'restart' }),
    run(prices, request('/reserve'), request('/rates'), { do: 'update' }),
  ])
  expect([closed, paused, offline, exit].map(({ trace }) => trace.failures)).toMatchObject([
    [{ kind: 'response', step: 2, place: '/closed', status: 503 }],
    [{ kind: 'network', step: 2, place: '/paused' }],
    [{ kind: 'network', step: 1, place: '/offline' }],
    [{ kind: 'exit', step: 2, exitCode: 4 }],
  ])
  for (const { trace } of [restart, update]) {
    expect(trace.stop).toMatchObject({
      cause: 'app', stage: 'data', exitCode: 4, lastLines: expect.arrayContaining(['ENOTFOUND', 'Reservation lost']),
    })
    expect(trace.stop?.lastLines).not.toContainEqual(expect.stringContaining('vostride-'))
  }
})

test('the failed request and the poll can each log a network warning, even at the same path', async () => {
  await using shared = await setup()
  const run = (start: Step, step: Step) => play({ ...shared, ...first, recording: check([start, step]) })
  const paused = { ...open, path: '/paused', tab: 'second' }
  const results = await Promise.all([
    run({ ...open, as: 'Ria', path: '/rates' }, paused),
    run({ ...open, path: '/live/cached' }, paused),
    run({ ...open, path: '/live/quote' }, { as: 'Quinn', do: 'request', method: 'POST', path: '/quote' }),
    run({ ...open, path: '/live/closed' }, { ...open, path: '/closed', tab: 'second' }),
    run({ ...open, path: '/live/closed' }, { as: 'Quinn', do: 'request', method: 'POST', path: '/closed' }),
  ])
  expect(results.map(({ trace }) => trace.failures)).toMatchObject([
    [{ kind: 'network', step: 2, place: '/paused' }],
    [{ kind: 'network', step: 2, place: '/paused' }],
    [{ kind: 'network', step: 2, place: '/quote' }],
    [{ kind: 'response', step: 2, place: '/closed', status: 503 }],
    [{ kind: 'response', step: 2, place: '/closed', status: 503 }],
  ])
})

test('a network warning stays with its request when that was cut off or began before the failing step', { timeout: 120_000 }, async () => {
  await using shared = await setup()
  const run = (...steps: Step[]) => play({ ...shared, ...first, recording: check(steps) })
  const both = [{ ...open, path: '/live/rates+/slow-rates' }, { ...open, tab: 'third' }] as const
  const results = await Promise.all([
    run({ ...open, path: '/live/busy' }, { ...open, path: '/closed' }),
    run(request('/refresh'), request('/closed')),
    run(...both, { ...open, path: '/closed', tab: 'second' }),
    run(...both, { ...open, path: '/paused', tab: 'second' }),
    run(both[0], { ...open, path: '/paused' }),
    run({ ...open, path: '/live/retry-rates' }, { ...open, path: '/paused' }),
  ])
  expect(results.map(({ trace }) => trace.failures)).toMatchObject([
    [{ kind: 'response', step: 2, place: '/closed', status: 503 }],
    [{ kind: 'response', step: 2, place: '/closed', status: 503 }],
    [{ kind: 'response', step: 3, place: '/closed', status: 503 }],
    [{ kind: 'network', step: 3, place: '/paused' }],
    [{ kind: 'network', step: 2, place: '/paused' }],
    [{ kind: 'network', step: 2, place: '/paused' }],
  ])
})

test('a network warning that comes during the next step stays with the request that began before it', async () => {
  await using shared = await setup()
  const next = async (earlier: Step, path: string, ms = 60) => {
    await using attempt = await openAttempt({ ...shared, ...visit })
    await attempt.step(earlier)
    // As on a busy computer, where a step begins well after the last answer.
    await scheduler.wait(ms)
    await attempt.step(request(path))
    return attempt.trace.failures
  }
  const results = await Promise.all([
    next(request('/refresh'), '/closed'), next(request('/refresh'), '/paused'),
    next(request('/slow-refresh'), '/closed'), next(request('/saved-rate'), '/paused'),
    // The stream has printed far more before the step than during it.
    next({ ...open, path: '/live/feed' }, '/closed', 6000),
  ])
  expect(results).toMatchObject([
    [{ kind: 'response', step: 2, place: '/closed', status: 503 }],
    [{ kind: 'network', step: 2, place: '/paused' }],
    [{ kind: 'response', step: 2, place: '/closed', status: 503 }],
    [{ kind: 'network', step: 2, place: '/paused' }],
    [{ kind: 'response', step: 2, place: '/closed', status: 503 }],
  ])
})

test('a poll that the app finishes after its page was left does not change the reason for a 503', { timeout: 120_000 }, async () => {
  await using shared = await setup()
  const leave = (polls: string, path: string) =>
    play({ ...shared, ...first, recording: check([{ ...open, path: '/live' + polls }, { ...open, path }]) })
  const [closed, almost, paused, mixed] = await Promise.all([
    leave('/rates+/late-rates', '/closed'), leave('/almost', '/closed'), leave('/rates+/late-rates', '/paused'),
    // The rates explain all warnings on replay. The slow one must not count twice on the next try.
    leave('/rate/a+/rate/b+/rate/c+/late-rates', '/paused'),
  ])
  for (const { trace } of [closed, almost]) {
    expect(trace.failures).toMatchObject([{ kind: 'response', step: 2, place: '/closed', status: 503 }])
  }
  for (const { trace } of [paused, mixed]) {
    expect(trace.failures).toMatchObject([{ kind: 'network', step: 2, place: '/paused' }])
  }
})

test('a polling tab can stay open across an update while another person reads the new build', async () => {
  await using shared = await setup()
  const recording = check([{ ...open, path: '/live' }, { do: 'update' },
    { as: 'Ria', do: 'request', method: 'GET', path: '/stock', result: 'stock' }])
  recording.readings.notice = { as: 'Ria', result: 'stock', field: 'body' }
  const { trace, readings } = await play({ ...shared, ...first, recording })
  expect(trace.reason, trace.details).toBeUndefined()
  expect(readings[0]).toMatchObject({ value: '["after","before","buyer=Ria"]' })
})

test('looking at a tab that missed a poll during restart still allows the next action', async () => {
  await using shared = await setup()
  await using attempt = await openAttempt({ ...shared, ...visit })
  await attempt.step({ ...open, path: '/live' })
  await attempt.step({ do: 'restart' })
  const page = await attempt.look({ as: 'Quinn' })
  expect(page?.result.notLoaded).toContainEqual({ kind: 'request', path: '/stock' })
  expect(attempt.trace.reason, attempt.trace.details).toBeUndefined()
  expect(await attempt.step(open)).toMatchObject({ result: { outcome: 'done' } })
})

test('cancelling a restart stops the visit before the next write', async () => {
  await using shared = await setup()
  await using attempt = await openAttempt({ ...shared, ...visit })
  const abort = new AbortController()
  const restart = attempt.step({ do: 'restart' }, abort.signal)
  await scheduler.yield()
  abort.abort()
  await restart
  const next = await attempt.step({ as: 'Ria', do: 'request', method: 'POST', path: '/sell/12' })
  expect(attempt.trace.reason).toBe('stopped')
  expect(next).toBeUndefined()
  expect(attempt.trace.steps).toMatchObject([{ result: { outcome: 'unknown' } }])
})

test('a crash before the update keeps its step, and a page opened by a reading can fail too', async () => {
  await using shared = await setup()
  const [blank, read, blocked, stop] = await Promise.all([
    play({ ...shared, ...first, recording: check([{ ...open, path: '/blank' }, { do: 'update' }]) }),
    play({ ...shared, ...first, recording: check([], 'unavailable') }),
    play({ ...shared, ...first, recording: check([{ ...open, path: '/external' }]) }),
    play({ ...shared, ...first, recording: check([request('/hold'), { do: 'update' }, open]) }),
  ])
  expect(blank.trace.steps).toHaveLength(1)
  expect(blank.trace.failures).toMatchObject([{ kind: 'empty page', step: 1, place: '/blank', scriptErrors: ['Error'] }])
  expect(read.trace.failures).toMatchObject([{ kind: 'response', place: '/stock', status: 502 }])
  expect(read.trace.eligible).toBe(false)
  expect(read.readings).toHaveLength(1)
  expect(blocked.trace).toMatchObject({ reason: 'needs internet', failures: [{ kind: 'network', step: 1 }] })
  expect(stop.trace).toMatchObject({
    stop: { build: 'after', cause: 'app', exitCode: 3, lastLines: ['Sale still pending'] },
    steps: [{ number: 1 }, { number: 2, result: { outcome: 'unknown' } }],
  })
  expect(await readFile(shared.pending(stop.trace.id, 'ended'), 'utf8')).toBe('once')
})

test('a check wants what its own attempt has saved, and a control that never saves it does not fit', async () => {
  await using shared = await setup()
  const recording = check([open, { ...create, deciding: true }])
  recording.readings = { receipt }
  recording.checks = [{ id: 'number', reading: 'receipt', says: 'after,{copy}' }, { id: 'build', reading: 'receipt', says: 'after' }]
  const page = { ...recording, readings: { page: { as: 'Quinn', lines: true } }, checks: [{ id: 'number', reading: 'page', says: '{copy}' }] } satisfies Recording
  const [saved, without] = await Promise.all([
    play({ ...shared, ...first, recording }),
    play({ ...shared, purpose: 'control', build: 'after', control: 'without the deciding step', recording: page }),
  ])
  expect(saved.readings.map(r => r.expected)).toEqual(['after,' + saved.trace.id, undefined])
  expect(saved.readings[0]).toMatchObject({ state: 'read', value: expect.stringContaining(saved.trace.id) })
  expect(without).toMatchObject({ readings: [], trace: { reason: 'does not fit', details: expect.stringContaining('{copy}') } })
})

test('two checks share one download and preserve separate evidence IDs in a follow-up', async () => {
  await using shared = await setup()
  const recording = check([open, create])
  recording.readings = { receipt }
  recording.checks = [{ id: 'first', reading: 'receipt', says: 'a' }, { id: 'second', reading: 'receipt', says: '-' }]
  const { trace, readings } = await play({ ...shared, ...visit, recording })
  expect(trace.reason).toBeUndefined()
  expect(trace.steps.map(s => s.step)).toEqual(recording.steps)
  expect(trace.eligible).toBe(false)
  expect(new Set(trace.readings).size).toBe(2)
  expect(readings.map(r => r.check)).toEqual(['first', 'second'])
  expect(await readFile(shared.pending(trace.id, 'downloads'), 'utf8')).toBe('one')
})

test('a worker that dies after receiving a request leaves one unknown effect and no app crash', async () => {
  await using shared = await setup()
  const { trace } = await play({ ...shared, ...first, recording: check([request('/worker'), request('/worker')]) })
  expect(trace).toMatchObject({
    eligible: false, reason: 'effect unknown', failures: [{ kind: 'worker', step: 1 }],
    steps: [{ number: 1, result: { outcome: 'unknown' } }],
  })
  expect((await readFile(shared.pending(trace.id, 'actions'), 'utf8')).trim().split('\n')).toHaveLength(1)
})

test('an exploratory visit keeps the first binding and its picture, even after a refused creation', async () => {
  await using setupRun = await setup()
  await using attempt = await openAttempt({ ...setupRun, ...visit })
  const { trace } = attempt
  await attempt.step(open)
  const observed = await attempt.look({ as: 'Quinn', picture: true })
  expect(observed).toMatchObject({ as: 'Quinn', step: 1, result: { kept: ['preview.png'] } })
  const [one, two] = await Promise.all([attempt.step(create), attempt.step(create)])
  expect(one).toMatchObject({ step: create, result: { outcome: 'done', made: { copy: trace.id } } })
  expect(two).toMatchObject({ number: 3, result: { outcome: 'not sent', because: expect.stringMatching(/Duplicate binding/) } })
  expect(await attempt.read(receipt)).toMatchObject({ step: 3, value: JSON.stringify([trace.id]) })
  expect(trace.eligible).toBe(false)
  expect(trace.looks).toEqual([observed])
  await attempt.close()
  expect((await readFile(setupRun.pending(trace.id, 'actions'), 'utf8')).trim().split('\n')).toHaveLength(2)
  expect(await readFile(setupRun.pending(trace.id, 'ended'), 'utf8')).toBe('once')
})

test('a cancelled download, including its late reply, belongs to no other attempt', async () => {
  await using setupRun = await setup()
  const abort = new AbortController()
  await using slow = await openAttempt({ ...setupRun, ...visit, signal: abort.signal })
  await using other = await openAttempt({ ...setupRun, ...visit })
  const { id } = slow.trace
  await slow.step(open)
  await slow.step(create)
  const late = slow.read({ ...receipt, link: 'Slow' })
  await expect.poll(() => existsSync(setupRun.pending(id, 'receipt.csv'))).toBe(true)
  abort.abort()
  expect(await late).toBeUndefined()
  await slow.close()
  expect(slow.trace).toMatchObject({ reason: 'stopped', readings: [], eligible: false })
  expect(await readdir(join(setupRun.run.folder, 'files', id))).toEqual([])
  await expect.poll(() => existsSync(setupRun.pending(id, 'late'))).toBe(true)
  await other.step(open)
  await other.step(create)
  expect(await other.read(receipt)).toMatchObject({ value: JSON.stringify([other.trace.id]) })
  expect(await readFile(join(setupRun.run.folder, 'files', other.trace.id, 'receipt.csv'), 'utf8')).toBe('after,' + other.trace.id)
})
