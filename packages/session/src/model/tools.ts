import { addAbortListener, once } from 'node:events'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler, McpServer, type CallToolResult, type ServerContext } from '@modelcontextprotocol/server'
import { Picture, type ToolResult } from '@vostride/protocol/session'
import { z } from 'zod'

export type { Picture, ToolResult } from '@vostride/protocol/session'

// This much reaches Claude whole. Beyond it Claude Code cuts the text, puts it into a file or drops the answer
const most = { answer: 16_000_000, description: 4096, refusal: 10_000, text: 25_000 }

export type Tool = {
  name: string
  description: string
  input: z.ZodObject<z.core.$ZodShape, z.core.$strict>
  together?: boolean
  call(input: Record<string, unknown>, about: { id: string; signal: AbortSignal }): Promise<ToolResult>
}
export type LostCall = { id: string; tool: string; reason: unknown }

// Claude Code parses what Claude wrote and prints it again, which rounds long numbers. As text they arrive whole.
const LongNumber = z.strictObject({ rawJSON: z.string().regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i) })
const withLongNumbers = (input: unknown) => JSON.parse(JSON.stringify(input), (_, value) => {
  const { data } = LongNumber.safeParse(value)
  return data ? JSON.rawJSON(data.rawJSON) : value
})

function fit(text: string, length: number) {
  if (text.length <= length) return text
  const note = `\n\nThis is only the beginning, because ${text.length} characters are too many for one answer. Ask for a smaller part, but do not repeat an action for it.`
  return text.slice(0, length - note.length) + note
}

function contentOf(result: ToolResult): CallToolResult {
  if ('refused' in result) return { content: [{ type: 'text', text: fit(result.refused, most.refusal) }], isError: true }
  const { text, pictures = [] } = result
  const wrong = pictures.find(picture => !Picture.safeParse(picture).success)
  if (wrong) throw new Error(`The picture is not ${wrong.mimeType}`)
  const content = [{ type: 'text' as const, text: fit(text, most.text) }, ...pictures.map((picture) => ({ type: 'image' as const, ...picture }))]
  if (JSON.stringify(content).length > most.answer) throw new Error('The pictures are too large for one answer')
  return { content }
}

export async function serveTools(tools: Tool[], { seconds, signal }: { seconds: number; signal: AbortSignal }) {
  const long = tools.find(({ description }) => description.length > most.description)
  if (long) throw new Error(`The description of ${long.name} has ${long.description.length} characters, and Claude Code reads only ${most.description}`)

  // With a fraction in its timeout, Claude Code leaves out the whole server and says nothing
  const limit = Math.ceil(seconds * 1000)
  const lost: LostCall[] = []
  async function answer(tool: Tool, input: Record<string, unknown>, { _meta, signal: gone }: ServerContext['mcpReq']): Promise<CallToolResult> {
    // Claude Code's own ID stays the same if a call ever arrives twice
    const id = String(_meta?.['claudecode/toolUseId'] ?? crypto.randomUUID())
    const over = AbortSignal.any([signal, gone, AbortSignal.timeout(limit)])
    const call = new AbortController()
    const { promise: ended, reject } = Promise.withResolvers<never>()
    try {
      over.throwIfAborted()
      // Only until the tool has answered, because the SDK aborts its signal after every answer too
      using _ = addAbortListener(over, () => {
        reject(over.reason)
        call.abort(over.reason)
      })
      return contentOf(await Promise.race([tool.call(input, { id, signal: call.signal }), ended]))
    } catch (reason) {
      lost.push({ id, tool: tool.name, reason })
      return { content: [{ type: 'text', text: 'This call got no answer. It may have done its work all the same, so do not repeat it.' }], isError: true }
    }
  }

  await using opened = new AsyncDisposableStack()
  const folder = opened.use(await mkdtempDisposable(join(tmpdir(), 'vostride-')))
  const token = crypto.randomUUID()
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: 'vostride', version: '1' })
      for (const tool of tools) {
        const { name, description } = tool
        const inputSchema = z.preprocess(withLongNumbers, tool.input)
        // Claude Code runs only those calls side by side that claim to change nothing
        const annotations = tool.together ? { readOnlyHint: true } : undefined
        server.registerTool(name, { description, inputSchema, annotations }, (input, { mcpReq }) => answer(tool, input, mcpReq))
      }
      return server
    },
    // An older client cancels with a second message, and that would not reach the call
    { legacy: 'reject' },
  )
  const handle = toNodeHandler(handler)
  // A connection that closes between two calls can take the next one with it, and Claude Code does not send it again
  const server = createServer({ keepAliveTimeout: 0 }, (request, response) => {
    if (request.headers.authorization === `Bearer ${token}`) void handle(request, response)
    else response.writeHead(401).end()
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  opened.use(server)
  opened.defer(() => server.closeAllConnections())
  const { port } = server.address() as AddressInfo
  // Claude Code starts to count a little earlier. With the same limit it would give up before it reads our answer
  const entry = { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` }, timeout: limit + 10_000 }
  await writeFile(join(folder.path, 'mcp.json'), JSON.stringify({ mcpServers: { vostride: entry } }), { mode: 0o600 })

  const open = opened.move()
  return { folder: folder.path, lost, [Symbol.asyncDispose]: () => open.disposeAsync() }
}
