import { execFile } from 'node:child_process'
import { mkdir, mkdtempDisposable, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { expect, onTestFinished, test, vi } from 'vitest'
import { startup } from '@vostride/answers/startup'
import type { Probe } from '@vostride/protocol/base'
import { Run } from '@vostride/protocol/facts'
import { parseValue, type JsonValue } from '@vostride/protocol/json'
import { revision } from './git.ts'
import { setup } from './receipts.ts'
import {
  beginRequest, checkTicket, claim, finish, finishRequest, history, preview, reclaim, record, remember,
  type Permission, type Request,
} from './tickets.ts'

const issue = { name: 'DS-7', url: 'https://desk.example/issues/7', number: 7, team: { id: 'printing' } }
const message = { handler: 0, sequence: 0, method: 'POST', url: 'https://desk.example/issues',
  headers: { authorization: 'Bearer {key.bot}' }, bindings: { project: 'art' }, body: '{"project":"art"}' } satisfies Request
const lookup = { handler: 0, sequence: 0, reads: true, method: 'GET', url: 'https://desk.example/issues?q=prints',
  headers: message.headers, bindings: {} } satisfies Request
const sent = { left: true, status: 201, confirmed: true } as const
function check(answer: 'broken' | 'works' | 'could not check' = 'broken', code = 1) {
  const probes: Probe[] = []
  for (const id of ['first', 'second']) {
    const attempt = { id, purpose: 'start' } as const
    probes.push({ build: 'before', attempt: { ...attempt, id: 'old-' + id } })
    if (answer === 'could not check') break
    probes.push({ build: 'after', attempt, stop: answer === 'broken' ? {
      id: 'stop-' + id, attempt, build: 'after', cause: 'app', stage: 'start', exitCode: code, command: ['start'], lastLines: [],
    } : undefined })
  }
  return Run.parse({
    version: 1, id: '1', input: 'asked.json', title: 'Print jobs', message: 'Print jobs', decisions: [],
    image: 'sha256:' + 'a'.repeat(64), rules: 1, elapsedMs: 100, answer, probes, startup: startup(probes).result,
    builds: { before: { folder: 'builds/before', hash: 'b'.repeat(64) }, after: { folder: 'builds/after', hash: (answer === 'works' ? 'd' : 'c').repeat(64) } },
    listFinished: true, lastLook: true, expectations: [], recordings: [], attempts: [], readings: [], files: [], cases: [],
    warnings: [], questions: [], oldBugs: [], gaps: [], omissions: [],
  })
}

function scan(people: string[], broken: boolean, text = 'Ready') {
  const result = check('works')
  for (const as of people) {
    const path = '/jobs'
    const violations = [{ rule: 'color-contrast', text, target: ['#status'], actual: 2, required: 4.5 }]
    for (const build of ['before', 'after'] as const) {
      const id = build + as
      result.attempts.push({ id, purpose: 'look', build, steps: [], readings: [], looks: [{
        id: 'look-' + id, as, result: { path, text: '', notLoaded: [], scan: {
          id: 'scan-' + id, as, path, state: 'complete', status: 200, violations: broken && build === 'after' ? violations : [],
        } },
      }] })
    }
    if (broken) {
      result.answer = 'broken'
      result.builds.after.hash = 'c'.repeat(64)
      result.errors ??= []
      result.errors.push({ scan: 'scan-after' + as, before: 'scan-before' + as, violation: 0 })
    }
  }
  return Run.parse(result)
}

async function fixture() {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'printing-'))
  onTestFinished(remove)
  const home = join(path, 'home')
  const project = join(path, 'studio')
  await Promise.all([mkdir(home), mkdir(project)])
  vi.stubEnv('HOME', home)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const store = { project, history: await setup(project) }
  const root = join(home, '.vostride', 'tickets')
  const file = join(root, (await readdir(root))[0]!, 'history.db')
  const grant: Permission = { ...store, destination: 'desk.example/art', action: 'open',
    grant: 'desk', grantRevision: crypto.randomUUID(), transport: 'extension', target: 'desk' }
  const read = () => history(store)
  const run = async (run = check(), main = true) => preview({ check: crypto.randomUUID(), revision: { main }, run }, await read())
  const first = await run()
  const subject = first.found[0]!.id
  const intent = { ...grant, snapshot: first, subject, payload: ({ subject }: { subject: string }) => ({ id: subject }) }
  const approval = { ...grant, subject, requests: [0] }
  const open = async () => {
    const { token, delivery } = await claim(intent)
    const request = await beginRequest(token!, message, approval, () => 100)
    return { token: token!, delivery, request }
  }
  return { store, home, file, read, run, first, intent, approval, open, subject }
}

test('a draft needs no home, and neither a preview nor inspecting waiting work records a send', async () => {
  const { first, store, read, run, subject } = await fixture()
  const draft = preview(first.verification)
  expect(draft.found).toMatchObject([{ id: expect.any(String), kind: 'start', title: 'The new build does not start',
    text: expect.stringContaining('exit code 1') }])
  expect(first.waiting('desk.example/art')).toMatchObject([{ action: 'open', bug: { id: subject } }])
  expect(await read()).toEqual({ store, bugs: [], deliveries: [] })
  await expect(remember(store, draft)).rejects.toThrow('Read this project')
  await remember(store, first)
  const later = await run(check('could not check'))
  expect(later.untried).toEqual([subject])
  expect(later.waiting('desk.example/art')).toMatchObject([{ action: 'open', bug: { id: subject } }])
  expect((await read()).deliveries).toEqual([])
})

test('two previews take the winning bug ID, and the next one replaces a claim that has sent nothing', async () => {
  const { intent, approval, subject, run, read } = await fixture()
  const snapshot = await run()
  const next = { ...intent, snapshot, subject: snapshot.found[0]!.id }
  expect(next.subject).not.toBe(subject)
  const first = await claim(intent)
  const second = await claim({ ...next, payload: ({ subject }) => ({ id: subject, words: 'newer' }) })
  expect(second.delivery).toMatchObject({ operation: first.delivery.operation, payload: { id: subject, words: 'newer' }, subject })
  expect(second.token!.attempt).not.toBe(first.token!.attempt)
  await expect(beginRequest(first.token!, message, approval)).rejects.toThrow('taken over')
  await expect(finish(first.token!, { delivered: false })).rejects.toThrow('taken over')
  expect((await read()).bugs).toHaveLength(1)
  expect((await read()).deliveries).toHaveLength(1)
  await finish(second.token!, { delivered: false })
  expect((await read()).deliveries[0]?.state).toBe('not sent')
})

test('only main clears a failure seen on main, but a branchless repair can clear its own bug', async () => {
  const { store, first, subject, intent, open, run, read } = await fixture()
  const pull = { main: false, commit: 'a'.repeat(40) }
  const outside = await revision(store.project)
  expect(outside).toEqual({ main: false })
  const { request } = await open()
  await finishRequest(request, { ...sent, complete: true, receipt: issue })
  const branch = await run(check('works'), false)
  expect(branch.fixed).toEqual([])
  expect(branch.untried).toEqual([subject])
  await remember(store, branch)
  expect((await read()).bugs).toMatchObject([{ id: subject, main: true, open: true }])
  await expect(claim({ ...intent, snapshot: branch, action: 'close' })).rejects.toThrow('proven repair')
  const repaired = await run(check('works'))
  await remember(store, repaired)
  const later = await run(check('could not check'))
  expect(later.waiting(intent.destination)).toMatchObject([{ action: 'close', bug: { id: subject },
    proof: { check: repaired.verification.check, build: 'd'.repeat(64) }, receipt: issue }])
  const delayed = await claim({ ...intent, snapshot: later, action: 'close' })
  expect(delayed.delivery).toMatchObject({ verification: repaired.verification.check, build: 'd'.repeat(64) })
  expect(later.waiting('desk.example/another')).toEqual([])
  await expect(remember(store, first)).rejects.toThrow('already been fixed')

  const recurrence = preview({ check: crypto.randomUUID(), revision: pull, run: check() }, await read())
  const id = recurrence.found[0]!.id
  expect(id).not.toBe(subject)
  const next = await claim({ ...intent, snapshot: recurrence, subject: id })
  expect(next.delivery.subject).toBe(id)
  const fixed = preview({ check: crypto.randomUUID(), revision: pull, run: check('works') }, await read())
  expect(fixed.fixed).toEqual([id])
  await remember(store, fixed)
  expect((await read()).bugs).toMatchObject([{ open: false }, { open: false, main: false }])
  await expect(beginRequest(next.token!, message, { ...intent, subject: id, requests: [0] })).rejects.toThrow('taken over')
})

test('a pull request neither rewords nor adds to what main reports, but its own reply has its own words', async () => {
  const { store, first, subject, intent, run } = await fixture()
  await remember(store, first)
  const pull = await run(check('broken', 9), false)
  const { delivery } = await claim({ ...intent, action: 'reply', snapshot: pull, payload: ({ bug }) => bug!.text })
  expect(delivery).toMatchObject({ verification: pull.verification.check, payload: expect.stringContaining('exit code 9') })
  for (const person of ['rim', 'sky']) await remember(store, await run(scan([person], true), false))
  const waiting = async (main: boolean) => (await run(check('could not check'), main)).waiting(intent.destination)
  const main = { action: 'open', bug: { id: subject, text: expect.stringContaining('exit code 1') }, proof: { check: first.verification.check } }
  expect(await waiting(true)).toMatchObject([main])
  expect(await waiting(false)).toMatchObject([main, { action: 'open', bug: { text: expect.stringContaining('as sky') } }])
  await remember(store, await run(check('broken', 7)))
  expect(await waiting(true)).toMatchObject([{ bug: { id: subject, text: expect.stringContaining('exit code 7') } }])
})

test('one ticket across transports, a separate room, a second action and a reply about the fix', async () => {
  const { open, intent, approval, read, run, subject } = await fixture()
  const { request, token } = await open()
  await finishRequest(request, sent)
  await finish(token, { delivered: true, receipt: issue })
  const mcp = { ...intent, transport: 'mcp' as const, grant: 'board', grantRevision: crypto.randomUUID(), target: 'work' }
  const duplicate = await claim(mcp)
  expect(duplicate.token).toBeUndefined()
  expect(duplicate.delivery.receipt).toEqual(issue)
  const another = await claim({ ...mcp, destination: 'desk.example/news' })
  expect(another.token).toBeDefined()
  const reply = { ...mcp, action: 'reply' as const, payload: ({ operation }: { operation: string }) => ({ requestId: operation }) }
  const posted = await claim(reply)
  const call = { handler: 0, sequence: 0, tool: 'addComment', arguments: posted.delivery.payload,
    bindings: { item: 'ART-2' }, key: posted.delivery.operation }
  const comment = await beginRequest(posted.token!, call, reply)
  await finishRequest(comment, { left: true, confirmed: true, complete: true, receipt: { ref: 'note-8' } })
  expect((await claim(reply)).delivery.receipt).toEqual({ ref: 'note-8' })
  const fix = await run(check('works'))
  const fixed = await claim({ ...reply, snapshot: fix, subject: subject + ':fixed' })
  expect(fixed.delivery.operation).not.toBe(posted.delivery.operation)
  const close = { ...intent, snapshot: fix, action: 'close' as const, payload: ({ receipt }: { receipt?: unknown }) => {
    expect(receipt).toEqual(issue)
    return issue
  } }
  const closing = await claim(close)
  const end = await beginRequest(closing.token!, message, { ...approval, action: 'close' })
  await finishRequest(end, { left: true, status: 403 })
  expect((await read()).deliveries.find(d => d.action === 'close')).toMatchObject({ state: 'not sent', reason: 'HTTP 403' })
  expect((await run(check('could not check'))).waiting(intent.destination)).toMatchObject([{ action: 'close', receipt: issue }])
  const retry = await claim(close)
  expect(retry.delivery.operation).toBe(closing.delivery.operation)
  const last = await beginRequest(retry.token!, message, { ...approval, action: 'close' })
  await finishRequest(last, { ...sent, complete: true })
  expect((await run(check('could not check'))).waiting(intent.destination)).toEqual([])
})

test('run summaries use the verification UUID, even when local run numbers match', async () => {
  const { intent, first, run, approval } = await fixture()
  const summary = { ...intent, action: 'summary' as const, subject: first.verification.check }
  const firstSummary = await claim(summary)
  const request = await beginRequest(firstSummary.token!, message, { ...approval, action: 'summary', subject: summary.subject })
  await finishRequest(request, { ...sent, complete: true })
  expect((await claim(summary)).token).toBeUndefined()
  const snapshot = await run()
  expect(snapshot.verification.run.id).toBe(first.verification.run.id)
  await expect(claim({ ...summary, subject: '1', snapshot })).rejects.toThrow('current verification')
  expect((await claim({ ...summary, subject: snapshot.verification.check, snapshot })).token).toBeDefined()
})

test('a changed scope, grant, subject or ambiguous binding cannot reserve a request', async () => {
  const { intent, approval, read } = await fixture()
  const { token } = await claim(intent)
  for (const change of [
    { project: 'other' }, { history: crypto.randomUUID() }, { grant: 'other' }, { grantRevision: crypto.randomUUID() },
    { destination: 'desk.example/other' }, { subject: crypto.randomUUID() }, { target: 'elsewhere' }, { action: 'close' as const },
    { requests: [] }, { requests: [0, 1] }, { requests: [-1] },
  ]) {
    await expect(beginRequest(token!, message, { ...approval, ...change })).rejects.toThrow(/approved/)
  }
  expect((await read()).deliveries[0]?.requests).toHaveLength(0)
  const attempts = await Promise.allSettled([0, 1].map(sequence => beginRequest(token!, { ...message, sequence }, approval)))
  expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1)
  expect(attempts.filter(a => a.status === 'rejected')).toHaveLength(1)
  await expect(beginRequest(token!, { ...message, handler: 1 }, approval)).rejects.toThrow('reserved')
  await expect(beginRequest(token!, { ...message, sequence: 2 }, approval)).rejects.toThrow('reserved')
  await expect(beginRequest(token!, { ...message, sequence: 2 }, { ...approval, requests: [1] })).rejects.toThrow('reserved')
  expect((await read()).deliveries[0]?.requests).toHaveLength(1)
})

test('a refused request cannot make its successful or still pending neighbour safe to retry', async () => {
  const { open, intent, approval, read } = await fixture()
  const { token, request } = await open()
  const other = await beginRequest(token, { ...message, sequence: 1, url: 'https://desk.example/message' }, { ...approval, requests: [1] })
  await finishRequest(other, { left: true, status: 422 })
  expect((await claim(intent)).token).toBeUndefined()
  await expect(finish(token, { delivered: true, receipt: issue })).rejects.toThrow('not confirmed')
  await finishRequest(request, { ...sent, receipt: { remote: 17 } })
  await expect(finishRequest(request, sent)).rejects.toThrow('taken over')
  await finish(token, { delivered: false })
  const d = (await read()).deliveries[0]!
  expect(d).toMatchObject({ state: 'unresolved', requests: [
    { state: 'delivered', receipt: { remote: 17 } }, { state: 'not sent', status: 422 },
  ] })
  await expect(record(d, { absent: true })).rejects.toThrow('Part')
  await expect(reclaim(d, { ...approval, sameKey: intent.subject })).rejects.toThrow('Part')
  expect((await claim(intent)).token).toBeUndefined()
})

test('a lost reply after a first successful write leaves both requests in history', async () => {
  const { open, intent, approval, read } = await fixture()
  const { token, request } = await open()
  await finishRequest(request, { ...sent, receipt: { ref: 17 } })
  const other = await beginRequest(token, { ...message, sequence: 1, body: '{"notify":true}' }, { ...approval, requests: [1] })
  await finishRequest(other, { left: true })
  const d = (await read()).deliveries[0]!
  expect(d.requests.map(item => item.state)).toEqual(['delivered', 'unresolved'])
  await expect(reclaim(d, { ...approval, sameKey: intent.subject })).rejects.toThrow('Part')
  expect((await claim(intent)).token).toBeUndefined()
})

test.each([400, 401, 403, 404, 422, 429, 499])('a refused write with HTTP %i allows a new attempt', async status => {
  const { open, intent } = await fixture()
  const { request, delivery } = await open()
  expect(await finishRequest(request, { left: true, status })).toMatchObject({ state: 'not sent', reason: 'HTTP ' + status })
  const next = await claim(intent)
  expect(next.delivery.operation).toBe(delivery.operation)
  expect(next.token!.attempt).not.toBe(request.attempt)
})

test('after a refusal the next check reports in its own words, with the corrected grant and request', async () => {
  const { open, intent, approval, run, read } = await fixture()
  const { request } = await open()
  await finishRequest(request, { left: true, status: 422 })
  const second = await claim(intent)
  const corrected = await beginRequest(second.token!, { ...message, body: '{"room":"art"}' }, approval)
  await finishRequest(corrected, { left: true, status: 401 })
  const other = check('broken', 9)
  other.builds.after.hash = 'e'.repeat(64)
  const snapshot = await run(other)
  const grant = { grant: 'notes', grantRevision: crypto.randomUUID(), transport: 'mcp' as const, target: 'notes' }
  const { token, delivery } = await claim({ ...intent, ...grant, snapshot, payload: ({ bug }) => bug!.text })
  expect(delivery).toMatchObject({ ...grant, operation: request.operation, verification: snapshot.verification.check,
    build: 'e'.repeat(64), payload: expect.stringContaining('exit code 9'), state: 'pending', reason: null })
  const call = { handler: 0, sequence: 0, tool: 'addNote', arguments: delivery.payload, bindings: {} }
  const third = await beginRequest(token!, call, { ...approval, ...grant })
  await finishRequest(third, { left: true, confirmed: true, complete: true, receipt: { ref: 'note-4' } })
  expect((await read()).deliveries).toMatchObject([{ state: 'delivered', requests: [{ status: 422 }, { status: 401 }, { status: null }] }])
})

test.each([200, 404, 503, undefined])('a search (%s) before a refused write leaves it free for a new attempt', async status => {
  const { intent, approval, run } = await fixture()
  async function write(answer: Parameters<typeof finishRequest>[1]) {
    const { token } = await claim(intent)
    const search = await beginRequest(token!, lookup, approval)
    await finishRequest(search, { left: true, status, confirmed: status === 200 })
    return finishRequest(await beginRequest(token!, { ...message, sequence: 1 }, { ...approval, requests: [1] }), answer)
  }
  expect(await write({ left: true, status: 403 })).toMatchObject({ state: 'not sent', reason: 'HTTP 403' })
  expect((await run(check('could not check'))).waiting(intent.destination)).toMatchObject([{ action: 'open' }])
  expect(await write({ ...sent, complete: true, receipt: issue })).toMatchObject({ state: 'delivered', receipt: issue })
})

test('a check that fails or dies during its search has written nothing', async () => {
  const { intent, approval } = await fixture()
  for (const [answer, reason] of [
    [{ left: false }, 'The request was not sent.'],
    [{ left: true }, 'The destination did not answer.'],
    [{ left: true, status: 401 }, 'HTTP 401'],
  ] as const) {
    const { token } = await claim(intent)
    await finishRequest(await beginRequest(token!, lookup, approval), answer)
    expect(await finish(token!, { delivered: false })).toMatchObject({ state: 'not sent', reason })
  }
  const { token } = await claim(intent)
  await beginRequest(token!, lookup, approval)
  expect((await claim(intent)).token).toBeDefined()
  await expect(beginRequest(token!, { ...message, sequence: 1 }, { ...approval, requests: [1] })).rejects.toThrow('taken over')
})

test('a ticket that the search has found counts as delivered', async () => {
  const { intent, approval } = await fixture()
  const { token } = await claim(intent)
  const search = await beginRequest(token!, lookup, approval)
  await expect(finish(token!, { delivered: true, receipt: issue })).rejects.toThrow('not confirmed')
  await finishRequest(search, { ...sent, status: 200 })
  expect(await finish(token!, { delivered: true, receipt: issue })).toMatchObject({ state: 'delivered', receipt: issue })
})

test('only a GET or HEAD can be a search, and a GET that is none may have posted something', async () => {
  const { intent, approval } = await fixture()
  const { token } = await claim(intent)
  await expect(beginRequest(token!, { ...message, reads: true }, approval)).rejects.toThrow('approved')
  await finishRequest(await beginRequest(token!, { ...lookup, reads: false }, approval), { left: true })
  expect((await finish(token!, { delivered: false })).state).toBe('unresolved')
  expect((await claim(intent)).token).toBeUndefined()
})

test.each([200, 302, 408, 409, 500, 503, undefined])('an uncertain reply (%s) never releases a request on a timer', async status => {
  const { open, intent, read } = await fixture()
  const { request, token } = await open()
  await finishRequest(request, { left: true, status })
  await finish(token, { delivered: false })
  const [d] = (await read()).deliveries
  expect(d).toMatchObject({ state: 'unresolved', requests: [{ since: 100, state: 'unresolved', content: message }] })
  expect((await claim({ ...intent, payload: () => 'changed' })).token).toBeUndefined()
  expect((await read()).deliveries[0]!.payload).toEqual({ id: intent.subject })
  const absent = await record(d!, { absent: true })
  expect(absent.state).toBe('not sent')
  expect((await claim(intent)).token).toBeDefined()
})

test('one recovery keeps the original operation and exact request, including the stable key', async () => {
  const { intent, approval, read } = await fixture()
  const { token } = await claim(intent)
  const original = { ...message, key: intent.subject }
  const request = await beginRequest(token!, original, approval)
  const before = (await read()).deliveries[0]!
  const lost = await finishRequest(request, { left: true })
  const recovery = { ...approval, sameKey: intent.subject }
  await expect(reclaim(before, recovery)).rejects.toThrow('taken over')
  await expect(reclaim(lost, { ...recovery, grantRevision: 'new' })).rejects.toThrow('approved')
  await expect(reclaim(lost, { ...recovery, sameKey: 'different' })).rejects.toThrow('guaranteed key')
  const retry = await reclaim(lost, recovery)
  expect(retry.token.operation).toBe(token!.operation)
  expect(retry.token.attempt).not.toBe(token!.attempt)
  await expect(reclaim(lost, recovery)).rejects.toThrow('taken over')
  await expect(record(lost, { absent: true })).rejects.toThrow('taken over')
  await expect(finish(token!, { delivered: false })).rejects.toThrow('taken over')
  expect((await claim(intent)).token).toBeUndefined()
  for (const change of [{ key: 'another' }, { body: original.body + ' ' }, { sequence: 1 }]) {
    await expect(beginRequest(retry.token, { ...original, ...change }, approval)).rejects.toThrow('exact')
  }
  await expect(beginRequest(retry.token, original, { ...approval, requests: [1] })).rejects.toThrow('exact')
  const second = await beginRequest(retry.token, original, approval)
  await finishRequest(second, { left: false })
  expect((await claim(intent)).token).toBeUndefined()
  const final = await reclaim((await read()).deliveries[0]!, recovery)
  const third = await beginRequest(final.token, original, approval)
  await finishRequest(third, sent)
  await finish(final.token, { delivered: true, receipt: issue })
  expect((await read()).deliveries).toMatchObject([{ state: 'delivered', receipt: issue, requests: [
    { state: 'unresolved' }, { state: 'not sent' }, { state: 'delivered' },
  ] }])
})

test('a lost write is repeated after another search, even once the bug is fixed, and then its ticket can be closed', async () => {
  const { store, intent, approval, run } = await fixture()
  const { token } = await claim(intent)
  const write = { ...message, sequence: 1, key: intent.subject }
  const binding = { ...approval, requests: [1] }
  await finishRequest(await beginRequest(token!, lookup, approval), { ...sent, status: 200 })
  const lost = await finishRequest(await beginRequest(token!, write, binding), { left: true })
  await remember(store, await run(check('works')))
  const retry = await reclaim(lost, { ...approval, sameKey: write.key })
  await finishRequest(await beginRequest(retry.token, lookup, approval), { ...sent, status: 200 })
  await expect(beginRequest(retry.token, { ...write, body: '{}' }, binding)).rejects.toThrow('exact')
  const second = await beginRequest(retry.token, write, binding)
  await finishRequest(second, { ...sent, complete: true, receipt: issue })
  expect((await run(check('could not check'))).waiting(intent.destination)).toMatchObject([{ action: 'close', receipt: issue }])
})

test('manual closure wins over a late answer without fixing the bug or blocking another destination', async () => {
  const { open, intent, read, run, subject } = await fixture()
  const { request, token } = await open()
  const d = (await read()).deliveries[0]!
  await record(d, { closed: true })
  await expect(finishRequest(request, { ...sent, complete: true, receipt: issue })).rejects.toThrow('taken over')
  await expect(finish(token, { delivered: false })).rejects.toThrow('taken over')
  await expect(record(d, { receipt: issue })).rejects.toThrow('taken over')
  await expect(claim(intent)).rejects.toThrow('already closed')
  const next = await run()
  expect(next.found[0]!.id).toBe(subject)
  expect(next.waiting(intent.destination)).toEqual([])
  expect((await read()).bugs[0]!.open).toBe(true)
  expect((await claim({ ...intent, destination: 'desk.example/music' })).token).toBeDefined()
})

test('an operator can close a delivered ticket while a separate close is in flight', async () => {
  const { open, approval, intent, run, read } = await fixture()
  const { request } = await open()
  const delivered = await finishRequest(request, { ...sent, complete: true, receipt: issue })
  const fix = await run(check('works'))
  const { token } = await claim({ ...intent, snapshot: fix, action: 'close' })
  const close = await beginRequest(token!, message, { ...approval, action: 'close' })
  await record(delivered, { closed: true })
  await expect(finishRequest(close, { ...sent, complete: true })).rejects.toThrow('taken over')
  expect((await read()).deliveries).toMatchObject([{ closed: true, receipt: issue }, { closed: true }])
  expect((await run(check('could not check'))).waiting(intent.destination)).toEqual([])
})

test('a ticket keeps its extra fields, and a recovered custom receipt must be a ticket too', async () => {
  const { open, read } = await fixture()
  const { request, token } = await open()
  const d = await finishRequest(request, sent)
  const invalid: JsonValue[] = [null, {}, { name: ' ', url: issue.url }, { name: issue.name }, ...[
    'file:///tmp/page', 'https://', 'http:desk.example', 'https://user:pwd@desk.example/a', 'http://[invalid]',
  ].map(url => ({ ...issue, url }))]
  for (const bad of invalid) {
    expect(() => checkTicket(bad)).toThrow()
    await expect(finish(token, { delivered: true, receipt: bad })).rejects.toThrow()
    await expect(record(d, { receipt: bad })).rejects.toThrow()
  }
  expect((await read()).deliveries[0]!.state).toBe('unresolved')
  const receipt = { ...issue, number: parseValue('9876543210123456789') }
  await record(d, { receipt })
  expect(JSON.stringify((await read()).deliveries[0]!.receipt)).toBe(JSON.stringify(receipt))
})

test('symbolic headers survive, but a bearer value never reaches the file', async () => {
  const { intent, approval, file, read } = await fixture()
  const key = crypto.randomUUID()
  const authorization = 'Bearer ' + key
  await expect(claim({ ...intent, payload: () => ({ authorization }) })).rejects.toThrow('credentials')
  const { token } = await claim(intent)
  const secret: Record<string, string>[] = [
    { authorization }, { authorization: 'Basic ' + key }, { 'x-team': authorization }, { 'x-team': 'bearer 1a2b3c4d' },
  ]
  for (const headers of secret) {
    await expect(beginRequest(token!, { ...message, headers }, approval)).rejects.toThrow('credentials')
  }
  const body = JSON.stringify({ diagnostic: 'Authorization: ' + authorization })
  await expect(beginRequest(token!, { ...message, body }, approval)).rejects.toThrow('credentials')
  const request = await beginRequest(token!, message, approval)
  await expect(finishRequest(request, { ...sent, receipt: { authorization } })).rejects.toThrow('credentials')
  const receipt = { ...issue, diagnostic: 'Request headers\nAuthorization: ' + authorization }
  await expect(finishRequest(request, { ...sent, complete: true, receipt })).rejects.toThrow('credentials')
  const d = (await read()).deliveries[0]!
  expect(d.state).toBe('unresolved')
  expect(d.requests[0]!.content).toEqual(message)
  await expect(record(d, { receipt: { ...issue, authorization } })).rejects.toThrow('credentials')
  expect((await readFile(file)).includes(key)).toBe(false)
})

test.each([
  'Copy your bearer token', 'HTTP Bearer authentication', 'Authorization: Bearer <token>', 'Bearer OAuth2', 'Printer Bearer 2027-01-02',
  'Authorization: Bearer undefined', '{"authorization":"Bearer null"}',
])('a report can be about “%s”', async words => {
  const { intent, approval, run } = await fixture()
  const snapshot = await run(scan(['rim'], true, words))
  const subject = snapshot.found[0]!.id
  const { token, delivery } = await claim({ ...intent, snapshot, subject, payload: ({ bug }) => bug!.text })
  expect(delivery.payload).toContain(words)
  const request = await beginRequest(token!, { ...message, body: JSON.stringify(delivery.payload) }, { ...approval, subject })
  expect((await finishRequest(request, { ...sent, complete: true, receipt: { ...issue, title: words } })).state).toBe('delivered')
})

test.each([
  ['ink-4711', 'Authorization: Bearer ink-4711'],
  ['violet-ink', 'Authorization: Bearer violet-ink'],
  ['violet-ink', 'Authorization: Bearer Bearer violet-ink'],
  ['bearer-ink', 'Authorization: Bearer bearer-ink'],
  ['violet-ink', '{"authorization":"Bearer violet-ink"}'],
  // A reading with several lines is quoted, so the letter n stands right before the next line.
  ['violet-ink', String.raw`"Host: desk.example\nAuthorization: Bearer violet-ink"`],
  ['ink-4711', String.raw`"Your key\nBearer ink-4711"`],
])('the key %s is left out of the report about a page with “%s”', async (key, diagnostic) => {
  const { store, intent, approval, run, file, read } = await fixture()
  const safe = expect.stringContaining(diagnostic.replace(key, '…'))
  const snapshot = await run(scan(['rim'], true, diagnostic))
  const subject = snapshot.found[0]!.id
  expect(snapshot.found).toMatchObject([{ title: safe, text: safe }])
  await remember(store, snapshot)
  const { delivery, token } = await claim({ ...intent, snapshot, subject, payload: ({ bug }) => [bug!.title, bug!.text] })
  expect(delivery.payload).toEqual([safe, safe])
  expect((await read()).bugs).toMatchObject([{ open: true, title: safe, text: safe }])
  await expect(beginRequest(token!, { ...message, body: diagnostic }, { ...approval, subject })).rejects.toThrow('credentials')
  const request = await beginRequest(token!, { ...message, body: JSON.stringify(delivery.payload) }, { ...approval, subject })
  await expect(finishRequest(request, { ...sent, complete: true, receipt: { ...issue, diagnostic } })).rejects.toThrow('credentials')
  expect((await read()).deliveries[0]!.state).toBe('unresolved')
  expect((await readFile(file)).includes(key)).toBe(false)
})

test.each(['bug', 'delivery', 'request'])('a missing %s row stops delivery instead of issuing a duplicate', async table => {
  const { open, file, read, intent } = await fixture()
  await open()
  {
    using db = new DatabaseSync(file, { enableForeignKeyConstraints: false })
    db.exec('DELETE FROM ' + table)
  }
  await expect(read()).rejects.toThrow('incomplete')
  await expect(claim(intent)).rejects.toThrow('incomplete')
})

test('overwriting the original file with an earlier backup cannot erase a pending request', async () => {
  const { open, file, read, intent } = await fixture()
  const backup = await readFile(file)
  await open()
  await writeFile(file, backup)
  await expect(read()).rejects.toThrow(/Restore/)
  await expect(claim(intent)).rejects.toThrow(/Restore/)
})

test('six processes reserve one action and a killed sender cannot cause a blind retry a day later', async () => {
  const { store, home, first, approval, read, run } = await fixture()
  const script = `
    import { appendFileSync } from 'node:fs'
    import { beginRequest, claim, history, preview } from './tickets.ts'
    const grant = ${JSON.stringify(approval)}
    const verification = ${JSON.stringify(first.verification)}
    verification.check = crypto.randomUUID()
    const snapshot = preview(verification, await history(grant))
    const { token, delivery } = await claim({ ...grant, snapshot, subject: snapshot.found[0].id, payload: ({ subject }) => ({ id: subject }) })
    const { subject, operation } = delivery
    if (token) {
      try {
        await beginRequest(token, ${JSON.stringify(message)}, { ...grant, subject }, () => 100)
        appendFileSync(process.env.HOME + '/issued', operation + '\\n')
        process.kill(process.pid, 'SIGKILL')
      } catch (error) {
        if (!error.message.includes('taken over')) throw error
      }
    }
    process.stdout.write(JSON.stringify({ subject, operation }))
  `
  const attempted = await Promise.allSettled(Array.from({ length: 6 }, () => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', script], { cwd: import.meta.dirname, env: { HOME: home, PATH: process.env.PATH } })))
  expect(attempted.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { signal: 'SIGKILL' } }])
  const { deliveries, bugs } = await read()
  expect(bugs).toHaveLength(1)
  expect(deliveries).toHaveLength(1)
  const d = deliveries[0]!
  expect(d).toMatchObject({ state: 'unresolved', subject: bugs[0]!.id, requests: [{ state: 'pending', since: 100 }] })
  expect(await readFile(join(home, 'issued'), 'utf8')).toBe(d.operation + '\n')
  for (const result of attempted) if (result.status === 'fulfilled') {
    expect(JSON.parse(result.value.stdout)).toEqual({ subject: d.subject, operation: d.operation })
  }
  const next = await run()
  const retry = await claim({ ...approval, subject: d.subject, snapshot: next, payload: () => 'again' })
  expect(retry.token).toBeUndefined()
  expect(retry.delivery).toEqual(d)
  const fixed = await run(check('works'))
  await remember(store, fixed)
  expect((await run(check('could not check'))).waiting(d.destination)).toEqual([])
  await record(d, { receipt: issue })
  expect((await run(check('could not check'))).waiting(d.destination)).toMatchObject([{ action: 'close', receipt: issue }])
})

test('death between claim and dispatch permits takeover without waiting or changing the intent', async () => {
  const { first, approval, home, intent, read } = await fixture()
  const script = `
    import { claim, history, preview } from './tickets.ts'
    const grant = ${JSON.stringify(approval)}
    const snapshot = preview(${JSON.stringify(first.verification)}, await history(grant))
    await claim({ ...grant, snapshot, subject: snapshot.found[0].id, payload: ({ subject }) => ({ id: subject }) })
    process.kill(process.pid, 'SIGKILL')
  `
  await expect(promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    cwd: import.meta.dirname, env: { HOME: home, PATH: process.env.PATH },
  })).rejects.toMatchObject({ signal: 'SIGKILL' })
  const [abandoned] = (await read()).deliveries
  expect(abandoned!).toMatchObject({ state: 'pending', requests: [] })
  const { token, delivery } = await claim(intent)
  expect(delivery.operation).toBe(abandoned!.operation)
  expect(delivery.payload).toEqual(abandoned!.payload)
  expect(token!.attempt).not.toBe(abandoned!.attempt)
  const request = await beginRequest(token!, message, { ...approval, subject: delivery.subject })
  expect(await finishRequest(request, { ...sent, complete: true, receipt: issue })).toMatchObject({ state: 'delivered' })
})

test('rediscovery keeps the whole identity and an older preview cannot close a newly expanded case', async () => {
  const { store, intent, run, read } = await fixture()
  const first = await run(scan(['rim'], true))
  const subject = first.found[0]!.id
  expect(Object.keys(first.found[0]!).toSorted()).toEqual(['id', 'kind', 'text', 'title'])
  const { token } = await claim({ ...intent, snapshot: first, subject })
  const request = await beginRequest(token!, message, { ...intent, subject, requests: [0] })
  await finishRequest(request, { ...sent, complete: true, receipt: issue })
  const partial = await run(scan(['rim'], false))
  expect(partial.fixed).toEqual([subject])
  await remember(store, await run(scan(['sky'], true), false))
  expect((await read()).bugs).toMatchObject([{ id: subject, main: true, identity: { pages: [
    JSON.stringify(['sky', '/jobs', null]), JSON.stringify(['rim', '/jobs', null]),
  ] } }])
  await expect(claim({ ...intent, action: 'close', subject, snapshot: partial })).rejects.toThrow('proven repair')
  expect((await run(scan(['rim', 'sky'], false))).fixed).toEqual([subject])
})

test('a snapshot cannot move between projects, change builds or fix a later failure', async () => {
  const { store, first, read, run } = await fixture()
  const project = store.project + '-two'
  const other = { project, history: await setup(project) }
  await expect(remember(other, first)).rejects.toThrow('this project')
  const early = await run(check('works'))
  const changed = await run()
  changed.verification.run.builds.after.hash = 'e'.repeat(64)
  await expect(remember(store, changed)).rejects.toThrow('build changed')
  await remember(store, first)
  await remember(store, early)
  expect((await read()).bugs).toMatchObject([{ id: first.found[0]!.id, open: true }])
  expect((await history(other)).bugs).toEqual([])
})

test('only the uncertain request can be reclaimed when another request did not leave', async () => {
  const { intent, approval } = await fixture()
  const { token } = await claim(intent)
  const first = await beginRequest(token!, message, approval)
  const other = { ...message, sequence: 1, body: 'next', key: token!.operation }
  const second = await beginRequest(token!, other, { ...approval, requests: [1] })
  await finishRequest(first, { left: false })
  const lost = await finishRequest(second, { left: true })
  const retry = await reclaim(lost, { ...approval, sameKey: other.key })
  await expect(beginRequest(retry.token, message, approval)).rejects.toThrow('exact')
  const allowed = await beginRequest(retry.token, other, { ...approval, requests: [1] })
  const done = await finishRequest(allowed, { ...sent, complete: true, receipt: issue })
  expect(done.state).toBe('delivered')
})

test('a corrected grant can retry a refused write, but cannot clear uncertainty', async () => {
  const { intent, approval, open } = await fixture()
  const { request } = await open()
  await finishRequest(request, { left: true, status: 401 })
  const grantRevision = crypto.randomUUID()
  const retry = await claim({ ...intent, grantRevision })
  expect(retry.token!.operation).toBe(request.operation)
  await expect(beginRequest(retry.token!, message, approval)).rejects.toThrow('approved')
  const second = await beginRequest(retry.token!, message, { ...approval, grantRevision })
  const lost = await finishRequest(second, { left: true })
  await expect(reclaim(lost, { ...approval, grantRevision, sameKey: 'unknown' })).rejects.toThrow('guaranteed key')
  expect((await claim({ ...intent, grantRevision: crypto.randomUUID() })).token).toBeUndefined()
  await expect(record(lost, { receipt: null })).rejects.toThrow('receipt')
})

test('a recovered reply belongs only to the original item, with no tracker URL required', async () => {
  const { intent, read } = await fixture()
  const deliveries = []
  for (const destination of ['garden/ITEM-5', 'office/ITEM-5']) {
    const grant = { ...intent, action: 'reply' as const, transport: 'mcp' as const, target: 'notes', destination }
    const { token } = await claim(grant)
    const reserved = await beginRequest(token!, {
      handler: 0, sequence: 0, tool: 'comment', bindings: { item: destination }, arguments: { item: destination, body: 'Too few jobs' },
    }, grant)
    deliveries.push(await finishRequest(reserved, { left: true }))
  }
  const receipt = { ref: 'post-2', metadata: { item: 'ITEM-5' } }
  await record(deliveries[0]!, { receipt })
  expect((await read()).deliveries).toMatchObject([
    { state: 'delivered', receipt }, { state: 'unresolved', receipt: null },
  ])
})

test('a competing preview from before the fix cannot turn its temporary ID into a recurrence', async () => {
  const { first, open, read, run, store, intent } = await fixture()
  const second = preview(first.verification, await read())
  expect(second.found[0]!.id).not.toBe(first.found[0]!.id)
  const { request } = await open()
  await finishRequest(request, { ...sent, complete: true, receipt: issue })
  await remember(store, await run(check('works')))
  await expect(claim({ ...intent, snapshot: second, subject: second.found[0]!.id })).rejects.toThrow('fixed')
  expect((await read()).bugs).toHaveLength(1)
  const recurrence = await run()
  const next = await claim({ ...intent, snapshot: recurrence, subject: recurrence.found[0]!.id })
  expect(next.token).toBeDefined()
  expect(next.delivery.subject).not.toBe(intent.subject)
})
