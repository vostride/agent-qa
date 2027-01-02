import { addAbortListener } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import {
  type Client, type JSONRPCMessage, type PriorDiscovery, type Transport, SdkError, SdkErrorCode,
  deserializeMessage, isInitializeRequest, isJSONRPCRequest, isJSONRPCResultResponse, isSpecType, serializeMessage,
} from '@modelcontextprotocol/client'
import { Problem } from './problem.ts'

// A launch that fails and a server that has ended say why. That is already short and has no private values.
type Pipes = { input: Writable, output: Readable, problem(): string | undefined } & AsyncDisposable
export type Launch = (signal: AbortSignal) => Promise<Pipes>

// An older server can ask whether the client is still there, and the SDK answers. We do nothing else for a server.
export const unexpected = (message: JSONRPCMessage) => isJSONRPCRequest(message) && message.method !== 'ping'

// The SDK's StdioClientTransport would start a process on this computer. Only use the supplied pipes.
export async function stdio(launch: Launch, signal: AbortSignal, probe = false) {
  signal.throwIfAborted()
  let server: Pipes
  try { server = await launch(signal) } catch (error) { throw new Problem((error as Error).message, { cause: error }) }
  const { input, output } = server
  let pending = ''
  let bytes = 0
  let received = false
  let sent = false
  let legacy = false
  let closed = false
  let why: string | undefined
  function close() {
    if (closed) return
    closed = true
    pending = ''
    output.off('data', read)
    transport.onclose?.()
  }
  // ReadBuffer skips invalid JSON lines. A damaged answer must fail this call. But libraries such as dotenv
  // print lines of their own, so skip what doesn't even begin like a message.
  function read(chunk: string) {
    try {
      let start = 0
      while (start < chunk.length && !closed) {
        const end = chunk.indexOf('\n', start)
        const part = end < 0 ? chunk.slice(start) : chunk.slice(start, end)
        bytes += Buffer.byteLength(part)
        if (bytes > 8 * 1024 ** 2) {
          why = 'Its reply exceeds 8 MB.'
          return close()
        }
        pending += part
        received ||= pending.trimStart().startsWith('{')
        if (end < 0) return
        const line = pending.trimStart()
        pending = ''
        bytes = 0
        start = end + 1
        if (!line.startsWith('{')) continue
        const message = deserializeMessage(line)
        if (unexpected(message) || probe && isJSONRPCResultResponse(message) && !isSpecType.DiscoverResult(message.result)) return close()
        transport.onmessage?.(message)
      }
    } catch {
      why = 'A line in its output is not an MCP message.'
      close()
    }
  }
  function ended() {
    // Once we stop it ourselves, it only says that it was stopped.
    if (closed) return
    if (probe && sent && !received) legacy = true
    why = server.problem()
    close()
  }
  const transport: Transport = {
    async start() {
      signal.throwIfAborted()
      if (closed || output.destroyed || input.destroyed) throw new Error('The MCP pipes closed before startup.')
      input.on('error', close)
      output.setEncoding('utf8').on('error', close).once('end', ended).once('close', close).on('data', read)
    },
    async send(message) {
      signal.throwIfAborted()
      if (closed) throw new Error('The MCP server has stopped.')
      if (probe && isInitializeRequest(message)) {
        // Auto negotiation chose a legacy handshake. Save that handshake for a fresh server.
        legacy = true
        throw new Error('The MCP server needs initialization.')
      }
      sent = true
      await new Promise<void>((resolve, reject) => {
        input.write(serializeMessage(message), error => error ? reject(error) : resolve())
      })
    },
    async close() { close() },
  }
  return {
    transport,
    problem: () => why,
    needsInitialization: (error: unknown) => legacy || (!received && error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout),
    async [Symbol.asyncDispose]() {
      close()
      try {
        await server[Symbol.asyncDispose]()
      } finally {
        input.off('error', close)
        output.off('error', close).off('end', ended).off('close', close)
      }
    },
  }
}

export async function discover(client: Client, launch: Launch, signal: AbortSignal): Promise<PriorDiscovery> {
  await using probe = await stdio(launch, signal, true)
  using _stop = addAbortListener(signal, () => void probe.transport.close())
  try {
    await client.connect(probe.transport, { signal })
    const discover = client.getDiscoverResult()
    if (!discover) throw new Error('The MCP server did not answer discovery.')
    return { kind: 'modern', discover }
  } catch (error) {
    signal.throwIfAborted()
    if (probe.needsInitialization(error)) return { kind: 'legacy' }
    const why = probe.problem()
    throw why ? new Problem(why, { cause: error }) : error
  } finally {
    await client.close()
  }
}
