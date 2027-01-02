import { once } from 'node:events'
import { mkdtempDisposable } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setImmediate } from 'node:timers/promises'
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib'
import { afterEach, expect, test, vi } from 'vitest'
import { bodyLimit, type HttpRequest } from '@vostride/protocol/after'
import { openHttp, type Delivery, type Through } from './http.ts'
import { saveKey } from './keys.ts'

afterEach(() => { vi.unstubAllEnvs() })
const standIn = crypto.randomUUID()
const bot = `vostride-${standIn}-bot`
const base64 = (value: string) => Buffer.from(value).toBase64()
const decode = (value: string) => Buffer.from(Uint8Array.fromBase64(value)).toString()
const send: Through = (_, send) => send()
const preview = { status: 200, headers: {}, body: Buffer.from('draft') }
const setup = (origin: string) => ({
  project: 'studio', extension: 'letters', keys: { bot: { address: origin, description: 'Bot' } },
})

async function listen(receive: RequestListener, token = crypto.randomUUID() as string) {
  const server = createServer(receive)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  vi.stubEnv('VOSTRIDE_LETTERS__BOT', origin + ' ' + token)
  const { route } = openHttp(setup(origin))
  const call = (params: Partial<HttpRequest> = {}, through = send, signal = AbortSignal.timeout(10_000)) =>
    route({ method: 'GET', url: origin + '/', headers: { authorization: 'Bearer ' + bot }, ...params }, standIn, through, signal)
  return { origin, call, [Symbol.asyncDispose]: () => server[Symbol.asyncDispose]() }
}

test('Basic credentials, a URL and the body stay symbolic for approval, and only the headers and URL get the key', async () => {
  const value = 'm7/+=%'
  const user = 'pat@example.test'
  const basic = base64(user + ':' + value)
  const authorized = base64(user + ':' + bot)
  const correct: boolean[] = []
  await using service = await listen(async (request, reply) => {
    correct.push(request.headers.authorization === 'Basic ' + basic,
      request.headers.host === new URL(service.origin).host, request.headers['user-agent'] === 'vostride',
      request.headers.accept === 'application/json', request.headers['x-key'] === value,
      request.url === '/record?by=' + encodeURIComponent(value), await text(request) === 'draft-' + bot)
    reply.writeHead(201, { 'x-repeated': basic })
    reply.end(JSON.stringify({ credentials: 'Basic ' + basic, text: 'Unchanged: %20', token: value }))
  }, value)
  const answer = await service.call({
    method: 'POST', url: service.origin + '/record?by=' + bot, body: base64('draft-' + bot),
    headers: {
      Authorization: 'Basic ' + authorized, Host: 'unrelated.invalid', 'user-agent': 'another agent',
      'content-length': '0', 'transfer-encoding': 'chunked', 'X-Key': bot, accept: 'application/json',
    },
  }, async (request, once) => {
    expect(request).toEqual({
      method: 'POST', url: service.origin + '/record?by={key.bot}', body: 'draft-{key.bot}',
      headers: { authorization: 'Basic ' + user + ':{key.bot}', accept: 'application/json', 'x-key': '{key.bot}' },
    })
    request.url = service.origin + '/other'
    request.headers.authorization = 'changed'
    request.body = 'changed'
    const result = await once()
    expect(result.left).toBe(true)
    if ('reason' in result) throw new Error(result.reason)
    expect(result.body.includes(value) || result.body.includes(basic)).toBe(false)
    expect(result.headers['x-repeated']).toBe(authorized)
    return result
  })
  expect(correct).toEqual(Array.from({ length: 7 }, () => true))
  expect(answer.status).toBe(201)
  expect(JSON.parse(decode(answer.body))).toEqual({ credentials: 'Basic ' + authorized, text: 'Unchanged: %20', token: bot })
})

test('a key that already holds the encoded user and password goes behind Basic as it is', async () => {
  const value = base64('pat@example.test:letters')
  let correct = false
  await using service = await listen((request, reply) => {
    correct = request.headers.authorization === 'Basic ' + value
    reply.end(request.headers.authorization)
  }, value)
  const answer = await service.call({ headers: { authorization: 'Basic ' + bot } }, async (shown, send) => {
    expect(shown.headers.authorization).toBe('Basic {key.bot}')
    return send()
  })
  expect(correct).toBe(true)
  expect(decode(answer.body)).toBe('Basic ' + bot)
})

test('an unused permission and a second attempt to use it cannot send', async () => {
  let count = 0
  await using service = await listen((_, reply) => {
    count++
    reply.end('sent')
  })
  let later!: () => Promise<Delivery>
  const answer = await service.call({}, async (_, send) => {
    later = send
    return preview
  })
  expect(decode(answer.body)).toBe('draft')
  expect((await later()).left).toBe(false)
  expect(count).toBe(0)
  await service.call({}, async (_, send) => {
    const [first, second] = await Promise.all([send(), send()])
    expect(second.left).toBe(false)
    return first
  })
  expect(count).toBe(1)
})

test('an exact origin and a current approval are both required even for GET and even without a token in it', async () => {
  let count = 0
  await using service = await listen((_, reply) => {
    count++
    reply.end()
  })
  const { call, origin } = service
  const other = origin.replace('127.0.0.1', 'localhost')
  const urls = [other, origin + '9', origin.replace('http:', 'https:'), origin + '@other.invalid/', origin + '/#fragment',
    'https://other.invalid/?from=' + origin, 'file:///notes', 'wss://localhost/', 'http://a:b@' + origin.slice(7)]
  for (const url of urls) await expect(call({ url, headers: {} })).rejects.toThrow(/no key|complete HTTP/)
  const result = await call({ headers: {} }, async (_, send) => {
    vi.stubEnv('VOSTRIDE_LETTERS__BOT', other + ' ' + crypto.randomUUID())
    const answer = await send()
    expect(answer).toMatchObject({ left: false, reason: expect.stringContaining('different address') })
    return preview
  })
  expect(decode(result.body)).toBe('draft')
  vi.stubEnv('VOSTRIDE_LETTERS__BOT', '')
  await expect(call()).rejects.toThrow('VOSTRIDE_LETTERS__BOT')
  expect(count).toBe(0)
})

test.each([300, 301, 302, 303, 307, 308, 399])('a %s cannot make a second request even on the same server', async status => {
  const calls: string[] = []
  await using service = await listen((request, reply) => {
    calls.push(request.url!)
    reply.writeHead(status, { location: '/other' }).end()
  })
  await expect(service.call({}, async (_, send) => {
    const answer = await send()
    expect(answer).toMatchObject({ left: true, status })
    return answer
  })).rejects.toThrow(/redirect/)
  expect(calls).toEqual(['/'])
})

test.each([401, 403])('a %s stops even a concurrent request still waiting for permission', async status => {
  let count = 0
  await using service = await listen((_, reply) => {
    count++
    reply.writeHead(status).end()
  })
  const waiting = Promise.withResolvers<void>()
  const earlier = service.call({}, async (_, send) => {
    await waiting.promise
    return send()
  })
  expect((await service.call()).status).toBe(status)
  waiting.resolve()
  await expect(earlier).rejects.toThrow(String(status))
  await expect(service.call()).rejects.toThrow(String(status))
  expect(count).toBe(1)
})

test('the runner marks a lost reply as sent, including a cancellation while the service is still streaming', async () => {
  const closed = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  const stop = new AbortController()
  await using service = await listen((request, reply) => {
    if (request.url === '/lost') return request.socket.destroy()
    reply.once('close', closed.resolve)
    reply.write('part')
    ready.resolve()
  })
  const outcomes: Delivery[] = []
  const track: Through = async (_, send) => {
    const answer = await send()
    outcomes.push(answer)
    return answer
  }
  await expect(service.call({ url: service.origin + '/lost' }, track)).rejects.toThrow(/complete answer/)
  const hanging = service.call({}, track, stop.signal)
  await ready.promise
  stop.abort()
  await expect(hanging).rejects.toThrow(/ended/)
  await closed.promise
  expect(outcomes.map(answer => answer.left)).toEqual([true, true])
})

test.each([
  ['identity', (body: string) => Buffer.from(body)], ['gzip', gzipSync], ['br', brotliCompressSync], ['deflate', deflateSync], ['zstd', zstdCompressSync],
] as const)('a short key is hidden across chunks of a %s response, including mixed JSON and percent escapes', async (encoding, pack) => {
  const value = 'q/+='
  const echoes = [value, 'q\\/+\\u003d', '%71%2f%2B%3D', '\\u0071%2F+\\u003D', base64(value)]
  const body = 'keep \\/ \\u003d %20 ' + echoes.join('|') + ' end'
  await using service = await listen(async (_, reply) => {
    reply.writeHead(200, { 'content-encoding': encoding, 'x-echo': echoes.join('|') })
    for (const byte of pack(body)) {
      reply.write(Buffer.from([byte]))
      await setImmediate()
    }
    reply.end()
  }, value)
  const answer = await service.call()
  const clean = [bot, bot, bot, bot, base64(bot)].join('|')
  expect(decode(answer.body)).toBe('keep \\/ \\u003d %20 ' + clean + ' end')
  expect(answer.headers['x-echo']).toBe(clean)
  expect(answer.headers).not.toHaveProperty('content-encoding')
})

test('a body can fill its allowance, and a larger request, reply or unpacked reply fails alone', async () => {
  const large = Buffer.alloc(bodyLimit + 1, 'X')
  let count = 0
  await using service = await listen(async (request, reply) => {
    count++
    if (request.url === '/large') return reply.end(large)
    if (request.url === '/compressed') return reply.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(large))
    reply.end(await text(request))
  })
  await expect(service.call({ method: 'POST', body: large.toBase64() })).rejects.toThrow('6000001')
  for (const path of ['/large', '/compressed']) await expect(service.call({ url: service.origin + path })).rejects.toThrow('6000000')
  const answer = await service.call({ method: 'POST', body: large.subarray(1).toBase64() })
  expect(Uint8Array.fromBase64(answer.body).length).toBe(bodyLimit)
  expect(count).toBe(3)
})

test('a file host receives only its own credential when two names share a prefix', async () => {
  const value = crypto.randomUUID()
  const other = bot + '-api'
  let correct = false
  await using service = await listen((request, reply) => {
    correct = request.headers.authorization === 'Bearer ' + value && request.headers['x-api'] === other
    reply.end()
  }, value)
  const config = setup(service.origin)
  const { route } = openHttp({ ...config, keys: { ...config.keys, 'bot-api': { address: 'https://desk.invalid', description: 'Desk' } } })
  const headers = { authorization: 'Bearer ' + bot, 'x-api': other }
  await route({ url: service.origin, method: 'GET', headers }, standIn, async (shown, send) => {
    expect(shown.headers).toEqual({ authorization: 'Bearer {key.bot}', 'x-api': '{key.bot-api}' })
    return send()
  }, AbortSignal.timeout(10_000))
  expect(correct).toBe(true)
})

test('a whole webhook URL supplied as the key stays on the approved origin and its private path stays hidden', async () => {
  const path = 'messages/' + crypto.randomUUID() + '?by=%2Fdesk&sig=a%2Fb%3D'
  const correct: boolean[] = []
  await using service = await listen((request, reply) => {
    correct.push(request.url === '/' + path)
    reply.end(JSON.stringify(request.url) + ' ' + request.url!.replaceAll('&', String.raw`\u0026`))
  })
  const request = { url: service.origin + '/' + bot, headers: {} }
  vi.stubEnv('VOSTRIDE_LETTERS__BOT', service.origin + ' ' + service.origin + '/' + path)
  expect(decode((await service.call(request)).body)).toBe(`"/${bot}" /${bot}`)
  vi.stubEnv('VOSTRIDE_LETTERS__BOT', service.origin + ' https://elsewhere.invalid/' + path)
  await expect(service.call(request)).rejects.toThrow('destination')
  expect(correct).toEqual([true])
})

test('a signed query supplied as the key arrives unchanged, and no escaping in an answer reveals it', async () => {
  const signed = 'sv=2027&sp=rw&sig=a%2Fb%3D'
  const seen: string[] = []
  await using service = await listen((request, reply) => {
    seen.push(request.url!)
    const json = [signed.replaceAll('&', String.raw`\u0026`), signed.replaceAll('=', String.raw`\u003d`)]
    reply.end([signed, ...json, encodeURIComponent(signed), decodeURIComponent(signed)].join(' '))
  }, signed)
  const answer = await service.call({ url: service.origin + '/report.html?comp=block&' + bot, headers: {} })
  expect(seen).toEqual(['/report.html?comp=block&' + signed])
  expect(decode(answer.body).split(' ')).toEqual(Array.from({ length: 5 }, () => bot))
})

test('a saved key is read only when sending, even if it changes during approval', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'letter-'))
  vi.stubEnv('HOME', home.path)
  const current = crypto.randomUUID()
  let correct = false
  await using service = await listen((request, reply) => {
    correct = request.headers.authorization === 'Bearer ' + current
    reply.end()
  })
  vi.stubEnv('VOSTRIDE_LETTERS__BOT', undefined)
  const key = { project: 'studio', extension: 'letters', key: 'bot', origin: service.origin }
  await saveKey({ ...key, value: crypto.randomUUID() })
  await service.call({}, async (_, send) => {
    await saveKey({ ...key, value: current })
    return send()
  })
  expect(correct).toBe(true)
})

test('cancelling an approval withdraws its send function even if the callback never returns', async () => {
  let count = 0
  await using service = await listen((_, reply) => {
    count++
    reply.end()
  })
  const stop = new AbortController()
  const waiting = Promise.withResolvers<() => Promise<Delivery>>()
  const call = service.call({}, (_, send) => {
    waiting.resolve(send)
    return Promise.withResolvers<Delivery>().promise
  }, stop.signal)
  const send = await waiting.promise
  stop.abort()
  await expect(call).rejects.toThrow(/ended/)
  expect((await send()).left).toBe(false)
  expect(count).toBe(0)
})

test('a refusal on another call cannot change a lost reply into a refusal', async () => {
  const ready = Promise.withResolvers<void>()
  const refused = Promise.withResolvers<void>()
  await using service = await listen(async (request, reply) => {
    if (request.url === '/denied') return reply.writeHead(403).end()
    reply.write('incomplete')
    ready.resolve()
    await refused.promise
    reply.destroy()
  })
  const other = service.call({}, async (_, send) => {
    const answer = await send()
    expect(answer).toMatchObject({ left: true, status: 200, reason: expect.stringContaining('complete answer') })
    return preview
  })
  await ready.promise
  expect((await service.call({ url: service.origin + '/denied' })).status).toBe(403)
  refused.resolve()
  await other
})

test('an accented key stays hidden in a header and in a binary reply without changing adjacent bytes', async () => {
  const value = 'é/x='
  const prefix = Buffer.of(0, 255, 1)
  await using service = await listen((_, reply) => {
    reply.writeHead(200, { 'x-copy': value })
    reply.write(prefix)
    reply.end(value + '|\\u00e9\\/x\\u003d|' + encodeURIComponent(value))
  }, value)
  const answer = await service.call()
  expect(answer.headers['x-copy']).toBe(bot)
  const body = Buffer.from(Uint8Array.fromBase64(answer.body))
  expect(body.equals(Buffer.concat([prefix, Buffer.from([bot, bot, bot].join('|'))]))).toBe(true)
})

test('a bad response cannot put bytes of the service in an error or its cause', async () => {
  const value = crypto.randomUUID()
  await using service = await listen((request) => {
    request.socket.end('HTTP/1.1 200 OK\r\n' + value + '\r\n\r\n')
  }, value)
  let delivered!: Delivery
  const [result] = await Promise.allSettled([service.call({}, async (_, send) => {
    delivered = await send()
    return delivered
  })])
  expect(delivered.left).toBe(true)
  expect(JSON.stringify(delivered).includes(value)).toBe(false)
  expect(result).toMatchObject({ status: 'rejected', reason: { message: 'The service did not give a complete answer.' } })
  if (result.status === 'rejected') expect(result.reason.cause).toBeUndefined()
})

test('a JSON surrogate pair and an encoded query both stand for the same key', async () => {
  const value = 'area-📬'
  await using service = await listen((_, reply) => {
    reply.end('area-\\ud83d\\udcec|' + encodeURIComponent(value))
  }, value)
  const answer = await service.call({ url: service.origin + '/?token=' + bot, headers: {} })
  expect(decode(answer.body) === bot + '|' + bot).toBe(true)
})
