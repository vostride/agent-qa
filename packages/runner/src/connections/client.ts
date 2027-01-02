import { addAbortListener } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { Client, type CallToolResult, type JsonSchemaType, type Tool, type Transport } from '@modelcontextprotocol/client'
import { http } from './client/http.ts'
import { Problem, reason } from './client/problem.ts'
import { schemas } from './client/schemas.ts'
import { discover, stdio, unexpected, type Launch } from './client/stdio.ts'

type Server = { endpoint: string, key?: string } | { launch: Launch }

function newClient(probe?: { timeoutMs: number }) {
  return new Client({ name: 'vostride', version: '0.4.0' }, {
    logger: {},
    jsonSchemaValidator: schemas,
    versionNegotiation: { mode: 'auto', probe },
    inputRequired: { autoFulfill: false },
  })
}

// The answer says what was wrong, in the words of the tool. Whoever prints the error does not print it.
export class ToolError extends Error {
  #answer: CallToolResult
  constructor(answer: CallToolResult) {
    super('The MCP tool reported an error.')
    this.#answer = answer
  }

  get answer() { return this.#answer }
}

// listTools() stops on a repeated cursor and returns what looks like a complete list.
// Ask for one page at a time without going through either of the SDK's caches.
async function pages<Page extends { nextCursor?: string }, Entry>(
  request: (params: { cursor?: string }) => Promise<Page>, entries: (page: Page) => Entry[], key: (entry: Entry) => string,
) {
  const found = new Map<string, Entry>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  for (let i = 0; i < 64; i++) {
    const page = await request(cursor === undefined ? {} : { cursor })
    for (const entry of entries(page)) {
      const name = key(entry)
      if (!name || found.has(name)) throw new Problem('An entry has no unique name.')
      found.set(name, entry)
    }
    cursor = page.nextCursor
    if (cursor === undefined) return found.values().toArray()
    if (cursors.has(cursor)) break
    cursors.add(cursor)
  }
  throw new Problem('The list did not end.')
}

export async function connect(server: Server, signal: AbortSignal) {
  let ended = (): string | undefined => undefined
  async function checked<T>(problem: string, work: () => Promise<T>) {
    signal.throwIfAborted()
    let why
    try {
      const value = await work()
      signal.throwIfAborted()
      return value
    } catch (error) { why = reason(error) ?? ended() }
    signal.throwIfAborted()
    throw new Error(why ? `${problem} ${why}` : problem)
  }

  return checked('Could not connect to the MCP server.', async () => {
    await using opened = new AsyncDisposableStack()
    const client = newClient()
    let transport: Transport
    let prior
    let remote
    if ('launch' in server) {
      prior = await discover(newClient({ timeoutMs: 10_000 }), server.launch, signal)
      const pipes = opened.use(await stdio(server.launch, signal))
      transport = pipes.transport
      ended = pipes.problem
    } else {
      remote = http(server, signal)
      transport = remote
    }
    opened.use(addAbortListener(signal, () => void transport.close()))
    opened.defer(() => client.close())
    signal.throwIfAborted()
    transport.onmessage = message => {
      if (unexpected(message)) void transport.close()
    }
    await client.connect(transport, { signal, prior })
    const capabilities = client.getServerCapabilities()
    if (!capabilities) throw new Error('The MCP server gave no capabilities.')
    if (remote?.sessionId) opened.defer(async () => {
      if (!signal.aborted) {
        try { await remote.terminateSession() } catch { /* The server may already have closed the session. */ }
      }
    })
    signal.throwIfAborted()

    const options = { signal, cacheMode: 'bypass' } as const
    const resources = opened.move()
    return {
      async list() {
        return checked('Could not list the MCP tools and resources.', async () => {
          if (!client.transport) throw new Error('The MCP connection is closed.')
          const tools = capabilities.tools ? await pages(
            params => client.request({ method: 'tools/list', params }, options), page => page.tools, tool => tool.name,
          ) : []
          const resources = capabilities.resources ? await pages(
            params => client.request({ method: 'resources/list', params }, options), page => page.resources, resource => resource.uri,
          ) : []
          return { tools, resources }
        })
      },
      async call(tool: string, args: Record<string, unknown>, toolDefinition: Tool) {
        const input = await checked('The arguments do not match the MCP tool definition.', async () => {
          // eslint-disable-next-line unicorn/prefer-structured-clone -- Check the JSON the peer will see. A clone keeps Infinity, JSON sends null.
          const input: Record<string, unknown> = JSON.parse(JSON.stringify(args))
          // The SDK would report an output schema that cannot be checked like an invalid result, although nothing was sent.
          if (toolDefinition.outputSchema) schemas.getValidator(toolDefinition.outputSchema as JsonSchemaType)
          if (!capabilities.tools || tool !== toolDefinition.name || !isDeepStrictEqual(input, args) ||
            !schemas.getValidator(toolDefinition.inputSchema as JsonSchemaType)(input).valid) {
            throw new Error('Invalid MCP arguments.')
          }
          return input
        })
        // Passing the definition also disables the SDK's automatic retry on header mismatch.
        const answer = await checked('The MCP server did not return a valid tool result.', () =>
          client.callTool({ name: tool, arguments: input }, { ...options, toolDefinition }))
        if (answer.isError) throw new ToolError(answer)
        return answer
      },
      async read(uri: string) {
        return checked('The MCP server did not return the requested resource.', async () => {
          if (!capabilities.resources) throw new Error('The MCP server has no resources.')
          const reply = await client.readResource({ uri }, options)
          if (reply.contents.some(part => part.uri !== uri)) throw new Error('The MCP resource address changed.')
          return reply
        })
      },
      [Symbol.asyncDispose]: () => resources.disposeAsync(),
    }
  })
}
