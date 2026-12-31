import { once } from 'node:events'
import { createServer, type RequestListener, type ServerResponse } from 'node:http'
import { text } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { signIn, type AppEvent } from './app.ts'

async function listen(answer: RequestListener) {
  const server = createServer(answer)
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No HTTP listener')
  return Object.assign(server, { url: 'http://127.0.0.1:' + address.port })
}

const { signal } = new AbortController()
const people = { iris: '/join/iris', lee: '/join/lee' }

test('a hundred calls share one sign-in and can reach the app before the first one finishes', async () => {
  const entries: string[] = []
  const waiting = Promise.withResolvers<void>()
  let reads = 0
  await using app = await listen(async ({ url, headers }, reply) => {
    if (url!.startsWith('/join/')) {
      entries.push(url!)
      return reply.writeHead(303, { Location: '/', 'Set-Cookie': 'member=' + url!.slice(6) + '; HttpOnly; Path=/' }).end()
    }
    if (url!.startsWith('/tickets?')) {
      if (++reads === 2) waiting.resolve()
      await waiting.promise
    }
    if (!headers.cookie) reply.setHeader('Set-Cookie', 'basket=1')
    reply.end(headers.cookie ?? 'guest')
  })
  const sent: string[] = []
  const options = { url: app.url, people, origins: [], signal, seen(event: AppEvent) {
    if (event.kind === 'request' && event.as === 'iris' && !event.signIn) sent.push(event.url)
  } }
  const as = signIn(options)
  const iris = as('iris')
  expect(entries).toEqual([])
  const paths = Array.from({ length: 100 }, (_, i) => '/tickets?day=' + i)
  const tickets = paths.map(async (path, i) => (await as('iris')(path, i === 0 ? { signal } : {})).text())
  const lee = as('lee')('/me', { headers: { Cookie: 'member=iris' } })
  const guest = as('visitor')('/me', { headers: { Cookie: 'member=lee' } })
  expect(await Promise.all(tickets)).toEqual(Array(100).fill('member=iris'))
  expect(sent).toEqual(paths.map(path => app.url + path))
  expect(await (await lee).text()).toBe('member=lee')
  expect(await (await guest).text()).toBe('guest')
  expect(await (await as('visitor')('/me')).text()).toBe('basket=1')
  expect(await (await iris('/me')).text()).toBe('member=iris')
  expect(entries.toSorted()).toEqual(['/join/iris', '/join/lee'])
  expect(await (await signIn(options)('visitor')('/me')).text()).toBe('guest')
})

test('only sign-in follows redirects and each service keeps its own cookies', async () => {
  const visits: [string, string | undefined][] = []
  const events: AppEvent[] = []
  await using code = await listen(({ url, headers }, reply) => {
    visits.push([url!, headers.cookie])
    reply.writeHead(307, { Location: identity.url + '/verify', 'Set-Cookie': 'id=code' }).end()
  })
  await using identity = await listen(({ url, headers }, reply) => {
    visits.push([url!, headers.cookie])
    if (url === '/begin') reply.writeHead(302, { Location: code.url + '/confirm', 'Set-Cookie': 'id=login' }).end()
    else reply.writeHead(308, { Location: app.url + '/return' }).end()
  })
  await using app = await listen(({ url, headers }, reply) => {
    visits.push([url!, headers.cookie])
    if (url === '/join/iris') reply.writeHead(303, { Location: identity.url + '/begin', 'Set-Cookie': 'id=app; Path=/' }).end()
    else if (url === '/return') reply.writeHead(301, { Location: 'account' }).end()
    else reply.end()
  })
  const as = signIn({ url: app.url, people, origins: [identity.url, code.url], signal, seen: e => events.push(e) })
  await as('iris')('/bookings?next=1')
  expect(visits).toEqual([
    ['/join/iris', undefined], ['/begin', undefined], ['/confirm', undefined], ['/verify', 'id=login'],
    ['/return', 'id=app'], ['/account', 'id=app'], ['/bookings?next=1', 'id=app'],
  ])
  const origins = [app.url, identity.url, code.url, identity.url, app.url, app.url, app.url]
  const statuses = [303, 302, 307, 308, 301, 200, 200]
  expect(events).toMatchObject(visits.flatMap(([path], i) => [
    { kind: 'request', id: i + 1, as: 'iris', signIn: i < 6, method: 'GET', url: origins[i] + path },
    { kind: 'answer', id: i + 1, status: statuses[i] },
  ]))
  expect(JSON.stringify(events)).not.toContain('id=')
})

test('a refused form and a JSON save keep their original answers, fields and app origin', async () => {
  const events: AppEvent[] = []
  const sent: unknown[] = []
  await using app = await listen(async (request, reply) => {
    const { headers, method, url } = request
    const body = await text(request)
    sent.push([method, url, headers.origin, headers.cookie, headers['content-type'], body])
    if (url === '/reserve') reply.writeHead(422, { 'Set-Cookie': 'basket=two' }).end('This trip is full.')
    else reply.writeHead(303, { Location: '/paid' }).end('See receipt')
  })
  const guest = signIn({ url: app.url, people: {}, origins: [], signal, seen: event => events.push(event) })('visitor')
  const fields = new URLSearchParams({ route: 'Hill & Bay' })
  const refused = await guest('/reserve', { method: 'post', body: fields, headers: { Origin: 'https://elsewhere.example' } })
  expect(refused.status).toBe(422)
  expect(await refused.text()).toBe('This trip is full.')
  const body = JSON.stringify({ seats: 3 })
  const saved = await guest('/buy', { method: 'PUT', body, headers: { 'Content-Type': 'application/json' }, redirect: 'follow' })
  expect(saved.status).toBe(303)
  expect(saved.headers.get('location')).toBe('/paid')
  expect(await saved.text()).toBe('See receipt')
  expect(sent).toEqual([
    ['POST', '/reserve', app.url, undefined, 'application/x-www-form-urlencoded;charset=UTF-8', 'route=Hill+%26+Bay'],
    ['PUT', '/buy', app.url, 'basket=two', 'application/json', body],
  ])
  expect(events).toMatchObject([
    { kind: 'request', id: 1, method: 'POST', body: fields.toString(), contentType: 'application/x-www-form-urlencoded;charset=UTF-8' },
    { kind: 'answer', id: 1, status: 422 },
    { kind: 'request', id: 2, method: 'PUT', body, contentType: 'application/json' },
    { kind: 'answer', id: 2, status: 303 },
  ])
})

test('cookies follow path boundaries, updates and expiry, including on a redirect', async () => {
  await using app = await listen(({ url, headers }, reply) => {
    if (url === '/join/iris') reply.writeHead(302, { Location: '/join/finish', 'Set-Cookie': [
      'pass=one; Path=/', 'pass=local', 'type=member; Path=/card', 'city=old; Path=/', 'other=1; Domain=another.example; Path=/',
    ] })
    if (url === '/join/finish') reply.setHeader('Set-Cookie', [
      'city=; path=/; Max-Age=0', 'pass=two; path=/; Expires=Wed, 01 Jan 1997 05:00:00 GMT; Max-Age=120',
      'expired=1; Path=/; Expires=Wed, 01 Jan 1997 05:00:00 GMT',
    ])
    if (url === '/card/1') reply.setHeader('Set-Cookie', ['type=; Path=/card; max-age=-1', 'pass=three; path=/'])
    reply.end(headers.cookie)
  })
  const read = signIn({ url: app.url, people, signal, origins: [] })('iris')
  expect(await (await read('/join')).text()).toBe('pass=local; pass=two')
  expect(await (await read('/cards')).text()).toBe('pass=two')
  expect(await (await read('/card/1')).text()).toBe('type=member; pass=two')
  expect(await (await read('/card')).text()).toBe('pass=three')
})

test('bad paths and unknown people never reach the app, even to sign in', async () => {
  const visits: string[] = []
  await using app = await listen(({ url }, reply) => {
    visits.push(url!)
    reply.end()
  })
  const as = signIn({ url: app.url, people: { ...people, tam: '//other.example' }, origins: [], signal })
  for (const path of ['page', app.url + '/page', '//other.example', '/\\other.example', '/\n/other.example', '/../page', '/a/%2e./b']) {
    await expect(as('iris')(path)).rejects.toThrow('path on the app')
  }
  await expect(as('tam')('/')).rejects.toThrow(/tam.*path on the app/)
  for (const name of ['rex', 'constructor']) {
    await expect(as(name)('/')).rejects.toThrow(`Add “${name}” and their sign-in path to recipe.people.`)
  }
  expect(visits).toEqual([])
})

test('the sign-in has to return to the app with a cookie and cannot leave the configured services', async () => {
  let outside = 0
  await using other = await listen((_, reply) => {
    outside++
    reply.end()
  })
  await using identity = await listen(({ url }, reply) => {
    reply.setHeader('Set-Cookie', 'id=service')
    if (url === '/return') reply.writeHead(302, { Location: app.url + '/page' })
    if (url === '/leave') reply.writeHead(302, { Location: other.url })
    reply.end()
  })
  let reached = 0
  await using app = await listen(({ url }, reply) => {
    if (url === '/reserve') reached++
    else if (url === '/page') return reply.end('<script>document.cookie = "ticket=mine"</script>')
    else if (url === '/refused') reply.writeHead(401, { 'Set-Cookie': 'lang=en' })
    else if (url === '/loop') reply.writeHead(303, { Location: '/loop' })
    else reply.writeHead(302, { Location: identity.url + url })
    reply.end()
  })
  const as = signIn({ url: app.url, origins: [identity.url], signal,
    people: { fin: '/leave', kim: '/stay', jo: '/return', ren: '/refused', may: '/loop' } })
  await expect(as('fin')('/reserve')).rejects.toThrow(/fin.*services/)
  await expect(as('kim')('/reserve')).rejects.toThrow(/kim.*end in the app/)
  await expect(as('jo')('/reserve')).rejects.toThrow(/jo.*no cookie.*JavaScript/)
  await expect(as('ren')('/reserve')).rejects.toThrow(/ren.*401/)
  await expect(as('may')('/reserve')).rejects.toThrow(/may.*redirects/)
  expect(outside).toBe(0)
  expect(reached).toBe(0)
})

test('sign-in waits for the whole answer, because an app can send the cookie before it has saved the session', async () => {
  const saved = new Set<string>()
  await using app = await listen(async ({ url, headers }, reply) => {
    if (!url!.startsWith('/join/')) return reply.writeHead(saved.has(headers.cookie!) ? 200 : 401).end()
    const session = 'member=' + url!.slice(6)
    reply.writeHead(url === '/join/lee' ? 303 : 200, { Location: '/', 'Set-Cookie': session + '; Path=/' }).write('Welcome')
    await setTimeout(50)
    saved.add(session)
    reply.end('!')
  })
  const as = signIn({ url: app.url, people, origins: [], signal })
  const replies = await Promise.all([as('iris')('/tickets'), as('lee')('/tickets')])
  expect(replies.map(({ status }) => status)).toEqual([200, 200])
})

test('calls that wait for the same sign-in fail with it, and the next one signs in again', async () => {
  let entries = 0
  await using app = await listen(({ url, headers }, reply) => {
    if (url === '/join/iris' && ++entries === 1) return reply.writeHead(503).end()
    reply.setHeader('Set-Cookie', 'id=one; Path=/').end(headers.cookie)
  })
  const iris = signIn({ url: app.url, people, origins: [], signal })('iris')
  const failed = await Promise.allSettled([iris('/one'), iris('/two')])
  expect(failed.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
  expect(entries).toBe(1)
  expect(await (await iris('/three')).text()).toBe('id=one')
  expect(entries).toBe(2)
})

test('a caller can cancel during the shared sign-in without stopping the others or losing their session', async () => {
  const signingIn = Promise.withResolvers<ServerResponse>()
  const visits: string[] = []
  await using app = await listen(({ url, headers }, reply) => {
    visits.push(url!)
    if (url === '/join/iris') signingIn.resolve(reply)
    else reply.end(headers.cookie)
  })
  const iris = signIn({ url: app.url, people, signal, origins: [] })('iris')
  const first = new AbortController()
  const cancelled = iris('/one', { signal: first.signal })
  const other = iris('/two')
  const response = await signingIn.promise
  first.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  response.writeHead(200, { 'Set-Cookie': 'id=one; Path=/' }).end()
  expect(await (await other).text()).toBe('id=one')
  const third = new AbortController()
  const immediate = iris('/three', { signal: third.signal })
  third.abort()
  await expect(immediate).rejects.toMatchObject({ name: 'AbortError' })
  expect(await (await iris('/four')).text()).toBe('id=one')
  expect(visits).toEqual(['/join/iris', '/two', '/four'])
})

test('cancelling the last caller ends sign-in and stopping the app ends every outstanding request', async () => {
  const pending = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const both = Promise.withResolvers<void>()
  let count = 0
  await using app = await listen(({ url }, reply) => {
    if (url === '/join/iris') {
      reply.once('close', () => closed.resolve())
      pending.resolve()
    } else if (++count === 2) both.resolve()
  })
  const stop = new AbortController()
  const events: AppEvent[] = []
  const as = signIn({ url: app.url, people, signal: stop.signal, origins: [], seen: e => events.push(e) })
  const caller = new AbortController()
  const login = as('iris')('/me', { signal: caller.signal })
  await pending.promise
  caller.abort()
  await expect(login).rejects.toMatchObject({ name: 'AbortError' })
  await closed.promise
  const first = as('visitor')('/one', { signal })
  const second = as('visitor')('/two')
  await both.promise
  stop.abort()
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  await expect(second).rejects.toMatchObject({ name: 'AbortError' })
  await expect(as('lee')('/me')).rejects.toMatchObject({ name: 'AbortError' })
  expect(events.filter(e => e.kind === 'request').map(e => e.url)).toEqual(['/join/iris', '/one', '/two'].map(path => app.url + path))
  const ends = events.filter(e => e.kind === 'answer')
  expect(ends.map(e => e.id).toSorted()).toEqual([1, 2, 3])
  expect(ends.every(e => e.status === undefined)).toBe(true)
})
