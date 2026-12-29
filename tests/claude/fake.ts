import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'

type Fields = Record<string, unknown>
type Call = { name: string; input: Fields; id: string }
type Reply = { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean }
type Script<Data> = (session: {
  system: string
  request: string
  args: string[]
  tools: string[]
  init(fields?: Fields): void
  call(name: string, input: Fields, id?: string, result?: Fields): Promise<Reply>
  batch(calls: Call[]): Promise<void>
  finish(answer?: unknown, fields?: Fields): void
  send(event: Fields): void
}, data: Data) => unknown

// Put PATH in the environment of the runner. The script runs in a separate process, with only its arguments in scope.
export async function fakeClaude<Data = undefined>(script: Script<Data>, data?: Data) {
  const folder = await mkdtempDisposable(join(tmpdir(), 'claude-'))
  const source = `#!/usr/bin/env node
import { run } from '${import.meta.url}'
await run(${script}, ${JSON.stringify(data)})
`
  await writeFile(join(folder.path, 'claude'), source, { mode: 0o700 })
  return { PATH: `${folder.path}:${process.env.PATH}`, [Symbol.asyncDispose]: folder.remove }
}

const model = 'claude-opus-5-6'
const send = (event: Fields) => process.stdout.write(JSON.stringify(event) + '\n')

export async function run<Data>(script: Script<Data>, data: Data) {
  const args = process.argv.slice(2)
  const system = args[args.indexOf('--system-prompt') + 1]!
  const request = await text(process.stdin)
  const structured = args.includes('--json-schema')
  const { url, headers, timeout } = JSON.parse(await readFile('mcp.json', 'utf8')).mcpServers.vostride
  const require = createRequire(new URL('../../packages/session/package.json', import.meta.url))
  const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client')
  const client = new Client({ name: 'claude', version: '1' }, { versionNegotiation: { mode: 'auto' } })
  await using opened = new AsyncDisposableStack()
  opened.defer(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  const tools: string[] = client.getServerCapabilities().tools ? (await client.listTools()).tools.map(({ name }: { name: string }) => name) : []
  const listed = tools.map((name) => `mcp__vostride__${name}`)
  if (structured) listed.push('StructuredOutput')
  let turns = 0

  function init(fields?: Fields) {
    send({ type: 'system', subtype: 'init', tools: listed, model, claude_code_version: '2.1.358', apiKeySource: 'none', ...fields })
  }
  function use(id: string, name: string, input: unknown) {
    turns++
    send({ type: 'assistant', message: { model, content: [{ type: 'tool_use', id, name, input }] } })
  }
  function result(id: string, fields: Fields) {
    send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, ...fields }] } })
  }
  async function execute({ name, input, id }: Call, fields?: Fields): Promise<Reply> {
    const reply: Reply = await client.callTool({ name, arguments: input, _meta: { 'claudecode/toolUseId': id } }, { timeout })
    result(id, { content: reply.content, is_error: reply.isError, ...fields })
    return reply
  }
  function call(name: string, input: Fields, id = `toolu_${turns + 1}`, fields?: Fields) {
    use(id, `mcp__vostride__${name}`, input)
    return execute({ name, input, id }, fields)
  }
  async function batch(calls: Call[]) {
    turns++
    const content = calls.map(({ name, input, id }) => ({ type: 'tool_use', name: `mcp__vostride__${name}`, input, id }))
    send({ type: 'assistant', message: { model, content } })
    for (const request of calls) await execute(request)
  }
  function finish(answer?: unknown, fields?: Fields) {
    if (structured && answer !== undefined) {
      use('output', 'StructuredOutput', answer)
      result('output', { content: 'Structured output received.' })
    } else {
      send({ type: 'assistant', message: { model, content: [{ type: 'text', text: 'Done.' }] } })
    }
    send({
      type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', stop_reason: structured ? 'tool_use' : 'end_turn',
      num_turns: turns + 1, usage: { input_tokens: 20, output_tokens: 8 }, structured_output: answer, ...fields,
    })
  }
  await script({ system, request, args, tools, init, call, batch, finish, send }, data)
}
