import { once } from 'node:events'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { afterEach, expect, test, vi } from 'vitest'
import { runEnd } from '@vostride/protocol/after'
import { fitting, type Sent } from '../connections/requests.ts'
import { docker, findImage } from '../rooms/docker.ts'
import type { Through } from './http.ts'
import { loadExtension } from './load.ts'
import { outside } from './outside.ts'

afterEach(() => { vi.unstubAllEnvs() })

async function tracker(receive: RequestListener) {
  const server = createServer(receive)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  return { origin, [Symbol.asyncDispose]: () => server[Symbol.asyncDispose]() }
}

const result = { handler: 0, run: { verdict: 'broken' as const, message: '', report: '', bugs: [] } }
const deliver: Through = (_, send) => send()

async function reporter(origin: string, handler: string, name = 'dispatch') {
  const signal = AbortSignal.timeout(80_000)
  const image = await findImage('node:26-slim', signal, () => {})
  const run = crypto.randomUUID()
  const code = `
    import dns from 'node:dns'
    import http from 'node:http'
    import https from 'node:https'
    import net from 'node:net'
    import { text } from 'node:stream/consumers'
    export default api => {
      const url = api.registerSetting('url', 'The service')
      const key = api.registerKey('bot', url, 'For posting')
      const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' }
      api.on('run_end', async run => { ${handler} })
    }
  `
  const call = outside({
    project: run, run, code, name, settings: { url: origin }, image, signal,
    offers: {
      tracker: false, endCount: 1, events: ['run_end'], readings: {}, steps: {}, searches: {},
      keys: { bot: { address: origin, description: 'For posting' } }, settings: { url: { description: 'The service', place: '' } },
    },
  })
  const check = async () => {
    expect(await docker(['ps', '--all', '--quiet', '--filter', 'label=vostride.run=' + run])).toBe('')
  }
  return { post: (through = deliver, stop?: AbortSignal) => call(through)(runEnd, result, stop), check }
}

test('the runner alone adds the key and removes it from a compressed, streamed echo before the handler can print it', async () => {
  const token = '7x/+' + crypto.randomUUID() + '='
  const received: boolean[] = []
  await using service = await tracker(async (request, reply) => {
    const body = await text(request)
    const authorization = request.headers.authorization
    received.push(authorization === 'Bearer ' + token && body === '{"room":"builds","text":"broken"}')
    const bytes = gzipSync(JSON.stringify({ echo: token }).replace('/', '\\/').replace('=', '\\u003d'))
    reply.writeHead(201, { 'content-encoding': 'gzip', 'x-echo': authorization })
    reply.write(bytes.subarray(0, 11))
    await setTimeout(5)
    reply.end(bytes.subarray(11))
  })
  const { origin } = service
  vi.stubEnv('VOSTRIDE_DISPATCH__BOT', origin + ' ' + token)
  const { post, check } = await reporter(origin, `
    if (!key.startsWith('vostride-') || process.env.VOSTRIDE_DISPATCH__BOT) throw new Error('Unexpected key')
    const response = await fetch(url + '/messages', {
      method: 'POST', headers, body: JSON.stringify({ room: 'builds', text: run.verdict })
    })
    const echo = await response.text()
    console.error(echo)
    if (response.status !== 201 || JSON.parse(echo).echo !== key || response.headers.get('x-echo') !== headers.authorization)
      throw new Error('Unexpected answer')
    throw new Error('Received ' + echo)
  `)
  const sent: Sent[] = []
  const [reply] = await Promise.allSettled([post(async (request, send) => {
    sent.push(request)
    const answer = await send()
    if (JSON.stringify(answer).includes(token) || 'body' in answer && answer.body.includes(token)) throw new Error('Key in answer')
    return answer
  })])
  const message = reply.status === 'rejected' && reply.reason.message
  expect(message).toContain('Received {"echo":"vostride-')
  expect(message).not.toContain(token)
  expect(received).toEqual([true])
  expect(sent).toHaveLength(1)
  expect(fitting([{
    method: 'POST', url: origin + '/messages',
    fixed: { 'headers.authorization': 'Bearer {key.bot}', 'headers.content-type': 'application/json', 'body.room': 'builds' },
    fields: { 'body.text': 'verdict' },
  }], sent[0]!, { verdict: 'broken' })).toEqual([0])
  await check()
})

test('a preview can answer fetch, http and https offline, including a request nobody waited for', async () => {
  for (const origin of ['http://desk.invalid', 'https://desk.invalid']) {
    const { post } = await reporter(origin, `
      const client = url.startsWith('https:') ? https : http
      const reply = await new Promise((resolve, reject) => client.get(url + '/first', { headers }, resolve).on('error', reject))
      if (await text(reply) !== 'First') throw new Error('Wrong first reply')
      const answer = await fetch(url + '/second', { headers })
      if (await answer.text() !== 'Second') throw new Error('Wrong second reply')
      fetch(url + '/last', { headers })
    `)
    const paths: string[] = []
    await post(async request => {
      paths.push(request.url)
      await setTimeout(10)
      return { status: 200, headers: {}, body: Buffer.from(paths.length === 1 ? 'First' : 'Second') }
    })
    expect(paths).toEqual(['/first', '/second', '/last'].map(path => origin + path))
  }
})

test('a burst waits in groups of eight, even with two reporting extensions running together', async () => {
  const active = new Map<string, number>()
  const peak = new Map<string, number>()
  const received: string[] = []
  await using service = await tracker(async (request, response) => {
    const name = request.url!.split('/')[1]!
    received.push(request.headers.authorization === 'Bearer ' + tokens.get(name) ? request.url! : 'wrong key')
    const count = (active.get(name) ?? 0) + 1
    active.set(name, count)
    peak.set(name, Math.max(peak.get(name) ?? 0, count))
    await setTimeout(30)
    active.set(name, active.get(name)! - 1)
    response.end(request.url)
  })
  const tokens = new Map([['desk', crypto.randomUUID()], ['board', crypto.randomUUID()]])
  await Promise.all(tokens.entries().map(async ([name, token]) => {
    vi.stubEnv('VOSTRIDE_' + name.toUpperCase() + '__BOT', service.origin + ' ' + token)
    const { post, check } = await reporter(service.origin, `
      await Promise.all(Array.from({ length: 25 }, async (_, i) => {
        const path = '/${name}/' + i
        const response = await fetch(url + path, { headers })
        if (await response.text() !== path) throw new Error('Wrong reply')
      }))
    `, name)
    await post()
    expect(peak.get(name)).toBeGreaterThan(1)
    expect(peak.get(name)).toBeLessThanOrEqual(8)
    await check()
  }))
  expect(new Set(received).size).toBe(50)
  expect(received).toHaveLength(50)
})

test('a caught refusal still fails and a fresh process for this extension sends nothing more in the same run', async () => {
  let count = 0
  await using service = await tracker((_, response) => {
    count++
    response.writeHead(403).end()
  })
  vi.stubEnv('VOSTRIDE_DISPATCH__BOT', service.origin + ' ' + crypto.randomUUID())
  const { post, check } = await reporter(service.origin, `
    await fetch(url, { headers }).catch(() => {})
    await fetch(url, { headers }).catch(() => {})
  `)
  await expect(post()).rejects.toThrow(/403/)
  await expect(post()).rejects.toThrow(/403/)
  expect(count).toBe(1)
  await check()
})

test('a redirect, a direct request and a socket cannot reach an unapproved service', async () => {
  let hits = 0
  await using other = await tracker((_, response) => {
    hits++
    response.end('unexpected')
  })
  let redirects = 0
  await using service = await tracker((_, response) => {
    redirects++
    response.writeHead(307, { location: other.origin + '/moved' }).end()
  })
  vi.stubEnv('VOSTRIDE_DISPATCH__BOT', service.origin + ' ' + crypto.randomUUID())
  let approvals = 0
  const send: Through = (_, send) => {
    approvals++
    return send()
  }
  const redirect = await reporter(service.origin, `await fetch(url, { headers }).catch(() => {})`)
  await expect(redirect.post(send)).rejects.toThrow(/redirect/)
  const moved = await reporter(service.origin, `await fetch('${other.origin}', { headers }).catch(() => {})`)
  await expect(moved.post(send)).rejects.toThrow(/no key/)
  const { port } = new URL(other.origin)
  // Each one gets its error and keeps it to itself. Clients for mail or a database look a name up first or connect a socket of their own.
  for (const attempt of [
    `net.connect(${port}, '127.0.0.1').once('error', resolve).write('HELLO\\r\\n')`,
    `net.connect(${port}, '127.0.0.1').once('error', resolve).once('data', resolve)`,
    `new net.Socket().once('error', resolve).connect(${port}, '127.0.0.1')`,
    `dns.lookup('mail.example.com', { all: true }, resolve)`,
    `dns.promises.resolveSrv('mail.example.com').catch(resolve)`,
  ]) {
    const direct = await reporter(service.origin, `await new Promise(resolve => ${attempt})`)
    await expect(direct.post(send)).rejects.toThrow(/wanted to talk to (?:127|mail).+ only requests over HTTP get out/)
  }
  expect(approvals).toBe(1)
  expect(redirects).toBe(1)
  expect(hits).toBe(0)
})

test('whoever reads why a request failed gets its line, who did not answer in time, or what went wrong in vostride itself', async () => {
  await using files = await mkdtempDisposable(join(await realpath(tmpdir()), 'desk-'))
  await mkdir(join(files.path, 'extensions'))
  await writeFile(join(files.path, 'extensions/desk.ts'), `export default (vostride: any) => {
    vostride.registerKey('bot', 'desk.invalid', 'For posting')
    const send = (signal?: AbortSignal) => fetch('https://desk.invalid/notes', { method: 'POST', body: 'broken', signal })
    vostride.on('run_end', () => send())
    vostride.on('run_end', () => send(AbortSignal.timeout(1000)))
  }`)
  const setup = { name: 'desk', image: await findImage('node:26-slim', AbortSignal.timeout(60_000), () => {}), signal: AbortSignal.timeout(60_000) }
  const loaded = await loadExtension({ ...setup, folder: files.path, options: [] })
  if ('problem' in loaded) throw new Error(loaded.problem)
  const post = (through: Through, handler = 0) =>
    outside({ ...setup, ...loaded, project: 'studio', run: crypto.randomUUID() })(through)(runEnd, { ...result, handler })
  await expect(post(async () => ({ left: false, reason: 'Nobody approved this.' }))).rejects.toThrow('Nobody approved this. (desk.ts:3)')
  await expect(post(() => new Promise(() => {}), 1)).rejects.toThrow('It gave up before desk.invalid answered.')
  await expect(post(() => Promise.reject(new Error('The history is locked.')))).rejects.toThrow(/^The history is locked\.$/)
})

test('an action that started a slow request keeps its deadline and the runner closes the connection', async () => {
  const closed = Promise.withResolvers<void>()
  await using service = await tracker((_, response) => {
    response.on('close', closed.resolve)
    response.write('unfinished')
  })
  vi.stubEnv('VOSTRIDE_DISPATCH__BOT', service.origin + ' ' + crypto.randomUUID())
  const { post, check } = await reporter(service.origin, 'fetch(url, { headers })')
  await expect(post()).rejects.toThrow('within 30 seconds')
  await closed.promise
  await check()
})

test('the body limit applies before encoding requests and replies, without killing other calls', async () => {
  const paths: string[] = []
  await using service = await tracker(async (request, reply) => {
    paths.push(request.url!)
    const body = await text(request)
    reply.end(request.url === '/big' ? 'a'.repeat(6_000_001) : body)
  })
  vi.stubEnv('VOSTRIDE_DISPATCH__BOT', service.origin + ' ' + crypto.randomUUID())
  for (const path of ['/big', '/post']) {
    const { post } = await reporter(service.origin, `
      const body = 'x'.repeat(6000000)
      const response = await fetch(url + '/first', { method: 'POST', headers, body })
      if (await response.text() !== body) throw new Error('Shortened answer')
      await fetch(url + '${path}', ${path === '/post' ? "{ method: 'POST', body: body + 'x', headers }" : '{ headers }'}).catch(() => {})
      await fetch(url + '/last', { headers })
    `)
    await expect(post()).rejects.toThrow(/6000001/)
  }
  expect(paths).toEqual(['/first', '/big', '/last', '/first', '/last'])
})

test('two replies can each fill the pipe at the same time', async () => {
  const { post } = await reporter('https://desk.invalid', `
    await Promise.all(['a', 'b'].map(async id => {
      const response = await fetch(url + '/' + id, { headers })
      if (await response.text() !== id.repeat(6000000)) throw new Error('Wrong reply')
    }))
  `)
  const ready = Promise.withResolvers<void>()
  let count = 0
  await post(async request => {
    if (++count === 2) ready.resolve()
    await ready.promise
    return { status: 200, headers: {}, body: Buffer.alloc(6_000_000, request.url.at(-1)!) }
  })
  expect(count).toBe(2)
})

test('a random name is another one in the next report', async () => {
  const { post } = await reporter('https://desk.invalid', `await fetch(url + '/' + Math.random(), { headers })`)
  const names = new Set<string>()
  for (let i = 0; i < 2; i++) {
    await post(async request => {
      names.add(request.url)
      return { status: 200, headers: {}, body: Buffer.alloc(0) }
    })
  }
  expect(names.size).toBe(2)
})

test('the handler waits for a request its own agent queued behind another, even without await', async () => {
  const { post } = await reporter('http://desk.invalid', `
    const agent = new http.Agent({ maxSockets: 1 })
    for (const path of ['/first', '/second']) {
      http.get(url + path, { headers, agent }, response => response.resume())
    }
  `)
  const paths: string[] = []
  await post(async request => {
    paths.push(new URL(request.url).pathname)
    await setTimeout(20)
    return { status: 200, headers: {}, body: Buffer.from('ok') }
  })
  expect(paths).toEqual(['/first', '/second'])
})
