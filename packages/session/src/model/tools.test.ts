import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { Actions } from '@vostride/protocol/cases'
import { describe, expect, test } from 'vitest'
import { z } from 'zod'
import { serveTools, type Tool, type ToolResult } from './tools.ts'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const jpeg = '/9j/4AAQSkZJRgABAQEASABIAAD/2Q=='

const look = (call: Tool['call']): Tool => ({ name: 'look', description: 'Shows a page of the notes.', input: z.strictObject({ page: z.string() }), call })
const count = (call: Tool['call']): Tool => ({ name: 'count', description: 'Counts what is left in the shop.', input: z.strictObject({ of: z.enum(['ink', 'paper']) }), call })

// Its calls stay open until they are stopped, and then fail with a reason of their own
function slow() {
  const { promise: began, resolve } = Promise.withResolvers<AbortSignal>()
  const call: Tool['call'] = (_, { signal }) => {
    const { promise, reject } = Promise.withResolvers<never>()
    signal.addEventListener('abort', () => reject(new Error('The page was closed')))
    resolve(signal)
    return promise
  }
  return { began, call }
}

const entryOf = async (folder: string) => JSON.parse(await readFile(join(folder, 'mcp.json'), 'utf8')).mcpServers.vostride

async function session(tools: Tool[], { seconds = 90, signal = new AbortController().signal } = {}) {
  await using opened = new AsyncDisposableStack()
  const served = opened.use(await serveTools(tools, { seconds, signal }))
  const { url, headers, timeout } = await entryOf(served.folder)
  const client = opened.adopt(new Client({ name: 'notes', version: '1' }, { versionNegotiation: { mode: 'auto' } }), (client) => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  const open = opened.move()
  return {
    ...served, client,
    close: () => served[Symbol.asyncDispose](),
    // Like Claude Code, it gives up by itself after the time in the file
    call: (name: string, input: Record<string, unknown>, options?: { signal: AbortSignal }) => client.callTool({ name, arguments: input }, { timeout, ...options }),
    [Symbol.asyncDispose]: () => open.disposeAsync(),
  }
}

const soon = { timeout: 10_000 }
const says = (text: unknown) => ({ content: [{ type: 'text', text }] })

describe.concurrent('tools for one session', () => {
  // Claude Code parses what Claude wrote and prints the numbers again before it calls a tool.
  test('an ID that has lost digits on its way is refused at its field, and as text it arrives whole', async () => {
    const received: string[] = []
    await using shop = await session([{
      name: 'act', description: 'Try the steps.', input: z.strictObject({ steps: Actions }),
      call: async input => ({ text: `${received.push(JSON.stringify(input.steps))}` }),
    }])
    const post = (body: unknown, form?: true) =>
      shop.call('act', { steps: [{ as: 'visitor', do: 'request', method: 'POST', path: '/ink', body, form }] })
    for (const refused of [await post(JSON.parse('{"jars":[{"pin":8012345678901234567}]}')), await post(JSON.parse('{"pin":8012345678901234567}'), true)]) {
      expect(refused).toMatchObject({ ...says(expect.stringMatching(/steps\.0\.body\..*pin: .*lose digits.*rawJSON/)), isError: true })
      expect(JSON.stringify(refused)).not.toContain('80123456789')
    }
    const pin = { rawJSON: '8012345678901234567' }
    await post({ jars: [{ pin }, { pin: { rawJSON: '8012345678901234568' } }], price: { rawJSON: '-1.000000000000000001' }, ink: 9007199254740991, note: { rawJSON: '7 jars' } })
    await post({ pin }, true)
    expect(received).toEqual([
      expect.stringContaining('"body":{"jars":[{"pin":8012345678901234567},{"pin":8012345678901234568}],"price":-1.000000000000000001,"ink":9007199254740991,"note":{"rawJSON":"7 jars"}}'),
      expect.stringContaining('"body":{"pin":8012345678901234567},"form":true'),
    ])
    expect(shop.lost).toEqual([])
  })

  test('two sessions use their own tools at once, and one goes on when the other is closed', async () => {
    await using notes = await session([look(async ({ page }) => ({ text: `${page}: 3 lines` }))])
    await using shop = await session([count(async ({ of }) => ({ text: `7 of ${of}` }))])
    const both = await Promise.all([notes.call('look', { page: 'Ink' }), shop.call('count', { of: 'paper' })])
    expect(both).toMatchObject([says('Ink: 3 lines'), says('7 of paper')])
    await expect(notes.call('count', { of: 'paper' })).rejects.toThrow('count')

    await shop.close()
    await expect(shop.call('count', { of: 'ink' })).rejects.toThrow()
    expect(await notes.call('look', { page: 'Paper' })).toMatchObject(says('Paper: 3 lines'))
  })

  test('a tool is listed as it was given, without a hint that its calls may be repeated', async () => {
    await using shop = await session([count(async () => ({ text: '7' }))])
    const { tools } = await shop.client.listTools()
    expect(tools).toEqual([{
      name: 'count', description: 'Counts what is left in the shop.',
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
        properties: { of: { type: 'string', enum: ['ink', 'paper'] } }, required: ['of'], additionalProperties: false,
      },
    }])
  })

  test('only a tool whose calls may overlap says that it changes nothing', async () => {
    await using shop = await session([count(async () => ({ text: '7' })), { ...look(async () => ({ text: 'Ink' })), together: true }])
    const { tools } = await shop.client.listTools()
    expect(tools.map(({ name, annotations }) => [name, annotations])).toEqual([['count', undefined], ['look', { readOnlyHint: true }]])
  })

  test('only the token of a session opens it', async () => {
    await using notes = await session([look(async () => ({ text: 'Ink' }))])
    await using shop = await session([count(async () => ({ text: '7' }))])
    const { url } = await entryOf(notes.folder)
    const { headers } = await entryOf(shop.folder)
    expect(new URL(url).hostname).toBe('127.0.0.1')
    for (const wrong of [{}, headers, { Authorization: 'Bearer ' }]) {
      const answer = await fetch(url, { method: 'POST', headers: { ...wrong, 'Content-Type': 'application/json' }, body: '{}' })
      expect([answer.status, await answer.text()]).toEqual([401, ''])
    }
  })

  test('a client that is too old to cancel its calls gets no tools', async () => {
    await using notes = await session([look(async () => ({ text: 'Ink' }))])
    const { url, headers } = await entryOf(notes.folder)
    const old = new Client({ name: 'notes', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
    await expect(old.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))).rejects.toThrow()
  })

  test.each([
    ['a missing field', {}, 'page'],
    ['a wrong type', { page: 7 }, 'page'],
    ['an unknown field', { page: 'Ink', colour: 'blue' }, 'colour'],
  ])('%s comes back with its name and never reaches the tool', async (_, input, name) => {
    let calls = 0
    await using notes = await session([look(async () => ({ text: `${++calls}` }))])
    expect(await notes.call('look', input)).toMatchObject({ ...says(expect.stringContaining(name)), isError: true })
    expect([calls, notes.lost]).toEqual([0, []])
  })

  test('pictures arrive whole, and a refusal arrives as an error that says why', async () => {
    const pictures = [{ mimeType: 'image/png' as const, data: png }, { mimeType: 'image/jpeg' as const, data: jpeg }]
    await using notes = await session([look(async ({ page }) => page === 'Ink' ? { text: 'Two pictures', pictures } : { refused: 'There is no such page.' })])
    const { content } = await notes.call('look', { page: 'Ink' })
    expect(content).toEqual([{ type: 'text', text: 'Two pictures' }, ...pictures.map((picture) => ({ type: 'image', ...picture }))])
    expect(await notes.call('look', { page: 'Pencil' })).toMatchObject({ ...says('There is no such page.'), isError: true })
    expect(notes.lost).toEqual([])
  })

  test.each([
    ['a path', { mimeType: 'image/png' as const, data: '/tmp/notes/ink.png' }],
    ['a picture of another kind', { mimeType: 'image/jpeg' as const, data: png }],
    ['a picture that is too large', { mimeType: 'image/png' as const, data: png + 'A'.repeat(16_000_000) }],
  ])('%s is a lost call and never an answer', async (_, picture) => {
    await using notes = await session([look(async () => ({ text: 'See the picture', pictures: [picture] }))])
    expect(await notes.call('look', { page: 'Ink' })).toMatchObject({ content: [{ type: 'text', text: expect.not.stringContaining('ink.png') }], isError: true })
    expect(notes.lost).toMatchObject([{ tool: 'look', reason: expect.any(Error) }])
  })

  test.each([
    ['text', 25_000, (text: string): ToolResult => ({ text })],
    ['refusal', 10_000, (refused: string): ToolResult => ({ refused })],
  ])('a longer %s than %i characters is cut and asks for a smaller part', async (_, length, result) => {
    await using notes = await session([look(async ({ page }) => result(`${page}`))])
    const longest = 'x'.repeat(length)
    expect(await notes.call('look', { page: longest })).toMatchObject(says(longest))
    const { content: [cut] } = await notes.call('look', { page: `${longest}y` })
    expect(cut).toEqual({ type: 'text', text: expect.stringMatching(new RegExp(`^x+\n\nThis is only the beginning, because ${length + 1} .+ smaller part`)) })
    expect(cut).toHaveProperty('text.length', length)
  })

  test('any time limit becomes whole milliseconds', async () => {
    await using notes = await serveTools([look(async () => ({ text: 'Ink' }))], { seconds: 12.34567, signal: new AbortController().signal })
    expect(await entryOf(notes.folder)).toMatchObject({ timeout: 22_346 })
  })

  test('the time limit stops one call, and the client reads that before it gives up by itself', async () => {
    const { began, call } = slow()
    await using shop = await session([look(call), count(async () => ({ text: '7' }))], { seconds: 0.05 })
    const answer = await shop.call('look', { page: 'Ink' })
    const signal = await began
    expect(answer).toMatchObject({ ...says(expect.stringContaining('do not repeat')), isError: true })
    expect(signal.aborted).toBe(true)
    expect(signal.reason).toMatchObject({ name: 'TimeoutError' })
    expect(shop.lost).toMatchObject([{ tool: 'look', reason: signal.reason }])
    expect(await shop.call('count', { of: 'ink' })).toMatchObject(says('7'))
  })

  test('a description that would be cut stops the start', async () => {
    const tool = { ...look(async () => ({ text: '' })), description: 'x'.repeat(4097) }
    await expect(serveTools([tool], { seconds: 90, signal: new AbortController().signal })).rejects.toThrow('look has 4097 characters')
  })

  test('a cancelled call stops its tool and no other', async ({ expect }) => {
    const { began, call } = slow()
    const { promise: sum, resolve } = Promise.withResolvers<ToolResult>()
    await using shop = await session([look(call), count(() => sum)])
    const cancel = new AbortController()
    const cancelled = shop.call('look', { page: 'Ink' }, { signal: cancel.signal })
    const counted = shop.call('count', { of: 'ink' })
    const signal = await began
    expect(signal.aborted).toBe(false)
    cancel.abort()
    await expect(cancelled).rejects.toThrow()
    await expect.poll(() => shop.lost, soon).toHaveLength(1)
    expect(signal.aborted).toBe(true)
    expect(shop.lost).toMatchObject([{ tool: 'look', reason: signal.reason }])

    resolve({ text: '7' })
    expect(await counted).toMatchObject(says('7'))
    expect(shop.lost).toHaveLength(1)
  })

  test('a finished call stays finished when everything closes', async () => {
    const signals: AbortSignal[] = []
    await using notes = await session([look(async (_, { signal }) => ({ text: `${signals.push(signal)}` }))])
    expect(await notes.call('look', { page: 'Ink' })).toMatchObject(says('1'))
    await notes.close()
    expect(signals.map(({ aborted }) => aborted)).toEqual([false])
    expect(notes.lost).toEqual([])
  })

  test('the end of the run ends an open call with its own reason, and no other begins', async () => {
    const run = new AbortController()
    const { began, call } = slow()
    let counted = 0
    await using shop = await session([look(call), count(async () => ({ text: `${++counted}` }))], { signal: run.signal })
    const open = shop.call('look', { page: 'Ink' })
    await began
    const reason = new Error('Ten minutes are over')
    run.abort(reason)
    expect(await open).toMatchObject({ isError: true })
    expect(await shop.call('count', { of: 'ink' })).toMatchObject({ isError: true })
    expect(shop.lost).toMatchObject([{ tool: 'look', reason }, { tool: 'count', reason }])
    expect(counted).toBe(0)
  })

  test.each([
    ['fails', async () => { throw new Error('ENOENT: /srv/notes/ink.txt') }],
    ['fails at once', () => { throw new Error('ENOENT: /srv/notes/ink.txt') }],
  ])('a tool that %s keeps the reason here and asks not to repeat the call', async (_, call) => {
    const run = new AbortController()
    await using notes = await session([look(call)], { signal: run.signal })
    const answer = await notes.call('look', { page: 'Ink' })
    expect(answer).toMatchObject({ ...says(expect.stringContaining('do not repeat')), isError: true })
    expect(JSON.stringify(answer)).not.toContain('ink.txt')
    expect(notes.lost).toEqual([{ id: expect.any(String), tool: 'look', reason: new Error('ENOENT: /srv/notes/ink.txt') }])
    run.abort()
  })

  test('a call keeps the ID from Claude Code, and every other call gets its own', async () => {
    const ids: string[] = []
    await using notes = await session([look(async (_, { id }) => ({ text: `${ids.push(id)}` }))])
    const twice = { _meta: { 'claudecode/toolUseId': 'toolu_ink' } }
    for (const more of [twice, twice, {}, {}]) await notes.client.callTool({ name: 'look', arguments: { page: 'Ink' }, ...more })
    expect(ids.slice(0, 2)).toEqual(['toolu_ink', 'toolu_ink'])
    expect(new Set(ids).size).toBe(3)
  })

  test('only this user can read the token, and closing leaves nothing behind, also during a call', async () => {
    const { began, call } = slow()
    await using notes = await session([look(call)])
    const file = join(notes.folder, 'mcp.json')
    const modes = await Promise.all([notes.folder, file].map(async (path) => (await stat(path)).mode & 0o777))
    expect(modes).toEqual([0o700, 0o600])
    const { url, ...entry } = await entryOf(notes.folder)
    expect(entry).toMatchObject({ type: 'http', timeout: 100_000 })

    const open = expect(notes.call('look', { page: 'Ink' })).rejects.toThrow()
    const signal = await began
    await notes.close()
    await open
    expect(signal.aborted).toBe(true)
    expect(notes.lost).toHaveLength(1)
    await expect(stat(notes.folder)).rejects.toThrow('ENOENT')
    await expect(fetch(url)).rejects.toThrow()
  })

  test('a program that is killed during a call stops the tool, and the session can go on', async ({ expect }) => {
    const { began, call } = slow()
    await using notes = await session([look(call), count(async () => ({ text: '7' }))])
    const program = `
      import { readFile } from 'node:fs/promises'
      import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
      const { url, headers } = JSON.parse(await readFile(process.argv[1], 'utf8')).mcpServers.vostride
      const client = new Client({ name: 'notes', version: '1' }, { versionNegotiation: { mode: 'auto' } })
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
      await client.callTool({ name: 'look', arguments: { page: 'Ink' } })`
    const child = spawn(process.execPath, ['--input-type=module', '--eval', program, join(notes.folder, 'mcp.json')], { cwd: import.meta.dirname, stdio: 'inherit' })
    const signal = await began
    child.kill('SIGKILL')
    await once(child, 'close')
    await expect.poll(() => notes.lost, soon).toHaveLength(1)
    expect(signal.aborted).toBe(true)
    expect(await notes.call('count', { of: 'ink' })).toMatchObject(says('7'))
  })
})
