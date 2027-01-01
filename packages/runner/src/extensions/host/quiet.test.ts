import { once } from 'node:events'
import { createServer as createService, get, type ServerResponse } from 'node:http'
import { connect, createServer, type AddressInfo, type Server } from 'node:net'
import { setTimeout } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { elapsedMs } from '../../clock.ts'
import { watch } from './quiet.ts'

async function listen(server: Server) {
  await once(server.listen(0, '127.0.0.1'), 'listening')
  return (server.address() as AddressInfo).port
}

// The app is a bare socket. A request that this process sent with a client of Node would count as one of the extension.
const ask = 'GET /jobs HTTP/1.1\r\nHost: queue\r\n\r\n'

test('an app that asks its service without a pause can still be checked', async () => {
  await using service = createService((_, reply) => { reply.end('No jobs') })
  const app = connect(await listen(service), '127.0.0.1')
  using idle = watch()
  app.on('data', () => app.write(ask)).write(ask)
  expect(await idle()).toEqual({})
  app.destroy()
})

test('a 500 counts even when the app stops reading after the headers', async () => {
  await using service = createService((_, reply) => reply.writeHead(500).flushHeaders())
  const app = connect(await listen(service), '127.0.0.1')
  using idle = watch()
  app.write(ask)
  const [headers] = await once(app, 'data')
  app.destroy()
  expect(String(headers)).toContain('HTTP/1.1 500')
  expect(await idle()).toEqual({ problem: 'It answered GET /jobs with status 500.' })
})

test.each([200, 500])('a stream has answered with %i as soon as it sends its headers', async status => {
  await using service = createService((_, reply) => reply.writeHead(status).flushHeaders())
  const port = await listen(service)
  using idle = watch()
  await using app = connect(port, '127.0.0.1')
  app.write(ask)
  await once(app, 'data')
  expect(await idle()).toEqual(status === 500 ? { problem: 'It answered GET /jobs with status 500.' } : {})
})

test.each([
  ['nothing', () => {}],
  // Without end() Node keeps the status to itself.
  ['a status without its end', (reply: ServerResponse) => { reply.writeHead(404) }],
])('a payment that got %s is unanswered and keeps the step it began in', async (_, answer) => {
  await using service = createService((_, reply) => answer(reply))
  const port = await listen(service)
  let step = 3
  using idle = watch(() => step)
  await using app = connect(port, '127.0.0.1')
  app.write('POST /pay?reference=example HTTP/1.1\r\nHost: store\r\nContent-Length: 0\r\n\r\n')
  await once(service, 'request')
  step++
  expect(await idle()).toEqual({ problem: 'It got POST /pay and gave no answer.', waitingSince: 3 })
})

test('an open GET counts only once a check has failed, and not when the app restarts', async () => {
  await using service = createService(() => {})
  const port = await listen(service)
  let step: number | undefined = 1
  using idle = watch(() => step)
  const app = connect(port, '127.0.0.1')
  app.write(ask)
  await once(service, 'request')
  const during = await idle()
  const failed = await idle({ failed: true })
  step = undefined
  app.destroy()
  expect(during).toEqual({})
  expect(failed).toEqual({ problem: 'It got GET /jobs and gave no answer.', waitingSince: 1 })
  expect(await idle()).toEqual({})
})

test('a worker that waits for jobs from the start never counts, even after it got one', async () => {
  const waiting: ServerResponse[] = []
  await using service = createService((_, reply) => { waiting.push(reply) })
  const port = await listen(service)
  let step: number | undefined
  using idle = watch(() => step)
  await using app = connect(port, '127.0.0.1')
  app.write(ask)
  await once(service, 'request')
  expect(await idle()).toEqual({})
  step = 1
  waiting[0]!.end('Print the poster')
  await once(app, 'data')
  app.write(ask)
  await once(service, 'request')
  expect(await idle({ failed: true })).toEqual({})
})

test('what the app soon gave up counts when a check fails in the same step', async () => {
  await using service = createService(() => {})
  const port = await listen(service)
  let step = 1
  using idle = watch(() => step)
  const app = connect(port, '127.0.0.1')
  app.write(ask)
  await once(service, 'request')
  app.destroy()
  expect(await idle()).toEqual({})
  expect(await idle({ failed: true })).toEqual({ problem: 'It got GET /jobs and gave no answer.', waitingSince: 1 })
  step++
  expect(await idle({ failed: true })).toEqual({})
})

// The app asks and gives up before it gets an answer.
async function giveUp(service: Server, path = '/jobs', after = 0) {
  const app = connect((service.address() as AddressInfo).port, '127.0.0.1')
  app.write(`GET ${path} HTTP/1.1\r\nHost: queue\r\n\r\n`)
  await once(service, 'request')
  await setTimeout(after)
  app.destroy()
  await once(app, 'close')
}

test('what the app gave up before its first step explains a failed start', async () => {
  await using service = createService(() => {})
  await listen(service)
  using idle = watch()
  await giveUp(service)
  expect(await idle({ failed: true })).toEqual({ problem: 'It got GET /jobs and gave no answer.' })
})

test('what the app gave up at its start counts if it asks again and something fails, also after a restart', async () => {
  await using service = createService(() => {})
  await listen(service)
  let step: number | undefined
  using idle = watch(() => step)
  // Its start page asks.
  await giveUp(service)
  expect(await idle()).toEqual({})
  step = 1
  await giveUp(service)
  expect(await idle()).toEqual({})
  expect(await idle({ failed: true })).toEqual({ problem: 'It got GET /jobs and gave no answer.', waitingSince: 1 })
  step = undefined
  expect(await idle()).toEqual({})
  // Now it asks in the background, after its start page has given up on something else.
  await giveUp(service, '/news')
  const started = idle()
  await giveUp(service)
  expect(await started).toEqual({})
  // A worker can ask so rarely too. It must not get in the way of an app that works.
  step = 2
  await giveUp(service, '/jobs', 1100)
  expect(await idle()).toEqual({})
  step = 3
  expect(await idle({ failed: true })).toEqual({ problem: 'It got GET /jobs and gave no answer.', waitingSince: 2 })
})

test('a worker that gives up and asks again by itself never counts', async () => {
  await using service = createService(() => {})
  await listen(service)
  let step: number | undefined
  using idle = watch(() => step)
  await giveUp(service)
  const started = idle()
  await setTimeout(500)
  await giveUp(service)
  expect(await started).toEqual({})
  step = 1
  await giveUp(service)
  expect(await idle({ failed: true })).toEqual({})
})

test('an app that gives up again and again, each time at a new address, can still be checked', async ({ signal }) => {
  await using service = createService(() => {})
  await listen(service)
  using idle = watch()
  let checked = false
  async function app() {
    for (let job = 1; !checked && !signal.aborted; job++) {
      await giveUp(service, `/jobs/${job}`)
      await setTimeout(200)
    }
  }
  const asking = app()
  expect(await idle()).toEqual({})
  checked = true
  await asking
})

test('a service gave no answer during a step only if the app has waited for one', async () => {
  await using service = createService(() => {})
  const port = await listen(service)
  using idle = watch(() => 2)
  for (const [wait, result] of [[0, {}], [1100, { problem: 'It got GET /jobs and gave no answer.', waitingSince: 2 }]] as const) {
    const app = connect(port, '127.0.0.1')
    app.write(ask)
    await once(service, 'request')
    await setTimeout(wait)
    app.destroy()
    expect(await idle(), `after ${wait} ms`).toEqual(result)
  }
})

test.each([
  ['fetch', (url: string) => fetch(url)],
  ['http.get', (url: string) => new Promise(resolve => { get(url, resolve) })],
])('with %s an extension can leave a long page of the app unread', async (_, open) => {
  const page = 'Tides '.repeat(50_000)
  await using app = createServer(socket => {
    sockets.defer(() => socket.destroy())
    socket.on('error', () => {}).once('data', () => socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${page.length}\r\n\r\n${page}`))
  })
  using sockets = new DisposableStack()
  const url = `http://127.0.0.1:${await listen(app)}`
  using idle = watch()
  const began = elapsedMs()
  await open(url)
  expect(await idle()).toEqual({})
  expect(elapsedMs() - began).toBeLessThan(1000)
})
