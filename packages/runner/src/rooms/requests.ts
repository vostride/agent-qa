import type { Duplex } from 'node:stream'
import { elapsedMs } from '../clock.ts'

export type Exchange = {
  as: string
  method: string
  path: string
  name?: string
  started: number
  mark: number
  ended?: number
  destination?: string
  bytes: Buffer[]
  settled: Promise<void>
  status?: number
  streaming?: boolean
}

const headerLimit = 64 * 1024
const statusLength = 'HTTP/1.1 200 '.length

// The final answer. “103 Early Hints” can come before it
export function statusIn(bytes: Buffer | string) {
  const text = typeof bytes === 'string' ? bytes : bytes.toString('latin1')
  const [, status] = /^HTTP\/1\.[01] (101|[2-5]\d\d)\b/m.exec(text) ?? []
  return status ? Number(status) : undefined
}

export type Request = {
  exchange: Exchange
  mode?: string
  action?: string
  upgrade?: boolean
  bodyAt?: number
  remaining?: number
}

function headers(request: Request, text: string) {
  const [, method, path] = /^([A-Z]+) (\S+) HTTP\/1\.1\r\n/.exec(text) ?? []
  if (!method || !path) return false
  const { exchange } = request
  exchange.method = method
  // A form without fields asks for “/list?”. URL.search leaves out such a question mark, and so do the addresses we compare.
  exchange.path = path.replace(/^([^?]*)\?$/, '$1')
  exchange.destination = /^sec-fetch-dest:[ \t]*(\S+)/im.exec(text)?.[1]
  request.mode = /^sec-fetch-mode:[ \t]*(\S+)/im.exec(text)?.[1]
  request.action = /^next-action:[ \t]*(\S+)/im.exec(text)?.[1]
  request.upgrade = /^upgrade:|^connection:.*\bupgrade\b/im.test(text)
  request.bodyAt = text.length
  const lengths = text.matchAll(/^content-length:[ \t]*(.*)$/gim)
  const length = lengths.next().value?.[1]?.trim() ?? '0'
  if (!/^transfer-encoding:/im.test(text) && lengths.next().done && /^\d+$/.test(length) && Number.isSafeInteger(Number(length))) {
    request.remaining = Number(length)
  }
  return true
}

// The proxy and the warning diagnosis need the very same request, even when only its last byte waits.
// Neither Chromium nor the request client pipelines requests on a connection.
export function requests(as: string, app: Duplex, exchanges?: Set<Exchange>, mark?: () => number) {
  let current: Request | undefined
  let head = ''
  let reply = ''
  let opaque = false
  let settle = () => {}
  // Keep only enough of an unfinished line for the status. Any number of interim headers can precede it.
  function status(bytes: Buffer) {
    let start = 0
    while (start < bytes.length) {
      const end = bytes.indexOf('\n', start)
      const until = end < 0 ? bytes.length : end
      reply += bytes.toString('latin1', start, Math.min(start + statusLength - reply.length, until))
      const code = statusIn(reply)
      if (code || end < 0) return code
      reply = ''
      start = end + 1
    }
  }

  function sent(bytes: Buffer) {
    if (opaque || current?.exchange.status === 101) return
    if (!current || (current.exchange.status && !current.remaining)) {
      const { promise, resolve } = Promise.withResolvers<void>()
      const exchange: Exchange = { as, method: '', path: '', started: elapsedMs(), mark: mark?.() ?? 0, bytes: [], settled: promise }
      // beginAction walks these in start order, even when another connection finishes its headers first.
      exchanges?.add(exchange)
      settle = () => {
        if (!exchange.method) exchanges?.delete(exchange)
        exchange.ended ??= elapsedMs()
        resolve()
      }
      current = { exchange }
      head = reply = ''
    }
    current.exchange.bytes.push(bytes)
    let count = bytes.length
    if (current.bodyAt === undefined) {
      const before = head.length
      head += bytes.toString('latin1', 0, headerLimit - before)
      const end = head.indexOf('\r\n\r\n', Math.max(0, before - 3))
      if (end < 0 && head.length < headerLimit) return current
      if (end < 0 || !headers(current, head.slice(0, end + 4))) {
        opaque = true
        settle()
        return
      }
      count -= end + 4 - before
      head = ''
    }
    if (current.remaining !== undefined) {
      current.remaining -= count
      if (current.remaining < 0) current.remaining = undefined
    }
    return current
  }
  app.on('data', (bytes: Buffer) => {
    const exchange = current?.exchange
    if (!exchange || exchange.status === 101 || opaque) return
    // An earlier response can still be streaming during this action.
    if (exchange.status) {
      exchange.streaming = true
      exchange.ended = elapsedMs()
      exchanges?.add(exchange)
      return
    }
    exchange.status = status(bytes)
    if (exchange.status) settle()
  })
  // A page that is left cuts off its requests. The app can still be at work on them
  app.once('end', () => settle())
  app.once('close', () => settle())
  return sent
}
