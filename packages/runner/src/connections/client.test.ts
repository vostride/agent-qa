import { spawn } from 'node:child_process'
import { getEventListeners, once } from 'node:events'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { inspect } from 'node:util'
import { expect, test, vi } from 'vitest'
import type { Handler } from '../../../../tests/connections/peer.ts'
import { server } from '../../../../tests/connections/servers.ts'
import { connect, ToolError } from './client.ts'
import { review } from './grants.ts'

const signal = new AbortController().signal
const uri = 'book://shelf/maps'

function at(peer: Awaited<ReturnType<typeof server>>, path: string) {
  return { endpoint: new URL(path, peer.endpoint).href, key: peer.key }
}

const library: Handler = ({ method, path, params, authorized }, previous) => {
  const cache = { ttlMs: 60_000, cacheScope: 'private' }
  const capabilities = path === '/manual' ? { resources: {} } : { tools: {}, resources: {} }
  if (method === 'server/discover') {
    if (path === '/old') return { error: { code: -32601, message: 'No such method' } }
    if (path === '/exit') return 'disconnect'
    if (path === '/silent') return 'wait'
    return { result: { ...cache, supportedVersions: ['2026-07-28'], capabilities } }
  }
  if (method === 'initialize') return {
    headers: { 'mcp-session-id': 'catalogue' },
    result: { protocolVersion: '2025-11-25', serverInfo: { name: 'Library', version: '1' }, capabilities },
  }
  if (method === 'notifications/initialized') return authorized ? { status: 202, raw: '' } : 'wait'
  if (method === 'DELETE') return { status: 204, raw: '' }

  const name = path === '/stock' ? 'item' : 'topic'
  // Both servers escape punctuation. The second also needs Unicode letter matching.
  const pattern = name === 'item' ? '^[a-z]+(\\-[a-z]+)*$' : '^[\\p{L}\\_]+$'
  const field = { type: 'string', minLength: 2, pattern, format: 'library-number' }
  const inputSchema = { type: 'object', properties: { [name]: field }, required: [name], additionalProperties: false }
  const outputSchema = { type: 'object', properties: { value: field }, required: ['value'] }
  const earlier = previous.filter(entry => entry.method === method && entry.path === path)
  if (method === 'tools/list') {
    const tool = { name: 'lookup', inputSchema, outputSchema }
    return params.cursor === 'more'
      ? { result: { ...cache, tools: [tool] } }
      : { result: { ...cache, tools: [{ name: 'edition' + earlier.length, inputSchema }], nextCursor: 'more' } }
  }
  if (method === 'resources/list') {
    const resource = { uri: 'book://shelf/maps', name: 'Maps', mimeType: 'text/plain' }
    return params.cursor ? { result: { ...cache, resources: [resource] } } : { result: { ...cache, resources: [], nextCursor: 'second' } }
  }
  if (method === 'resources/read') {
    return { result: { ...cache, contents: [{ uri: params.uri, text: 'Page ' + (earlier.length + 1) }] } }
  }
  const value = params.arguments?.[name]
  return { result: { content: [{ type: 'text', text: value }], structuredContent: { value } } }
}

test('two servers list the same name on a second page and receive only their own arguments', async () => {
  await using stock = await server(library)
  await using books = await server(library)
  using _stock = stock.trust()
  using _books = books.trust()
  await using a = await connect(at(stock, '/stock'), signal)
  await using b = await connect(books, signal)
  const [first, second] = await Promise.all([a.list(), b.list()])
  expect(first.tools.map(tool => tool.name)).toEqual(['edition0', 'lookup'])
  expect(second.tools.map(tool => tool.name)).toEqual(['edition0', 'lookup'])
  const item = first.tools[1]!
  const topic = second.tools[1]!
  await expect(a.call('lookup', { topic: 'maps' }, item)).rejects.toThrow('arguments')
  await expect(b.call('lookup', { item: 'ink' }, topic)).rejects.toThrow('arguments')
  await expect(a.call('lookup', { item: 'i' }, item)).rejects.toThrow('arguments')
  await expect(a.call('lookup', { item: 'ink_pot' }, item)).rejects.toThrow('arguments')
  await expect(b.call('lookup', { topic: 'p{}' }, topic)).rejects.toThrow('arguments')
  await expect(a.call('other', { item: 'ink' }, item)).rejects.toThrow('arguments')
  await expect(a.call('lookup', { item: 'ink-pot' }, item)).resolves.toMatchObject({ structuredContent: { value: 'ink-pot' } })
  await expect(b.call('lookup', { topic: 'São_Paulo' }, topic)).resolves.toMatchObject({ structuredContent: { value: 'São_Paulo' } })
  expect((await b.list()).tools[0]!.name).toBe('edition2')
  await using fresh = await connect(books, signal)
  expect((await fresh.list()).tools[0]!.name).toBe('edition4')
  for (const peer of [stock, books]) {
    const requests = await peer.requests()
    expect(requests.every(request => request.authorized)).toBe(true)
    expect(requests.filter(request => request.method === 'tools/call')).toHaveLength(1)
  }
})

test('a manual has no tools, lists two pages and serves the exact resource anew each time', async () => {
  await using books = await server(library)
  using _trust = books.trust()
  await using client = await connect(at(books, '/manual'), signal)
  expect(await client.list()).toMatchObject({ tools: [], resources: [{ uri, name: 'Maps' }] })
  expect((await client.read(uri)).contents).toEqual([{ uri, text: 'Page 1' }])
  expect((await client.read(uri)).contents).toEqual([{ uri, text: 'Page 2' }])
  expect((await books.requests()).map(request => request.method)).toEqual([
    'server/discover', 'resources/list', 'resources/list', 'resources/read', 'resources/read',
  ])
})

test('only a trusted HTTPS endpoint gets the key and a stateful session closes without logging private fields', async () => {
  await using books = await server(library)
  const address = at(books, '/old')
  await expect(connect({ ...address, endpoint: address.endpoint.replace('https:', 'http:') }, signal)).rejects.toThrow(/connect.* HTTPS/)
  await expect(connect(address, signal)).rejects.toThrow(/connect.* DEPTH_ZERO_SELF_SIGNED_CERT\.$/)
  vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0')
  await expect(connect(address, signal)).rejects.toThrow(/connect.* NODE_TLS_REJECT_UNAUTHORIZED=0/)
  vi.unstubAllEnvs()
  expect(await books.requests()).toEqual([])

  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { text } from 'node:stream/consumers'
    import { connect } from './packages/runner/src/connections/client.ts'
    const address = JSON.parse(await text(process.stdin))
    await using client = await connect(address, new AbortController().signal)
    const { tools } = await client.list()
    await client.call('lookup', { topic: 'maps' }, tools[1])
  `], { env: { NODE_EXTRA_CA_CERTS: books.certificate }, signal: AbortSignal.timeout(30_000) })
  child.stdin.end(JSON.stringify(address))
  const [[code], out, err] = await Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)])
  expect({ code, out, err }).toEqual({ code: 0, out: '', err: '' })
  const requests = await books.requests()
  expect(requests.every(entry => entry.path === '/old' && entry.authorized)).toBe(true)
  expect(requests.map(entry => entry.method)).toEqual([
    'server/discover', 'initialize', 'notifications/initialized', 'tools/list', 'tools/list',
    'resources/list', 'resources/list', 'tools/call', 'DELETE',
  ])
})

// Libraries such as dotenv print on the same pipe.
async function* withOwnLines(output: Readable) {
  yield '[shelf@2.1.0] found 2 books\n\n'
  yield* output
}

test.each(['/library', '/old', '/exit', '/silent'])('stdio %s disposes discovery before launching a separate session', async path => {
  await using books = await server(library)
  const events: string[] = []
  async function launch() {
    const pipe = books.pipe(path)
    events.push('open')
    return {
      ...pipe,
      output: Readable.from(withOwnLines(pipe.output), { objectMode: false }),
      async [Symbol.asyncDispose]() {
        await pipe[Symbol.asyncDispose]()
        events.push('closed')
      },
    }
  }
  {
    await using client = await connect({ launch }, signal)
    expect(events).toEqual(['open', 'closed', 'open'])
    const { tools, resources } = await client.list()
    expect(resources.map(entry => entry.uri)).toEqual([uri])
    await expect(client.call('lookup', { item: 'maps' }, tools[1]!)).rejects.toThrow('arguments')
    expect((await client.call('lookup', { topic: 'maps' }, tools[1]!)).structuredContent).toEqual({ value: 'maps' })
    expect((await client.read(uri)).contents).toEqual([{ uri, text: 'Page 1' }])
  }
  expect(events).toEqual(['open', 'closed', 'open', 'closed'])
  const requests = await books.requests()
  expect(requests.map(request => request.method)).toEqual([
    'server/discover', ...path === '/library' ? [] : ['initialize', 'notifications/initialized'],
    'tools/list', 'tools/list', 'resources/list', 'resources/list', 'tools/call', 'resources/read',
  ])
})

const replies: Handler = ({ method, path, id, params }) => {
  const cache = { ttlMs: 60_000, cacheScope: 'private' }
  const target = { type: 'object', properties: { shelf: { type: 'string', 'x-mcp-header': 'shelf' } }, required: ['shelf'] }
  const schema = { type: 'object', required: ['count'], properties: { count: { type: 'integer' } } }
  const invalid = { type: 'object', properties: { privateField: { type: 'wrong' } } }
  if (path === '/moved') return { status: 307, headers: { location: '/elsewhere' } }
  if (method === 'server/discover') {
    if (path === '/quiet') return 'wait'
    if (path === '/malformed') return { raw: '{not JSON' }
    if (path === '/unexpected') return { result: {} }
    return { result: { ...cache, supportedVersions: ['2026-07-28'], capabilities: { tools: {}, resources: {} } } }
  }
  if (method === 'tools/list') {
    const tools = [{
      name: 'save', inputSchema: path === '/bad-input' ? invalid : target,
      outputSchema: path === '/bad-output' ? invalid : schema,
    }]
    if (path === '/cycle') return { result: { ...cache, tools: [], nextCursor: 'again' } }
    if (path === '/duplicate') return { result: { ...cache, tools: [...tools, ...tools] } }
    if (path === '/endless') return { result: { ...cache, tools: [], nextCursor: String(Number(params.cursor ?? 0) + 1) } }
    return { result: { ...cache, tools } }
  }
  if (method === 'resources/list') {
    if (path === '/resources') return { result: { ...cache, resources: [], nextCursor: 'loop' } }
    return { result: { ...cache, resources: [] } }
  }
  if (method === 'resources/read') return { result: {
    ...cache, contents: [{ uri: params.uri, text: 'Page 1' }, { uri: 'book://other', text: 'Unauthorised' }],
  } }
  const ok = { content: [{ type: 'text', text: 'Saved' }], structuredContent: { count: 1 } }
  const message = 'summer-book and private details'
  const events = { headers: { 'content-type': 'text/event-stream' } }
  switch (path) {
    case '/307':
    case '/308': return { status: Number(path.slice(1)), headers: { location: '/elsewhere' } }
    case '/401': return { status: 401, headers: { 'www-authenticate': 'Bearer' }, raw: message }
    case '/421':
    case '/503': return { status: Number(path.slice(1)), raw: message }
    case '/403': return { status: 403, headers: { 'www-authenticate': 'Bearer error="insufficient_scope", scope="other"' } }
    case '/lost': return 'disconnect'
    case '/wait': return 'wait'
    case '/mismatch': return { error: { code: -32020, message } }
    case '/input': return { result: { resultType: 'input_required', requestState: 'more' } }
    case '/json': return { raw: '{' + message }
    case '/tool': return { result: { isError: true, content: [{ type: 'text', text: message }] } }
    case '/protocol': return { error: { code: -32602, message } }
    case '/request': return { method: 'roots/list', params: {} }
    case '/ended': return { ...events, raw: '' }
    case '/damaged': return { ...events, raw: `data: {${message}\n\n` }
    case '/invalid': return { result: { ...ok, structuredContent: { count: 'one' } } }
    case '/missing': return { result: { content: ok.content } }
    case '/unknown': return { result: { ...ok, content: [{ type: 'more' }] } }
    case '/large':
    case '/limit': return { result: { ...ok, content: [{ type: 'text', text: 'x'.repeat((path === '/large' ? 5 : 9) * 1024 * 1024) }] } }
    case '/stream': return {
      ...events,
      raw: 'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...ok } }) + '\n\n',
    }
    default: return { result: {
      ...ok, content: [
        ...ok.content, { type: 'resource_link', uri: 'https://books.example/two', name: 'Next' },
        { type: 'resource', resource: { uri: 'book://one', text: 'Page 1' } },
        { type: 'image', data: 'AQID', mimeType: 'image/png' }, { type: 'audio', data: 'BAUG', mimeType: 'audio/wav' },
      ],
    } }
  }
}

test('a redirect cannot move the key, and a failed or interrupted write arrives only once', async () => {
  await using peer = await server(replies)
  using _trust = peer.trust()
  await expect(connect(at(peer, '/moved'), signal)).rejects.toThrow(/connect.* It redirects to another address\.$/)
  const failures = {
    '/307': ' It redirects to another address.', '/308': ' It redirects to another address.', '/401': ' It answered with HTTP 401.',
    '/403': ' It answered with HTTP 403.', '/421': ' It answered with HTTP 421.', '/503': ' It answered with HTTP 503.',
    '/lost': ' The request failed with (UND_ERR_SOCKET|ECONNRESET).', '/mismatch': '', '/input': '', '/json': '', '/protocol': '',
    '/ended': '', '/damaged': '', '/request': '',
  }
  const paths = Object.keys(failures)
  for (const [path, why] of Object.entries(failures)) {
    await using client = await connect(at(peer, path), signal)
    const { tools } = await client.list()
    await expect(client.call('save', { shelf: 'maps' }, tools[0]!), path).rejects.toThrow(new RegExp(`valid tool result\\.${why}$`))
    // A failed call does not end the connection. A request from the server does.
    const next = client.list()
    if (path === '/request') await expect(next).rejects.toThrow('list')
    else expect((await next).tools, path).toHaveLength(1)
  }
  const requests = await peer.requests()
  expect(requests.every(request => request.authorized)).toBe(true)
  expect(requests.map(request => request.path)).not.toContain('/elsewhere')
  expect(requests.some(request => request.method === 'POST')).toBe(false)
  expect(requests.filter(request => request.method === 'tools/call').map(request => request.path)).toEqual(paths)
})

test('bad schemas never dispatch and a tool error is separate from an invalid answer', async () => {
  await using peer = await server(replies)
  using _trust = peer.trust()
  for (const path of ['/bad-input', '/bad-output', '/invalid', '/missing', '/unknown', '/tool']) {
    await using client = await connect(at(peer, path), signal)
    const { tools } = await client.list()
    const answer = client.call('save', { shelf: 'maps' }, tools[0]!)
    if (path === '/tool') {
      await expect(answer).rejects.toBeInstanceOf(ToolError)
      await expect(answer).rejects.toHaveProperty('answer.content', [{ type: 'text', text: 'summer-book and private details' }])
      await expect(answer).rejects.toSatisfy(error => !inspect(error).includes('private'))
    } else await expect(answer, path).rejects.toThrow(path.startsWith('/bad') ? /arguments.* Its schema is not valid/ : 'valid tool result')
  }
  const sent = (await peer.requests()).filter(request => request.method === 'tools/call')
  expect(sent.map(request => request.path)).toEqual(['/invalid', '/missing', '/unknown', '/tool'])
})

test('text, links, embedded resources, media and structured content keep their kinds and addresses', async () => {
  await using peer = await server(replies)
  using _trust = peer.trust()
  await using client = await connect(peer, signal)
  const { tools } = await client.list()
  const answer = await client.call('save', { shelf: 'maps' }, tools[0]!)
  expect(answer).toMatchObject({
    structuredContent: { count: 1 },
    content: [
      { type: 'text', text: 'Saved' }, { type: 'resource_link', uri: 'https://books.example/two' },
      { type: 'resource', resource: { uri: 'book://one', text: 'Page 1' } },
      { type: 'image', mimeType: 'image/png' }, { type: 'audio', mimeType: 'audio/wav' },
    ],
  })
  await expect(client.read(uri)).rejects.toThrow('requested resource')
  expect((await peer.requests()).map(request => request.method)).toEqual([
    'server/discover', 'tools/list', 'resources/list', 'tools/call', 'resources/read',
  ])
})

test('listings refuse repeated cursors, duplicate names and a 65th page', async () => {
  await using peer = await server(replies)
  using _trust = peer.trust()
  for (const path of ['/cycle', '/resources', '/duplicate', '/endless']) {
    await using client = await connect(at(peer, path), signal)
    await expect(client.list(), path).rejects.toThrow(path === '/duplicate' ? 'An entry has no unique name.' : 'The list did not end.')
  }
  const requests = await peer.requests()
  expect(requests.filter(request => request.method === 'tools/list' && request.path === '/endless')).toHaveLength(64)
})

test('streamed events and large results arrive whole, with the same limit over pipes and HTTP', async () => {
  await using peer = await server(replies)
  using _trust = peer.trust()
  for (const path of ['/stream', '/large', '/limit']) {
    const servers = [at(peer, path)]
    for (const address of path === '/stream' ? servers : [...servers, { launch: async () => peer.pipe(path) }]) {
      await using client = await connect(address, signal)
      const { tools } = await client.list()
      const answer = client.call('save', { shelf: 'maps' }, tools[0]!)
      if (path === '/limit') await expect(answer).rejects.toThrow('valid tool result. Its reply exceeds 8 MB.')
      else {
        const [part] = (await answer).content
        expect(part?.type === 'text' && part.text.length).toBe(path === '/stream' ? 5 : 5 * 1024 * 1024)
      }
    }
  }
})

test('cancelling a call releases each client without repeating the request', async () => {
  await using peer = await server(replies)
  using _trust = peer.trust()
  let count = 0
  for (const address of [at(peer, '/wait'), { launch: async () => peer.pipe('/wait') }]) {
    const stop = new AbortController()
    {
      await using client = await connect(address, stop.signal)
      const { tools } = await client.list()
      const sent = client.call('save', { shelf: 'maps' }, tools[0]!)
      const pending = expect(sent).rejects.toMatchObject({ name: 'AbortError' })
      const calls = async () => (await peer.requests()).filter(entry => entry.method === 'tools/call').length
      await expect.poll(calls, { timeout: 20_000 }).toBe(++count)
      stop.abort()
      await pending
      await expect(client.list()).rejects.toMatchObject({ name: 'AbortError' })
      expect(await calls()).toBe(count)
    }
    expect(getEventListeners(stop.signal, 'abort')).toHaveLength(0)
  }
})

test('an interrupted or malformed probe never starts another process', async () => {
  await using peer = await server(replies)
  let launches = 0
  let closed = 0
  for (const path of ['/quiet', '/malformed', '/unexpected']) {
    const stop = new AbortController()
    async function launch() {
      launches++
      const pipe = peer.pipe(path)
      return {
        ...pipe,
        async [Symbol.asyncDispose]() {
          await pipe[Symbol.asyncDispose]()
          closed++
        },
      }
    }
    const pending = connect({ launch }, stop.signal)
    if (path === '/quiet') {
      await expect.poll(async () => (await peer.requests()).length, { timeout: 20_000 }).toBe(1)
      stop.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    } else await expect(pending).rejects.toThrow('connect')
    expect(closed).toBe(launches)
    expect(getEventListeners(stop.signal, 'abort')).toHaveLength(0)
  }
  expect(launches).toBe(3)
  expect((await peer.requests()).map(entry => entry.method)).toEqual(['server/discover', 'server/discover', 'server/discover'])
})

test('an older server can ask whether the client is still there, and an answer that nobody waits for ends nothing', async () => {
  await using peer = await server(({ method, path, id }) => {
    if (method === 'server/discover') return { error: { code: -32601, message: 'No such method' } }
    if (method === 'initialize') return {
      result: { protocolVersion: '2025-11-25', serverInfo: { name: 'Library', version: '1' }, capabilities: { tools: {} } },
    }
    if (method !== 'tools/list') return path === '/pipe' ? 'wait' : { status: 202, raw: '' }
    const messages = [
      { id: 99, result: {} }, { id: 'there', method: 'ping' }, { id, result: { tools: [{ name: 'save', inputSchema: { type: 'object' } }] } },
    ].map(message => JSON.stringify({ jsonrpc: '2.0', ...message }))
    return path === '/pipe' ? { raw: messages.join('\n') } : {
      headers: { 'content-type': 'text/event-stream' }, raw: messages.map(message => `data: ${message}\n\n`).join(''),
    }
  })
  using _trust = peer.trust()
  const answered = async () => (await peer.requests()).filter(request => request.id === 'there' && 'result' in request).length
  let count = 0
  for (const address of [at(peer, '/events'), { launch: async () => peer.pipe('/pipe') }]) {
    await using client = await connect(address, signal)
    expect((await client.list()).tools).toHaveLength(1)
    expect((await client.list()).tools).toHaveLength(1)
    count += 2
    await expect.poll(answered, { timeout: 20_000 }).toBe(count)
  }
})

test('an error says why a server did not start, has ended or was not understood', async () => {
  await using peer = await server(replies)
  const refused = 'The image library is not on this computer.'
  await expect(connect({ launch: async () => { throw new Error(refused) } }, signal)).rejects.toThrow('connect to the MCP server. ' + refused)
  const ended = 'The server ended with exit code 3. No shelf is set.'
  const launch = (path: string) => async () => ({ ...peer.pipe(path), problem: () => ended })
  await expect(connect({ launch: launch('/malformed') }, signal)).rejects.toThrow('server. A line in its output is not an MCP message.')
  let launches = 0
  async function halfway() {
    launches++
    const pipe = peer.pipe('/lost')
    async function* output() {
      const [answer] = await once(pipe.output, 'data')
      yield answer.subarray(0, 10)
    }
    return { ...pipe, output: Readable.from(output(), { objectMode: false }), problem: () => ended }
  }
  await expect(connect({ launch: halfway }, signal)).rejects.toThrow('connect to the MCP server. ' + ended)
  expect(launches).toBe(1)
  await using client = await connect({ launch: launch('/lost') }, signal)
  const { tools } = await client.list()
  await expect(client.call('save', { shelf: 'maps' }, tools[0]!)).rejects.toThrow('valid tool result. ' + ended)
  await expect(client.list()).rejects.toThrow('tools and resources. ' + ended)
})

test('a new list can change both schemas without changing their IDs', async () => {
  await using peer = await server(({ method, params }, previous) => {
    const cache = { ttlMs: 60_000, cacheScope: 'private' }
    if (method === 'server/discover') return { result: { ...cache, supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } }
    const changed = previous.some(entry => entry.method === 'tools/list')
    const value = changed ? 'number' : 'string'
    if (method === 'tools/list') return { result: { ...cache, tools: [{
      name: 'edition',
      inputSchema: {
        $schema: 'http://json-schema.org/draft/2020-12/schema', $id: 'urn:book:select',
        type: 'object', properties: { volume: { type: value } }, required: ['volume'], unevaluatedProperties: false,
      },
      outputSchema: {
        $schema: 'https://json-schema.org/draft-07/schema#', $id: 'urn:book:answer',
        type: 'object', properties: { edition: { type: value } }, required: ['edition'],
      },
    }] } }
    return { result: { content: [], structuredContent: { edition: params.arguments?.volume } } }
  })
  using _trust = peer.trust()
  await using client = await connect(peer, signal)
  const first = (await client.list()).tools[0]!
  expect((await client.call('edition', { volume: 'one' }, first)).structuredContent).toEqual({ edition: 'one' })
  const second = (await client.list()).tools[0]!
  expect(review(second)).not.toBe(review(first))
  await expect(client.call('edition', { volume: 'one' }, second)).rejects.toThrow('arguments')
  await expect(client.call('edition', { volume: Infinity }, second)).rejects.toThrow('arguments')
  await expect(client.call('edition', { volume: 1, extra: undefined }, second)).rejects.toThrow('arguments')
  await expect(client.call('edition', { volume: 1, extra: 2 }, second)).rejects.toThrow('arguments')
  expect((await client.call('edition', { volume: 1 }, second)).structuredContent).toEqual({ edition: 1 })
  expect((await peer.requests()).filter(entry => entry.method === 'tools/call')).toHaveLength(2)
})
