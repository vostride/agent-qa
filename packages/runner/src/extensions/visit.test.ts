import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { Recipe } from '@vostride/protocol/base'
import { openAttempt } from '../attempt.ts'
import { docker, findImage } from '../rooms/docker.ts'
import { startRun } from '../store.ts'
import { startWorker } from '../worker.ts'

type Setup = { server: string, extensions: Record<string, string>, environment?: Record<string, string>, uses?: string[], updates?: boolean }

async function openVisit({ server, extensions, environment, uses, updates }: Setup) {
  await using opened = new AsyncDisposableStack()
  const { path } = opened.use(await mkdtempDisposable(join(tmpdir(), 'counts-')))
  const before = join(path, 'old')
  const after = join(path, 'new')
  const folder = join(before, '.vostride/extensions')
  await mkdir(folder, { recursive: true })
  await mkdir(after)
  for (const build of [before, after]) await writeFile(join(build, 'server.mjs'), server)
  for (const [name, code] of Object.entries(extensions)) await writeFile(join(folder, name + '.ts'), code)
  const recipe = Recipe.parse({ image: 'node:24', start: ['node', 'server.mjs'], ready: 'Open', environment })
  const input = JSON.stringify({ version: 1, before: 'old', after: 'new', recipe, message: 'Remember orders' })
  const { signal } = new AbortController()
  const run = await startRun(path, input, { before, after }, signal)
  const image = await findImage(recipe.image, signal, () => {})
  const worker = opened.use(startWorker(signal))
  const calls = vi.spyOn(worker, 'call')
  const setup = updates ? { steps: [{ do: 'update' as const }] } : undefined
  const visit = opened.use(await openAttempt({ run, image, worker, signal, purpose: 'look', build: 'after', seed: undefined, uses, setup }))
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

test.each([
  ['from the first byte', '\x16\x03\x01'],
  ['with STARTTLS', 'EHLO store\r\nSTARTTLS\r\nQUIT\r\n'],
])('the mailbox explains a refused encryption %s even if the app answers with a page of its own', async (_, opening) => {
  await using room = await openVisit({
    environment: { SMTP_HOST: '{mail.host}', SMTP_PORT: '{mail.port}' },
    extensions: {},
    server: `
      import { createServer } from 'node:http'
      import { connect } from 'node:net'
      import { text } from 'node:stream/consumers'
      createServer(async ({ url }, reply) => {
        if (url === '/reserve') {
          const client = connect(Number(process.env.SMTP_PORT), process.env.SMTP_HOST)
          client.write(${JSON.stringify(opening)})
          await text(client).catch(() => {})
        }
        reply.setHeader('Content-Type', 'text/html').end(url === '/reserve' ? '<h1>No receipt sent</h1>' : '<h1>Reservations</h1>')
      }).listen(8080, () => console.log('Open'))
    `,
  })
  await room.visit.step({ as: 'visitor', do: 'open', path: '/reserve' })
  await room.visit.read({ as: 'visitor', role: 'heading' })
  expect(room.visit.trace.failures).toMatchObject([{ kind: 'extension', details: expect.stringContaining('"SMTP_SECURE": "false"') }])
})

test('a project mailbox can have its own readings and does not hide an app error', async () => {
  await using room = await openVisit({
    environment: { SMTP_HOST: '{mail.host}', SMTP_PORT: '{mail.port}' },
    extensions: { mail: `
      import { createServer } from 'node:net'
      export default api => {
        api.on('test_start', ({ port }) => createServer().listen(port))
        api.registerReading('count', { description: 'Number of receipts', execute: () => 0 })
      }
    ` },
    server: `
      import { createServer } from 'node:http'
      createServer(({ url }, reply) => reply.writeHead(url === '/reserve' ? 500 : 200).end()).listen(8080, () => console.log('Open'))
    `,
  })
  expect(await room.visit.read({ as: 'visitor', read: 'mail count' })).toMatchObject({ state: 'read', value: '"0"' })
  await room.visit.step({ as: 'visitor', do: 'request', method: 'POST', path: '/reserve' })
  expect(room.visit.trace.failures).toMatchObject([{ kind: 'response', status: 500 }])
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

const shop = `
  import { createServer } from 'node:http'
  createServer(async ({ url }, response) => {
    if (url === '/') return response.end('Store')
    const received = await fetch(process.env.BANK + url, {
      method: 'POST', signal: AbortSignal.timeout(250),
    }).catch(() => undefined)
    response.writeHead(received ? 200 : 502).end()
  }).listen(8080, () => console.log('Open'))
`
const bank = `
  import { createServer } from 'node:http'
  export default api => {
    const payments = []
    api.on('test_start', ({ port }) => createServer(({ url }, response) => {
      if (url === '/debit') return
      if (url === '/busy') return response.writeHead(503).end()
      payments.push({ Amount: 17.5, Note: null })
      response.end()
    }).listen(port))
    api.registerReading('payments', { description: 'All payments', execute: () => payments })
  }
`

test('a short deadline in the app does not turn an unanswered payment into an app crash', async () => {
  await using room = await openVisit({
    server: shop, extensions: { bank }, environment: { BANK: 'http://{bank.host}:{bank.port}' },
  })
  const { visit } = room
  const sent = await visit.step({ as: 'visitor', do: 'request', method: 'POST', path: '/debit' })
  expect(sent?.result.status).toBe(502)
  await visit.close()
  expect(visit.trace.failures).toMatchObject([{
    kind: 'extension', details: expect.stringContaining('The app has waited for bank since step 1. It got POST /debit and gave no answer.'),
  }])
})

test('a service is not to blame when the old build cannot start a second time', async () => {
  await using room = await openVisit({
    server: `import { mkdirSync } from 'node:fs'\nmkdirSync('/var/tmp/data')\n${shop}`,
    extensions: { bank }, environment: { BANK: 'http://{bank.host}:{bank.port}' }, updates: true,
  })
  const { visit } = room
  await visit.step({ do: 'restart' })
  await visit.close()
  expect(visit.trace).toMatchObject({ reason: 'does not start', details: 'The before build stopped during start (app).' })
  expect(visit.trace.failures).toBeUndefined()
})

test('the app can give up on a silent service during startup too', async () => {
  await using room = await openVisit({
    server: `await fetch(process.env.BANK + '/debit', { method: 'POST', signal: AbortSignal.timeout(250) })`,
    extensions: { bank }, environment: { BANK: 'http://{bank.host}:{bank.port}' },
  })
  expect(room.visit.trace.stop).toMatchObject({
    cause: 'extension', lastLines: [expect.stringContaining('It got POST /debit and gave no answer.')],
  })
})

test('after a restart, a rate that a service never sent still explains why the next page fails', async () => {
  await using room = await openVisit({
    extensions: { bank }, environment: { BANK: 'http://{bank.host}:{bank.port}' },
    server: `
      import { createServer } from 'node:http'
      let rate
      createServer(async ({ url }, response) => {
        if (url === '/rates') rate = await fetch(process.env.BANK + '/debit', { signal: AbortSignal.timeout(250) }).catch(() => undefined)
        response.writeHead(url === '/total' && !rate ? 500 : 200, { 'Content-Type': 'text/html' }).end('<h1>Store</h1>')
      }).listen(8080, () => console.log('Open'))
    `,
  })
  const { visit } = room
  await visit.step({ do: 'restart' })
  for (const path of ['/rates', '/total']) await visit.read({ as: 'visitor', path, role: 'heading' })
  expect(visit.trace.failures).toMatchObject([{
    kind: 'extension', details: expect.stringContaining('The app has waited for bank since step 1. It got GET /debit and gave no answer.'),
  }])
})

test('a service can play an outage with 503 and still take the next payment', async () => {
  await using room = await openVisit({
    server: shop, extensions: { bank }, environment: { BANK: 'http://{bank.host}:{bank.port}' },
  })
  const { visit } = room
  for (const path of ['/busy', '/pay']) {
    expect((await visit.step({ as: 'visitor', do: 'request', method: 'POST', path }))?.result.status).toBe(200)
  }
  const payments = await visit.read({ as: 'visitor', read: 'bank payments' })
  expect(payments).toMatchObject({ state: 'read', value: '[{"Amount":"17.5","Note":""}]' })
  await visit.close()
  expect(visit.trace.failures).toBeUndefined()
})

test('when the time is over, the visit names the service that an app without a deadline still waits for', async () => {
  await using room = await openVisit({
    environment: { BANK: 'http://{bank.host}:{bank.port}' },
    extensions: {
      // It is still busy with the lost payment while everything around it ends.
      bank: `import { createServer } from 'node:http'
        export default api => api.on('test_start', ({ port }) => createServer(({ url }, reply) => {
          if (url === '/lost') return setTimeout(() => reply.end(), 1000)
          reply.on('close', () => fetch('http://127.0.0.1:' + port + '/lost').catch(() => {}))
        }).listen(port))`,
    },
    server: `
      import { createServer, request } from 'node:http'
      createServer(({ url }, response) => {
        if (url === '/') return response.end('Store')
        request(process.env.BANK + url, { method: 'POST' }, ({ statusCode }) => response.writeHead(statusCode).end()).end()
      }).listen(8080, () => console.log('Open'))
    `,
  })
  const { visit } = room
  await visit.step({ as: 'visitor', do: 'request', method: 'POST', path: '/debit' }, AbortSignal.timeout(5000))
  await visit.close()
  expect(visit.trace.failures).toMatchObject([{
    kind: 'extension', details: 'The extension “bank” failed. The app has waited for bank since step 1. It got POST /debit and gave no answer.',
  }])
})

test('a service is not to blame when the time is over during a restart', async () => {
  await using room = await openVisit({
    environment: { BANK: 'http://{bank.host}:{bank.port}', DATA: '{data}' }, extensions: { bank },
    server: `
      import { createServer } from 'node:http'
      import { existsSync, mkdirSync } from 'node:fs'
      import { setTimeout } from 'node:timers/promises'
      // Only the second start takes that long.
      if (existsSync(process.env.DATA)) await setTimeout(30_000)
      else mkdirSync(process.env.DATA)
      createServer((_, response) => response.end('Store')).listen(8080, () => console.log('Open'))
    `,
  })
  const { visit } = room
  await visit.step({ do: 'restart' }, AbortSignal.timeout(4000))
  await visit.close()
  expect(visit.trace).toMatchObject({ reason: 'out of time' })
  expect(visit.trace.failures).toBeUndefined()
})

test('a visit gets the last ten masked app lines with a stable reading, even after a temporary error', async () => {
  await using room = await openVisit({
    uses: ['desk'], environment: { STORE_KEY: 'mock-store-key' },
    server: `
      import { createServer } from 'node:http'
      createServer(({ headers }, response) => {
        if (headers.authorization) {
          for (let line = 1; line <= 10; line++) console.log('Line ' + line)
          console.log('Login ' + headers.authorization)
          console.log('Key ' + process.env.STORE_KEY)
          // The header name and the end of its value arrive on different reads of the Docker pipe.
          process.stdout.write('Cookie: ' + 'sample-cookie'.repeat(10000))
          console.log()
        }
        response.end('Desk')
      }).listen(8080, () => console.log('Open'))
    `,
    extensions: {
      desk: `export default api => {
        let calls = 0
        let password
        api.registerStep('login', {
          description: 'Open the desk', parameters: { password: 'Desk password' },
          async execute(input, { app }) {
            password = input.password
            await fetch(app.url, { headers: { authorization: password } })
          }
        })
        api.registerReading('orders', {
          description: 'All orders', parameters: { pin: 'Desk pin' },
          execute() {
            if (!calls++) throw new Error('Still opening')
            if (calls === 2) return []
            return [{ Item: 'Pen', Note: null, Price: 17.5 }, { Item: 'Ink', Note: undefined, Price: 1 }]
          }
        })
      }`,
    },
  })
  const { visit, run } = room
  await visit.step({ as: 'visitor', do: 'desk login', with: { password: 'my-desk-word' } })
  const rows = await visit.read({ as: 'visitor', read: 'desk orders', with: { pin: '1' }, column: ['Item', 'Note', 'Price'] })
  expect(rows).toMatchObject({
    state: 'read', value: '[["Pen","","17.5"],["Ink",null,"1"]]',
    log: ['Line 4', 'Line 5', 'Line 6', 'Line 7', 'Line 8', 'Line 9', 'Line 10',
      'Login [private]', 'Key [STORE_KEY]', 'Cookie: [redacted]'],
  })
  expect(await readFile(join(run.folder, 'events.jsonl'), 'utf8')).not.toMatch(/my-desk-word|mock-store-key|sample-cookie/)
})

test('a reading can return ten thousand complete rows', async () => {
  await using room = await openVisit({
    server: shop, uses: ['orders'],
    extensions: {
      orders: `export default api => api.registerReading('all', {
        description: 'All orders',
        execute: () => Array.from({ length: 10000 }, (_, index) => ({ Number: index + 1, Paid: true })),
      })`,
    },
  })
  const reading = await room.visit.read({ as: 'visitor', read: 'orders all' })
  expect(reading?.state).toBe('read')
  if (reading?.state !== 'read') return
  const rows = JSON.parse(reading.value)
  expect(rows).toHaveLength(10_000)
  expect(rows.at(-1)).toEqual({ Number: '10000', Paid: 'true' })
})

test('losing the reply to a payment ends the visit without repeating the step', async () => {
  await using room = await openVisit({
    server: shop, uses: ['payments'],
    extensions: {
      payments: `export default api => {
        let charges = 0
        api.registerStep('charge', {
          description: 'Take a payment',
          execute() {
            if (++charges === 1) throw new Error('The receipt was lost')
          }
        })
      }`,
    },
  })
  const charge = { as: 'visitor', do: 'payments charge' } as const
  const [paid, queued] = await Promise.all([room.visit.step(charge), room.visit.step(charge)])
  expect(paid?.result).toMatchObject({ outcome: 'unknown', because: expect.stringContaining('The receipt was lost') })
  expect(queued).toBeUndefined()
  expect(room.visit.trace.steps).toHaveLength(1)
  expect(room.visit.trace.failures).toMatchObject([{ kind: 'extension' }])
})

test('diagnosing a failed extension step never repeats a request to its service', async () => {
  await using room = await openVisit({
    environment: { RATE: 'http://{rates.host}:{rates.port}/quote' },
    server: `
      import { createServer } from 'node:http'
      let ready = false
      createServer(async (_, response) => {
        if (ready) response.statusCode = (await fetch(process.env.RATE)).status
        ready = true
        response.end('Store')
      }).listen(8080, () => console.log('Open'))
    `,
    extensions: {
      rates: `
        import { createServer } from 'node:http'
        export default api => {
          let requests = 0
          api.on('test_start', ({ port }) => createServer((_, reply) => {
            console.error('Quote request ' + ++requests)
            reply.writeHead(500).end()
          }).listen(port))
          api.registerStep('refresh', { description: 'Refresh the quote', async execute(_, { app, as }) {
            if (!(await app.as(as)('/')).ok) throw Error('No quote')
          } })
        }
      `,
    },
  })
  await room.visit.step({ as: 'visitor', do: 'rates refresh' })
  expect(room.visit.trace.failures).toMatchObject([{ kind: 'extension', details: expect.stringContaining('Quote request 1') }])
  expect(room.visit.trace.details).not.toContain('Quote request 2')
})

test.each(['request', 'job'])('an app that exits explains why the %s of an extension failed', { timeout: 120_000 }, async how => {
  const setup = {
    server: `
      import { createServer } from 'node:http'
      createServer(({ url }, response) => {
        if (url === '/print') {
          console.error('No paper for the receipt')
          process.exit(3)
        }
        response.end('Store')
      }).listen(8080, () => console.log('Open'))
    `,
    uses: ['printer'],
    extensions: {
      printer: `export default api => {
        const part = {
          description: 'Print the receipt', parameters: { how: 'How' },
          async execute({ how }, { app, as }) {
            if (how === 'request') return (await app.as(as)('/print')).status
            return await app.exec('node', '-e', "fetch('http://127.0.0.1:8080/print')")
          }
        }
        api.registerStep('print', part)
        api.registerReading('receipt', part)
      }`,
    },
  }
  await using first = await openVisit(setup)
  await using second = await openVisit(setup)
  const input = { as: 'visitor', with: { how } }
  const [step, reading] = await Promise.all([
    first.visit.step({ ...input, do: 'printer print' }),
    second.visit.read({ ...input, read: 'printer receipt' }),
  ])
  expect(step?.result.outcome).toBe('unknown')
  expect(reading?.state).not.toBe('read')
  for (const { visit } of [first, second]) {
    expect(visit.trace.failures).toMatchObject([{ kind: 'exit', exitCode: 3, lastLines: expect.arrayContaining(['No paper for the receipt']) }])
  }
})

test('stopping during a step keeps its uncertain outcome and removes the containers', async () => {
  await using room = await openVisit({
    server: shop, uses: ['payments'],
    extensions: {
      payments: `export default api => api.registerStep('charge', {
        description: 'Take a payment', execute: () => new Promise(() => {}),
      })`,
    },
  })
  const { visit, run } = room
  const paid = await visit.step({ as: 'visitor', do: 'payments charge' }, AbortSignal.timeout(500))
  await visit.close()
  expect(paid?.result.outcome).toBe('unknown')
  expect(visit.trace.reason).toBe('out of time')
  expect(visit.trace.steps).toHaveLength(1)
  expect(await docker(['ps', '--all', '--quiet', '--filter', 'label=vostride.run=' + run.folder])).toBe('')
})

test('an extension that offers something else beside the app than by itself has failed', async () => {
  await using room = await openVisit({
    uses: ['orders'], environment: { REGION: 'north' },
    server: `
      import { createServer } from 'node:http'
      createServer((_, response) => response.end('Desk')).listen(8080, () => console.log('Open'))
    `,
    extensions: {
      orders: `export default api => {
        const name = 'REGION' in process.env ? 'northern' : 'items'
        api.registerReading(name, { description: 'What was ordered', execute: () => [] })
      }`,
    },
  })
  expect(room.visit.trace).toMatchObject({
    reason: 'does not start', stop: { cause: 'extension' },
    details: 'The extension “orders” failed. It registers something else in a test than without one. Register the same each time.',
  })
})
