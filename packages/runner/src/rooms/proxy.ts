import { on, once } from 'node:events'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import * as stream from 'node:stream'
import { text } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import { elapsedMs } from '../clock.ts'
import { spawnDocker } from './docker.ts'
import { logMark } from './launch.ts'
import { multiplex } from './multiplex.ts'
import { statusIn, watch, type Exchange } from './requests.ts'

// One process in the container for all connections. One for each would take 11 MB of the memory that the app has,
// and a single page opens up to six
const relay = (port: string) => String.raw`
  const { connect } = require('node:net')
  const { readFileSync, existsSync, openSync, writeSync } = require('node:fs')
  const stream = require('node:stream')
  const multiplex = ${multiplex}
  // The app prints into the same two pipes, unless it has replaced its own
  const logs = [1, 2].map(number => openSync('/proc/1/fd/' + number, 'a'))
  // With --network none, a lookup or external connection can fail without a log line.
  // Count only misses while this request is in flight. A closed local port doesn't count.
  function misses() {
    try {
      const [names, values] = readFileSync('/proc/net/snmp', 'utf8').split('\n')
      const v4 = values.split(/\s+/)[names.split(/\s+/).indexOf('OutNoRoutes')]
      const v6 = existsSync('/proc/net/snmp6') && /^Ip6OutNoRoutes\s+(\d+)/m.exec(readFileSync('/proc/net/snmp6', 'utf8'))
      return Number(v4) + Number(v6 ? v6[1] : 0)
    } catch {
      // A missing counter must never interrupt the connection.
      return NaN
    }
  }
  multiplex({ stream, input: process.stdin, output: process.stdout, accept(connection, opened, noRoute) {
    const app = connect({ host: '127.0.0.1', port: ${port}, allowHalfOpen: true, noDelay: true }, opened)
    let request
    connection.on('data', bytes => {
      if (request) return
      const [, path] = /^[A-Z]+ ([^\s?]+)\S* HTTP\/1\.1\r\n/.exec(bytes.toString('latin1', 0, 16384)) || []
      if (path) request = { path, before: misses() }
    })
    app.on('data', bytes => {
      if (!request) return
      const [, status] = /^HTTP\/1\.[01] (101|[2-5]\d\d)\b/m.exec(bytes.toString('latin1', 0, 16384)) || []
      if (!status) return
      if (status >= 500 && misses() > request.before) noRoute(status + ' ' + request.path)
      request = undefined
    })
    stream.pipeline(app, connection, app, () => {})
  }, log: text => logs.forEach(file => writeSync(file, text)) })
  process.stdin.on('end', () => process.exit())`

function openTunnel(container: string, port: string) {
  const child = spawnDocker(['exec', '--interactive', '--env', 'NODE_OPTIONS=', container, 'node', '--eval', relay(port)], undefined, true)
  child.stdin.on('error', () => {})
  const connections = multiplex({ stream, input: child.stdout, output: child.stdin })
  let problem: string | undefined
  const end = async () => {
    try {
      const [said] = await Promise.all([text(child.stderr), once(child, 'close')])
      problem = said.trim()
    } catch (error) {
      problem = String(error)
    }
    connections.close()
  }
  const ended = end()
  return {
    log: connections.log,
    // Returns the reason if the app or Docker doesn't take the connection
    async connect() {
      if (problem === undefined) {
        const connection = connections.open()
        await Promise.race([once(connection, 'connect'), once(connection, 'close')])
        if (!connection.destroyed) return connection
      }
      return problem || 'The app takes no connections'
    },
    async close() {
      // The process in the container ends by itself, because its input ends with this one
      child.kill('SIGKILL')
      await ended
    },
  }
}

// How a browser tells its proxy where to connect: SOCKS 5, RFC 1928
async function destination(socket: Socket) {
  // One listener for all of it. Node calls a new one again and again for bytes that are too few, and then nothing else runs
  await using arrivals = on(socket, 'readable', { close: ['close', 'end'] })
  const take = async (count: number): Promise<Buffer> => {
    let bytes: Buffer | null
    while (!(bytes = socket.read(count))) if ((await arrivals.next()).done) throw new Error('It left without an address')
    return bytes
  }
  const [version, methods] = await take(2)
  if (version !== 5) throw new Error('This is not SOCKS 5')
  await take(methods!)
  socket.write(Uint8Array.of(5, 0))
  const [, , , kind] = await take(4)
  let host: string
  if (kind === 1) host = (await take(4)).join('.')
  else if (kind === 3) host = (await take((await take(1))[0]!)).toString()
  else host = (await take(16)).toHex().match(/.{4}/g)!.join(':')
  const port = (await take(2)).readUInt16BE()
  return `${host.includes(':') ? `[${host}]` : host}:${port}`
}

type Refused = { person: string; address: string; why: string }
type Options = { id: string; address: string; people: Iterable<string>; signal: AbortSignal }
export type People = Awaited<ReturnType<typeof connectPeople>>

// Every container serves the same address, so each person gets a proxy that leads to their app and nowhere else.
// It passes the bytes on as they are, because an answer made up here would look like one of the app
export async function connectPeople({ id, address, people, signal }: Options) {
  const { host, port } = new URL(address)
  const refused: Refused[] = []
  // An app can remember that a lookup failed. Then everybody gets the same answer without another one, whatever the query.
  const missed = new Set<string>()
  const exchanges = new Set<Exchange>()
  const servers = new Map<string, Server>()
  const sockets = new Set<Socket>()
  let tunnel: ReturnType<typeof openTunnel> | undefined
  let current = id
  let marks = 0
  // When the count of warnings began, and how long it went on
  let since = 0
  let lasted = 0
  let shut = false
  let closing: Promise<void> | undefined

  function mark() {
    marks++
    tunnel?.log(logMark(current, marks))
    return marks
  }

  async function reach(wanted: string) {
    if (wanted !== host) return 'This is not the app'
    return tunnel && !shut ? await tunnel.connect() : 'The app is being replaced'
  }

  async function serve(person: string, socket: Socket) {
    const answer = (code: number) => socket.write(Uint8Array.of(5, code, 0, 1, 0, 0, 0, 0, 0, 0))
    try {
      const wanted = await destination(socket)
      const connection = await reach(wanted)
      if (typeof connection !== 'string') {
        answer(0)
        connection.on('noRoute', (response: string) => missed.add(response))
        watch(person, socket, connection, exchanges, mark)
        stream.pipeline(socket, connection, socket, () => {})
      } else if (!socket.destroyed) {
        refused.push({ person, address: wanted, why: connection })
        answer(wanted === host ? 5 : 2)
        socket.destroySoon()
      }
    } catch {
      socket.destroy()
    }
  }

  // Before the old app is stopped, because many apps wait until everybody has left. Nobody gets through until
  // switchTo, or a browser that repeats a request by itself could bring something from the old one to the new one
  async function disconnect() {
    const old = tunnel
    tunnel = undefined
    for (const socket of sockets) socket.destroy()
    await old?.close()
    missed.clear()
    exchanges.clear()
  }

  async function switchTo(next: string) {
    signal.throwIfAborted()
    await disconnect()
    current = next
    if (!closing) tunnel = openTunnel(next, port)
  }

  // An app can print a line this long after its answer
  const lineDelay = 250
  const linesPrinted = () => setTimeout(lineDelay, undefined, { signal })

  // Requests that overlap print into one log, and one that was just answered can still print into this action. So these stay,
  // with all that overlaps them, and warnings count from when the first of them began
  function beginAction() {
    const now = elapsedMs()
    since = now
    for (const { started, ended = now, streaming } of [...exchanges].toReversed()) {
      // Sent again, a stream runs as long as the count did. So a long one must not take the count back
      // to its first update, even through another request that overlapped it. New data adds it back.
      if (streaming && ended - started >= 2000) continue
      // Further back 50 ms are enough. With more, each quick poll would bring in the one before it, back to the first
      if (ended > now - lineDelay || ended > since - 50) since = Math.min(since, started)
    }
    for (const exchange of exchanges) if (exchange.started < since) exchanges.delete(exchange)
    const action = mark()
    return { mark: action, since: Math.min(action, ...exchanges.values().map(e => e.mark)) }
  }

  // From here on only the runner reaches the app. What is under way may finish first, or it would still print something later
  async function shutOut() {
    shut = true
    for (const socket of sockets) socket.unpipe()
    const limit = setTimeout(5000, undefined, { signal, ref: false })
    await Promise.race([Promise.all(exchanges.values().map(({ settled }) => settled)), limit])
    // An app can go on for somebody who has left, and nothing shows when it is done
    const unanswered = exchanges.values().some(({ status }) => !status)
    await switchTo(current)
    lasted = Math.ceil(elapsedMs() - since)
    if (unanswered) await limit
    await linesPrinted()
  }

  // Sends the same bytes again, only after shutOut. The first answer decides what an attempt has seen, never this one
  async function askAgain(list: Exchange[], seconds: number, heard?: () => boolean, share = 1) {
    // A stream needs as long as before to print as much as before
    const longer = list.some(({ streaming }) => streaming) ? lasted : 0
    const limit = AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000 + longer)])
    const statuses = await Promise.all(list.map(async ({ bytes, streaming, started, ended, status: original }) => {
      const connection = await tunnel?.connect()
      if (!connection || typeof connection === 'string') return
      connection.write(Buffer.concat(bytes))
      let status
      try {
        await using answers = on(connection, 'data', { close: ['close', 'end'], signal: limit, highWaterMark: 1 })
        if (!original && ended !== undefined) {
          // Cancel as soon as the warnings are accounted for, or after this share of the time the browser waited.
          const until = elapsedMs() + (ended - started) * share
          while (heard && !heard()) {
            const left = until - elapsedMs()
            if (left <= 0) break
            await setTimeout(Math.min(50, left), undefined, { signal: limit })
          }
          // Keep reading in case an answer is already on its way.
          connection.end()
        }
        for await (const [answer] of answers) {
          status ??= statusIn(answer)
          // A stream can print a warning with each update, well after its headers.
          if (status && (!streaming || !heard || heard())) break
        }
        // The app can go on after its connection has closed and print the warning later
        while (!original && heard && !heard()) await setTimeout(50, undefined, { signal: limit })
      } catch {
        signal.throwIfAborted()
      }
      return status
    }))
    // A changed answer can lead to a second replay. Give an unanswered poll the rest of this one's
    // time to log its warning, or both copies of the poll can be counted on the second replay.
    const changed = list.some(({ status }, i) => status !== statuses[i])
    if (share === 1 && changed && list.some(({ status }, i) => !status && !statuses[i]) && !limit.aborted) {
      await once(limit, 'abort')
    }
    await linesPrinted()
    return statuses
  }

  async function end() {
    signal.removeEventListener('abort', close)
    await Promise.all([disconnect(), ...servers.values().map((server) => server[Symbol.asyncDispose]())])
  }
  const close = () => (closing ??= end())

  try {
    for (const person of new Set(people)) {
      const server = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
        sockets.add(socket)
        socket.on('error', () => {})
        socket.on('close', () => sockets.delete(socket))
        void serve(person, socket)
      })
      servers.set(person, server)
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
    }
    // Not earlier, because a server that doesn't listen yet can't be closed and would begin to listen after that
    signal.addEventListener('abort', close)
    await switchTo(id)
  } catch (error) {
    await close()
    throw error
  }
  const proxies = Object.fromEntries(servers.entries().map(([person, server]) => [person, `socks5://127.0.0.1:${(server.address() as AddressInfo).port}`]))
  return { proxies, refused, missed, exchanges, mark, beginAction, shutOut, askAgain, disconnect, switchTo, close, [Symbol.asyncDispose]: close }
}
