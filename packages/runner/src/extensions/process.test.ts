import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { exec, load, log, read } from '@vostride/protocol/extension'
import { codes, handle } from '@vostride/protocol/talk'
import { copyAsRoot, docker, findImage, remove } from '../rooms/docker.ts'
import { hold, options } from '../rooms/holder.ts'
import { detail, program, startExtension } from './process.ts'
import { openServices } from './services.ts'
import { openShelf } from './shelf.ts'

const attempt = { id: 'a1', purpose: 'first' } as const
const query = { name: 'count', input: {}, as: 'visitor' }
const reading = (body: string) => `
  import { writeSync } from 'node:fs'
  export default api => api.registerReading('count', {
    description: 'How many orders arrived', execute() { ${body} }
  })`

async function services(sources: Record<string, string>) {
  await using opening = new AsyncDisposableStack()
  const root = opening.use(await mkdtempDisposable(join(await realpath(tmpdir()), 'orders-')))
  const folder = join(root.path, '.vostride/extensions')
  await mkdir(folder, { recursive: true })
  const files = { ...sources, orders: reading('return 17') }
  for (const [name, source] of Object.entries(files)) await writeFile(join(folder, name + '.ts'), source)
  const containers = async () => (await docker(['ps', '--all', '--quiet', '--filter', 'label=vostride.run=' + root.path])).split('\n').filter(Boolean)
  opening.defer(async () => { expect(await containers()).toEqual([]) })
  const signal = AbortSignal.timeout(100_000)
  const shelf = openShelf({ before: root.path, run: root.path, signal })
  const image = await shelf.image(signal)
  const holder = opening.use(await hold({ run: root.path, attempt, image, appImage: image, extensions: true, signal }))
  const addresses = new Map(Object.keys(files).map((name, i) => [name, { host: `127.0.0.${2 + i}`, port: 20_001 + i }]))
  const parts = opening.use(await openServices({
    addresses, run: root.path, shelf, origins: [], signal, holder, empty: true,
    recipe: { image: 'node:24', start: ['node', 'app.mjs'], people: {}, ready: 'Ready', environment: {}, startData: {} },
  }))
  const resources = opening.move()
  return {
    ...parts, containers, count: (name: string) => parts.call(name)(read, query),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  }
}

test('a cut anywhere in a header, a private input or a recipe value cannot uncover any part of it', () => {
  const inputs = new Set(['🍊'.repeat(7)])
  const environment = { SHOP_TOKEN: '🍋'.repeat(10) }
  const line = `Authorization: Bearer 🍏🍏🍏\n'Cookie': ['🍒🍒',\n'🍓🍓']\n${environment.SHOP_TOKEN} ${[...inputs][0]}`
  for (let i = 0; i <= 2010; i++) {
    const tail = detail(line + 'a'.repeat(i) + ' Done', environment, inputs)
    expect(tail).not.toMatch(/[🍏🍒🍓🍋🍊]/u)
    expect(tail.endsWith('Done')).toBe(true)
    expect(tail.length).toBeLessThanOrEqual(2000)
  }
})

test('a service that prints a header before exiting hides its value even across the cut', async () => {
  await using app = await services({
    receiver: reading(`writeSync(2, 'Authorization: Bearer orchard\\n' + 'a'.repeat(1960) + ' Done'); process.exit(9)`),
  })
  await expect(app.count('receiver')).rejects.toThrow(/exit code 9.*Done/s)
  expect(app.ended()).not.toContain('orchard')
  expect(await app.count('orders')).toBe(17)
})

test('a long error still says what went wrong and where', async () => {
  await using app = await services({ bank: reading(`throw new Error('The bank refused the amount. ' + 'a'.repeat(20_000))`) })
  await expect(app.count('bank')).rejects.toThrow(/“bank” failed\. The bank refused the amount\. .{9000,11000} \(bank\.ts:4\)$/s)
})

test('a large app log cannot pass a partial history to an extension or hide a reading', async () => {
  await using app = await services({})
  app.keep('First order')
  expect(app.log()).toEqual(['First order'])
  const line = '🍇'.repeat(1024)
  for (let i = 0; i < 2048; i++) app.keep(line)
  app.keep('Late order')
  expect(app.log).toThrow('The app log is larger than 8 MB.')
  expect(app.publicLog()).toEqual(['The app log is larger than 8 MB.'])
  expect(await app.count('orders')).toBe(17)
})

test('a loop while loading and a service that never starts lose their containers after ten seconds', async () => {
  await using app = await services({
    loop: 'export default () => { for (;;) {} }',
    silent: "export default api => api.on('test_start', () => new Promise(() => {}))",
  })
  for (const name of ['loop', 'silent']) expect(app.problem(new Set([name]))).toContain('within 10 seconds')
  expect(await app.count('orders')).toBe(17)
  // Only the holder and the service that answers are still here.
  expect(await app.containers()).toHaveLength(2)
})

test('a reading that sends only part of a reply times out once and cannot answer later', async () => {
  await using app = await services({ stuck: reading(`writeSync(3, '{"jsonrpc":'); return new Promise(() => {})`) })
  const stuck = app.count('stuck')
  expect(await app.count('orders')).toBe(17)
  await expect(stuck).rejects.toThrow('within 30 seconds')
  await expect(app.count('stuck')).rejects.toThrow('within 30 seconds')
  expect(app.ended()).toContain('within 30 seconds')
  expect(await app.containers()).toHaveLength(2)
  expect(await app.count('orders')).toBe(17)
})

test('a huge answer, an invalid message and a million printed lines each stop only their sender', async () => {
  await using app = await services({
    long: reading("return 'a'.repeat(9 * 1024 ** 2)"),
    invalid: reading(`writeSync(3, 'wrong\\n'); for (;;) {}`),
    noisy: reading(`process.stdout.write('One more order\\n'.repeat(1_000_000)); return new Promise(() => {})`),
  })
  await Promise.all([
    expect(app.count('long')).rejects.toThrow(/“long”.*8 MB/),
    expect(app.count('noisy')).rejects.toThrow(/“noisy”.*printed.*8 MB/),
    expect(app.count('invalid')).rejects.toThrow(/“invalid”.*no message/),
  ])
  expect(await app.containers()).toHaveLength(2)
  expect(await app.count('orders')).toBe(17)
})

// A stand-in for the bundled host. Ask for the same callbacks during registration and during a call.
const host = `
  import { writeSync } from 'node:fs'
  import { createInterface } from 'node:readline'
  const send = data => writeSync(3, JSON.stringify({ jsonrpc: '2.0', ...data }) + '\\n')
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const receive = async () => JSON.parse((await lines.next()).value)
  send({ method: 'ready' })
  await receive()
  let n = 0
  const ask = async () => {
    const results = []
    for (const method of ['log', 'exec', 'http', 'other']) {
      send({ method, id: String(++n), params: method === 'exec' ? { call: 'a', command: ['run'] } : { call: 'a' } })
      results.push((await receive()).error?.code ?? method)
    }
    return results
  }
  const loading = await receive()
  const first = await ask()
  send({ id: loading.id, result: { readings: {}, steps: {}, searches: {}, events: [], endCount: 0, tracker: false, settings: {}, keys: {} } })
  const call = await receive()
  send({ id: call.id, result: [...first, ...await ask()] })`

test.each([undefined, 'test', 'after'] as const)('callbacks are confined to their role (%s) and never run while loading', async role => {
  const signal = AbortSignal.timeout(60_000)
  await using files = await mkdtempDisposable(join(tmpdir(), 'parcel-'))
  await writeFile(join(files.path, 'host.mjs'), host, { mode: 0o644 })
  const container = 'vostride-' + crypto.randomUUID()
  await using room = new AsyncDisposableStack()
  room.defer(() => remove(container))
  const image = await findImage('node:26-slim', signal, () => {})
  await docker(['create', '--name', container, ...await options(files.path, attempt, signal), '--user', 'node', '--network', 'none', image, 'sleep', 'infinity'])
  await copyAsRoot(files.path, container + ':' + program, signal)
  await docker(['start', container], { signal })
  const ran: string[] = []
  const handlers = [
    handle(exec, () => { ran.push('exec'); return 'done' }),
    ...['log', 'http', 'other'].map(method => handle({ ...log, method }, () => { ran.push(method); return [] })),
  ]
  await using extension = startExtension({ container, name: 'parcel', environment: {}, signal, handlers, role })
  await extension.within(10)(load, { settings: {}, standIn: 'unused' })
  const results = await extension.within(10)(read, query)
  const denied = codes.unknownMethod
  const allowed = role === 'test' ? ['log', 'exec'] : role === 'after' ? ['http'] : []
  expect(ran).toEqual(allowed)
  expect(results).toEqual([denied, denied, denied, denied, ...['log', 'exec', 'http', 'other'].map(name => allowed.includes(name) ? name : denied)])
})
