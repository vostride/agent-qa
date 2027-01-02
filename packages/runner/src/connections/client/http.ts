import { isJSONRPCRequest, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { Problem } from './problem.ts'

type Endpoint = { endpoint: string, key?: string }

export function http({ endpoint, key }: Endpoint, signal: AbortSignal) {
  const target = new URL(endpoint)
  if (target.protocol !== 'https:' || target.username || target.password || target.hash) {
    throw new Problem('It needs an HTTPS address without credentials.')
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Problem('NODE_TLS_REJECT_UNAUTHORIZED=0 turns off the check of its certificate.')
  }
  const address = target.href
  const transport = new StreamableHTTPClientTransport(target, {
    requestInit: { redirect: 'error' },
    onInsufficientScope: 'throw',
    reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 0, initialReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    async fetch(url, init) {
      if (new URL(url).href !== address) throw new Error('The MCP address changed.')
      // The SDK asks an older server for a stream of messages that nobody requested. We take none of them, so answer
      // as a server without such a stream does.
      if (init?.method === 'GET') return new Response(null, { status: 405 })
      const headers = new Headers(init?.headers)
      if (key) headers.set('Authorization', `Bearer ${key}`)
      const signals = [signal]
      if (init?.signal) signals.push(init.signal)
      if (init?.method === 'DELETE') signals.push(AbortSignal.timeout(5000))
      // Fetch can send a POST again on HTTP 421. A stream can only be consumed once.
      const request = { ...init, headers, redirect: 'error' as const, signal: AbortSignal.any(signals), duplex: 'half' }
      if (typeof init?.body === 'string') {
        headers.set('content-length', String(Buffer.byteLength(init.body)))
        request.body = new Response(init.body).body
      }
      let reply
      try {
        reply = await fetch(address, request)
      } catch (error) {
        const { code, message } = ((error as Error).cause ?? {}) as Partial<NodeJS.ErrnoException>
        if (code) throw new Problem(`The request failed with ${code}.`, { cause: error })
        if (message === 'unexpected redirect') throw new Problem('It redirects to another address.', { cause: error })
        throw error
      }
      if (!reply.body) return reply
      // Count decompressed bytes, including chunked replies that have no Content-Length.
      let bytes = 0
      const body = reply.body.pipeThrough(new TransformStream({
        transform(chunk, output) {
          bytes += chunk.byteLength
          if (bytes > 8 * 1024 ** 2) throw new Problem('Its reply exceeds 8 MB.')
          output.enqueue(chunk)
        },
      }))
      return new Response(body, reply)
    },
  })
  const send = transport.send.bind(transport)
  transport.send = (message, options) => send(message, {
    ...options,
    // The SDK only reports that an event stream broke or ended without the answer, and the request would wait for a minute.
    // Nobody waits for this one once the answer has arrived.
    onRequestStreamEnd() {
      if (!isJSONRPCRequest(message)) return
      transport.onmessage?.({ jsonrpc: '2.0', id: message.id, error: { code: -32_000, message: 'The MCP reply ended early.' } })
    },
  })
  return transport
}
