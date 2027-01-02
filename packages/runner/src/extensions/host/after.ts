import dns from 'node:dns'
import { Agent, createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import stream from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import tls from 'node:tls'
import { bodyLimit, http, runEnd } from '@vostride/protocol/after'
import { openCalls } from '@vostride/protocol/extension'
import { handle, type Peer } from '@vostride/protocol/talk'
import { limit } from '../../limit.ts'
import type { Extension } from './offers.ts'

async function bodyOf(request: IncomingMessage) {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > bodyLimit) {
      const length = request.headers['content-length'] ?? `at least ${size}`
      throw new Error(`The request body has ${length} bytes. It can have at most ${bodyLimit}.`)
    }
    chunks.push(chunk)
  }
  // eslint-disable-next-line unicorn/prefer-uint8array-base64 -- The host also runs on Node 22.
  if (size) return Buffer.concat(chunks, size).toString('base64')
}

const onlyHttp = (where: string) => `It wanted to talk to ${where}, and only requests over HTTP get out.`

function optionsOf(args: unknown[]) {
  const [first, host] = args
  return (typeof first === 'object' ? first : { port: first, host: typeof host === 'string' ? host : undefined }) as net.TcpNetConnectOpts
}

// In this process there is no network. Let Node parse the HTTP written by fetch, http, https and their clients.
// The runner gets one message for each complete request. It owns the real socket, credentials and TLS checks.
export function afterRun(extension: Extension, ask: Peer['call']) {
  const send = limit(openCalls)
  const pending = new Set<Promise<void>>()
  let active: AbortSignal | undefined
  let failed: Error | undefined

  function connect(secure: boolean, args: unknown[]) {
    const options = optionsOf(args)
    const { host = 'localhost', port, timeout } = options
    const origin = `http${secure ? 's' : ''}://${net.isIPv6(host) ? '[' + host + ']' : host}:${port}`
    const [socket, server] = stream.duplexPair()
    const site = new Error()
    const stop = new AbortController()
    const signal = active && AbortSignal.any([active, stop.signal])
    const { promise, resolve } = Promise.withResolvers<void>()
    pending.add(promise)
    let started = false
    function finish() {
      pending.delete(promise)
      resolve()
    }
    function fail(message = onlyHttp(`${host}:${port}`)) {
      site.message = message
      failed ??= site
      socket.destroy(site)
      server.destroy()
      finish()
    }

    async function forward(request: IncomingMessage, reply: ServerResponse) {
      if (!signal || started || !request.url?.startsWith('/')) return fail()
      started = true
      try {
        const body = await bodyOf(request)
        const headers = Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k, [v].flat().join(', ')]))
        const params = http.params.parse({ method: request.method, url: origin + request.url, headers, body })
        const answer = await send(() => ask(http, params, signal), { signal })
        reply.writeHead(answer.status, { ...answer.headers, connection: 'close' })
        // eslint-disable-next-line unicorn/prefer-uint8array-base64 -- Node 22 has no Uint8Array.fromBase64.
        reply.end(Buffer.from(answer.body, 'base64'))
        finish()
      } catch (error) {
        // Its own timeout closes the socket, and that alone would only say “Cancelled”.
        fail(stop.signal.aborted ? `It gave up before ${host} answered.` : (error as Error).message)
      }
    }

    const parser = createServer((request, reply) => { void forward(request, reply) })
    for (const event of ['clientError', 'connect', 'upgrade']) parser.on(event, () => fail())
    let timer: NodeJS.Timeout | undefined
    // Clients use the ordinary socket controls. The pipe lives for the whole handler, independently of ref().
    const same = () => socket
    const client = Object.assign(socket, {
      connecting: true, encrypted: secure, authorized: secure, alpnProtocol: false,
      getPeerCertificate: () => ({}), getSession: () => undefined, isSessionReused: () => false,
      ref: same, unref: same, setKeepAlive: same, setNoDelay: same,
      setTimeout(ms: number, done?: () => void) {
        clearTimeout(timer)
        if (ms > 0) timer = setTimeout(() => socket.emit('timeout'), ms).unref()
        if (done) socket.once('timeout', done)
        return socket
      },
    })
    socket.once('close', () => {
      clearTimeout(timer)
      stop.abort()
      server.destroy()
      if (!started) fail()
    })
    if (timeout) client.setTimeout(timeout)
    const listener = args.at(-1)
    if (typeof listener === 'function') socket.once(secure ? 'secureConnect' : 'connect', () => listener.call(socket))
    process.nextTick(() => {
      if (!signal || !port || 'socket' in options && options.socket) return fail()
      parser.emit('connection', server)
      // HTTP starts with the client. A bare socket waiting for a server greeting would otherwise hang until the deadline.
      if (!('method' in options)) {
        let wrote = false
        server.once('data', () => { wrote = true })
        void setImmediate().then(() => {
          if (!wrote && !started && !socket.destroyed) fail()
        })
      }
      client.connecting = false
      socket.emit('connect')
      if (secure) socket.emit('secureConnect')
      socket.emit('ready')
    })
    return client
  }

  function refuse(where: string) {
    const error = new Error(onlyHttp(where))
    failed ??= error
    return error
  }

  net.connect = net.createConnection = (...args: unknown[]) => connect(false, args) as unknown as net.Socket
  // http has already saved createConnection when it was imported above.
  Agent.prototype.createConnection = options => connect(false, [options])
  tls.connect = (...args: unknown[]) => connect(true, args) as unknown as tls.TLSSocket
  // Clients of other protocols look a name up first, each in its own way, or connect a socket of their own.
  for (const name of Object.keys(dns).filter(name => /^(?:lookup|resolve|reverse)/.test(name))) {
    Object.assign(dns, { [name]: (host: string, ...rest: unknown[]) => process.nextTick(rest.at(-1) as () => void, refuse(host)) })
    Object.assign(dns.promises, { [name]: (host: string) => Promise.reject(refuse(host)) })
  }
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const { host = 'localhost', port } = optionsOf(args)
    return this.destroy(refuse(`${host}:${port}`))
  }
  syncBuiltinESMExports()
  // With a body, fetch connects only after reading it. By then nothing knows the line that called it.
  const { fetch } = globalThis
  globalThis.fetch = async (...args) => {
    const call = new Error()
    try {
      return await fetch(...args)
    } catch (error) {
      if (failed && failed === (error as Error).cause) failed.stack += '\n' + call.stack
      throw error
    }
  }

  // Each process runs one handler. Include requests it started without awaiting, and keep a caught denial.
  async function run(signal: AbortSignal, work: () => unknown) {
    active = signal
    try {
      await work()
    } finally {
      // An agent with a connection limit can start the next request only after it has read this answer.
      do {
        await Promise.all(pending)
        await setImmediate()
      } while (pending.size)
      active = undefined
      if (failed) throw failed
    }
    return null
  }
  return [
    handle(runEnd, ({ handler, run: result }, { signal }) => {
      const end = extension.ends[handler]
      if (!end) throw new Error('There is no such run_end handler.')
      return run(signal, () => end(result))
    }),
  ]
}
