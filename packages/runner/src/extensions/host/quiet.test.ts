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

test.each([true, false])('a cancelled startup GET counts only when the start failed (%s)', async failed => {
  await using service = createService(() => {})
  const port = await listen(service)
  let step: number | undefined
  using idle = watch(() => step)
  const app = connect(port, '127.0.0.1')
  app.write(ask)
  await once(service, 'request')
  await setTimeout(1100)
  app.destroy()
  if (failed) {
    expect(await idle({ failed })).toEqual({ problem: 'It got GET /jobs and gave no answer.' })
    return
  }
  expect(await idle()).toEqual({})
  // A worker with a deadline asks again after the first step has begun.
  step = 1
  await using retry = connect(port, '127.0.0.1')
  retry.write(ask)
  await once(service, 'request')
  expect(await idle({ failed: true })).toEqual({})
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
