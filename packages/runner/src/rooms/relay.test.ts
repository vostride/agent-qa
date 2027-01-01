import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { expect, test } from 'vitest'
import { elapsedMs } from '../clock.ts'
import { docker } from './docker.ts'
import { launch, logMark } from './launch.ts'
import { openTunnel } from './proxy.ts'

// Observe what the relay does to the app: stop it with (, write both ends and resume it with ).
const observe = String.raw`
const fs = require('node:fs')
const { appendFileSync, existsSync, readFileSync } = fs
const { Socket } = require('node:net')
if (existsSync('/tmp/busy')) {
  // The relay loses 50 ms of its turn on the container's one CPU. The app sleeps for two checks at most.
  const wait = new Int32Array(new SharedArrayBuffer(4))
  let checks = 0
  fs.readFileSync = (path, ...options) => {
    if (path === '/proc/net/tcp') {
      checks++
      Atomics.wait(wait, 0, 0, 50)
    }
    const text = readFileSync(path, ...options)
    return String(path).endsWith('/stat') ? text.replace(/\) [RST] /, checks % 3 ? ') S ' : ') R ') : text
  }
}
const { kill } = process
process.kill = (pid, signal) => {
  appendFileSync('/tmp/ends', signal === 'SIGSTOP' ? '(' : ')')
  return kill.call(process, pid, signal)
}
const write = Socket.prototype.write
Socket.prototype.write = function (bytes, ...args) {
  if (this.remotePort === 8080 && bytes.length === 1) appendFileSync('/tmp/ends', bytes)
  return write.call(this, bytes, ...args)
}
`

const server = String.raw`
import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
let started = 0, finished = 0, resumed = 0
process.on('SIGCONT', () => resumed++)
createServer((request, answer) => {
  const work = request.url === '/busy' ? 250 : Number(process.env.WORK)
  for (const until = Date.now() + work; Date.now() < until;);
  if (request.url === '/events') {
    const timer = setInterval(() => answer.write('tick'), 5)
    return answer.on('close', () => clearInterval(timer))
  }
  if (request.url === '/exit') process.exit()
  if (request.method === 'GET') return answer.end([process.env.BUILD, started, finished, resumed].join(' '))
  if (process.env.TIMEOUT) request.setTimeout(Number(process.env.TIMEOUT), () => request.destroy())
  let body = ''
  request.on('data', chunk => {
    if (!body) started++
    body += chunk
  })
  request.on('end', () => {
    finished++
    appendFileSync('/tmp/read', body[1])
    answer.end(body)
  })
}).listen(8080, '127.0.0.1', () => console.log('Listening'))
`

// It accepts the next connection only after it has answered this one.
const oneByOne = `
from http.server import BaseHTTPRequestHandler, HTTPServer
class Orders(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
    def do_POST(self):
        body = self.rfile.read(int(self.headers['Content-Length']))
        with open('/tmp/read', 'ab') as read:
            read.write(body[1:])
        self.do_GET()
        self.wfile.write(body)
server = HTTPServer(('127.0.0.1', 8080), Orders)
print('Listening', flush=True)
server.serve_forever()
`

const { signal } = new AbortController()
type Tunnel = ReturnType<typeof openTunnel>

async function app(build: string, script = 'set -m; node orders.mjs & fg %1') {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  await writeFile(join(folder.path, 'orders.mjs'), server)
  await writeFile(join(folder.path, 'orders.py'), oneByOne)
  await writeFile(join(folder.path, 'observe.cjs'), observe)
  await writeFile(join(folder.path, 'node'), '#!/bin/sh\nexec /usr/local/bin/node --require /app/observe.cjs "$@"\n', { mode: 0o755 })
  const environment = { BUILD: build, PATH: '/app:/usr/local/bin:/usr/bin:/bin' }
  const running = await launch({
    folder: folder.path,
    recipe: { image: 'node:24', start: ['bash', '-c', script], environment, ready: 'Listening', people: {}, startData: {} },
    image: 'node:24', run: folder.path, build: 'after', attempt: { id: 'a1', purpose: 'first' }, signal,
  })
  if ('stop' in running) throw Error(running.stop.lastLines.join('\n'))
  return running
}

async function connect(tunnel: Tunnel) {
  const connection = await tunnel.connect()
  if (typeof connection === 'string') throw Error(connection)
  return connection
}

async function get(tunnel: Tunnel) {
  const connection = await connect(tunnel)
  connection.write('GET / HTTP/1.1\r\nHost: orders\r\nConnection: close\r\n\r\n')
  return (await text(connection)).split('\r\n\r\n')[1]
}

async function orders(tunnel: Tunnel) {
  return await Promise.all(['A', 'B'].map(async name => {
    const connection = await connect(tunnel)
    connection.write('POST /order HTTP/1.1\r\nHost: orders\r\nConnection: close\r\nContent-Length: 2\r\n\r\n' + name)
    return { connection, byte: name === 'A' ? 49 : 50 }
  }))
}

function relay(id: string) {
  const link = openTunnel(id, '8080')
  return { ...link, [Symbol.asyncDispose]: link.close }
}

test('both orders wait for release under a job-control shell while another connection stays busy', async () => {
  await using shop = await app('first')
  await using tunnel = relay(shop.id)
  const events = await connect(tunnel)
  let ticks = 0
  events.on('data', () => ticks++)
  events.write('GET /events HTTP/1.1\r\nHost: orders\r\n\r\n')
  for (let turn = 0; turn < 4; turn++) {
    const before = ticks
    const pair = await orders(tunnel)
    await expect.poll(() => get(tunnel)).toBe(`first ${turn * 2 + 2} ${turn * 2} ${turn}`)
    await tunnel.release(turn % 2 ? pair.toReversed() : pair, signal)
    const answers = await Promise.all(pair.map(async ({ connection }) => (await text(connection)).split('\r\n\r\n')[1]))
    expect(answers).toEqual(['A1', 'B2'])
    expect(ticks).toBeGreaterThan(before)
  }
  tunnel.log(logMark(shop.id, 1))
  expect(await shop.arrived(1)).toBe(true)
  await expect.poll(() => get(tunnel)).toBe('first 8 8 4')
  expect(await docker(['exec', shop.id, 'cat', '/tmp/ends'])).toBe('((12))((21))((12))((21))')
})

test.each([
  ['takes one connection at a time', 'exec python3 orders.py', '1212', 28],
  ['stays busy and limits how long a body can take', 'touch /tmp/busy; TIMEOUT=3000 exec node orders.mjs', '1221', 1000],
  ['works on each request for a while', 'WORK=100 exec node orders.mjs', '1221', 28],
])('an app that %s still gets both orders', async (_, script, read, minimum) => {
  await using shop = await app('first', script)
  await using tunnel = relay(shop.id)
  for (const turn of [0, 1]) {
    // An app that is busy with this one can't even accept the orders yet.
    const other = await connect(tunnel)
    other.write('GET /busy HTTP/1.1\r\nHost: orders\r\nConnection: close\r\n\r\n')
    const pair = await orders(tunnel)
    const start = elapsedMs()
    await tunnel.release(turn ? pair.toReversed() : pair, signal)
    expect(elapsedMs() - start).toBeGreaterThanOrEqual(minimum)
    await text(other)
    const answers = await Promise.all(pair.map(async ({ connection }) => (await text(connection)).split('\r\n\r\n')[1]))
    expect(answers).toEqual(['A1', 'B2'])
  }
  expect(await docker(['exec', shop.id, 'cat', '/tmp/ends', '/tmp/read'])).toBe('(12)(21)' + read)
})

test('cancellation, disconnect and app exit cannot move a pending order to a replacement', async () => {
  await using shop = await app('first')
  await using old = relay(shop.id)
  const cancelled = await orders(old)
  const stop = new AbortController()
  const releasing = old.release(cancelled, stop.signal)
  stop.abort()
  await expect(releasing).rejects.toThrow()
  const pending = await orders(old)
  pending[1]!.connection.destroy()
  await expect(old.release(pending, signal)).rejects.toThrow()
  expect(await get(old)).toMatch(/^first \d+ 0 0$/)
  const last = await orders(old)
  const lost = expect(old.release(last, signal)).rejects.toThrow()
  await old.close()
  await lost

  // The launcher ends, leaving the server and an unrelated process as children of init.
  await using replacement = await app('next', '(node orders.mjs &) ; exec sleep 120')
  await using next = relay(replacement.id)
  const pair = await orders(next)
  await expect(next.release(last, signal)).rejects.toThrow()
  await next.release(pair.toReversed(), signal)
  await Promise.all(pair.map(({ connection }) => text(connection)))
  await expect.poll(() => get(next)).toBe('next 2 2 1')
  const beforeExit = await orders(next)
  const exit = await connect(next)
  exit.write('GET /exit HTTP/1.1\r\nHost: orders\r\n\r\n')
  await expect(next.release(beforeExit, signal)).rejects.toThrow()
})
