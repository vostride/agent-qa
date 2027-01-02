import { isDeepStrictEqual } from 'node:util'
import { parseData } from '@vostride/protocol/cases'
import { hole, querySpaces, type HttpRequest, type Result } from '@vostride/protocol/grants'
import { parseValue } from '@vostride/protocol/json'
import { object } from '../extensions/packages/manifest.ts'
import { literal } from '../plain.ts'

// What vostride knows once the check is over, as far as it may leave
export type Results = Partial<Record<Result, unknown>>
// A request the way a grant writes it: {key.bot} stands for the key, also in the address and inside Basic.
export type Sent = { method: string; url: string; headers: Record<string, string>; body?: string }

export const quoted = (text: string) => `“${literal(text.length > 200 ? text.slice(0, 200).toWellFormed() + '…' : text)}”`

// Node and its packages add these by themselves. The runner passes on `accept` and writes the others anew.
export const automaticHeaders = new Set([
  'accept', 'accept-encoding', 'accept-language', 'connection', 'content-length', 'host', 'sec-fetch-mode', 'transfer-encoding', 'user-agent',
])

const scalar = (value: unknown) => typeof value === 'string' || typeof value === 'number'
const same = (value: unknown, known: unknown) =>
  isDeepStrictEqual(value, known) || (scalar(value) && scalar(known) && String(value) === String(known))

function addressProblem({ url, fields = {} }: HttpRequest, sent: string, results: Results) {
  const parts = querySpaces(url).split(hole)
  const pattern = new RegExp('^' + parts.map((part, i) => i % 2 ? '([^/?#&]*)' : RegExp.escape(part)).join('') + '$', 'd')
  const match = pattern.exec(querySpaces(sent))
  if (!match) return 'The address is not the approved one.'
  for (const [i, value] of match.slice(1).entries()) {
    const [result] = [fields[parts[2 * i + 1]!]!].flat()
    const known = results[result!]
    // A receipt may also hold the whole address of a ticket. What the grant says before this place is its beginning.
    const whole = typeof known === 'string' && URL.parse(known)?.href === match[0].slice(0, match.indices![i + 1]![1])
    let text
    try {
      text = decodeURIComponent(value)
    } catch {}
    // A browser and Node both take . and .. for a step to another folder.
    if (text === undefined || !(whole || same(text, known)) || /^\.{1,2}$/.test(text)) return `The address does not name the ${result} of this report.`
  }
}

// Without a grant for the whole body its fields count, and what is no form has to be JSON, even if its type doesn't say so.
function read(body: string, type: string, whole: boolean): unknown {
  const form = /^application\/x-www-form-urlencoded\s*(?:;|$)/i.test(type)
  if (form ? whole : whole && !/^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i.test(type)) return body
  if (!form) {
    parseData(body) // refuses a field that stands there twice
    return parseValue(body) // never rounds a long number to the approved one
  }
  const sent = new URLSearchParams(body)
  return Object.fromEntries(new Set(sent.keys()).values().map(name => {
    const all = sent.getAll(name)
    return [name, all.length > 1 ? all : all[0]]
  }))
}

function contentProblem({ fixed = {}, fields = {} }: HttpRequest, { headers, body }: Sent, results: Results, sameKey?: string) {
  const places = [...Object.keys(fixed), ...Object.keys(fields)]
  // The extension may put words of its own around a result, because it was given nothing else. But a receipt says which
  // ticket or room this is about, and the key of a repeated request prevents a second effect.
  const exact = new Map<string, Result>()
  for (const [path, wanted] of Object.entries(fields)) {
    const [result, more] = [wanted].flat()
    if (!more && (result!.startsWith('receipt.') || path === sameKey)) exact.set(path, result!)
  }
  const needed = exact.keys().filter(path => /^body$|\./.test(path))
  const missing = new Set(Iterator.concat(Object.keys(fixed), needed))

  function problemAt(path: string, value: unknown): string | undefined {
    missing.delete(path)
    if (Object.hasOwn(fixed, path)) return isDeepStrictEqual(value, fixed[path]) ? undefined : `${quoted(path)} is not what was approved.`
    if (exact.has(path)) return same(value, results[exact.get(path)!]) ? undefined : `${quoted(path)} is not the ${exact.get(path)} of this report.`
    if (Object.hasOwn(fields, path)) return JSON.stringify(value).includes('{key.') ? `${quoted(path)} may not hold a key.` : undefined
    if (!places.some(place => place.startsWith(path + '.'))) return `${quoted(path)} was not approved.`
    if (!object(value)) return `${quoted(path)} has no fields to compare.`
    for (const [name, part] of Object.entries(value)) {
      // “a.b” could be one field or two, and a service may see it differently.
      const problem = name.includes('.') ? `${quoted(path + '.' + name)} has a dot in its name, which no grant can describe.` : problemAt(path + '.' + name, part)
      if (problem) return problem
    }
  }

  let type = ''
  for (const [given, value] of Object.entries(headers)) {
    const name = given.toLowerCase()
    if (name === 'content-type') type = value
    if (automaticHeaders.has(name) && !places.includes('headers.' + name)) continue
    const problem = problemAt('headers.' + name, value)
    if (problem) return problem
  }
  if (body) {
    let value
    try {
      value = read(body, type, places.includes('body'))
    } catch {
      return 'The body is not JSON, or it names a field twice.'
    }
    const problem = problemAt('body', value)
    if (problem) return problem
  }
  for (const path of missing) return `${quoted(path)} is missing.`
}

// Which of the approved requests this one is, or what is wrong with it. Each of them may leave once, so whoever sends it
// reserves one of these.
export function fitting(requests: HttpRequest[], sent: Sent, results: Results, sameKey?: string): number[] | string {
  const meant = requests.entries().filter(([, request]) => request.method === sent.method && !addressProblem(request, sent.url, results)).toArray()
  const fit = meant.filter(([, request]) => !contentProblem(request, sent, results, sameKey)).map(([i]) => i)
  if (fit.length) return fit
  if (meant.length) return contentProblem(meant[0]![1], sent, results, sameKey)!
  const near = requests.length === 1 ? addressProblem(requests[0]!, sent.url, results) : undefined
  return `Nobody approved ${sent.method} ${quoted(sent.url)}.${near ? ' ' + near : ''}`
}
