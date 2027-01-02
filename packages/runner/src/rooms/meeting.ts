import { pipeline, Writable, type Duplex } from 'node:stream'
import type { AppStep } from '@vostride/protocol/cases'
import { changeName, isGraphQLQuery } from '@vostride/protocol/graphql'
import { requests, type Exchange, type Request } from './requests.ts'

export type Action = Extract<AppStep, { as: string }>
type Order = 'forward' | 'reverse'
type End = { connection: Duplex; byte: number }
type Release = (pair: readonly [End, End], signal: AbortSignal) => Promise<void>
type Answer = Pick<Exchange, 'as' | 'method' | 'path' | 'name' | 'destination'> & { status: number }
type Miss = { details: string; remedy: string }
export type Result = { timing: Order | 'one request' | 'two requests'; requests: Answer[] } | Miss

function samePath(expected: string, path: string) {
  const { pathname, search } = new URL(expected, 'http://app')
  return pathname + search === path
}

export function isWrite(method: string) {
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
}

export function writeKey({ method, path, name }: Pick<Exchange, 'method' | 'path' | 'name'>) {
  return method + ' ' + path + (name ? '#' + name : '')
}

// A persisted GraphQL operation omits the field, so its name can stand for the whole mutation. A server that doesn't know it
// has changed nothing yet. Then the page sends the full text, and that is what has to meet.
export function operationKey(key: string, known: ReadonlySet<string>) {
  const named = key.replace(/#.*/, name => name.replaceAll(/\/\w+/g, ''))
  return !known.has(key) && known.has(named) ? named : key
}

// The same operation name can be a cache miss for one person and a real write for the other.
export function lookupKey(as: string, key: string) {
  return JSON.stringify([as, key])
}

// Two people can order from carts of their own, such as /carts/7/order and /carts/8/order, and each try can make new IDs.
// Pages can also have a name of their own for the same GraphQL mutation.
export function kindOf(key: string) {
  return key.replace(/[^#]+/, address => address.replaceAll(/[\w.%-]+/g, part => /\d/.test(part) ? '*' : part))
    .replace(/#.*/, name => name.replaceAll(/\w+\//g, '/'))
}

function match({ request, person, after }: Candidate, twoOpens: boolean) {
  const { exchange, mode, upgrade } = request
  const { method, path, destination } = exchange
  const { action, last } = person
  if (upgrade || !path.startsWith('/')) return
  if (action.do === 'request') {
    if (!destination && !mode && method === action.method && samePath(action.path, path)) return 'request'
    return
  }
  if (destination === 'document' && (!mode || mode === 'navigate')) {
    if (action.do !== 'open' || (method === 'GET' && samePath(action.path, path))) return 'document'
    return
  }
  if (destination !== 'empty' || (mode && mode !== 'cors' && mode !== 'same-origin')) return
  // What a page fetches after it has opened comes too late. Until its answer is there, the old page can still poll.
  // Behind a form that doesn't matter, because the form itself was the write that counts.
  const opened = last && (action.do === 'open' || !isWrite(last.method))
  if (opened && (last === after || last.destination !== 'document')) return 'data'
  // The browser sometimes has the page in its cache. Its first fetch can still meet the other action.
  if (action.do === 'open') return twoOpens && !last ? 'fetch' : undefined
  if (isWrite(method)) return 'write'
}

function jsonIn({ exchange, bodyAt }: Request) {
  if (exchange.method !== 'POST') return ''
  let skip = bodyAt!
  const decoder = new TextDecoder()
  let body = ''
  for (const bytes of exchange.bytes) {
    if (skip >= bytes.length) {
      skip -= bytes.length
      continue
    }
    const piece = bytes.subarray(skip)
    if (!body && !/^[\s{\[]/.test(piece.toString('latin1', 0, 1))) return ''
    body += decoder.decode(piece, { stream: true })
    skip = 0
  }
  return body + decoder.decode()
}

function bodyOf({ bytes }: Exchange) {
  const request = Buffer.concat(bytes)
  return request.subarray(request.indexOf('\r\n\r\n'))
}

function sameBody(one: Exchange, other: Exchange) {
  return bodyOf(one).equals(bodyOf(other))
}

// Each click can give the same write a key, a number, a time or a form boundary of its own. The beginning of a large upload tells enough.
function sameWrite(one: Exchange, other: Exchange) {
  const parts = (sent: Exchange) => bodyOf(sent).toString('latin1', 0, 2 ** 16).split(/([\w-]+)/)
  const left = parts(one)
  const right = parts(other)
  return left.length === right.length && left.every((word, i) => {
    const next = right[i]!
    if (word === next || (/^-+WebKit/.test(word) && /^-+WebKit/.test(next))) return true
    // A fixed number can belong to the action name or the escape before it, as in %22join and %22book.
    const a = word.replaceAll(/\D+/g, '')
    const b = next.replaceAll(/\D+/g, '')
    return a !== '' && b !== '' && a !== b
  })
}

// A redirect can be how an app accepts something, and without a status nobody knows.
function refused({ status = 0 }: Exchange) {
  return status >= 400
}

type Person = { action: Action; began?: boolean; finished?: boolean; first?: Exchange; last?: Exchange }
type Candidate = {
  request: Request
  person: Person
  connection: Duplex
  after?: Exchange
  unanswered: Set<Exchange>
}
type Hold = {
  end: End
  exchange: Exchange
  unanswered: Set<Exchange>
  resume: (send: boolean) => void
}

const tryEach = 'Try an action that sends one request for each person.'
export const tryRequests = 'Use a request step for each person to send just the write that matters.'
const retry = 'Try the two actions again.'

export function unsent({ as, do: verb }: Action, remedy = tryEach): Miss {
  return { details: as + '’s ' + verb + ' sent no matching HTTP request.', remedy }
}

function collect(actions: readonly Action[], order: Order, signal: AbortSignal, release: Release, targets: Set<string>) {
  const people = new Map<string, Person>(actions.map(action => [action.as, { action }]))
  const twice = people.size === 1
  const twoOpens = actions.every(action => action.do === 'open')
  // An earlier try has shown which writes both send.
  const guided = targets.size > 0
  const { promise, resolve } = Promise.withResolvers<Result>()
  const answers: Promise<Answer | undefined>[] = []
  const pending = new Set<Candidate>()
  const releasing = new Set<Duplex>()
  const pairs: [Exchange, Exchange][] = []
  // How many of the two clicks went on by themselves after a pair. That has to be as many as the app accepted.
  const wentOn = new Map<[Exchange, Exchange], number>()
  // One click sent something alone after two different writes. That is fine once the app has refused the other click.
  let strayed = false
  // A write that left beside a different one and came again, and the repeat. Both are refused if a page just tries again.
  const repeats = new Set<Exchange>()
  // Two people wait for each other’s next write, two clicks for the same write of the other one.
  const waiting = new Map<string, Hold>()
  let timer: NodeJS.Timeout | undefined
  let parted = false
  let closed = false

  function end(result: Result) {
    if (closed) return
    closed = true
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    for (const held of waiting.values()) held.resume(true)
    waiting.clear()
    resolve(result)
  }

  function miss(details: string, remedy = retry) {
    end({ details, remedy })
  }

  function competing(action: Action) {
    miss(action.as + '’s ' + action.do + ' sent several requests at once.', twice ? 'Try a button that sends one request per click.' : tryRequests)
  }

  function cancel() {
    if (closed) return
    // The relay gives up a release when its connections close.
    for (const { connection } of pending) connection.destroy()
    miss('The actions were interrupted before their timing could be confirmed.')
  }

  function begin(as: string) {
    const person = people.get(as)
    if (person) person.began = true
  }

  async function answer({ exchange }: Hold, sent?: Promise<void>) {
    await Promise.all([sent, exchange.settled])
    const { as, method, path, name, destination, status } = exchange
    if (!status || status === 101) {
      miss(as + '’s request received no final HTTP response.')
      return
    }
    return { as, method, path, name, destination, status }
  }

  function alone() {
    const rest = waiting.values().toArray()
    waiting.clear()
    parted = true
    clearTimeout(timer)
    for (const held of rest) {
      // One write is enough for a double click. What only one of the clicks sends after a pair says nothing about it,
      // but a single form does: Chromium sends just one if both clicks submit it as soon as their questions are answered.
      if (twice && !answers.length) answers.push(answer(held))
      else if (twice && held.exchange.destination === 'document') {
        miss(held.exchange.as + '’s browser sent only one form for both clicks.', 'Click twice quickly yourself.')
      } else if (twice) {
        // An enrollment can finish before or after the other click's payment. Either way, its own payment can follow alone.
        // A third write before either reply was already counted with the lines of an order.
        const pair = pairsAt(held.exchange).at(-1)
        if (pair && pair.some(sent => !held.unanswered.has(sent)) && !sameWrite(...pair)) strayed = true
      }
      held.resume(true)
    }
  }

  async function together(left: Hold, right: Hold) {
    releasing.add(left.end.connection).add(right.end.connection)
    // Two writes that one click sends at once to the same address look like a pair until those of the other click arrive.
    if (twice) await new Promise(done => setTimeout(done, 500))
    try {
      // From this call on the relay may already have sent either byte. Never send one again.
      await release([left.end, right.end], signal)
    } catch {
      left.end.connection.destroy()
      right.end.connection.destroy()
      miss('The app could not confirm that both requests were released together.')
    }
    releasing.delete(left.end.connection)
    releasing.delete(right.end.connection)
    left.resume(false)
    right.resume(false)
  }

  function arrive(address: string, held: Hold) {
    const other = waiting.get(address)
    if (!other) {
      waiting.set(address, held)
      if (twice && waiting.size === 1) timer = setTimeout(alone, 1000)
      else if (people.values().some(p => p.finished)) alone()
      return
    }
    // A fresh try can let an extra save through while the matching write waits for its partner.
    if (guided && !twice) {
      const names = ({ exchange }: Hold) => {
        const sent = writeKey(exchange)
        if (targets.has(lookupKey(exchange.as, sent))) return new Set<string>()
        const key = operationKey(sent, targets)
        return new Set([key, kindOf(key)])
      }
      // A click can save several records of a kind. Then the one that both write to matters more than the others.
      const wanted = (hold: Hold) => names(hold).intersection(targets).size
      const lead = wanted(held) - wanted(other)
      if (lead) {
        const [keep, pass] = lead > 0 ? [held, other] : [other, held]
        waiting.set(address, keep)
        pass.resume(true)
        if (people.get(pass.exchange.as)!.finished) alone()
        return
      }
      for (const name of names(held).union(names(other))) targets.delete(name)
    }
    waiting.delete(address)
    if (!waiting.size) clearTimeout(timer)
    const first = actions[order === 'forward' ? 0 : 1]!.as
    const [left, right] = other.exchange.as === first ? [other, held] : [held, other]
    pairs.push([left.exchange, right.exchange])
    const sent = together(left, right)
    answers.push(answer(left, sent), answer(right, sent))
  }

  function finish(as: string) {
    const person = people.get(as)
    if (!person || person.finished || closed) return
    person.finished = true
    if (pending.values().some(p => p.person === person && p.request.remaining)) {
      return miss(as + '’s request did not finish sending.')
    }
    if (!person.last) {
      return end(unsent(person.action, twice ? 'Try a click that sends a request.' : undefined))
    }
    if (waiting.values().some(held => twice || held.exchange.as !== as)) alone()
    if (!people.values().every(p => p.finished)) return
    if (waiting.size) alone()
    void Promise.all(answers).then(requests => {
      if (!requests.every(request => request !== undefined)) return
      if (!requests.length) return miss('The actions sent no pair of matching HTTP requests.', guided ? tryRequests : tryEach)
      for (const [pair, clicks] of wentOn) {
        if (pair.filter(sent => !refused(sent)).length !== clicks) return competing(person.action)
      }
      if (strayed && !pairs.some(([left, right]) => refused(left) !== refused(right))) return competing(person.action)
      if (!repeats.values().every(refused)) return competing(person.action)
      const timing = twice ? requests.length > 1 ? 'two requests' : 'one request' : order
      end({ timing, requests })
    })
  }

  function pairsAt({ method, path }: Exchange) {
    return pairs.filter(([sent]) => sent.method === method && sent.path === path)
  }

  // One reply can explain a single follow-up, but not a pair. Before either reply, nobody knows which of four writes to an
  // address belong together. Three can be two payments and an enrollment, or the lines of an order that a single click saves.
  function unclear(one: Exchange, unanswered: Set<Exchange>, other?: Hold) {
    const missing = other ? other.unanswered.intersection(unanswered) : unanswered
    if (other && pairs.some(([left, right]) => missing.has(left) !== missing.has(right))) return true
    const there = pairsAt(one)
    // What only one click sends, such as an enrollment before its payment, can leave with the payment of the other one.
    // Its own payment then repeats that. A page that tries a refused one again does so too, and is refused again.
    for (const pair of there.filter(pair => !sameBody(...pair))) {
      // If the two only differ in their keys, both clicks have met, and just the same key shows a second try.
      const again = sameWrite(...pair) ? sameBody : sameWrite
      for (const sent of pair) if (again(sent, one)) repeats.add(sent).add(one)
    }
    const pair = there.find(([left, right]) => missing.has(left) && missing.has(right))
    if (!pair) return false
    if (other || parted) return true
    // Lines count only if each accepted order gets a list of its own by the end of the click.
    const previous = pairs.slice(0, pairs.indexOf(pair)).findLast(([left, right]) => !missing.has(left) && !missing.has(right))
    if (!previous) return true
    wentOn.set(previous, (wentOn.get(previous) ?? 0) + 1)
    return false
  }

  function select(candidate: Candidate) {
    const { request, person, connection, after, unanswered } = candidate
    const { exchange, remaining } = request
    const { as, method, path } = exchange
    const { action, last } = person
    if (closed || person.finished) return
    const kind = match(candidate, twoOpens)
    if (!kind || (twice && !isWrite(method))) return
    if (kind === 'data') {
      miss(as + '’s page asked for its data only after it had opened.', 'Try a request for that data instead of opening the page.')
      return
    }
    if (remaining === undefined) {
      miss('The end of ' + as + '’s request could not be identified.', tryRequests)
      return
    }
    if (remaining > 0) return
    const body = jsonIn(request)
    if (kind === 'write' && isGraphQLQuery(body)) return
    exchange.name = changeName(body, request.action)
    // Two clicks of one person do the same, so there the address says enough.
    const address = twice ? method + ' ' + path : ''
    const other = twice ? waiting.get(address) : undefined
    if ((!other && last && last !== after) || (twice && unclear(exchange, unanswered, other))) return competing(action)
    if (last && !other) {
      // The page behind a form or a script follows the answer, with all that it sends.
      if (!isWrite(method) || last.destination === 'document' || parted) return
      // Only what a page fetches can have a second one. Nobody knows which of several belongs to a request, a form or a link.
      if (!guided && people.values().some(p => p.first?.destination !== 'empty')) {
        miss(as + '’s ' + action.do + ' sent several writes beside a single request.', tryRequests)
        return
      }
    }
    person.first ??= exchange
    person.last = exchange
    return (byte: number, resume: (send: boolean) => void) => {
      arrive(address, { end: { connection, byte }, exchange, unanswered, resume })
      // Chromium leaves the first form for the second one, and a Fetch that is still open for the next page.
      if (twice) return exchange.settled
    }
  }

  function start(request: Request, connection: Duplex) {
    const { exchange } = request
    const { as } = exchange
    const person = people.get(as)
    if (!person?.began || person.finished || closed) return
    const { last } = person
    // A streamed reply can continue long after its status. Only the status decides which writes overlap.
    // After two clicks, the answer to either one can already lead to the next write. The other one can arrive while its body is still coming in.
    const sent = pairs.flat()
    const unanswered = new Set(sent.filter(item => !item.status))
    const answered = last?.status || (twice && unanswered.size < sent.length)
    const candidate = { request, person, connection, unanswered, after: answered ? last : undefined }
    pending.add(candidate)
    void exchange.settled.then(() => {
      if (!pending.delete(candidate)) return
      if (releasing.has(connection) || waiting.values().some(held => held.exchange === exchange) || request.remaining || !request.bodyAt) {
        miss(exchange.status ? as + '’s request was answered before its last byte was released.' : as + '’s request was cut off.')
      }
    })
    return () => {
      const hold = select(candidate)
      if (!hold && (!request.remaining || !match(candidate, twoOpens))) pending.delete(candidate)
      return hold
    }
  }

  if (signal.aborted) cancel()
  else signal.addEventListener('abort', cancel)
  return { start, begin, finish, result: promise, cancel }
}

// One per app proxy. Connections can outlive an action, so choose the action at the first byte of each request.
export function meeting(release: Release, exchanges?: Set<Exchange>, mark?: () => number) {
  type Group = ReturnType<typeof collect>
  let current: Group | undefined

  function meet(actions: readonly Action[], order: Order, signal: AbortSignal, targets?: ReadonlySet<string>) {
    current?.cancel()
    const group = current = collect(actions, order, signal, release, new Set(targets))
    void group.result.then(() => {
      if (current === group) current = undefined
    })
    const { begin, finish, result } = group
    return { begin, finish, result }
  }

  function through(as: string, socket: Duplex, connection: Duplex) {
    const observe = requests(as, connection, exchanges, mark)
    let select: ReturnType<Group['start']>
    let answered: Promise<void> | undefined
    // Write the prefix directly so it is in the tunnel's write queue before asking it to release.
    const input = new Writable({
      write(bytes: Buffer, _, done) {
        const request = observe(bytes)
        if (request?.exchange.bytes.length === 1) select = current?.start(request, connection)
        const hold = request?.bodyAt !== undefined && select?.()
        if (!request || (request.bodyAt !== undefined && !request.remaining)) select = undefined
        function send(part: Buffer) {
          if (connection.destroyed || connection.write(part)) done()
          else connection.once('drain', done)
        }
        if (!hold) return send(bytes)
        if (bytes.length > 1) connection.write(bytes.subarray(0, -1))
        answered = hold(bytes.at(-1)!, forward => forward ? send(bytes.subarray(-1)) : done())
      },
      final(done) {
        const finish = () => {
          connection.end()
          done()
        }
        if (answered) void answered.then(finish)
        else finish()
      },
    })
    pipeline(socket, input, error => { if (error) connection.destroy() })
    pipeline(connection, socket, error => { if (error) input.destroy() })
  }

  return { through, meet, cancel: () => current?.cancel() }
}
