import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { Recipe } from '@vostride/protocol/base'
import { openAttempt } from '../attempt.ts'
import { docker, findImage } from '../rooms/docker.ts'
import { startRun } from '../store.ts'
import { startWorker } from '../worker.ts'

type Setup = { server: string, extensions: Record<string, string>, environment?: Record<string, string>, uses?: string[] }

async function openVisit({ server, extensions, environment, uses }: Setup) {
  await using opened = new AsyncDisposableStack()
  const { path } = opened.use(await mkdtempDisposable(join(tmpdir(), 'counts-')))
  const before = join(path, 'old')
  const after = join(path, 'new')
  const folder = join(before, '.vostride/extensions')
  await mkdir(folder, { recursive: true })
  await mkdir(after)
  await writeFile(join(after, 'server.mjs'), server)
  for (const [name, code] of Object.entries(extensions)) await writeFile(join(folder, name + '.ts'), code)
  const recipe = Recipe.parse({ image: 'node:24', start: ['node', 'server.mjs'], ready: 'Open', environment })
  const input = JSON.stringify({ version: 1, before: 'old', after: 'new', recipe, message: 'Remember orders' })
  const { signal } = new AbortController()
  const run = await startRun(path, input, { before, after }, signal)
  const image = await findImage(recipe.image, signal, () => {})
  const worker = opened.use(startWorker(signal))
  const calls = vi.spyOn(worker, 'call')
  const visit = opened.use(await openAttempt({ run, image, worker, signal, purpose: 'look', build: 'after', seed: undefined, uses }))
  const resources = opened.move()
  return { visit, calls, run, [Symbol.asyncDispose]: () => resources.disposeAsync() }
}

test('a visit can run a step once and read its rows across a restart without a page', { timeout: 120_000 }, async () => {
  await using room = await openVisit({
    uses: ['orders'],
    server: `
      import { createServer } from 'node:http'
      createServer((_, response) => response.end('Desk')).listen(8080, () => console.log('Open'))
    `,
    extensions: {
      unused: 'throw new Error("Nobody asked for this service")',
      orders: `
        export default api => {
          const orders = []
          let first = true
          api.registerStep('add', {
            description: 'Record an order', parameters: { label: 'Item' },
            async execute({ label }, { app, as }) {
              const from = await (await fetch(app.url)).text()
              orders.push({ from, label, as, number: orders.length + 1, coupon: undefined })
            },
          })
          api.registerReading('items', {
            description: 'What was ordered',
            execute() {
              if (!first) return orders
              first = false
              return []
            },
          })
          api.registerStep('run', { description: 'Run the inbox', execute: (_, { app }) => app.exec(['inbox']) })
        }
      `,
    },
  })
  const { visit, calls, run } = room
  const add = await visit.step({ as: 'visitor', do: 'orders add', with: { label: '{item}' } })
  expect(add?.result.outcome, JSON.stringify(visit.trace)).toBe('done')
  expect((await visit.step({ do: 'restart' }))?.result.outcome).toBe('done')
  const rows = await visit.read({ as: 'visitor', read: 'orders items', column: ['number', 'label', 'as', 'from'] })
  expect(rows).toMatchObject({ state: 'read', value: '[["1","{item}","visitor","Desk"]]' })
  // The app sent none, and nobody can say from here whether it should have.
  expect(await visit.read({ as: 'visitor', read: 'orders items', column: 'coupon' }))
    .toMatchObject({ state: 'not there', reason: '“orders items” returns no column “coupon”, only from, label, as, number.' })
  const failed = await visit.step({ as: 'visitor', do: 'orders run' })
  expect(failed?.result).toMatchObject({ outcome: 'unknown', because: expect.stringContaining('app.exec') })
  await visit.close()
  expect(visit.trace.failures?.map(f => f.kind)).toEqual(['extension'])
  expect(calls.mock.calls.map(([method]) => method.method)).toEqual(['begin', 'end'])
  expect(await docker(['ps', '--all', '--quiet', '--filter', 'label=vostride.run=' + run.folder])).toBe('')
})

test('an error in the background of a page counts against the app unless its service has failed', { timeout: 120_000 }, async () => {
  await using room = await openVisit({
    environment: { STOCK: 'http://{stock.host}:{stock.port}' },
    server: `
      import { createServer } from 'node:http'
      createServer(async ({ url }, response) => {
        if (!url.startsWith('/api')) return response.setHeader('Content-Type', 'text/html').end(\`<h1>Desk</h1><script>fetch('/api\${url}')</script>\`)
        const { ok } = await fetch(process.env.STOCK + url, { headers: { authorization: 'Bearer desk-pass' } })
        response.writeHead(ok && url !== '/api/prices' ? 200 : 502).end()
      }).listen(8080, () => console.log('Open'))
    `,
    extensions: {
      stock: `
        import { createServer } from 'node:http'
        export default api => api.on('test_start', ({ port }) => createServer(({ url, headers }, response) => {
          if (url === '/api/items') console.error('Unavailable', { authorization: headers.authorization })
          response.writeHead(url === '/api/items' ? 500 : 200).end()
        }).listen(port))
      `,
    },
  })
  const { visit } = room
  await visit.step({ as: 'visitor', do: 'open', path: '/prices' })
  expect(visit.trace.failures, JSON.stringify(visit.trace)).toMatchObject([{ kind: 'response', status: 502, place: '/api/prices' }])
  await visit.step({ as: 'visitor', do: 'open', path: '/items' })
  expect(visit.trace.failures?.slice(1)).toMatchObject([
    { kind: 'extension', details: expect.stringContaining('The extension “stock” failed. It answered GET /api/items with status 500. Unavailable') },
  ])
  // The live reply goes to the model before a report is written.
  expect(visit.trace.details).toContain('[redacted]')
  expect(visit.trace.details).not.toContain('desk-pass')
})

test('an extension error hides the password it received in a step', async () => {
  await using room = await openVisit({
    uses: ['orders'],
    server: `
      import { createServer } from 'node:http'
      createServer((_, response) => response.end('Desk')).listen(8080, () => console.log('Open'))
    `,
    extensions: {
      orders: `export default api => api.registerStep('connect', {
        description: 'Connect to the desk', parameters: { password: 'Desk password' },
        execute({ password }) { throw new Error('Login rejected for ' + password) }
      })`,
    },
  })
  const { visit, run } = room
  const result = await visit.step({ as: 'visitor', do: 'orders connect', with: { password: 'cedar-desk' } })
  expect(result?.result).toMatchObject({ outcome: 'unknown', because: expect.stringContaining('Login rejected for [private] (orders.ts:3)') })
  expect(visit.trace.details).not.toContain('cedar-desk')
  expect(await readFile(join(run.folder, 'events.jsonl'), 'utf8')).not.toContain('cedar-desk')
})
