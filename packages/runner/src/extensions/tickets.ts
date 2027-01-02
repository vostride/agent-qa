import type { SQLTagStore } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Run } from '@vostride/protocol/facts'
import { parseValue, type JsonValue } from '@vostride/protocol/json'
import { epochMs } from '../clock.ts'
import { address } from './address.ts'
import { bugs } from './bugs.ts'
import type { Revision } from './git.ts'
import type { KnownBug } from './identity.ts'
import { receipts, type Store } from './receipts.ts'

export type Bug = ReturnType<typeof bugs>['found'][number]['bug'] & { id: string }
export type Ticket = { name: string; url: string }
export type Verification = { check: string; run: Run; revision: Revision }
type Proof = { check: string; build: string }
type Occurrence = KnownBug & Bug & { main: boolean; seen: Proof; fixed?: Proof }
type State = 'pending' | 'delivered' | 'not sent' | 'unresolved'
export type Permission = Store & {
  destination: string; action: 'open' | 'close' | 'reply' | 'summary'
  grant: string; grantRevision: string; transport: 'extension' | 'mcp'; target: string
}
type Position = { handler: number; sequence: number }
// `reads` marks a search in an action that also writes. The method alone proves nothing, because some chats post by GET.
export type Request = Position & { bindings: JsonValue; key?: string; reads?: boolean } & (
  | { method: string; url: string; headers: Record<string, string>; body?: string }
  | { tool: string; arguments: JsonValue }
)
type Effect = Position & {
  operation: string; attempt: string; effect: number; content: Request; since: number
  state: State; status: number | null; receipt: JsonValue; reason: string | null
}
export type Delivery = Permission & {
  subject: string; verification: string; build: string; operation: string; attempt: string | null
  version: number; payload: JsonValue; state: State; receipt: JsonValue; reason: string | null
  closed: boolean; requests: Effect[]
}
type Saved = { store: Store; bugs: Occurrence[]; deliveries: Delivery[] }
type Attempt = Store & { operation: string; attempt: string }
type Reserved = Attempt & Position

export function checkTicket(value: unknown): Ticket {
  const ticket = value as Ticket
  if (typeof ticket?.name !== 'string' || !ticket.name.trim() || /\p{Cc}/u.test(ticket.name) ||
      typeof ticket.url !== 'string' || !/^https?:\/\//i.test(ticket.url)) {
    throw new Error('A ticket needs a name and an HTTP or HTTPS URL.')
  }
  address(ticket.url)
  return ticket
}

// An authorization header identifies the credential even without digits, also in an object. “Bearer undefined” says that it
// is missing. In prose, allow “Bearer authentication”. Quoting turns a line break into \n, which hides a word boundary.
const header = /(authorization[\\"' \t]*:[\\"' \t]*(?:bearer[ \t]+)+)(?!(?:bearer|undefined|null)(?![\w-]))[\w.~+/-]+=*/gi
const credential = /(bearer +)(?=[\w.~+/-]*\d)(?=[\w.~+/-]*[a-z])[\w.~+/-]{8,}/gi
const hide = (text: string) => text.replaceAll(header, '$1…').replaceAll(credential, '$1…')

// The runner hands over only approved values, with symbolic keys. Never quote a rejected value in an error.
function encode(value: JsonValue) {
  const text = JSON.stringify(value, (name, field) => {
    if (typeof field === 'string' && (hide(field) !== field ||
        /^(?:proxy-)?authorization$/i.test(name) && !/\{key\.[a-z\d-]+\}/.test(field))) {
      throw new Error('Keep credentials out of delivery history. Use a key stand-in.')
    }
    return field
  })
  if (!text) throw new Error('Delivery history needs JSON.')
  return text
}

function occurrences(sql: SQLTagStore): Occurrence[] {
  const rows = sql.all`SELECT * FROM bug ORDER BY main DESC, rowid` as (Bug & {
    identity: string; main: number; seen: string; build: string; fixed: string | null; repaired: string | null
  })[]
  return rows.map(({ identity, main, seen, build, fixed, repaired, ...bug }) => ({
    ...bug, identity: JSON.parse(identity), main: !!main, open: !fixed, seen: { check: seen, build },
    fixed: fixed ? { check: fixed, build: repaired! } : undefined,
  }))
}

type Row = Omit<Delivery, keyof Store | 'requests' | 'closed' | 'payload' | 'receipt'> & {
  closed: number; payload: string; receipt: string | null
}
function unpack(sql: SQLTagStore, { project, history }: Store, row: Row): Delivery {
  const rows = sql.all`SELECT * FROM request WHERE operation = ${row.operation} ORDER BY rowid` as
    (Omit<Effect, 'content' | 'receipt'> & { content: string; receipt: string | null })[]
  return {
    ...row, project, history, closed: !!row.closed, payload: parseValue(row.payload),
    receipt: row.receipt && parseValue(row.receipt),
    requests: rows.map(r => ({ ...r, content: parseValue(r.content) as Request, receipt: r.receipt && parseValue(r.receipt) })),
  }
}

export async function history(store: Store): Promise<Saved> {
  return receipts(store, 'read', sql => ({
    store: { project: store.project, history: store.history },
    bugs: occurrences(sql),
    deliveries: (sql.all`SELECT * FROM delivery ORDER BY rowid` as Row[]).map(row => unpack(sql, store, row)),
  }))
}

function reportBug({ id, kind, title, text }: Bug): Bug {
  return { id, kind, title, text }
}

function assess({ check, run, revision }: Verification, known: Occurrence[], ids?: Bug[]) {
  const result = bugs(run, known)
  const proof = { check, build: run.builds.after.hash }
  const byId = new Map(known.map(b => [b.id, b]))
  const found = result.found.map(({ id, identity, bug }, i): Occurrence => {
    const proposed = ids?.[i]?.id
    if (proposed && byId.has(proposed) && proposed !== id) throw new Error('This bug has changed or already been fixed. Check the current history.')
    // A page that shows a credential cannot hold back the reports of its check. With a changed identity the bug would look new.
    return { ...bug, title: hide(bug.title), text: hide(bug.text), id: id ?? proposed ?? crypto.randomUUID(), identity, open: true,
      main: revision.main || !!(id && byId.get(id)?.main), seen: proof }
  })
  const { true: fixed = [], false: other = [] } = Object.groupBy(result.fixed, id => String(revision.main || !byId.get(id)?.main))
  return { found, fixed, untried: [...result.untried, ...other], proof }
}

export function preview(verification: Verification, saved?: Saved) {
  const { found, fixed, untried, proof } = assess(verification, saved?.bugs ?? [])
  const priorFixes = new Set(saved?.bugs.filter(b => b.fixed).map(b => b.id))
  const current = new Map(saved?.bugs.map(b => [b.id, b]))
  for (const bug of found) current.set(bug.id, bug)
  for (const id of fixed) current.set(id, { ...current.get(id)!, open: false, fixed: proof })
  function waiting(destination: string) {
    const here = saved?.deliveries.filter(d => d.destination === destination) ?? []
    const waiting = []
    for (const bug of current.values()) {
      const ticket = here.find(d => d.action === 'open' && d.subject === bug.id)
      if (ticket?.closed) continue
      // A check of main leaves out what only a branch has shown.
      if (bug.open && (bug.main || !verification.revision.main) &&
          (!ticket || ticket.state === 'not sent' || ticket.state === 'pending')) {
        waiting.push({ action: 'open' as const, bug: reportBug(bug), proof: bug.seen })
      } else if (bug.fixed && ticket?.state === 'delivered') {
        const close = here.find(d => d.action === 'close' && d.subject === bug.id)
        if (!close || close.state === 'not sent' || close.state === 'pending') {
          waiting.push({ action: 'close' as const, bug: reportBug(bug), proof: bug.fixed, receipt: ticket.receipt })
        }
      }
    }
    return waiting
  }
  return { verification, store: saved?.store, priorFixes, proof, found: found.map(reportBug), fixed, untried, waiting }
}
type Preview = ReturnType<typeof preview>

// A real check can settle cases even when nobody can send a report. A draft only uses preview.
function save(sql: SQLTagStore, store: Store, snapshot: Preview) {
  if (snapshot.store?.project !== store.project || snapshot.store.history !== store.history) {
    throw new Error('Read this project’s delivery history before saving a report.')
  }
  const { check, revision } = snapshot.verification
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(check)) throw new Error('Give this verification its own UUID.')
  const known = occurrences(sql)
  // Two previews can give the same new bug different IDs. Include intervening fixes in matching
  // so an older preview cannot turn its provisional ID into a recurrence.
  const since = new Set(known.filter(b => b.fixed && (!snapshot.priorFixes.has(b.id) || b.seen.check === check)).map(b => b.id))
  const compared = known.map(b => since.has(b.id) ? { ...b, open: true } : b)
  const { found, fixed, proof } = assess(snapshot.verification, compared, snapshot.found)
  if (found.some(b => since.has(b.id))) throw new Error('This bug has already been fixed. Check the current history.')
  if (snapshot.proof.check !== check || snapshot.proof.build !== proof.build) throw new Error('The verification or build changed.')
  for (const bug of found) {
    const { id, identity, main } = bug
    // A branch can recognize a bug on main, but cannot change what a later check of main reports about it.
    const { kind, title, text, seen } = !revision.main && known.find(b => b.id === id && b.main) || bug
    sql.run`INSERT INTO bug (id, identity, kind, title, text, main, seen, build)
      VALUES (${id}, ${JSON.stringify(identity)}, ${kind}, ${title}, ${text}, ${Number(main)}, ${seen.check}, ${seen.build})
      ON CONFLICT(id) DO UPDATE SET identity = excluded.identity, kind = excluded.kind, title = excluded.title,
        text = excluded.text, main = excluded.main, seen = excluded.seen, build = excluded.build`
  }
  // A check that never saw an occurrence in its snapshot cannot settle it retroactively.
  for (const id of new Set(fixed).intersection(new Set(snapshot.fixed))) {
    sql.run`UPDATE bug SET fixed = ${check}, repaired = ${proof.build} WHERE id = ${id} AND fixed IS NULL`
    sql.run`UPDATE delivery SET state = 'not sent', reason = 'The bug was fixed before dispatch.',
      attempt = NULL, version = version + 1 WHERE subject = ${id} AND state = 'pending' AND action IN ('open', 'reply')`
  }
  return found.map(reportBug)
}

export async function remember(store: Store, snapshot: Preview) {
  return receipts(store, 'write', sql => save(sql, store, snapshot))
}

type About = { operation: string; subject: string; bug?: Bug; proof: Proof; receipt?: JsonValue; found: Bug[] }
type Intent = Permission & { snapshot: Preview; subject: string; payload: (about: About) => JsonValue }
type Approval = Permission & { subject: string; requests?: number[] }
const stale = 'Another check has taken over this delivery. Read its current history.'
const different = 'This request does not match the approved delivery.'

function current(sql: SQLTagStore, store: Store & { operation: string }) {
  const row = sql.get`SELECT * FROM delivery WHERE operation = ${store.operation}` as Row | undefined
  if (!row) throw new Error(stale)
  return unpack(sql, store, row)
}

function active(sql: SQLTagStore, token: Attempt) {
  const saved = current(sql, token)
  if (!token.attempt || saved.attempt !== token.attempt || saved.closed) throw new Error(stale)
  return saved
}

function matches(saved: Delivery, approval: Permission & { subject: string }) {
  return (['project', 'history', 'destination', 'action', 'subject', 'grant', 'grantRevision', 'transport', 'target'] as const)
    .every(key => saved[key] === approval[key])
}

function about(sql: SQLTagStore, { destination, action, subject }: Permission & { subject: string }, check: string) {
  if (subject === check && (action === 'summary' || action === 'reply')) return {}
  const repair = action === 'reply' && subject.endsWith(':fixed')
  const id = repair ? subject.slice(0, -6) : subject
  const bug = occurrences(sql).find(b => b.id === id)
  if (!bug || action === 'summary' || !!bug.fixed !== (action === 'close' || repair)) {
    throw new Error('This report needs a confirmed bug, a proven repair or the current verification.')
  }
  const opening = sql.get`SELECT state, closed, receipt FROM delivery WHERE action = 'open'
    AND destination = ${destination} AND subject = ${id}`
  if (opening?.closed) throw new Error('Someone has already closed this ticket.')
  if (action === 'close' && opening?.state !== 'delivered') throw new Error('There is no confirmed ticket to close here.')
  return { bug: reportBug(bug), proof: bug.fixed ?? bug.seen, receipt: opening?.receipt ? parseValue(opening.receipt as string) : undefined }
}

function take(sql: SQLTagStore, store: Store, operation: string, attempt: string) {
  const token: Attempt = { project: store.project, history: store.history, operation, attempt }
  return { delivery: active(sql, token), token }
}

// Render with the IDs that won the transaction, never the provisional IDs of another preview.
export async function claim(intent: Intent): Promise<{ delivery: Delivery; token?: Attempt }> {
  const { snapshot, destination, action, grant, grantRevision, target, transport } = intent
  const { check } = snapshot.verification
  if ([destination, grant, grantRevision, target].some(field => !field?.trim() || /\p{Cc}/u.test(field))) throw new Error(different)
  encode([destination, grant, grantRevision, target])
  return receipts(intent, 'write', sql => {
    const found = save(sql, intent, snapshot)
    const repair = action === 'reply' && intent.subject.endsWith(':fixed')
    const proposed = repair ? intent.subject.slice(0, -6) : intent.subject
    const index = snapshot.found.findIndex(b => b.id === proposed)
    const subject = index < 0 ? intent.subject : found[index]!.id + (repair ? ':fixed' : '')
    const bound = { ...intent, subject }
    const details = about(sql, bound, check)
    const row = sql.get`SELECT * FROM delivery WHERE destination = ${destination} AND action = ${action} AND subject = ${subject}` as Row | undefined
    const old = row && unpack(sql, intent, row)
    if (old && (old.state === 'delivered' || old.state === 'unresolved')) return { delivery: old }
    const operation = old?.operation ?? crypto.randomUUID()
    // A check reports its own finding, even where the saved words stay those of main.
    const own = found.find(b => b.id === subject)
    const bug = own ?? details.bug
    const proof = own ? snapshot.proof : details.proof ?? snapshot.proof
    const payload = encode(intent.payload({ operation, subject, ...details, bug, proof, found }))
    const attempt = crypto.randomUUID()
    // Nothing of an older claim has been written, so this check brings its own words and the current grant.
    sql.run`INSERT INTO delivery (operation, destination, action, subject, verification, build, grant,
      grantRevision, transport, target, payload, state, attempt)
      VALUES (${operation}, ${destination}, ${action}, ${subject}, ${proof.check}, ${proof.build}, ${grant},
        ${grantRevision}, ${transport}, ${target}, ${payload}, 'pending', ${attempt})
      ON CONFLICT(operation) DO UPDATE SET verification = excluded.verification, build = excluded.build, grant = excluded.grant,
        grantRevision = excluded.grantRevision, transport = excluded.transport, target = excluded.target, payload = excluded.payload,
        state = excluded.state, attempt = excluded.attempt, version = version + 1, reason = NULL`
    return take(sql, intent, operation, attempt)
  })
}

const index = (n: number) => Number.isSafeInteger(n) && n >= 0
const uncertain = 'The request may have reached its destination. Check its receipt before trying again.'

// What may have changed something at the destination. A search doesn't, and neither does what was refused or never left.
function effects(d: Delivery) {
  return d.requests.filter(r => !r.content.reads && r.state !== 'not sent')
}

function sameRequest(a: Request, b: Request) {
  return 'method' in a && 'method' in b && a.method === b.method && a.url === b.url &&
    a.body === b.body && isDeepStrictEqual(a.headers, b.headers)
}

// The caller checks the live grant for this exact request. Sequence numbers alone cannot distinguish effects.
export async function beginRequest(token: Attempt, request: Request, approval: Approval, now = epochMs): Promise<Reserved> {
  const { handler, sequence, reads } = request
  const { operation, attempt } = token
  const content = encode(request)
  const method = 'method' in request ? request.method : undefined
  return receipts(token, 'write', sql => {
    const d = active(sql, token)
    if (!matches(d, approval) || !index(handler) || !index(sequence) || (d.transport === 'extension') !== !!method ||
        reads && method !== 'GET' && method !== 'HEAD') throw new Error(different)
    const choices = d.transport === 'extension' ? approval.requests : [0]
    if (choices?.length !== 1 || !index(choices[0]!)) throw new Error('The request needs one unambiguous approved binding.')
    const effect = choices[0]!
    const started = d.requests.filter(r => r.attempt === attempt)
    if (started.some(r => !r.content.reads && (r.state === 'not sent' || r.state === 'unresolved'))) {
      throw new Error('This delivery has already failed.')
    }
    if (started.some(r => r.effect === effect || r.handler === handler && r.sequence === sequence || sameRequest(r.content, request))) {
      throw new Error('This request has already been reserved.')
    }
    const lost = effects(d).find(r => r.attempt !== attempt)
    if (lost && !reads && (lost.effect !== effect || JSON.stringify(lost.content) !== content)) {
      throw new Error('A retry must repeat the exact saved request.')
    }
    sql.run`INSERT INTO request (operation, attempt, handler, sequence, effect, content, since, state)
      VALUES (${operation}, ${attempt}, ${handler}, ${sequence}, ${effect}, ${content}, ${now()}, 'pending')`
    if (!reads) sql.run`UPDATE delivery SET state = 'unresolved', reason = ${uncertain}, version = version + 1
      WHERE operation = ${operation} AND attempt = ${attempt}`
    return { ...token, handler, sequence }
  })
}

function complete(sql: SQLTagStore, d: Delivery, state: State, reason: string | null, receipt?: JsonValue) {
  if (state === 'delivered' && d.action === 'open' && d.transport === 'extension') checkTicket(receipt)
  const saved = receipt === undefined ? null : encode(receipt)
  const result = sql.run`UPDATE delivery SET state = ${state}, reason = ${reason}, receipt = ${saved},
    version = version + 1, attempt = NULL WHERE operation = ${d.operation} AND version = ${d.version}`
  if (!result.changes) throw new Error(stale)
}

function delivered(sql: SQLTagStore, d: Delivery, receipt?: JsonValue) {
  // A search can find the ticket already there. Every write still needs its own confirmation.
  const own = d.requests.filter(r => r.attempt === d.attempt && (!r.content.reads || r.state === 'delivered'))
  if (!own.length || !own.every(r => r.state === 'delivered')) throw new Error('The requests of this delivery are not confirmed.')
  complete(sql, d, 'delivered', null, receipt)
}

type Response = { left: false } | {
  left: true; status?: number; confirmed?: boolean; receipt?: JsonValue; complete?: boolean
}

// Commit each reply before the next call, even when several requests belong to one handler.
export async function finishRequest(token: Reserved, result: Response) {
  const { operation, attempt, handler, sequence } = token
  return receipts(token, 'write', sql => {
    const { requests } = active(sql, token)
    const reads = requests.find(r => r.attempt === attempt && r.handler === handler && r.sequence === sequence)?.content.reads
    const status = result.left ? result.status : undefined
    const refused = status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 409
    const ok = result.left && result.confirmed && (status === undefined || status >= 200 && status < 300)
    const state = !result.left || refused ? 'not sent' : ok ? 'delivered' : 'unresolved'
    const answer = status === undefined ? 'The destination did not answer.' : `HTTP ${status}`
    const reason = !result.left ? 'The request was not sent.' : ok ? null : refused || reads ? answer : uncertain
    const receipt = ok && result.receipt !== undefined ? encode(result.receipt) : null
    const saved = sql.run`UPDATE request SET state = ${state}, status = ${status ?? null}, receipt = ${receipt}, reason = ${reason}
      WHERE operation = ${operation} AND attempt = ${attempt} AND handler = ${handler} AND sequence = ${sequence} AND state = 'pending'`
    if (!saved.changes) throw new Error(stale)
    const d = current(sql, token)
    if (!reads && !effects(d).length) complete(sql, d, 'not sent', reason)
    else if (ok && result.complete) delivered(sql, d, result.receipt)
    else sql.run`UPDATE delivery SET version = version + 1 WHERE operation = ${operation} AND attempt = ${attempt}`
    return current(sql, token)
  })
}

// The handler can turn a successful HTTP response into a ticket only after it has received it.
export async function finish(token: Attempt, result: { delivered: true; receipt?: JsonValue } | { delivered: false }) {
  return receipts(token, 'write', sql => {
    const d = active(sql, token)
    if (result.delivered) delivered(sql, d, result.receipt)
    else if (effects(d).length) complete(sql, d, 'unresolved', uncertain)
    else complete(sql, d, 'not sent', d.requests.findLast(r => r.attempt === d.attempt)?.reason ?? 'Nothing was written.')
    return current(sql, token)
  })
}

function unresolved(sql: SQLTagStore, observed: Delivery) {
  const d = current(sql, observed)
  if (d.closed || d.state !== 'unresolved' || d.version !== observed.version || !matches(d, observed)) throw new Error(stale)
  return d
}

function canRepeat(d: Delivery) {
  if (effects(d).some(r => r.state === 'delivered')) throw new Error('Part of the report was delivered. Do not repeat it.')
}

export async function record(observed: Delivery, input: { receipt: JsonValue } | { closed: true } | { absent: true }) {
  if (Object.keys(input).length !== 1 || !(
    'closed' in input && input.closed === true || 'absent' in input && input.absent === true ||
    'receipt' in input && input.receipt != null && input.receipt !== ''
  )) throw new Error('Give a receipt, confirmed absence or a manual closure.')
  return receipts(observed, 'write', sql => {
    if ('closed' in input) {
      const d = current(sql, observed)
      if (!matches(d, observed)) throw new Error(stale)
      if (d.action !== 'open' && d.action !== 'close') throw new Error('Choose the operation for the ticket.')
      // A manual closure always wins, even if a send or a lookup has finished since the operator looked.
      sql.run`UPDATE delivery SET closed = 1, attempt = NULL, version = version + 1,
        state = CASE WHEN state = 'pending' THEN 'not sent' ELSE state END, reason = 'Someone closed this ticket.'
        WHERE destination = ${d.destination} AND subject IN (${d.subject}, ${d.subject + ':fixed'})`
    } else {
      const d = unresolved(sql, observed)
      if ('receipt' in input) complete(sql, d, 'delivered', null, input.receipt)
      else {
        canRepeat(d)
        sql.run`UPDATE request SET state = 'not sent', reason = 'Confirmed absent.'
          WHERE operation = ${d.operation} AND state IN ('pending', 'unresolved')`
        complete(sql, d, 'not sent', 'Confirmed absent.')
      }
    }
    return current(sql, observed)
  })
}

// Reconciliation verifies the service guarantee and current permission. The store fences competing recoveries.
export async function reclaim(observed: Delivery, approval: Approval & { sameKey: string }) {
  return receipts(observed, 'write', sql => {
    const d = unresolved(sql, observed)
    if (!matches(d, approval)) throw new Error(different)
    canRepeat(d)
    const uncertain = effects(d)
    if (new Set(uncertain.map(r => r.effect)).size !== 1) throw new Error('Only one uncertain request can be repeated.')
    if (!approval.sameKey || !uncertain.every(r => r.content.key === approval.sameKey)) {
      throw new Error('A retry needs the same guaranteed key as the original request.')
    }
    const attempt = crypto.randomUUID()
    sql.run`UPDATE delivery SET attempt = ${attempt}, version = version + 1
      WHERE operation = ${d.operation} AND version = ${d.version}`
    return take(sql, d, d.operation, attempt)
  })
}
