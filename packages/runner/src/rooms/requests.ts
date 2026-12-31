import type { Duplex } from 'node:stream'
import { elapsedMs } from '../clock.ts'

export type Exchange = {
  as: string
  method: string
  path: string
  started: number
  ended?: number
  destination?: string
  bytes: Buffer[]
  settled: Promise<void>
  status?: number
  streaming?: boolean
}

// The final answer. “103 Early Hints” can come before it
export function statusIn(bytes: Buffer) {
  const [, status] = /^HTTP\/1\.[01] (101|[2-5]\d\d)\b/m.exec(bytes.toString('latin1')) ?? []
  return status ? Number(status) : undefined
}

// Notes what goes over one connection, so that the runner can ask the very same again. A browser sends its next request
// there only after the answer to the last one. What comes before that belongs to the last one, such as a long body
export function watch(as: string, socket: Duplex, app: Duplex, exchanges: Set<Exchange>) {
  let current: Exchange | undefined
  let settle = () => {}
  socket.on('data', (bytes: Buffer) => {
    if (current?.status === 101) return
    if (!current || current.status) {
      const headers = bytes.toString('latin1', 0, 16_384).split('\r\n\r\n', 1)[0]!
      const [, method, path] = /^([A-Z]+) (\S+) HTTP\/1\.1\r\n/.exec(headers) ?? []
      if (!method || !path) return
      const destination = /^sec-fetch-dest:\s*(\S+)/im.exec(headers)?.[1]
      const { promise, resolve } = Promise.withResolvers<void>()
      const exchange: Exchange = { as, method, path, destination, started: elapsedMs(), bytes: [], settled: promise }
      settle = () => {
        exchange.ended ??= elapsedMs()
        resolve()
      }
      current = exchange
      exchanges.add(exchange)
    }
    current.bytes.push(bytes)
  })
  app.on('data', (bytes: Buffer) => {
    if (!current || current.status === 101) return
    // An earlier response can still be streaming during this action.
    if (current.status) {
      current.streaming = true
      // A body can end well after its headers. What still comes after two seconds is a stream. The next step doesn't go
      // back to its beginning, because in a few seconds it can't log again what it has logged in minutes
      if (elapsedMs() - current.started < 2000) current.ended = elapsedMs()
      exchanges.add(current)
      return
    }
    current.status = statusIn(bytes)
    if (current.status) settle()
  })
  // A page that is left cuts off its requests. The app can still be at work on them
  app.on('close', () => settle())
}
