import { once } from 'node:events'
import { request as plain, validateHeaderName, validateHeaderValue, type IncomingMessage } from 'node:http'
import { request as secure } from 'node:https'
import { aborted, promisify } from 'node:util'
import { brotliDecompress, gunzip, inflate, zstdDecompress } from 'node:zlib'
import { bodyLimit, type HttpReply, type HttpRequest } from '@vostride/protocol/after'
import type { Offers } from '@vostride/protocol/extension'
import { automaticHeaders, type Sent } from '../connections/requests.ts'
import { address } from './address.ts'
import { readKey } from './keys.ts'
import { CallbackError } from './process.ts'

type Headers = Record<string, string>
type Reply = { status: number, headers: Headers, body: Buffer }
export type Delivery = ({ left: true } & Reply) | { left: boolean, reason: string, status?: number }
export type Through = (request: Sent, send: () => Promise<Delivery>) => Promise<Reply | Delivery>
type Setup = { project: string, extension: string, keys: Offers['keys'] }

const hop = new Set(['connection', 'expect', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
const unpack = new Map<string, (body: Buffer, options: { maxOutputLength: number }) => Promise<Buffer>>([
  ['gzip', promisify(gunzip)], ['br', promisify(brotliDecompress)], ['deflate', promisify(inflate)], ['zstd', promisify(zstdDecompress)],
])
const tooLarge = (what: string, size: string | number) => new CallbackError(`The ${what} body has ${size} bytes. It can have at most ${bodyLimit}.`)

function decode(data: string) {
  try {
    const bytes = Uint8Array.fromBase64(data, { lastChunkHandling: 'strict' })
    return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new CallbackError('The request needs UTF-8 text.')
  }
}

async function bodyOf(response: IncomingMessage) {
  if (response.statusCode === 204 || response.statusCode === 304) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > bodyLimit) throw tooLarge('response', response.headers['content-length'] ?? `at least ${size}`)
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks, size)
  const encoding = response.headers['content-encoding']?.toLowerCase()
  if (!size || !encoding || encoding === 'identity') return body
  const open = unpack.get(encoding)
  if (!open) throw new CallbackError('The service used an unsupported compression format.')
  try {
    return await open(body, { maxOutputLength: bodyLimit })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge('uncompressed response', 'more than ' + bodyLimit)
    throw new CallbackError('Could not unpack the service’s answer.')
  }
}

// Decode JSON escapes (including surrogate pairs) and percent bytes. Keep the position of each byte in the original.
const escapes = /%[\da-fA-F]{2}|\\(?:u[dD][89aAbB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|u[\da-fA-F]{4}|[/\\"])/g
function unescapeBytes(text: string) {
  const bytes = Buffer.allocUnsafe(text.length)
  const offsets = new Uint32Array(text.length + 1)
  let at = 0
  let out = 0
  function copy(to: number) {
    while (at < to) {
      offsets[out] = at
      bytes[out++] = text.charCodeAt(at++)
    }
  }
  for (const { index, 0: escape } of text.matchAll(escapes)) {
    copy(index)
    const begin = out
    if (escape.startsWith('%')) bytes[out++] = Number.parseInt(escape.slice(1), 16)
    else out += bytes.write(JSON.parse('"' + escape + '"'), out)
    offsets.fill(at, begin, out)
    at += escape.length
  }
  copy(text.length)
  offsets[out] = text.length
  return { source: bytes.toString('latin1', 0, out), offsets }
}

// Work on bytes, even for a binary reply. Replace matches without rewriting the surrounding text.
function hide(text: string, secrets: Map<string, string>) {
  const forms: { source: string, offsets?: Uint32Array }[] = [{ source: text }]
  if (text.search(escapes) >= 0) forms.push(unescapeBytes(text))
  const spans: { from: number, to: number, put: string }[] = []
  let length = text.length
  for (const [value, put] of secrets) {
    for (const { source, offsets } of forms) {
      for (let i = source.indexOf(value); i >= 0; i = source.indexOf(value, i + value.length)) {
        const from = offsets?.[i] ?? i
        const to = offsets?.[i + value.length] ?? i + value.length
        if (offsets && to - from === value.length && text.startsWith(value, from)) continue
        length += put.length - (to - from)
        if (length > bodyLimit) throw tooLarge('masked response', 'more than ' + bodyLimit)
        spans.push({ from, to, put })
      }
    }
  }
  let start = 0
  let result = ''
  for (const { from, to, put } of spans.toSorted((a, b) => a.from - b.from || b.to - a.to)) {
    if (from >= start) result += text.slice(start, from) + put
    start = Math.max(start, to)
  }
  return result + text.slice(start)
}

// Only the original stand-ins can ask for a key. Give the grant stable names, including inside Basic.
// Keep the original request separate: the callback cannot change the bytes that send() will use.
function prepare(input: HttpRequest, keys: Offers['keys'], standIn: string) {
  const { method, url, body } = input
  const parsed = URL.parse(url)
  if (!parsed || !/^https?:\/\//i.test(url) || url.includes('#') || parsed.username || parsed.password || /[\s\\\p{Cc}]/u.test(url)) {
    throw new CallbackError('Give a complete HTTP or HTTPS address without a username or password.')
  }
  const { origin, pathname, search } = parsed
  const names = Object.keys(keys).toSorted((a, b) => b.length - a.length)
  const here = names.filter(name => keys[name]!.address === origin)
  if (!here.length) throw new CallbackError(`The extension has no key for ${origin}. Register a key for this address first.`)
  const placeholder = (name: string) => `vostride-${standIn}-${name}`
  // Match once, longest name first. The stand-in for bot-api can belong to a different origin than bot.
  const pattern = new RegExp(RegExp.escape(placeholder('')) + '(' + names.map(RegExp.escape).join('|') + ')', 'g')
  const replace = (text: string, get: (name: string) => string) => text.replaceAll(pattern, (_, name) => get(name))
  const show = (text: string) => replace(text, name => `{key.${name}}`)
  const headers: Headers = Object.create(null)
  const basic = new Set<string>()
  for (const [given, value] of Object.entries(input.headers)) {
    const name = given.toLowerCase()
    if (hop.has(name) || (automaticHeaders.has(name) && name !== 'accept')) continue
    if (Object.hasOwn(headers, name)) throw new CallbackError('Give each header only once.')
    // A key can be the encoded user and password itself. Its stand-in has hyphens and so isn't Base64.
    const encoded = /^Basic +([a-z\d+/]+=*)$/i.exec(value)?.[1]
    if (encoded) basic.add(name)
    headers[name] = encoded ? 'Basic ' + decode(encoded) : value
  }
  const text = body && decode(body)
  if (text && Buffer.byteLength(text) > bodyLimit) throw tooLarge('request', Buffer.byteLength(text))
  const shown: Sent = {
    method, url: show(parsed.href), headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, show(value)])),
    ...text !== undefined && { body: show(text) },
  }

  function fill(values: Map<string, string>) {
    const secrets = new Map<string, string>()
    for (const [name, value] of values) {
      // Node reads HTTP headers as Latin-1. A JSON response normally has the UTF-8 bytes of the same value.
      const bytes = Buffer.from(value).toString('latin1')
      secrets.set(value, placeholder(name))
      secrets.set(bytes, placeholder(name))
      // A key from an address has escapes of its own, and an answer may have resolved them.
      secrets.set(unescapeBytes(bytes).source, placeholder(name))
      secrets.set(Buffer.from(value).toBase64(), Buffer.from(placeholder(name)).toBase64())
    }
    const put = (text: string, query = false) => replace(text, name => {
      const value = values.get(name)
      return value ? query ? encodeURIComponent(value) : value : placeholder(name)
    })
    const fields = Object.fromEntries(Object.entries(headers).map(([name, value]) => {
      let actual = put(value)
      if (basic.has(name)) {
        const encoded = Buffer.from(actual.slice(6)).toBase64()
        secrets.set(encoded, Buffer.from(value.slice(6)).toBase64())
        actual = 'Basic ' + encoded
      }
      validateHeaderName(name)
      validateHeaderValue(name, actual)
      return [name, actual]
    }))
    // For a webhook the whole URL can be the key. Accept it in place of the whole path, on the same origin only.
    const webhook = here.find(name => pathname === '/' + placeholder(name) && !search && /^https?:\/\//i.test(values.get(name)!))
    // A value in the query has to be encoded. A key beside the names, such as the signed part of an Azure address, already is.
    const query = put(search.replaceAll(/=[^&]*/g, value => put(value, true)))
    const target = new URL(webhook ? values.get(webhook)! : origin + put(pathname) + query)
    if (target.origin !== origin || target.username || target.password || target.hash) throw new CallbackError('The key changes the destination.')
    if (webhook) {
      const path = target.href.slice(origin.length + 1)
      if (path) for (const form of [path, unescapeBytes(path).source]) secrets.set(form, placeholder(webhook))
    }
    return { target, fields, secrets }
  }
  return { shown, here, origin, text, fill }
}

// One instance per extension and verification. Every new process shares the same refusal.
export function openHttp({ project, extension, keys }: Setup) {
  let refused: string | undefined
  async function route(input: HttpRequest, standIn: string, through: Through, until: AbortSignal): Promise<HttpReply> {
    const { shown, here, origin, text, fill } = prepare(input, keys, standIn)
    const stop = new AbortController()
    const signal = AbortSignal.any([until, stop.signal])
    let used = false
    async function send(): Promise<Delivery> {
      if (used || signal.aborted || refused) return { left: false, reason: refused ?? 'This request has already ended.' }
      used = true
      let left = false
      let status: number | undefined
      try {
        const values = new Map<string, string>()
        for (const key of here) {
          const current = await readKey({ project, extension, key, origin })
          if ('problem' in current) return { left: false, reason: current.problem }
          values.set(key, current.value)
        }
        const { target, fields, secrets } = fill(values)
        if (refused || signal.aborted) return { left: false, reason: refused ?? 'This request has ended.' }
        const request = target.protocol === 'https:' ? secure : plain
        const outgoing = request(target, {
          method: input.method, signal, agent: false, rejectUnauthorized: true,
          headers: {
            ...fields, 'accept-encoding': 'gzip, br', 'user-agent': 'vostride',
            ...text !== undefined && { 'content-length': Buffer.byteLength(text) },
          },
        })
        outgoing.once('socket', socket => {
          socket.once(target.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
            if (refused || signal.aborted) return outgoing.destroy(new Error())
            left = true
            outgoing.end(text)
          })
        })
        const [response] = await once(outgoing, 'response') as [IncomingMessage]
        status = response.statusCode!
        if (status === 401 || status === 403) refused = `${address(origin).shown} refused the key (${status}). Check the key before trying again.`
        if (status >= 300 && status < 400 && (status !== 304 || response.headers.location !== undefined)) {
          response.destroy()
          return { left: true, status, reason: 'The service asked for a redirect. Use the final address instead.' }
        }
        const bytes = input.method === 'HEAD' ? Buffer.alloc(0) : await bodyOf(response)
        const headers: Headers = Object.create(null)
        for (const [name, value] of Object.entries(response.headers)) {
          if (hop.has(name) || name === 'content-length' || name === 'content-encoding' || hide(name, secrets) !== name) continue
          headers[name] = hide([value].flat().join(', '), secrets)
        }
        const body = Buffer.from(hide(bytes.toString('latin1'), secrets), 'latin1')
        return { left: true, status, headers, body }
      } catch (error) {
        // A parser or TLS error can quote bytes of the request or response. Never pass it or its cause on.
        const reason = error instanceof CallbackError ? error.message : signal.aborted ? 'This request has ended.'
          : left ? 'The service did not give a complete answer.' : refused ?? `Could not connect to ${origin}. Check the address and certificate.`
        return { left, reason, ...status && { status } }
      }
    }
    try {
      if (refused) throw new CallbackError(refused)
      until.throwIfAborted()
      const answer = await Promise.race([through(shown, send), aborted(until, stop)])
      if (until.aborted || !answer) throw new CallbackError('This request has ended.')
      if ('reason' in answer) throw new CallbackError(answer.reason)
      if (answer.body.length > bodyLimit) throw tooLarge('response', answer.body.length)
      return { status: answer.status, headers: answer.headers, body: answer.body.toBase64() }
    } finally {
      stop.abort()
    }
  }
  return { route, refused: () => refused }
}
