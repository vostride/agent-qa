import type { SQLTagStore } from 'node:sqlite'
import type { Run } from '@vostride/protocol/facts'
import { epochMs } from '../clock.ts'
import { address } from './address.ts'
import { bugs } from './bugs.ts'
import type { Revision } from './git.ts'
import { readKey } from './keys.ts'
import { receipts } from './receipts.ts'

export type Bug = ReturnType<typeof bugs>['found'][number]['bug'] & { id: string }
export type Ticket = { name: string; url: string }
type Tracker = { name: string; keys: Record<string, { address: string }> }
type Options = { project: string; revision: Revision; run: Run; trackers: Tracker[]; now?: () => number }
type Row = {
  id: string; title: string; open: number
  origins: string | null; state: 'opening' | 'open' | 'closing' | 'closed' | null
  since: number | null
}
type Problem = { tracker: string; id?: string; problem: string }
type Pending = {
  tracker: string; id: string; title: string; method: 'open' | 'close'; untried: boolean
  begin(): Call | undefined
}
type Call = { failed(reason?: 'not sent'): void } & (
  | { method: 'open'; bug: Bug; opened(answer: unknown): { ticket: Ticket; close?: Pending } }
  | { method: 'close'; ticket: Ticket; closed(): void }
)

export function checkTicket(value: unknown): Ticket {
  const ticket = value as Ticket
  if (typeof ticket?.name !== 'string' || !ticket.name.trim() || /\p{Cc}/u.test(ticket.name) ||
      typeof ticket.url !== 'string' || !/^https?:\/\//i.test(ticket.url)) {
    throw new Error('A ticket needs a name and an HTTP or HTTPS URL.')
  }
  address(ticket.url)
  return ticket
}

async function destination(project: string, { name: extension, keys }: Tracker) {
  const origins = new Set<string>()
  for (const [key, { address: origin }] of Object.entries(keys)) {
    const result = await readKey({ project, extension, key, origin })
    if ('problem' in result) return result
    if (result.from === 'ci') return { problem: 'A key from CI cannot open or close tickets. Enter it with pnpm extension key ' + extension + '.' }
    origins.add(address(origin).origin)
  }
  if (!origins.size) return { problem: 'A tracker needs a key entered by hand.' }
  return { origins }
}

function remember(sql: SQLTagStore, run: Run, main: boolean) {
  const known = sql.all`SELECT id, identity FROM bug WHERE open ORDER BY main DESC, rowid`
  const result = bugs(run, known.map(row => ({ id: row.id as string, open: true, identity: JSON.parse(row.identity as string) })))
  const found = result.found.map(({ id = crypto.randomUUID(), identity, bug }) => {
    // A branch can recognize a bug on main, but cannot change what a later check sends for it.
    sql.run`INSERT INTO bug (id, identity, kind, title, text, main, open)
      VALUES (${id}, ${JSON.stringify(identity)}, ${bug.kind}, ${bug.title}, ${bug.text}, ${Number(main)}, 1)
      ON CONFLICT(id) DO UPDATE SET identity = excluded.identity, title = excluded.title,
        text = excluded.text, main = excluded.main WHERE excluded.main OR NOT bug.main`
    return { id, ...bug }
  })
  if (main) {
    for (const id of result.fixed) sql.run`UPDATE bug SET open = 0 WHERE id = ${id}`
  }
  return { found, untried: new Set(result.untried) }
}

function next(row: Row, origins: Set<string>, now: number): Pending['method'] | { problem: string } | undefined {
  if (row.state === 'closed' || (!row.state && !row.open)) return
  // Another service can have a different ticket with the same number. Nobody says which key
  // belongs to the tracker, so every address from the opening has to be there still.
  const gone = new Set<string>(JSON.parse(row.origins ?? '[]')).difference(origins)
  if (gone.size) {
    const names = [...gone].map(origin => address(origin).shown).join(' and ')
    return { problem: `The extension no longer has a key for ${names}, so this ticket has to wait.` }
  }
  if (row.since !== null && now - row.since < 60_000) {
    return { problem: `Another check is already ${row.state} this ticket.` }
  }
  if (!row.state || row.state === 'opening') return 'open'
  if (!row.open) return 'close'
}

export async function tickets({ project, revision, run, trackers, now = epochMs }: Options) {
  const change = await receipts(project)
  const pending: Pending[] = []
  const problems: Problem[] = []
  const approved = new Map<string, Set<string>>()
  if (revision.main) {
    for (const tracker of trackers) {
      const result = await destination(project, tracker)
      if ('problem' in result) problems.push({ tracker: tracker.name, problem: result.problem })
      else approved.set(tracker.name, result.origins)
    }
  }

  function task(tracker: string, id: string, title: string, method: Pending['method'], untried = false): Pending {
    return { tracker, id, title, method, untried, begin: () => begin(tracker, id, method) }
  }

  // Take just this call, just before handing it to the tracker. A fix or another check
  // may have arrived while earlier tickets took their turn.
  function begin(tracker: string, id: string, method: Pending['method']): Call | undefined {
    const origins = approved.get(tracker)!
    const state = method === 'open' ? 'opening' : 'closing'
    const claim = change(sql => {
      const row = sql.get`SELECT b.id, b.kind, b.title, b.text, b.open, t.origins, t.state, t.since, t.ticket
        FROM bug b LEFT JOIN ticket t ON t.bug = b.id AND t.tracker = ${tracker}
        WHERE b.id = ${id} AND b.main` as Row & Bug & { ticket: string | null }
      const since = now()
      const action = next(row, origins, since)
      if (typeof action === 'object') throw new Error(action.problem)
      if (action !== method) return
      sql.run`INSERT INTO ticket (bug, tracker, origins, state, since, ticket)
        VALUES (${id}, ${tracker}, ${JSON.stringify([...origins])}, ${state}, ${since}, ${row.ticket})
        ON CONFLICT(bug, tracker) DO UPDATE SET state = excluded.state, since = excluded.since`
      return { row, since }
    })
    if (!claim) return
    const { row, since } = claim

    function finish(to: 'opening' | 'open' | 'closed' | 'not sent', ticket = row.ticket) {
      return change(sql => {
        const written = to === 'not sent'
          ? sql.run`DELETE FROM ticket WHERE bug = ${id} AND tracker = ${tracker} AND state = ${state} AND since = ${since}`
          : sql.run`UPDATE ticket SET state = ${to}, since = NULL, ticket = ${ticket}
              WHERE bug = ${id} AND tracker = ${tracker} AND state = ${state} AND since = ${since}`
        if (!written.changes) throw new Error('Another check has taken over this ticket.')
        return !sql.get`SELECT open FROM bug WHERE id = ${id}`!.open
      })
    }

    function failed(reason?: 'not sent') {
      // A retry that never left cannot rule out a ticket from an earlier attempt.
      if (reason && !row.state) finish('not sent')
      else finish(method === 'open' ? 'opening' : 'open')
    }
    if (method === 'close') {
      return { method, ticket: checkTicket(JSON.parse(row.ticket!)), failed, closed() { finish('closed') } }
    }
    return {
      method, bug: { id, kind: row.kind, title: row.title, text: row.text }, failed,
      opened(answer: unknown) {
        let ticket
        try {
          ticket = checkTicket(answer)
        } catch (error) {
          failed()
          throw error
        }
        const fixed = finish('open', JSON.stringify(ticket))
        return { ticket, close: fixed ? task(tracker, id, row.title, 'close') : undefined }
      },
    }
  }

  return change(sql => {
    const { found, untried } = remember(sql, run, revision.main)
    const saved = sql.all`SELECT bug AS id, tracker, ticket FROM ticket WHERE ticket IS NOT NULL AND state <> 'closed'`
      .map(row => {
        const id = row.id as string
        const { name, url } = checkTicket(JSON.parse(row.ticket as string))
        return { id, tracker: row.tracker as string, name, url, untried: untried.has(id) }
      })
    for (const [tracker, origins] of approved) {
      const rows = sql.all`SELECT b.id, b.title, b.open, t.origins, t.state, t.since
        FROM bug b LEFT JOIN ticket t ON t.bug = b.id AND t.tracker = ${tracker}
        WHERE b.main AND (b.open OR t.state <> 'closed')` as Row[]
      for (const row of rows) {
        const action = next(row, origins, now())
        if (typeof action === 'object') problems.push({ tracker, id: row.id, problem: action.problem })
        else if (action) pending.push(task(tracker, row.id, row.title, action, untried.has(row.id)))
      }
    }
    return { bugs: found, saved, pending, problems }
  })
}
