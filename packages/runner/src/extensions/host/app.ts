import { addAbortListener } from 'node:events'
import { isIP } from 'node:net'

// A search can have several requests in flight. No status means there was no answer.
export type AppEvent =
  | { kind: 'request', id: number, as: string, signIn: boolean, method: string, url: string, contentType: string | null, body?: string | null }
  | { kind: 'answer', id: number, status?: number }

type App = {
  url: string
  people: Record<string, string>
  origins: string[]
  signal: AbortSignal
  seen?: (event: AppEvent) => void
}

function appPath(path: string, origin: string) {
  if (typeof path !== 'string' || !/^\/(?!\/)[^\\\x00-\x1f\x7f]*$/.test(path)
    || /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(path.split(/[?#]/, 1)[0]!)) {
    throw new Error('Give a path on the app, starting with a single / and without . or .. segments.')
  }
  return new URL(path, origin)
}

/* eslint-disable no-restricted-globals, unicorn/prefer-temporal -- Cookie expiry follows the server's wall clock, also in containers with Node 22. */
const now = () => Date.now()
function expiry(seconds?: string, date?: string) {
  if (seconds && /^-?\d+$/.test(seconds)) return now() + Number(seconds) * 1000
  return date ? Date.parse(date) : Infinity
}
/* eslint-enable no-restricted-globals, unicorn/prefer-temporal */

// The app and each service have their own cookies, even on different ports of the same host.
function cookies() {
  const kept = new Map<string, { origin: string, path: string, pair: string, expires: number }>()
  function keep(headers: Headers, { origin, protocol, hostname, pathname }: URL) {
    for (const line of headers.getSetCookie()) {
      const [pair = '', ...rules] = line.split(';').map(part => part.trim())
      if (pair.indexOf('=') < 1) continue
      const name = pair.slice(0, pair.indexOf('=')).trim()
      const rule = (key: string) => rules.findLast(r => r.toLowerCase().startsWith(key + '='))?.slice(key.length + 1).trim()
      const domain = rule('domain')?.toLowerCase().replace(/^\./, '')
      if (domain && domain !== hostname && (isIP(hostname) || !hostname.endsWith('.' + domain))) continue
      if (protocol !== 'https:' && hostname !== '127.0.0.1' && hostname !== 'localhost' && rules.some(r => /^secure$/i.test(r))) continue
      const scope = rule('path')
      const path = scope?.startsWith('/') ? scope : pathname.slice(0, pathname.lastIndexOf('/')) || '/'
      const key = origin + ' ' + name + ' ' + path
      const expires = expiry(rule('max-age'), rule('expires'))
      if (expires <= now()) kept.delete(key)
      else kept.set(key, { origin, path, pair, expires })
    }
  }
  function current(origin: string) {
    const time = now()
    const active = []
    for (const [key, cookie] of kept) {
      if (cookie.expires <= time) kept.delete(key)
      else if (cookie.origin === origin) active.push(cookie)
    }
    return active
  }
  return {
    keep,
    has: (origin: string) => current(origin).length > 0,
    send(headers: Headers, { origin, pathname }: URL) {
      const value = current(origin)
        .filter(({ path }) => pathname === path || pathname.startsWith(path.endsWith('/') ? path : path + '/'))
        .toSorted((a, b) => b.path.length - a.path.length)
        .map(({ pair }) => pair).join('; ')
      if (value) headers.set('cookie', value)
      else headers.delete('cookie')
    },
  }
}

type Cookies = ReturnType<typeof cookies>

// Keep the fields or JSON for replay. A file or stream cannot be replayed as text.
function sentBody(body: RequestInit['body']) {
  if (body == null) return
  return typeof body === 'string' || body instanceof URLSearchParams ? String(body) : null
}

export function signIn({ url, people, origins, signal, seen }: App) {
  const app = new URL(url).origin
  const allowed = new Set([app, ...origins])
  const sessions = new Map<string, ReturnType<typeof begin>>()
  let next = 0

  async function send(as: string, jar: Cookies, at: URL, request: Request, signingIn: boolean, body?: string | null) {
    request.signal.throwIfAborted()
    jar.send(request.headers, at)
    const id = ++next
    seen?.({ kind: 'request', id, as, signIn: signingIn, url: at.href, method: request.method,
      contentType: request.headers.get('content-type'), body })
    let response
    try {
      response = await fetch(request)
      jar.keep(response.headers, at)
      return response
    } finally {
      seen?.({ kind: 'answer', id, status: response?.status })
    }
  }

  async function login(as: string, jar: Cookies, until: AbortSignal) {
    if (!Object.hasOwn(people, as)) throw new Error(`Add “${as}” and their sign-in path to recipe.people.`)
    try {
      let at = appPath(people[as]!, app)
      for (let redirects = 0; redirects <= 20; redirects++) {
        if (!allowed.has(at.origin) || !['http:', 'https:'].includes(at.protocol) || at.username || at.password) {
          throw new Error('Only the app and the services of this check can be used to sign in.')
        }
        const request = new Request(at, { redirect: 'manual', signal: until })
        const response = await send(as, jar, at, request, true)
        // An app can send the cookie before it has saved the session, so wait for the whole answer.
        await response.arrayBuffer()
        const next = response.headers.get('location')
        if (next && [301, 302, 303, 307, 308].includes(response.status)) {
          at = new URL(next, at)
          continue
        }
        if (at.origin !== app) throw new Error('The sign-in must end in the app.')
        if (!response.ok) throw new Error(`The app answered with status ${response.status}.`)
        if (!jar.has(app)) throw new Error('The app set no cookie. No JavaScript of the page runs here.')
        return
      }
      throw new Error('Too many redirects.')
    } catch (error) {
      until.throwIfAborted()
      throw new Error(`Signing in as “${as}” failed. ${(error as Error).message}`, { cause: error })
    }
  }

  // Only the sign-in is shared. If it fails or everyone waiting for it cancels, the next request starts another.
  function begin(as: string) {
    const jar = cookies()
    const stop = new AbortController()
    let pending = as === 'visitor' ? undefined : login(as, jar, AbortSignal.any([signal, stop.signal]))
    let waiting = 0
    return async (caller: AbortSignal) => {
      if (!pending) return jar
      waiting++
      const cancelled = Promise.withResolvers<never>()
      using _ = addAbortListener(caller, () => cancelled.reject(caller.reason))
      try {
        await Promise.race([pending, cancelled.promise])
        pending = undefined
        return jar
      } finally {
        waiting--
        if (!waiting && pending) {
          sessions.delete(as)
          stop.abort(caller.reason)
        }
      }
    }
  }

  return (as: string) => async (path: string, init: RequestInit = {}) => {
    const at = appPath(path, app)
    const until = init.signal ? AbortSignal.any([signal, init.signal]) : signal
    until.throwIfAborted()
    const request = new Request(at, { ...init, redirect: 'manual', signal: until })
    request.headers.set('origin', app)
    const body = sentBody(init.body)
    let session = sessions.get(as)
    if (!session) {
      session = begin(as)
      sessions.set(as, session)
    }
    return send(as, await session(request.signal), at, request, false, body)
  }
}
