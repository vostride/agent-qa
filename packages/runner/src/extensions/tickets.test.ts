import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtempDisposable, readdir, readFile, realpath, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { expect, onTestFinished, test, vi } from 'vitest'
import { startup } from '@vostride/answers/startup'
import type { Probe } from '@vostride/protocol/base'
import { Run } from '@vostride/protocol/facts'
import { projectOf, revision } from './git.ts'
import { saveKey } from './keys.ts'
import { tickets } from './tickets.ts'

const desk = { name: 'desk', keys: { token: { address: 'api.desk.example' } } }
const other = { name: 'board', keys: { token: { address: 'board.example' } } }
const issue = { name: 'DS-7', url: 'https://desk.example/issues/7', number: 7, team: { id: 'printing' } }
type Options = Parameters<typeof tickets>[0]
type Pending = Awaited<ReturnType<typeof tickets>>['pending'][number]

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
    builds: { before: { folder: 'builds/before', hash: 'b'.repeat(64) }, after: { folder: 'builds/after', hash: 'c'.repeat(64) } },
    listFinished: true, lastLook: true, expectations: [], recordings: [], attempts: [], readings: [], files: [], cases: [],
    warnings: [], questions: [], oldBugs: [], gaps: [], omissions: [],
  })
}

async function setup() {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'printing-'))
  const home = join(path, 'home')
  const project = join(path, 'studio')
  await Promise.all([mkdir(home), mkdir(project)])
  vi.stubEnv('HOME', home)
  vi.stubEnv('VOSTRIDE_DESK__TOKEN', undefined)
  vi.stubEnv('VOSTRIDE_BOARD__TOKEN', undefined)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const key = crypto.randomUUID()
  const approve = (tracker = desk) => saveKey({ project, extension: tracker.name, key: 'token', origin: tracker.keys.token.address, value: key })
  await approve()
  const options = { project, revision: { main: true, branch: 'main' }, trackers: [desk] }
  const run = (run = check(), changes: Partial<Options> = {}) => tickets({ ...options, run, ...changes })
  const folder = join(home, '.vostride', 'tickets')
  const file = async () => join(folder, (await readdir(folder))[0]!)
  return { run, key, home, project, approve, folder, file, options, [Symbol.asyncDispose]: remove }
}

function opening(task: Pending) {
  const call = task.begin()
  if (call?.method !== 'open') throw new Error('Expected an open call')
  return call
}

function closing(task: Pending) {
  const call = task.begin()
  if (call?.method !== 'close') throw new Error('Expected a close call')
  return call
}

test('an unanswered open is recovered by ID even after the fix, then closed with the whole receipt', async () => {
  await using made = await setup()
  const first = await made.run()
  const open = opening(first.pending[0]!)
  const { id } = open.bug
  expect(id).toMatch(/^[0-9a-f-]{36}$/)
  expect(first.bugs).toEqual([{ id, kind: 'start', title: 'The new build does not start', text: expect.stringContaining('exit code 1') }])
  const tracker = new Map([[id, issue]])
  open.failed()
  const fix = await made.run(check('works'))
  expect(fix.bugs).toEqual([])
  const retry = opening(fix.pending[0]!)
  expect(retry.bug).toEqual(open.bug)
  const { close } = retry.opened(tracker.get(retry.bug.id))
  const refused = closing(close!)
  expect(refused.ticket).toEqual(issue)
  refused.failed()
  const next = await made.run(check('could not check'))
  expect(next.saved).toEqual([{ id, tracker: 'desk', name: issue.name, url: issue.url, untried: false }])
  const final = closing(next.pending[0]!)
  expect(final.ticket).toEqual(issue)
  final.closed()
  expect(await made.run(check('works'))).toMatchObject({ saved: [], pending: [] })
  const again = opening((await made.run()).pending[0]!)
  expect(again.bug.id).not.toBe(id)
})

test('a ticket closed by hand is never polled or reopened and another tracker retries independently', async () => {
  await using made = await setup()
  await made.approve(other)
  const trackers = [desk, other]
  const first = await made.run(check(), { trackers })
  const deskCall = opening(first.pending[0]!)
  deskCall.opened(issue)
  const board = opening(first.pending[1]!)
  expect(board.bug).toEqual(deskCall.bug)
  board.failed()
  const same = await made.run(check(), { trackers })
  expect(same.bugs).toEqual([deskCall.bug])
  expect(same.pending.map(task => task.tracker)).toEqual(['board'])
  const card = { name: 'Card 1', url: 'http://board.example:8080/card/1', column: 5 }
  opening(same.pending[0]!).opened(card)
  const skipped = await made.run(check('could not check'), { trackers })
  expect(skipped.pending).toEqual([])
  expect(skipped.saved).toMatchObject([{ name: issue.name, untried: true }, { name: card.name, untried: true }])
  const fix = await made.run(check('works'), { trackers })
  expect(fix.pending.map(task => closing(task).ticket)).toEqual([issue, card])
})

test('a fix drops work that never went out, even for a check that already planned it', async () => {
  await using made = await setup()
  const first = await made.run()
  expect(await made.run(check('works'))).toMatchObject({ pending: [], saved: [] })
  expect(first.pending[0]!.begin()).toBeUndefined()
  const sent = opening((await made.run()).pending[0]!)
  sent.failed('not sent')
  expect(await made.run(check('works'))).toMatchObject({ pending: [] })

  opening((await made.run()).pending[0]!).failed()
  opening((await made.run()).pending[0]!).failed('not sent')
  const recovered = opening((await made.run(check('works'))).pending[0]!)
  expect(recovered.opened(issue).close?.method).toBe('close')
})

test('a branch and a folder without Git get IDs but cannot file, rewrite or settle a bug on main', async () => {
  await using made = await setup()
  const project = await projectOf(made.project)
  const outside = { project, revision: await revision(made.project) }
  const first = await made.run(check(), outside)
  expect(first.pending).toEqual([])
  const branch = { revision: { main: false, branch: 'paper' } }
  expect(await made.run(check(), branch)).toMatchObject({ pending: [], bugs: first.bugs })
  expect(await made.run(check('could not check'))).toMatchObject({ pending: [] })
  const main = await made.run()
  expect(main.bugs).toEqual(first.bugs)
  const edited = await made.run(check('broken', 9), branch)
  expect(edited.bugs[0]?.text).toContain('exit code 9')
  const next = await made.run(check('could not check'))
  const call = opening(next.pending[0]!)
  expect(call.bug).toEqual(main.bugs[0])
  call.opened(issue)
  expect(await made.run(check('works'), branch)).toMatchObject({ pending: [] })
  expect(await made.run()).toMatchObject({ bugs: first.bugs, pending: [] })
  expect((await made.run(check('works'))).pending[0]?.method).toBe('close')
})

test('a CI key, missing approval and a changed destination all withhold calls, including closes', async () => {
  await using made = await setup()
  vi.stubEnv('VOSTRIDE_DESK__TOKEN', 'api.desk.example ephemeral')
  const ci = await made.run()
  expect(ci.pending).toEqual([])
  expect(ci.problems[0]?.problem).toContain('CI')
  vi.stubEnv('VOSTRIDE_DESK__TOKEN', undefined)
  const waitingForKey = await made.run(check('could not check'))
  expect(waitingForKey.pending[0]?.untried).toBe(true)
  const delayed = opening(waitingForKey.pending[0]!)
  expect(delayed.bug).toEqual(ci.bugs[0])
  delayed.failed()
  const moved = { name: desk.name, keys: { token: { address: 'api.desk.example:8080' } } }
  const waiting = await made.run(check(), { trackers: [moved, other] })
  expect(waiting.pending).toEqual([])
  expect(waiting.problems).toHaveLength(2)
  expect(waiting.problems[1]?.problem).toContain('A key from CI cannot open or close tickets.')
  await made.approve(moved)
  const blocked = await made.run(check(), { trackers: [moved] })
  expect(blocked.pending).toEqual([])
  expect(blocked.problems[0]?.problem).toContain('no longer has a key for api.desk.example')
  await made.approve()
  const original = { name: 'desk', keys: { token: { address: 'https://API.desk.example:443/v2' } } }
  opening((await made.run(check(), { trackers: [original] })).pending[0]!).opened(issue)
  await made.approve(moved)
  expect(await made.run(check('works'), { trackers: [moved] })).toMatchObject({ pending: [] })
  await made.approve()
  vi.stubEnv('VOSTRIDE_DESK__TOKEN', 'api.desk.example temporary')
  expect(await made.run(check('works'))).toMatchObject({ pending: [] })
  vi.stubEnv('VOSTRIDE_DESK__TOKEN', undefined)
  expect(closing((await made.run(check('works'))).pending[0]!).ticket).toEqual(issue)
})

test('open tickets go on when their extension gets another key or renames one, but never without their address', async () => {
  await using made = await setup()
  const { token } = desk.keys
  const chat = { address: 'chat.example' }
  const kept: Record<string, { address: string }>[] = [{ token, chat }, { secret: token }]
  async function plan(run: Run, keys: typeof kept[number]) {
    for (const [key, { address: origin }] of Object.entries(keys)) {
      await saveKey({ project: made.project, extension: 'desk', key, origin, value: made.key })
    }
    return await made.run(run, { trackers: [{ name: 'desk', keys }] })
  }
  opening((await plan(check(), { token })).pending[0]!).opened(issue)
  for (const keys of kept) {
    const { pending, problems } = await plan(check('works'), keys)
    expect(pending.map(task => task.method)).toEqual(['close'])
    expect(problems).toEqual([])
  }
  const moved = await plan(check('works'), { chat, token: { address: 'http://desk.example' } })
  expect(moved).toMatchObject({ pending: [], problems: [{ problem: expect.stringContaining('api.desk.example') }] })
})

test('one tracker with an invalid address cannot keep the others from getting their tickets', async () => {
  await using made = await setup()
  const bad = { name: 'wrong', keys: { token: { address: 'https://' } } }
  const plan = await made.run(check(), { trackers: [bad, desk, { name: 'missing', keys: {} }] })
  expect(plan.problems.map(p => p.tracker)).toEqual(['wrong', 'missing'])
  expect(plan.pending.map(t => t.tracker)).toEqual(['desk'])
  expect(opening(plan.pending[0]!).bug).toEqual(plan.bugs[0])
})

test('invalid receipts are never saved as open or used to close a ticket', async () => {
  await using made = await setup()
  const first = await made.run()
  for (const bad of [null, {}, { name: ' ', url: issue.url }, { name: issue.name }, ...[
    'file:///tmp/page', 'https://', 'http:desk.example', 'https://user:pwd@desk.example/a', 'http://[invalid]',
  ].map(url => ({ ...issue, url }))]) {
    const next = await made.run()
    expect(next.saved).toEqual([])
    const call = opening(next.pending[0]!)
    expect(call.bug).toEqual(first.bugs[0])
    expect(() => call.opened(bad)).toThrow()
  }
  opening((await made.run()).pending[0]!).opened(issue)
  expect(closing((await made.run(check('works'))).pending[0]!).ticket).toEqual(issue)
})

test('only the current call can save an answer and it sees a fix that arrived in the meantime', async () => {
  await using made = await setup()
  let time = 0
  const now = () => time
  const first = await made.run(check(), { now })
  const second = await made.run(check(), { now })
  const old = opening(first.pending[0]!)
  expect(() => second.pending[0]!.begin()).toThrow('already opening')
  time = 59_999
  const busy = await made.run(check('works'), { now })
  expect(busy.pending).toEqual([])
  expect(busy.problems[0]?.problem).toContain('already opening')
  time++
  const current = opening((await made.run(check('works'), { now })).pending[0]!)
  expect(current.bug).toEqual(old.bug)
  expect(() => old.opened({ ...issue, number: 8 })).toThrow('taken over')
  const closingNow = closing(current.opened(issue).close!)
  expect(closingNow.ticket).toEqual(issue)
  expect((await made.run(check('works'), { now })).problems[0]?.problem).toContain('already closing')
  time += 60_000
  const last = closing((await made.run(check('works'), { now })).pending[0]!)
  expect(() => closingNow.failed()).toThrow('taken over')
  last.closed()
  expect((await made.run(check('works'), { now })).pending).toEqual([])
})

test('six processes share one ID and one tracker call, even when the caller dies before saving its answer', async () => {
  await using made = await setup()
  const script = `
    import { appendFileSync } from 'node:fs'
    import { tickets } from './tickets.ts'
    const work = await tickets({ ...${JSON.stringify(made.options)}, run: ${JSON.stringify(check())}, now: () => 100 })
    let call
    try {
      call = work.pending[0]?.begin()
    } catch (error) {
      if (!error.message.includes('already opening')) throw error
    }
    if (call) {
      appendFileSync(process.env.HOME + '/issues', call.bug.id + '\\n')
      process.kill(process.pid, 'SIGKILL')
    }
    process.stdout.write(work.bugs[0].id)
  `
  const attempts = await Promise.allSettled(Array.from({ length: 6 }, () => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', script], { cwd: import.meta.dirname, env: { HOME: made.home, PATH: process.env.PATH } })))
  const issued = (await readFile(join(made.home, 'issues'), 'utf8')).trim().split('\n')
  expect(issued).toHaveLength(1)
  const stopped = attempts.filter(a => a.status === 'rejected')
  expect(stopped).toMatchObject([{ reason: { signal: 'SIGKILL' } }])
  for (const result of attempts) if (result.status === 'fulfilled') expect(result.value.stdout).toBe(issued[0])
  const fix = await made.run(check('works'), { now: () => 60_099 })
  expect(fix.pending).toEqual([])
  expect(fix.problems[0]?.problem).toContain('already opening')
  const retry = opening((await made.run(check('works'), { now: () => 60_100 })).pending[0]!)
  expect(retry.bug.id).toBe(issued[0])
  closing(retry.opened(issue).close!).closed()
  expect((await made.run(check('works'))).pending).toEqual([])
})

test('a killed process leaves its last committed step for the next check', async () => {
  await using made = await setup()
  async function stop(run: Run, time: number, after: string) {
    const script = `
      import { tickets } from './tickets.ts'
      const work = await tickets({ ...${JSON.stringify(made.options)}, run: ${JSON.stringify(run)}, now: () => ${time} })
      ${after}
      process.kill(process.pid, 'SIGKILL')
    `
    const child = promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      cwd: import.meta.dirname, env: { HOME: made.home, PATH: process.env.PATH },
    })
    await expect(child).rejects.toMatchObject({ signal: 'SIGKILL' })
  }
  await stop(check(), 0, '')
  await stop(check('could not check'), 0, 'work.pending[0].begin()')
  await stop(check('could not check'), 60_000, `work.pending[0].begin().opened(${JSON.stringify(issue)})`)
  expect((await made.run()).pending).toEqual([])
  await stop(check('works'), 60_000, '')
  await stop(check('could not check'), 60_000, 'work.pending[0].begin()')
  const busy = await made.run(check('could not check'), { now: () => 119_999 })
  expect(busy.problems[0]?.problem).toContain('already closing')
  await stop(check('could not check'), 120_000, 'work.pending[0].begin().closed()')
  expect(await made.run(check('works'))).toMatchObject({ saved: [], pending: [] })
})

test.each(['bug', 'ticket'])('a missing %s row stops delivery instead of issuing a duplicate', async table => {
  await using made = await setup()
  opening((await made.run()).pending[0]!).opened(issue)
  {
    using db = new DatabaseSync(await made.file(), { enableForeignKeyConstraints: false })
    db.exec('DELETE FROM ' + table)
  }
  await expect(made.run()).rejects.toThrow('incomplete')
  await expect(made.run(check('works'))).rejects.toThrow('incomplete')
})

test('receipts stay private, apart from keys and other projects, and never follow links', async () => {
  await using made = await setup()
  await symlink(made.project, made.folder)
  await expect(made.run()).rejects.toThrow('link')
  expect(await readdir(made.project)).toEqual([])
  await rm(made.folder)
  const work = await made.run()
  opening(work.pending[0]!).opened(issue)
  const path = await made.file()
  expect((await stat(made.folder)).mode & 0o777).toBe(0o700)
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect((await readFile(path)).includes(made.key)).toBe(false)
  const separate = await made.run(check(), { project: join(made.project, 'another') })
  expect(separate.saved).toEqual([])
  expect(separate.pending).toEqual([])
  expect(separate.bugs[0]!.id).not.toBe(work.bugs[0]!.id)
  await chmod(path, 0o644)
  await expect(made.run()).rejects.toThrow('private')
  await rm(path)
  await symlink(join(made.project, 'data'), path)
  await expect(made.run()).rejects.toThrow('link')
  expect(await readdir(made.project)).toEqual([])
})
