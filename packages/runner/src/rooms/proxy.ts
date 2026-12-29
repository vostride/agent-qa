import { on, once } from 'node:events'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import * as stream from 'node:stream'
import { text } from 'node:stream/consumers'
import { spawnDocker } from './docker.ts'
import { multiplex } from './multiplex.ts'

// One process in the container for all connections. One for each would take 11 MB of the memory that the app has,
// and a single page opens up to six
const relay = (port: string) => `
  const { connect } = require('node:net')
  const stream = require('node:stream')
  const multiplex = ${multiplex}
  multiplex({ stream, input: process.stdin, output: process.stdout, accept(connection, opened) {
    const app = connect({ host: '127.0.0.1', port: ${port}, allowHalfOpen: true, noDelay: true }, opened)
    stream.pipeline(app, connection, app, () => {})
  } })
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

export type Refused = { person: string; address: string; why: string }
type People = { id: string; address: string; people: Iterable<string>; signal: AbortSignal }

// Every container serves the same address, so each person gets a proxy that leads to their app and nowhere else.
// It passes the bytes on as they are, because an answer made up here would look like one of the app
export async function connectPeople({ id, address, people, signal }: People) {
  const { host, port } = new URL(address)
  const refused: Refused[] = []
  const servers = new Map<string, Server>()
  const sockets = new Set<Socket>()
  let tunnel: ReturnType<typeof openTunnel> | undefined
  let closing: Promise<void> | undefined

  async function reach(wanted: string) {
    if (wanted !== host) return 'This is not the app'
    return tunnel ? await tunnel.connect() : 'The app is being replaced'
  }

  async function serve(person: string, socket: Socket) {
    const answer = (code: number) => socket.write(Uint8Array.of(5, code, 0, 1, 0, 0, 0, 0, 0, 0))
    try {
      const wanted = await destination(socket)
      const connection = await reach(wanted)
      if (typeof connection !== 'string') {
        answer(0)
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
  }

  async function switchTo(next: string) {
    signal.throwIfAborted()
    await disconnect()
    if (!closing) tunnel = openTunnel(next, port)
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
  return { proxies, refused, disconnect, switchTo, close, [Symbol.asyncDispose]: close }
}
