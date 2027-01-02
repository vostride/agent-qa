import { copyFile, mkdir, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Recipe } from '@vostride/protocol/base'
import { Check } from '@vostride/protocol/cases'
import { read, step } from '@vostride/protocol/extension'
import { Event, type Trace } from '@vostride/protocol/facts'
import { expectations, readExtension } from '../attempt/extensions.ts'
import { render } from '../report.ts'
import { openBuild } from '../rooms/builds.ts'
import { docker, findImage } from '../rooms/docker.ts'
import { verify } from '../run.ts'
import { loadRun, startRun } from '../store.ts'

const recipe = Recipe.parse({
  image: 'node:24', start: ['node', 'server.mjs'], ready: 'Ready', people: { Mika: '/enter' },
  environment: { DATA: '{data}', STORE_KEY: 'apple-basket', NODE_NO_WARNINGS: '1' },
})
const input = { version: 1, before: 'old', after: 'new', recipe, message: 'Update the billing job' }

test('the nightly job runs on each build and its reader sees the live database', async () => {
  await using folder = await mkdtempDisposable(join(await realpath(tmpdir()), 'bills-'))
  const root = folder.path
  for (const build of ['old', 'new']) {
    await mkdir(join(root, build, 'jobs'), { recursive: true })
    await writeFile(join(root, build, 'server.mjs'), `
      import { createServer } from 'node:http'
      import { mkdirSync } from 'node:fs'
      import { DatabaseSync } from 'node:sqlite'
      mkdirSync(process.env.DATA, { recursive: true })
      const db = new DatabaseSync(process.env.DATA + '/shop.db')
      db.exec("CREATE TABLE IF NOT EXISTS customers(name UNIQUE); INSERT OR IGNORE INTO customers VALUES('Birch')")
      db.exec('CREATE TABLE IF NOT EXISTS reminders(id INTEGER PRIMARY KEY, customer, day, amount)')
      createServer((_, reply) => reply.end('Shop')).listen(8080, () => console.log('Ready'))
    `)
    await writeFile(join(root, build, 'jobs/remind.mjs'), `
      import { DatabaseSync } from 'node:sqlite'
      const db = new DatabaseSync(process.env.DATA + '/shop.db')
      db.prepare('INSERT INTO reminders(customer, day, amount) VALUES(?, ?, ?)').run('Birch', process.argv[3], ${build === 'old' ? 42.75 : 42})
      console.log('Reminded Birch')
    `)
  }
  const extensions = join(root, 'old/.vostride/extensions')
  await mkdir(extensions, { recursive: true })
  await copyFile(new URL('../../../../examples/jobs.ts', import.meta.url), join(extensions, 'jobs.ts'))
  const request = 'Remind Birch of the whole amount due.'
  const file = join(root, 'check.json')
  await writeFile(file, JSON.stringify({ ...input, request, cases: [{
    expectation: { version: 1, id: 'due', says: request, sources: [{ from: 'request', words: request }] },
    recording: {
      version: 1, expectation: 'due', ifBroken: 'The reminder shows a different amount',
      steps: [{ as: 'visitor', do: 'jobs remind', with: { day: '2026-11-25' }, deciding: true }],
      readings: { sent: { as: 'visitor', read: 'jobs reminders', with: { customer: 'Birch' }, column: ['Amount'] } },
      checks: [{ id: 'amount', reading: 'sent', equals: ['42.75'] }],
    },
  }] }))
  const run = await verify({ root, file, clock: { signal: AbortSignal.timeout(110_000), elapsedMs: () => 500 }, say() {} })
  const directory = join(root, 'runs', run.id)
  expect(await loadRun(directory)).toEqual(run)
  expect(run.cases, render(run)).toMatchObject([{ answer: 'broken' }])
  const attempts = run.attempts.filter(t => t.expectation === run.recordings[0]!.expectation)
  expect(new Set(attempts.map(t => t.build))).toEqual(new Set(['before', 'after']))
  for (const trace of attempts) {
    expect(trace.commands).toEqual([{
      id: expect.any(String), step: 1, command: 'node jobs/remind.mjs --day 2026-11-25', exitCode: 0, lastLines: 'Reminded Birch',
    }])
    expect(run.readings.find(r => r.attempt.id === trace.id)).toMatchObject({
      value: trace.build === 'before' ? '["42.75"]' : '["42"]', log: expect.arrayContaining(['Reminded Birch']),
    })
  }
  expect(await docker(['ps', '--all', '--quiet', '--filter', 'label=vostride.run=' + directory])).toBe('')
})

const server = `
  import { createServer } from 'node:http'
  import { setTimeout } from 'node:timers/promises'
  let entries = 0
  const orders = []
  createServer(async ({ url, headers }, reply) => {
    if (url === '/enter') {
      entries++
      return reply.writeHead(303, { Location: '/', 'Set-Cookie': 'member=Mika; Path=/' }).end()
    }
    if (url === '/order') {
      await setTimeout(150)
      orders.push(headers.cookie ?? 'guest')
    }
    if (url === '/refused') reply.statusCode = 403
    reply.end(JSON.stringify({ entries, orders }))
  }).listen(8080, () => {
    for (let i = 1; i <= 1000; i++) console.log('Item ' + i)
    console.log('Ready')
  })
`

async function shop(code: string) {
  await using opened = new AsyncDisposableStack()
  const { path } = opened.use(await mkdtempDisposable(join(await realpath(tmpdir()), 'orders-')))
  const before = join(path, 'old')
  const after = join(path, 'new')
  await mkdir(join(before, '.vostride/extensions'), { recursive: true })
  await mkdir(after)
  await writeFile(join(before, '.vostride/extensions/shop.ts'), 'export default api => {\n' + code + '\n}')
  for (const build of [before, after]) await writeFile(join(build, 'server.mjs'), server)
  const signal = AbortSignal.timeout(100_000)
  const run = await startRun(path, JSON.stringify(input), { before, after }, signal)
  const image = await findImage(recipe.image, signal, () => {})
  const trace: Trace = { id: 'order', purpose: 'look', build: 'before', eligible: false, steps: [], readings: [] }
  const result = await openBuild({ run, image, recipe, signal, seed: undefined, build: 'before', uses: ['shop'], attempt: { id: trace.id, purpose: 'look' } })
  if ('stop' in result) throw new Error(result.stop.lastLines.join('\n'))
  const app = opened.use(result)
  const services = app.services!
  const act = (name: string, number = 1, as = 'visitor', input = {}) =>
    services.call('shop', { trace, number, add: run.add })(step, { name, input, as })
  const ask = (name: string, input = {}, as = 'visitor') => services.call('shop')(read, { name, input, as })
  async function journal() {
    const lines = (await readFile(join(run.folder, 'events.jsonl'), 'utf8')).split('\n')
    const events = lines.filter(Boolean).map(line => Event.parse(JSON.parse(line)))
    return events.filter(e => e.kind === 'command').map(e => e.command)
  }
  const resources = opened.move()
  return { app, services, act, ask, trace, journal, [Symbol.asyncDispose]: () => resources.disposeAsync() }
}

test('overlapping handlers wait for their own calls, even after a throw, and only steps add to the log', async () => {
  await using store = await shop(`
    api.registerStep('print', {
      description: 'Print the receipt', parameters: { password: 'Desk password' },
      execute({ password }, { app }) {
        app.exec('sh', '-c', 'sleep .2; echo "Sent $1"; echo "$STORE_KEY" >&2; exit 7', 'sh', password)
        app.exec('sh', '-c', 'sleep .4; echo Finished')
        throw Error('No paper')
      }
    })
    api.registerReading('check', {
      description: 'Check the printer',
      async execute(_, { app }) {
        const calls = Array.from({ length: 30 }, () => app.log())
        const value = await app.exec('sh', '-c', 'echo online; echo warning >&2')
        return [value, ...(await Promise.all(calls)).map(lines => lines.filter(line => line.startsWith('Item ')).length)]
      }
    })
    api.registerStep('ship', { description: 'Ship orders', execute(_, { app }) { app.exec('echo', 'Shipped') } })
    api.registerStep('print-log', { description: 'Print the log', execute(_, { app }) { app.log().catch(() => {}) } })
    api.registerReading('lines', { description: 'Log', execute: (_, { app }) => app.log() })
  `)
  const { act, ask, trace, journal } = store
  await Promise.all([
    expect(act('print', 2, 'visitor', { password: 'mint-tea' })).rejects.toThrow(/No paper.*exit code 7.*Sent \[private\].*\[STORE_KEY\]/s),
    expect(ask('check')).resolves.toEqual(['online\n', ...Array.from({ length: 30 }, () => 1000)]),
  ])
  expect(trace.commands).toHaveLength(2)
  expect(trace.commands).toContainEqual(expect.objectContaining({ step: 2, exitCode: 7, lastLines: 'Sent [private]\n[STORE_KEY]' }))
  expect(trace.commands).toContainEqual(expect.objectContaining({ step: 2, exitCode: 0, lastLines: 'Finished' }))
  expect(await store.app.restart()).toMatchObject({ build: 'before' })
  await act('ship', 4)
  expect(await journal()).toEqual(trace.commands)
  expect(trace.commands).toHaveLength(3)
  expect(trace.commands?.[2]).toMatchObject({ step: 4, exitCode: 0, lastLines: 'Shipped' })
  expect(JSON.stringify(trace.commands)).not.toMatch(/mint-tea|apple-basket/)
  const lines = await ask('lines') as string[]
  expect(lines.filter(line => line.startsWith('Item '))).toHaveLength(2000)
  expect(lines).toEqual(expect.arrayContaining(['Sent mint-tea', 'apple-basket', 'Finished', 'Shipped']))
  expect(lines).not.toContain('online')
  expect(lines).not.toContain('warning')
  store.services.keep('Cookie: store=counter')
  const reading = await readExtension(store.services, new AbortController().signal, { as: 'visitor', read: 'shop lines' }, {
    id: 'log', attempt: { id: trace.id, purpose: 'look' }, build: 'before',
  }, expectations([], undefined, new Map()))
  if (reading.state !== 'read') throw new Error('Expected to read the log')
  expect(JSON.parse(reading.value)).toEqual(expect.arrayContaining(['Sent [private]', '[STORE_KEY]', 'Cookie: [redacted]']))
  expect(JSON.stringify(reading)).not.toMatch(/mint-tea|apple-basket|store=counter/)
  store.services.keep('x'.repeat(8 * 1024 ** 2))
  await expect(act('print-log')).rejects.toThrow('larger than 8 MB')
  expect(store.services.ended()).toBeUndefined()
})

test('a check can compare a recipe value, which stays hidden where no check names it', async () => {
  await using store = await shop(`
    api.registerReading('calls', { description: 'What the shop sent', execute() {
      const key = process.env.STORE_KEY
      return [{ Key: key, Header: 'Authorization: Basic ' + key, Body: '{"token":"' + key + '","item":"tea"}' }]
    } })
  `)
  const sent = { Key: 'apple-basket', Header: 'Authorization: Basic apple-basket', Body: '{"token":"apple-basket","item":"tea"}' }
  const masked = { Key: '[STORE_KEY]', Header: 'Authorization: [redacted]', Body: '{"token":"[redacted]","item":"tea"}' }
  async function ask(check?: object) {
    const wanted = check ? [Check.parse({ id: 'key', reading: 'sent', ...check })] : []
    const reading = await readExtension(store.services, new AbortController().signal, { as: 'visitor', read: 'shop calls' }, {
      id: 'sent', attempt: { id: store.trace.id, purpose: 'look' }, build: 'before',
    }, expectations(wanted, 'sent', new Map()))
    if (reading.state !== 'read') throw new Error('Expected to read the calls')
    return JSON.parse(reading.value)
  }
  const [all, header, body, none] = await Promise.all([
    ask({ equals: [sent] }), ask({ says: 'Basic apple-basket' }), ask({ says: '"token":"apple-basket"' }), ask(),
  ])
  expect(all).toEqual([sent])
  expect(header).toEqual([{ ...masked, Header: 'Authorization: [redacted]Basic apple-basket' }])
  expect(body).toEqual([{ ...masked, Body: '{"token":"apple-basket","item":"tea"}' }])
  expect(none).toEqual([masked])
})

test('checking a header scheme or part of a key keeps the rest private', async () => {
  await using store = await shop(`
    api.registerReading('headers', { description: 'Request log', execute() {
      return ['Authorization: Bearer meadow-blue', 'Cookie: session=fir-tree', process.env.STORE_KEY]
    } })
  `)
  const checks = ['Bearer', 'session=', 'apple'].map((says, i) => ({ id: 'word' + i, reading: 'sent', says }))
  const reading = await readExtension(store.services, new AbortController().signal, { as: 'visitor', read: 'shop headers' }, {
    id: 'sent', attempt: { id: store.trace.id, purpose: 'look' }, build: 'before',
  }, expectations(checks, 'sent', new Map()))
  if (reading.state !== 'read') throw new Error('Expected to read the headers')
  for (const { says } of checks) expect(reading.value).toContain(says)
  expect(reading.value).not.toMatch(/meadow-blue|fir-tree|basket/)
})

test('a slow reading gets at least as long off the database before it is tried again', async () => {
  await using store = await shop(`
    let ready, early = false
    api.registerReading('stock', { description: 'Count the stock', async execute(_, { app }) {
      if (!ready) {
        await app.exec('sleep', '0.8')
        ready = performance.now() + 750
        return 'busy'
      }
      if (performance.now() < ready) early = true
      return early ? 'locked' : 'counted'
    } })
  `)
  const result = await readExtension(store.services, new AbortController().signal, { as: 'visitor', read: 'shop stock' }, {
    id: 'total', attempt: { id: store.trace.id, purpose: 'look' }, build: 'before',
  }, expectations([{ id: 'count', reading: 'stock', equals: 'counted' }], 'stock', new Map()))
  expect(result).toMatchObject({ state: 'read', value: '"counted"' })
  expect(await store.journal()).toEqual([])
})

test('a step needs the named person, joins their requests and loses access when it ends', async () => {
  await using store = await shop(`
    let later
    api.registerStep('global', { description: 'Close the till', execute() {} })
    api.registerStep('buy', { description: 'Place orders', execute(_, { app, as }) {
      const request = app.as(as)
      request('/order')
      request('/order')
      app.as('visitor')('/order')
      later = () => Promise.allSettled([request('/order'), app.exec('echo', 'late'), app.log()])
    } })
    api.registerReading('orders', { description: 'Orders', async execute(_, { app }) {
      const results = await later()
      if (results.some(r => r.status !== 'rejected')) throw Error('The last step can still reach the app')
      const reply = await app.as('visitor')('/refused')
      return [reply.status, await reply.text()]
    } })
    api.registerStep('bad', { description: 'Bad address', execute(_, { app }) { app.as('visitor')('//elsewhere') } })
    api.registerReading('invalid', { description: 'Bad row', execute() { return [{ Price: 1 }, { Price: NaN }] } })
    api.registerStep('timer', { description: 'Ship in a moment', execute(_, { app }) {
      setTimeout(() => app.exec('echo', 'Shipped'), 50)
    } })
  `)
  await expect(store.act('global', 1, 'Mika')).rejects.toThrow(/write visitor.*Mika/)
  await store.act('global')
  await store.act('buy', 2, 'Mika')
  const [status, body] = await store.ask('orders', {}, 'Mika') as [number, string]
  expect(status).toBe(403)
  const { entries, orders } = JSON.parse(body)
  expect(entries).toBe(1)
  expect(orders.toSorted()).toEqual(['guest', 'member=Mika', 'member=Mika'])
  await expect(store.act('bad')).rejects.toThrow('single /')
  await expect(store.ask('invalid')).rejects.toThrow(/row 2, column “Price”/)
  await store.act('timer')
  await expect.poll(() => store.services.ended()).toMatch(/already ended. Wait for every command.*\(shop.ts:\d+\)/s)
  expect(store.trace.commands).toBeUndefined()
})

test('a timed out job keeps both outputs and the extension running, and an extension that ends during a job says why', async () => {
  await using store = await shop(`
    api.registerStep('late', { description: 'Run the slow job', execute(_, { app }) {
      app.exec('sh', '-c', 'echo started; echo waiting >&2; sleep 120')
    } })
    api.registerReading('alive', { description: 'Still running', execute() { return true } })
    api.registerStep('jam', { description: 'Jam the printer', execute(_, { app }) {
      setTimeout(() => { throw Error('Out of ink') }, 500)
      return app.exec('sleep', '20')
    } })
  `)
  await expect(store.act('late')).rejects.toThrow(/timed out after 30 seconds.*started.*waiting/s)
  expect(store.trace.commands).toMatchObject([{ exitCode: null, timedOut: true, lastLines: 'started\nwaiting' }])
  expect(await store.journal()).toEqual(store.trace.commands)
  expect(await store.ask('alive')).toBe(true)
  await expect(store.act('jam', 2)).rejects.toThrow(/exit code 1.*Out of ink \(shop.ts:\d+\)/s)
  expect(store.trace.commands).toMatchObject([{ timedOut: true }, { step: 2, exitCode: null }])
})
