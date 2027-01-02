import { addAbortListener, once } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { z, type ZodType } from 'zod'
import { explain } from './base.ts'
import { parseMessage } from './json.ts'

const jsonrpc = z.literal('2.0')
const id = z.string()
const Failure = z.strictObject({ code: z.int(), message: z.string() })
type Failure = z.infer<typeof Failure>
const Call = z.strictObject({ jsonrpc, id, method: z.string(), params: z.unknown().optional() })

// JSON-RPC 2.0, one message on each line
export const Message = z.union([
  Call,
  z.strictObject({ jsonrpc, id, result: z.unknown() }),
  z.strictObject({ jsonrpc, id, error: Failure }),
  z.strictObject({ jsonrpc, method: z.literal('ready') }),
  z.strictObject({ jsonrpc, method: z.literal('cancel'), params: z.strictObject({ id }) }),
])

export const codes = { cancelled: -32800, closed: -32000, failed: -32603, unknownMethod: -32601, wrongParams: -32602 }
const cancelled = { code: codes.cancelled, message: 'Cancelled' }

export class TalkError extends Error {
  code: number
  constructor({ code, message }: Failure) {
    super(message)
    this.code = code
  }
}

type Method<Params extends ZodType, Result extends ZodType> = { method: string; params: Params; result: Result }
type Context = { id: string; signal: AbortSignal }
export type Handler = { method: string; params: ZodType; run(params: any, context: Context): unknown }
type Answer = { result: unknown } | { error: Failure }

export function handle<Params extends ZodType, Result extends ZodType>(
  { method, params }: Method<Params, Result>,
  run: (params: z.output<Params>, context: Context) => z.input<Result> | Promise<z.input<Result>>,
): Handler {
  return { method, params, run }
}

const encode = (message: object) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`

function decode(line: string) {
  try {
    return Message.parse(parseMessage(line))
  } catch {
    // Its error would quote the line, and that can hold anything
  }
}

type Ends = {
  input: Readable; output: Writable; handlers?: Handler[]; signal?: AbortSignal
  limits?: { bytes: number; calls: number }
  allow?: (method: string) => boolean
  onInvalid?: (why: string) => void
  // What the other side may hear of an error. Those of a browser can include cookies, even in the stack trace.
  tell?: (error: unknown) => string
}

// Runs at both ends. A call is sent at most once and settles exactly once, whatever becomes of the other side
export function talk({ input, output, handlers = [], signal, limits, allow, onInvalid, tell = () => 'Internal error' }: Ends) {
  const methods = new Map(handlers.map((handler) => [handler.method, handler]))
  const asked = new Map<string, (answer: Answer) => void>()
  const unsent = new Map<string, string>()
  const seen = new Set<string>()
  let idBytes = 0
  const working = new Map<string, { stop: AbortController; done: Promise<void> }>()
  let calls = 0
  let ready = false
  let over: Failure | undefined

  const max = limits?.bytes ?? Infinity
  const size = max % (1024 ** 2) === 0 ? `${max / 1024 ** 2} MB` : `${max} bytes`
  const tooLarge = `A message is larger than ${size}.`
  const tooMany = 'Too many calls are open at once.'

  function invalid(message: string) {
    if (over) return
    end({ code: codes.closed, message })
    if (limits) output.destroy()
    onInvalid?.(message)
  }

  function write(line: string) {
    if (limits) {
      const bytes = Buffer.byteLength(line) - 1
      if (bytes > max) return invalid(tooLarge)
      // A caller can keep asking without ever reading our replies.
      if (output.writableLength + bytes > max) return invalid('The other side is not reading its answers.')
    }
    output.write(line)
  }

  function settle(id: string, answer: Answer) {
    asked.get(id)?.(answer)
    asked.delete(id)
  }

  // A call in the stream's write buffer can no longer be cancelled before it runs.
  function sendCalls() {
    if (!ready) return
    for (const [id, line] of unsent) {
      if (output.writableNeedDrain) break
      unsent.delete(id)
      write(line)
    }
  }

  function end(reason: Failure) {
    if (over) return
    over = reason
    output.off('drain', sendCalls)
    unsent.clear()
    for (const id of asked.keys()) settle(id, { error: reason })
    for (const { stop } of working.values()) stop.abort()
    input.destroy()
    output.end()
  }

  async function call<Params extends ZodType, Result extends ZodType>(
    { method, result }: Method<Params, Result>,
    params: z.input<Params>,
    signal?: AbortSignal,
  ): Promise<z.output<Result>> {
    const failed = ({ code, message }: Failure) => new TalkError({ code, message: `${method}: ${message}` })
    if (signal?.aborted) throw failed(cancelled)
    if (over) throw failed(over)
    if (limits && asked.size >= limits.calls) throw failed({ code: codes.failed, message: tooMany })

    const id = String(++calls)
    const line = encode({ id, method, params })
    if (limits && Buffer.byteLength(line) - 1 > max) throw failed({ code: codes.failed, message: tooLarge })
    const { promise, resolve } = Promise.withResolvers<Answer>()
    asked.set(id, resolve)
    unsent.set(id, line)
    sendCalls()
    using _ = signal && addAbortListener(signal, () => {
      if (!asked.has(id)) return
      if (!unsent.delete(id)) write(encode({ method: 'cancel', params: { id } }))
      settle(id, { error: cancelled })
    })

    const answer = await promise
    if ('error' in answer) throw failed(answer.error)
    const { data, error } = result.safeParse(answer.result)
    if (error) throw failed({ code: codes.failed, message: `Invalid result\n${explain(error)}` })
    return data
  }

  async function work({ id, method, params }: z.infer<typeof Call>) {
    const respond = (answer: Answer) => {
      if (!over) write(encode({ id, ...answer }))
    }
    const stop = new AbortController()
    const { promise: done, resolve } = Promise.withResolvers<void>()
    working.set(id, { stop, done })
    try {
      const handler = methods.get(method)
      if (!handler || allow && !allow(method)) return respond({ error: { code: codes.unknownMethod, message: 'Method not found' } })
      const { data, error } = handler.params.safeParse(params)
      if (error) return respond({ error: { code: codes.wrongParams, message: `Invalid params\n${explain(error)}` } })
      const result = (await handler.run(data, { id, signal: stop.signal })) ?? null
      // Two replies may each fill a pipe. Count the waiting handler against the call limit until its reply fits.
      while (limits && output.writableNeedDrain) await once(output, 'drain', { signal: stop.signal })
      respond({ result })
    } catch (error) {
      respond({ error: stop.signal.aborted ? cancelled : { code: codes.failed, message: tell(error) } })
    } finally {
      working.delete(id)
      resolve()
    }
  }

  function receive(line: string) {
    if (over) return
    const message = decode(line)
    if (!message) return invalid('The other side sent a line that is no message')
    if (!('method' in message)) return settle(message.id, message)
    if ('id' in message) {
      if (seen.has(message.id)) return invalid('The other side sent a call twice')
      if (limits) {
        if (working.size >= limits.calls) return invalid(tooMany)
        // Remember even completed IDs to prevent a second execution, but bound the set and its strings.
        idBytes += Buffer.byteLength(message.id)
        if (idBytes > max || seen.size >= 65_536) return invalid('The other side sent too many call IDs.')
      }
      seen.add(message.id)
      return void work(message)
    }
    if (message.method === 'cancel') return working.get(message.params.id)?.stop.abort()
    ready = true
    sendCalls()
  }

  async function listen() {
    using _ = signal && addAbortListener(signal, () => end(cancelled))
    output.on('drain', sendCalls)
    // If nobody reads it any more, the input ends too, and what still comes in until then counts
    const written = Promise.allSettled([finished(output, { readable: false })])
    // Count bytes before decoding. A split character belongs to the same line, even one byte at a time.
    let rest = Buffer.alloc(0)
    let used = 0
    input.on('data', (chunk: Buffer) => {
      for (let start = 0; start < chunk.length && !over;) {
        const newline = chunk.indexOf(10, start)
        const stop = newline < 0 ? chunk.length : newline
        const length = used + stop - start
        if (length > max) return invalid(tooLarge)
        if (!used && newline >= 0) receive(chunk.toString('utf8', start, stop))
        else {
          if (length > rest.length) {
            const larger = Buffer.allocUnsafe(Math.min(max, Math.max(length, rest.length * 2, 4096)))
            rest.copy(larger, 0, 0, used)
            rest = larger
          }
          chunk.copy(rest, used, start, stop)
          used = length
          if (newline < 0) return
          receive(rest.toString('utf8', 0, used))
          used = 0
        }
        start = stop + 1
      }
    })
    await Promise.allSettled([finished(input, { writable: false })])
    if (used && limits) invalid('The other side sent only part of a message.')
    end({ code: codes.closed, message: 'The other side has ended' })
    await Promise.all([written, ...working.values().map(({ done }) => done)])
  }

  // Everything is written and every handler has ended
  const closed = listen()
  write(encode({ method: 'ready' }))

  function close() {
    end({ code: codes.closed, message: 'The connection is closed' })
    return closed
  }

  return { call, close, closed }
}
export type Peer = ReturnType<typeof talk>
