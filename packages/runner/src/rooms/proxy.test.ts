import { createHash, randomBytes } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { Agent, createServer, request, type IncomingMessage } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { buffer, text } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import { describe, expect, test, vi } from 'vitest'
import { docker } from './docker.ts'
import { launch } from './launch.ts'
import { connectPeople } from './proxy.ts'
import { watch } from './requests.ts'

const notes = `
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
const photo = Buffer.alloc(20_000_000, 'A photo of the notes. ')
let sending = 0
let cancelled = 0
// A busy test worker can reuse an idle connection before it hears that the app closed it
const app = createServer({ keepAliveTimeout: 0 }, async (request, answer) => {
  const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1')
  if (pathname === '/away') return answer.writeHead(302, { location: searchParams.get('to') }).end()
  if (pathname === '/cancelled') return answer.end(String(cancelled))
  if (pathname === '/map' || pathname === '/cached') {
    if (pathname === '/cached' || !requestedMap) {
      try { await fetch('https://maps.example/') } catch {}
    }
    if (pathname === '/map') {
      requestedMap = true
      return answer.writeHead(502).end()
    }
  }
  if (pathname === '/unavailable') return answer.writeHead(503).end()
  if (pathname === '/cut') return answer.write('No', () => request.socket.resetAndDestroy())
  if (pathname === '/heard') return answer.end(heard)
  if (pathname === '/news') return answer.write('hello')
  if (pathname === '/photo') {
    sending++
    return answer.on('close', () => { sending--; if (!answer.writableFinished) cancelled++ }).end(photo)
  }
  if (pathname === '/print') {
    const hash = createHash('sha256')
    for await (const part of request) hash.update(part)
    return answer.end(hash.digest('hex'))
  }
  if (pathname === '/sending') return answer.end(String(sending))
  answer.end('Notes of ' + process.env.BUILD)
})
let heard = ''
let requestedMap = false
app.on('upgrade', ({ url }, socket, head) => {
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: notes\\r\\n\\r\\nhello' + head)
  if (url === '/listen') return socket.on('data', (data) => (heard += data)).end()
  socket.on('end', () => { socket.write(photo.subarray(0, 5_000_000)); socket.end('bye') }).resume()
})
app.listen(8080, '127.0.0.1', () => console.log('Notes are open'))
process.on('SIGTERM', () => app.close(() => process.exit(0)))`

const { signal } = new AbortController()

async function open(build: string) {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  await writeFile(join(folder.path, 'server.mjs'), notes)
  const app = await launch({
    folder: folder.path,
    recipe: { image: 'node:24', start: ['node', 'server.mjs'], environment: { BUILD: build }, ready: 'Notes are open', people: {}, startData: {} },
    image: 'node:24',
    run: folder.path,
    build: 'after',
    attempt: { id: 'a1', purpose: 'first' },
    signal,
  })
  if ('stop' in app) throw new Error(app.stop.lastLines.join('\n'))
  const processes = async () => Number(await docker(['exec', app.id, 'sh', '-c', 'cat /proc/[0-9]*/comm | grep -c -e node -e MainThread']))
  return { ...app, processes, [Symbol.asyncDispose]: app.close }
}

async function dial(proxy: string, to: string) {
  const { hostname, port } = new URL(proxy)
  const socket = connect({ host: hostname, port: Number(port), allowHalfOpen: true })
  await once(socket, 'connect')
  await using arrivals = on(socket, 'readable', { close: ['close', 'end'] })
  const [, host, wanted] = /^(.+):(\d+)$/.exec(to)!
  const last = Number(wanted)
  // Byte by byte, because nobody promises that a message arrives in one piece
  for (const byte of [5, 1, 0, 5, 1, 0, 3, host!.length, ...Buffer.from(host!), last >> 8, last & 255]) {
    socket.write(Uint8Array.of(byte))
    await setTimeout(1)
  }
  let answer: Buffer | null
  while (!(answer = socket.read(12))) if ((await arrivals.next()).done) throw new Error('Closed')
  if (answer[3]) {
    socket.destroy()
    throw new Error(`Refused with ${answer[3]}`)
  }
  return socket
}

// Keeps its connections and sends each request through the proxy, as a browser does
function browser(proxy: string) {
  const agent = new Agent({ keepAlive: true })
  agent.createConnection = ({ host, port }, done) => {
    const connecting = async () => {
      try {
        done!(null, await dial(proxy, `${host}:${port}`))
      } catch (error) {
        done!(error as Error, undefined!)
      }
    }
    void connecting()
    return undefined
  }
  async function load(path: string, body?: Buffer) {
    const sent = request(new URL(path, 'http://127.0.0.1:8080'), { agent, method: body ? 'POST' : 'GET' })
    sent.end(body)
    const [answer] = (await once(sent, 'response')) as [IncomingMessage]
    return { answer, kept: sent.reusedSocket }
  }
  return { load, read: async (path: string, body?: Buffer) => await text((await load(path, body)).answer) }
}

test('nobody can connect any more when the run ends while the proxies start', async () => {
  const run = new AbortController()
  const starting = connectPeople({ id: 'none', address: 'http://127.0.0.1:8080', people: ['Ada', 'Ben'], signal: run.signal })
  run.abort()
  await expect(starting).rejects.toThrow('aborted')
  await expect.poll(() => process.getActiveResourcesInfo()).not.toContain('TCPServerWrap')
})

test('a lookup that began during the first updates does not bring back the whole stream', async ({ onTestFinished }) => {
  await using app = await open('old')
  await using people = await connectPeople({ id: app.id, address: app.address, people: ['Ada'], signal })
  vi.useFakeTimers({ toFake: ['performance'] })
  onTestFinished(() => { vi.useRealTimers() })
  const get = (path: string) => {
    const client = new PassThrough()
    const reply = new PassThrough()
    watch('Ada', client, reply, people.exchanges, people.mark)
    client.end(`GET ${path} HTTP/1.1\r\nHost: notes\r\n\r\n`)
    return reply
  }
  const feed = get('/news')
  feed.write('HTTP/1.1 200 OK\r\n\r\n')
  vi.advanceTimersByTime(1400)
  const lookup = get('/stock')
  vi.advanceTimersByTime(500)
  feed.write('First update')
  vi.advanceTimersByTime(3500)
  feed.write('Next update')
  lookup.end('HTTP/1.1 200 OK\r\n\r\nIn stock')
  const { since } = people.beginAction()
  feed.end('Last update')
  expect([...people.exchanges]).toMatchObject([{ path: '/stock', mark: since }, { path: '/news' }])
})

describe.concurrent('people in their browsers', () => {
  test('a lookup that fails during a request explains its error, also once the app answers from memory', async () => {
    await using app = await open('old')
    await using people = await connectPeople({ id: app.id, address: app.address, people: ['Ada'], signal })
    const ada = browser(people.proxies.Ada!)
    await ada.read('/cached')
    await ada.read('/unavailable')
    expect(people.missed).toEqual(new Set())
    await ada.read('/map?city=Oslo')
    expect(people.missed).toEqual(new Set(['502 /map']))
    // From now on the app gives the same answer without another lookup.
    await ada.read('/map?city=Rome')
    expect(people.missed).toEqual(new Set(['502 /map']))
    await people.disconnect()
    expect(people.missed).toEqual(new Set())
  })

  test('reach their own app, although all apps have the same address', async () => {
    await using old = await open('old')
    await using changed = await open('new')
    await using one = await connectPeople({ id: old.id, address: old.address, people: ['Ada', 'Ben'], signal })
    await using other = await connectPeople({ id: changed.id, address: changed.address, people: ['Ada', 'Ben'], signal })
    const proxies = [one, other].flatMap(({ proxies: { Ada, Ben } }) => [Ada!, Ben!])
    expect(new Set(proxies).size).toBe(4)
    const read = async (proxy: string) => await Promise.all(Array.from({ length: 6 }, () => browser(proxy).read('/')))
    const all = await Promise.all(proxies.map(read))
    expect(all.map((some) => [...new Set(some)])).toEqual([['Notes of old'], ['Notes of old'], ['Notes of new'], ['Notes of new']])
    // The app and one more, for twelve connections
    expect(await old.processes()).toBe(2)
  })

  test('reach nothing else on this computer or outside, also when the app sends them there', async () => {
    let reached = 0
    const outside = createServer((_, answer) => answer.end('Outside')).on('connection', () => reached++)
    outside.listen(0, '127.0.0.1')
    await once(outside, 'listening')
    await using _ = outside
    const { port } = outside.address() as AddressInfo
    await using app = await open('old')
    await using people = await connectPeople({ id: app.id, address: app.address, people: ['Ada', 'Ben'], signal })
    const [ada, ben] = [browser(people.proxies.Ada!), browser(people.proxies.Ben!)]

    const { answer } = await ada.load(`/away?to=http://127.0.0.1:${port}/`)
    expect(answer.statusCode).toBe(302)
    await expect(ada.load(answer.headers.location!)).rejects.toThrow('Refused with 2')
    for (const address of ['localhost:8080', '127.0.0.1:80', '::1:8080', 'notes.example.com:443']) {
      await expect(dial(people.proxies.Ben!, address)).rejects.toThrow('Refused with 2')
    }
    const why = 'This is not the app'
    expect(people.refused).toEqual([
      { person: 'Ada', address: `127.0.0.1:${port}`, why },
      ...['localhost:8080', '127.0.0.1:80', '[::1]:8080', 'notes.example.com:443'].map((address) => ({ person: 'Ben', address, why })),
    ])

    // A page in another browser on this computer knows no SOCKS
    const page = request(people.proxies.Ada!.replace('socks5', 'http'), { headers: { host: '127.0.0.1:8080' } }).end()
    await expect(once(page, 'response')).rejects.toThrow()
    expect(await ben.read('/')).toBe('Notes of old')
    expect(reached).toBe(0)
  })

  test('are on the other build right after a switch, whatever connections they kept', async () => {
    await using old = await open('old')
    await using changed = await open('new')
    await using people = await connectPeople({ id: old.id, address: old.address, people: ['Ada', 'Ben'], signal })
    const everybody = Object.values(people.proxies).map(browser)
    for (const [index, { id }] of Array.from({ length: 8 }, (_, turn) => (turn % 2 ? old : changed)).entries()) {
      const [now, next] = index % 2 ? ['new', 'old'] : ['old', 'new']
      for (const { load, read } of everybody) {
        expect(await read('/')).toBe(`Notes of ${now}`)
        const { answer, kept } = await load('/')
        expect({ kept, text: await text(answer) }).toEqual({ kept: true, text: `Notes of ${now}` })
      }
      await people.switchTo(id)
      expect(await Promise.all(everybody.map(({ read }) => read('/')))).toEqual([`Notes of ${next}`, `Notes of ${next}`])
    }
    expect(people.refused).toEqual([])
    expect(await old.processes()).toBe(2)
    expect(await changed.processes()).toBe(1)
  })

  test('leave the old app before it is stopped, so that it ends by itself', async () => {
    await using old = await open('old')
    await using changed = await open('new')
    await using people = await connectPeople({ id: old.id, address: old.address, people: ['Ada'], signal })
    const { load, read } = browser(people.proxies.Ada!)
    const { answer: news } = await load('/news')
    expect(String(await once(news, 'data'))).toBe('hello')
    await Promise.all([expect(once(news, 'end')).rejects.toThrow('aborted'), people.disconnect()])
    await expect(load('/')).rejects.toThrow('Refused with 5')
    await docker(['stop', '--timeout', '10', old.id])
    expect(await docker(['inspect', '--format', '{{.State.ExitCode}}', old.id])).toBe('0')
    await people.switchTo(changed.id)
    expect(await read('/')).toBe('Notes of new')
    expect(people.refused).toEqual([{ person: 'Ada', address: '127.0.0.1:8080', why: 'The app is being replaced' }])
  })

  test('get every byte, and somebody who reads slowly holds up nobody', async () => {
    await using app = await open('old')
    await using people = await connectPeople({ id: app.id, address: app.address, people: ['Ada', 'Ben'], signal })
    const [ada, ben] = [browser(people.proxies.Ada!), browser(people.proxies.Ben!)]
    const waiting = await Promise.all(Array.from({ length: 3 }, () => ada.load('/photo')))
    const photo = Buffer.alloc(20_000_000, 'A photo of the notes. ')
    expect((await buffer((await ben.load('/photo')).answer)).equals(photo)).toBe(true)
    // Nobody has read them yet, so the app still has them, and not the memory of this computer
    expect(await ada.read('/sending')).toBe('3')
    for (const { answer } of waiting) expect((await buffer(answer)).equals(photo)).toBe(true)

    const letter = randomBytes(5_000_000)
    expect(await ben.read('/print', letter)).toBe(createHash('sha256').update(letter).digest('hex'))

    // Not HTTP any more: each side may say its last word long before the other one does
    const upgrade = (path: string) => `GET ${path} HTTP/1.1\r\nHost: notes\r\nConnection: Upgrade\r\nUpgrade: notes\r\n\r\n`
    const reading = await dial(people.proxies.Ada!, '127.0.0.1:8080')
    reading.end(`${upgrade('/')} and back`)
    let said = ''
    for await (const part of reading) {
      said += part
      await setTimeout(5)
    }
    expect(said.endsWith(`\r\n\r\nhello and back${photo.toString('latin1', 0, 5_000_000)}bye`)).toBe(true)

    const telling = await dial(people.proxies.Ada!, '127.0.0.1:8080')
    telling.write(upgrade('/listen'))
    await once(telling.resume(), 'end')
    telling.end('and one more thing')
    while ((await ada.read('/heard')) !== 'and one more thing') await setTimeout(20)
  })

  test('are seen leaving by the app, and see when it cuts them off', async () => {
    await using app = await open('old')
    await using people = await connectPeople({ id: app.id, address: app.address, people: ['Ada'], signal })
    const { load, read } = browser(people.proxies.Ada!)
    const { answer } = await load('/photo')
    await once(answer, 'data')
    answer.destroy()
    while ((await read('/cancelled')) !== '1') await setTimeout(20)
    await expect(text((await load('/cut')).answer)).rejects.toThrow('aborted')
  })

  test('are told why when the app is gone', async () => {
    await using app = await open('old')
    await using people = await connectPeople({ id: app.id, address: app.address, people: ['Ada'], signal })
    const { load, read } = browser(people.proxies.Ada!)
    expect(await read('/')).toBe('Notes of old')
    await docker(['kill', app.id])
    await expect(load('/')).rejects.toThrow()
    await people.switchTo(app.id)
    await expect(load('/')).rejects.toThrow('Refused with 5')
    expect(people.refused.at(-1)).toEqual({ person: 'Ada', address: '127.0.0.1:8080', why: expect.stringContaining('is not running') })
  })

  test.each(['close', 'the signal of the run'])('leave nothing behind after %s', async (how) => {
    const run = new AbortController()
    await using app = await open('old')
    const people = await connectPeople({ id: app.id, address: app.address, people: ['Ada', 'Ben'], signal: run.signal })
    const { answer } = await browser(people.proxies.Ada!).load('/news')
    if (how !== 'close') run.abort()
    await Promise.all([expect(text(answer)).rejects.toThrow('aborted'), people.close(), people.close()])
    expect(await app.processes()).toBe(1)
    await expect(dial(people.proxies.Ben!, '127.0.0.1:8080')).rejects.toThrow('ECONNREFUSED')
    if (how !== 'close') await expect(connectPeople({ id: app.id, address: app.address, people: ['Ada'], signal: run.signal })).rejects.toThrow('aborted')
  })
})
