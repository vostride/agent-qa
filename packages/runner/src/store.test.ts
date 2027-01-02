import { execFile } from 'node:child_process'
import { hash } from 'node:crypto'
import {
  chmod, mkdir, mkdtempDisposable, open, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile, type FileHandle,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test, vi } from 'vitest'
import { Event, type Run } from '@vostride/protocol/facts'
import { CannotBegin } from './cannot-begin.ts'
import { CannotSave, loadRun, startRun } from './store.ts'

const never = new AbortController().signal
const asked = {
  version: 1, before: 'old', after: 'new', message: 'List the notes',
  recipe: { image: 'node:24', start: ['node', 'server.mjs'], ready: 'Ready' },
}
const input = JSON.stringify(asked, null, 2) + '\n'

function result({ id, builds }: Awaited<ReturnType<typeof startRun>>): Run {
  return {
    version: 1, id, input: 'asked.json', title: asked.message, message: asked.message, decisions: [],
    builds, image: 'sha256:' + 'a'.repeat(64), rules: 1, answer: 'could not check', elapsedMs: 400,
    listFinished: false, lastLook: false, expectations: [], recordings: [], attempts: [], readings: [],
    files: [], cases: [], warnings: [], questions: [], oldBugs: [], gaps: [], omissions: ['how it looks'],
  }
}

async function events(folder: string) {
  const text = await readFile(join(folder, 'events.jsonl'), 'utf8')
  expect(text.endsWith('\n')).toBe(true)
  return text.trimEnd().split('\n').map(line => Event.parse(JSON.parse(line)))
}

async function builds() {
  const { path, remove } = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  const [before, after] = [join(path, 'old'), join(path, 'new')]
  await mkdir(join(before, 'pages'), { recursive: true })
  await mkdir(after)
  await writeFile(join(before, 'pages/start.html'), '<h1>Notes</h1>\n')
  await writeFile(join(before, 'open.sh'), 'echo open\n')
  await writeFile(join(after, 'server.mjs'), '')
  return { path, before, after, [Symbol.asyncDispose]: remove }
}

test('a run keeps both builds as they were, and the container can read them', async () => {
  await using made = await builds()
  await mkdir(join(made.before, 'empty'), { mode: 0o700 })
  await chmod(join(made.before, 'pages/start.html'), 0o600)
  await chmod(join(made.before, 'open.sh'), 0o700)
  const run = await startRun(made.path, input, made, never)
  await writeFile(join(made.before, 'open.sh'), 'echo changed\n')

  const kept = join(run.folder, run.builds.before.folder)
  const modes = await Promise.all(['pages', 'empty', 'pages/start.html', 'open.sh'].map(async (name) => ((await stat(join(kept, name))).mode & 0o777).toString(8)))
  expect(modes).toEqual(['755', '755', '644', '755'])
  expect(await readFile(join(kept, 'open.sh'), 'utf8')).toBe('echo open\n')
  // The SHA-256 of [["open.sh","… executable"],["pages/start.html","…"]], each with the SHA-256 of its content
  expect(run.builds.before.hash).toBe('9814a27f935c8526dd3e7548b86628219fc82e478612438b71fdc855acf03393')
})

test('the project itself can be a build, without its history and without earlier runs', async () => {
  await using made = await builds()
  await mkdir(join(made.path, '.git'))
  await writeFile(join(made.path, '.git/config'), 'url = https://ada:hunter2@example.com')
  await startRun(made.path, input, made, never)
  const second = await startRun(made.path, JSON.stringify({ ...asked, before: '.' }), { before: made.path, after: made.after }, never)
  expect(second.id).toBe('2')
  expect((await readdir(join(second.folder, 'builds/before'))).toSorted()).toEqual(['new', 'old'])
})

test('many at the same moment get a folder each', async () => {
  await using made = await builds()
  const runs = await Promise.all(Array.from({ length: 8 }, () => startRun(made.path, input, made, never)))
  expect(runs.map(({ id }) => Number(id)).toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
})

test('links between the packages of an app stay links', async () => {
  await using made = await builds()
  await mkdir(join(made.after, 'node_modules/.bin'), { recursive: true })
  await symlink('../../server.mjs', join(made.after, 'node_modules/.bin/notes'))
  await symlink('.bin', join(made.after, 'node_modules/tools'))
  await symlink('..', join(made.after, 'node_modules/notes'))
  const run = await startRun(made.path, input, made, never)
  const packages = join(run.folder, run.builds.after.folder, 'node_modules')
  expect(await Promise.all(['.bin/notes', 'tools', 'notes'].map((name) => readlink(join(packages, name))))).toEqual(['../../server.mjs', '.bin', '..'])

  const again = await startRun(made.path, input, { before: join(run.folder, run.builds.after.folder), after: made.before }, never)
  expect(again.builds.before.hash).toBe(run.builds.after.hash)
  expect(run.builds.after.hash).not.toBe(run.builds.before.hash)
})

test('links to missing files survive copying and still count towards the build hash', async () => {
  await using made = await builds()
  await symlink('../drafts/start.html', join(made.before, 'pages/latest'))
  await symlink('pages/latest', join(made.before, 'current'))
  await symlink('paper.txt', join(made.after, 'paper'))
  const run = await startRun(made.path, input, made, never)
  await run.finish(result(run))
  const kept = join(run.folder, run.builds.before.folder)
  expect(await readlink(join(kept, 'pages/latest'))).toBe('../drafts/start.html')
  expect(await readlink(join(kept, 'current'))).toBe('pages/latest')
  const paper = join(run.folder, run.builds.after.folder, 'paper')
  expect(await readlink(paper)).toBe('paper.txt')
  expect((await loadRun(run.folder)).builds).toEqual(run.builds)

  await rm(paper)
  await symlink('other.txt', paper)
  await expect(loadRun(run.folder)).rejects.toThrow(/saved build has changed: builds\/after/)
})

test.each([
  ['to another place on this computer', '/etc/hosts'],
  ['out of the folder', '../old/open.sh'],
  ['out of it by a detour', 'pages/up/../old/open.sh'],
  ['out of it to a missing file', '../missing'],
  ['out of it by a detour to a missing file', 'pages/up/../missing'],
  ['into excluded history', '.git/missing'],
  ['to itself', 'odd'],
  ['to itself after a missing directory', 'missing/../odd'],
])('a link %s is refused by name before anything is made', async (_name, target) => {
  await using made = await builds()
  await mkdir(join(made.after, 'pages'))
  await symlink('..', join(made.after, 'pages/up'))
  await symlink(target, join(made.after, 'odd'))
  await expect(startRun(made.path, input, made, never)).rejects.toThrow(/link.*new\/odd$/)
  expect(await readdir(made.path)).not.toContain('runs')
})

test('a link of a skill or an extension that nobody can follow is left out and named, also in a repair', async () => {
  await using made = await builds()
  const plain = await startRun(made.path, input, made, never)
  const links = {
    '.agents/skills/loop': ['loop', 'cannot be followed'],
    '.agents/skills/notes': [join(await realpath(made.before), 'pages'), 'needs a relative path'],
    '.claude/skills/cards': [`../../../${basename(made.before)}/pages`, 'leads out of the build'],
    '.claude/skills/deploy': ['../../../shared/deploy', 'leads out of the build'],
    '.claude/skills/guide': ['../../pages/start.html/', 'cannot be followed'],
    '.claude/skills/notes': ['../../.agents/skills/notes', 'needs a relative path'],
    '.github/skills': ['../missing', 'leads to nothing'],
    '.vostride/extensions/clock.ts': ['/shared/clock.ts', 'leads out of the build'],
    'pages/.claude/skills/print': ['../../../drafts/print', 'leads to nothing'],
  } as const
  for (const [file, [target]] of Object.entries(links)) {
    await mkdir(dirname(join(made.before, file)), { recursive: true })
    await symlink(target, join(made.before, file))
  }
  await mkdir(join(made.before, '.claude/skills/pages'))
  await symlink('../../../pages/start.html', join(made.before, '.claude/skills/pages/start.html'))
  const run = await startRun(made.path, input, made, never)
  expect(run.notes).toEqual(Object.entries(links).map(([file, [, problem]]) => ({ side: 'before', file, problem })))
  expect(run.builds.after).toEqual(plain.builds.after)
  const kept = join(run.folder, run.builds.before.folder)
  const left = await readdir(kept, { recursive: true, withFileTypes: true })
  expect(left.filter(entry => entry.isSymbolicLink()).map(entry => join(entry.parentPath, entry.name))).toEqual([join(kept, '.claude/skills/pages/start.html')])
  await run.finish(result(run))
  expect((await loadRun(run.folder)).builds).toEqual(run.builds)

  const fix = JSON.stringify({ ...asked, earlier: 'runs/' + run.id })
  const repair = await startRun(made.path, fix, { ...made, earlier: run.folder }, never)
  expect(repair.builds.before).toEqual(run.builds.before)
  await symlink('../missing', join(kept, '.github/skills'))
  await expect(loadRun(run.folder)).rejects.toThrow(/saved build has changed: builds\/before/)
})

test('a link beside the skills of a tool still has to stay in its build', async () => {
  await using made = await builds()
  await mkdir(join(made.after, '.github'))
  await symlink('../../shared', join(made.after, '.github/workflows'))
  await expect(startRun(made.path, input, made, never)).rejects.toThrow(/link.*new\/\.github\/workflows$/)
})

test('a build can be given through a link, but a run only under its own number', async () => {
  await using made = await builds()
  const current = join(made.path, 'current')
  await symlink('new', current)
  const run = await startRun(made.path, input, { before: made.before, after: current }, never)
  expect(await readdir(join(run.folder, run.builds.after.folder))).toEqual(['server.mjs'])
  await run.finish(result(run))
  const other = join(made.path, 'runs/7')
  await symlink(run.id, other)
  await expect(loadRun(other)).rejects.toThrow(/number does not match/)
})

test('what cannot be copied leaves no half a run behind', async () => {
  await using made = await builds()
  await chmod(join(made.before, 'open.sh'), 0o000)
  await expect(startRun(made.path, input, made, never)).rejects.toThrow(/^Cannot copy the builds.*\n.*permission denied/)
  expect(await readdir(join(made.path, 'runs'))).toEqual([])
})

test('stopped while it copies, it leaves nothing behind either', async () => {
  await using made = await builds()
  await mkdir(join(made.path, 'runs'))
  const stop = new AbortController()
  const copying = startRun(made.path, input, made, stop.signal)
  stop.abort()
  await expect(copying).rejects.toBe(stop.signal.reason)
  expect(await readdir(join(made.path, 'runs'))).toEqual([])
})

test('two runs keep the same download names independently after the workers exit', async () => {
  await using made = await builds()
  const writes = ['east', 'west'].map(async side => {
    const run = await startRun(made.path, input, made, never)
    const saved = result(run)
    const attempts = ['one', 'two'].map(id => ({ id, purpose: 'look' as const }))
    await Promise.all(attempts.map(async attempt => {
      const { id } = attempt
      const folder = await run.attemptFolder(id)
      await run.add({ kind: 'attempt', attempt, build: 'after' })
      const file = 'notes.csv'
      await promisify(execFile)(process.execPath, ['--eval', "require('node:fs').writeFileSync('notes.csv', process.argv[1])", side + id], { cwd: folder })
      const kept = await run.keep(id, file)
      expect(kept).toEqual({ path: 'files/' + id + '/' + file, hash: hash('sha256', side + id) })
      expect(await run.keep(id, file)).toEqual(kept)
      const reading = {
        id: 'read-' + id, attempt, build: 'after' as const, person: 'visitor', place: '/notes',
        field: ['name'], record: 'today', state: 'read' as const, value: JSON.stringify(side + id), kept: [file],
      }
      await run.add({ kind: 'reading', reading })
      saved.attempts.push({ ...attempt, build: 'after', steps: [], readings: [reading.id] })
      saved.readings.push(reading)
    }))
    const complete = await run.finish(saved)
    return { folder: run.folder, side, complete }
  })
  const both = await Promise.all(writes)
  await rm(made.before, { recursive: true })
  await rm(made.after, { recursive: true })
  expect(new Set(both.map(r => r.complete.id)).size).toBe(2)
  for (const { folder, side, complete } of both) {
    const saved = await loadRun(folder)
    expect(saved).toEqual(complete)
    expect(await readFile(join(folder, saved.input), 'utf8')).toBe(input)
    expect(saved.files).toHaveLength(2)
    for (const { path } of saved.files) expect(await readFile(join(folder, path), 'utf8')).toBe(side + path.split('/')[1])
    const log = await events(folder)
    expect(log.map(e => e.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(log.filter(e => e.kind === 'file').map(e => e.file)).toEqual(saved.files)
  }
})

test('the log is ordered while live and only the first finish publishes, including on interruption', async () => {
  await using made = await builds()
  const stop = new AbortController()
  const run = await startRun(made.path, input, made, stop.signal)
  const saved = result(run)
  const progress = Array.from({ length: 30 }, (_, elapsedMs) => ({ kind: 'promises' as const, elapsedMs, count: elapsedMs }))
  await Promise.all(progress.map(p => run.add({ kind: 'progress', progress: p })))
  expect((await events(run.folder)).map(e => e.kind === 'progress' && e.progress)).toEqual(progress)
  expect(await readdir(run.folder)).not.toContain('run.json')
  const worker = await run.attemptFolder('partial')
  await writeFile(join(worker, 'page.png'), 'last page')
  await run.keep('partial', 'page.png')
  await writeFile(join(worker, 'download.csv'), 'half a row')
  stop.abort()
  await expect(run.keep('partial', 'download.csv')).rejects.toBe(stop.signal.reason)
  saved.attempts.push({
    id: 'partial', purpose: 'look', build: 'before', steps: [
      { number: 1, step: { as: 'visitor', do: 'open', path: '/' }, result: { outcome: 'done', kept: ['page.png'] } },
    ], readings: [], eligible: false, reason: 'stopped',
  })
  saved.stop = 'stopped'
  const gap = { reason: 'stopped' as const, details: 'The file was still downloading.', remedy: 'Run again.', untried: ['rows'] }
  saved.gaps.push(gap)
  const last = run.add({ kind: 'gap', gap })
  const original = run.finish(saved)
  const repeat = run.finish({ ...saved, title: 'Too late' })
  await Promise.all([last, original, repeat])
  const reopened = await loadRun(run.folder)
  expect(reopened).toMatchObject({ title: asked.message, stop: 'stopped', attempts: saved.attempts, gaps: [gap] })
  expect(reopened.files.map(f => f.path)).toEqual(['files/partial/page.png'])
  expect(await readdir(run.folder, { recursive: true })).not.toContain('run.json.part')
  expect((await readdir(run.folder, { recursive: true })).some(path => path.endsWith('download.csv'))).toBe(false)
  expect((await events(run.folder)).slice(-3)).toMatchObject([
    { kind: 'gap', gap }, { kind: 'interrupted', reason: 'stopped' }, { kind: 'progress', progress: { kind: 'done', requires: 'run.json' } },
  ])
  await expect(run.add({ kind: 'gap', gap })).rejects.toThrow(/finished/)
})

test.each(['run.json.part', 'run.json'])('a collision with %s preserves the other file and the evidence without announcing completion', async name => {
  await using made = await builds()
  const store = await startRun(made.path, input, made, never)
  await writeFile(join(await store.attemptFolder('export'), 'notes.csv'), 'Notes')
  const file = await store.keep('export', 'notes.csv')
  const before = await events(store.folder)
  await writeFile(join(store.folder, name), 'Other result')
  const saved = result(store)
  saved.attempts.push({ id: 'export', purpose: 'look', build: 'after', steps: [], readings: [] })
  const first = store.finish(saved)
  expect(store.finish(result(store))).toBe(first)
  await expect(first).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await readFile(join(store.folder, name), 'utf8')).toBe('Other result')
  expect(await readFile(join(store.folder, file.path), 'utf8')).toBe('Notes')
  expect((await readdir(store.folder)).filter(path => path.startsWith('run.'))).toEqual([name])
  expect(await events(store.folder)).toEqual(before)
})

test('a failed final write removes its partial result and preserves the live log', async () => {
  await using made = await builds()
  const store = await startRun(made.path, input, made, never)
  await store.add({ kind: 'progress', progress: { kind: 'ready', elapsedMs: 1 } })
  const before = await events(store.folder)
  await using log = await open(join(store.folder, 'events.jsonl'))
  const prototype: FileHandle = Object.getPrototypeOf(log)
  const original = prototype.writeFile
  using write = vi.spyOn(prototype, 'writeFile').mockImplementation(async function (this: FileHandle, data, options) {
    if (!String(data).includes('"inputHash"')) return original.call(this, data, options)
    await this.write(String(data).slice(0, 200))
    throw Object.assign(new Error('File too large'), { code: 'EFBIG' })
  })
  await expect(store.finish(result(store))).rejects.toMatchObject({ code: 'EFBIG' })
  expect(write).toHaveBeenCalledOnce()
  expect(await readdir(store.folder)).not.toContain('run.json.part')
  expect(await readdir(store.folder)).not.toContain('run.json')
  expect(await events(store.folder)).toEqual(before)
})

test.each([0, 17])('after a write fails at byte %i the next event starts on its own line', async bytes => {
  await using made = await builds()
  const store = await startRun(made.path, input, made, never)
  await store.add({ kind: 'progress', progress: { kind: 'checking', title: 'Café 📚', elapsedMs: 1 } })
  await using log = await open(join(store.folder, 'events.jsonl'))
  const prototype: FileHandle = Object.getPrototypeOf(log)
  using write = vi.spyOn(prototype, 'writeFile').mockImplementationOnce(async function (this: FileHandle, line) {
    if (bytes) await this.write(String(line).slice(0, bytes))
    throw Object.assign(new Error('No space left'), { code: 'ENOSPC' })
  })
  await expect(store.add({ kind: 'progress', progress: { kind: 'ready', elapsedMs: 2 } })).rejects.toThrow(CannotSave)
  expect(write).toHaveBeenCalledOnce()
  await store.add({ kind: 'progress', progress: { kind: 'promises', count: 1, elapsedMs: 3 } })
  const saved = await store.finish(result(store))
  expect(await loadRun(store.folder)).toEqual(saved)
  expect(await events(store.folder)).toMatchObject([
    { sequence: 1, progress: { title: 'Café 📚' } }, { sequence: 2, progress: { kind: 'promises' } },
    { sequence: 3, progress: { kind: 'done' } },
  ])
})

test('a failed journal rollback blocks later writes and publication', async () => {
  await using made = await builds()
  const store = await startRun(made.path, input, made, never)
  const path = join(store.folder, 'events.jsonl')
  const ready = { kind: 'progress', progress: { kind: 'ready', elapsedMs: 1 } } as const
  await store.add(ready)
  const before = await readFile(path, 'utf8')
  await using log = await open(path)
  const prototype: FileHandle = Object.getPrototypeOf(log)
  using write = vi.spyOn(prototype, 'writeFile').mockImplementationOnce(async function (this: FileHandle) {
    await this.write('{"kind":')
    throw new Error('Write failed')
  })
  using truncate = vi.spyOn(prototype, 'truncate').mockRejectedValueOnce(new Error('Cannot truncate'))
  await expect(store.add(ready)).rejects.toThrow()
  await expect(store.add(ready)).rejects.toThrow()
  expect(write).toHaveBeenCalledOnce()
  expect(truncate).toHaveBeenCalledWith(Buffer.byteLength(before))
  await expect(store.finish(result(store))).rejects.toThrow()
  expect(await readFile(path, 'utf8')).toBe(before + '{"kind":')
  expect((await readdir(store.folder)).filter(p => p.startsWith('run.'))).toEqual([])
})

test('Unicode line and paragraph separators stay in one reading through a repair', async () => {
  await using made = await builds()
  const run = await startRun(made.path, input, made, never)
  const saved = result(run)
  const attempt = { id: 'list', purpose: 'look' as const }
  const reading = {
    id: 'titles', attempt, build: 'after' as const, person: 'visitor', place: '/notes', record: '', field: ['title'],
    state: 'read' as const, value: JSON.stringify(['One\u2028two\u2029three', '\\u2028 and \\u2029', '\u2029\u2028\r\n']),
  }
  saved.attempts.push({ ...attempt, build: 'after', steps: [], readings: [reading.id] })
  saved.readings.push(reading)
  await run.add({ kind: 'reading', reading })
  expect(await events(run.folder)).toMatchObject([{ kind: 'reading', reading }])
  await run.finish(saved)
  expect((await loadRun(run.folder)).readings).toEqual([reading])
  const fix = JSON.stringify({ ...asked, earlier: 'runs/1' })
  const repair = await startRun(made.path, fix, { ...made, earlier: run.folder }, never)
  expect(repair.earlier?.readings).toEqual([reading])
})

test('a repair carries its failing build through a later interruption without opening the originals', async () => {
  await using made = await builds()
  await writeFile(join(made.after, 'server.mjs'), 'first revision')
  const initial = await startRun(made.path, input, made, never)
  const broken = result(initial)
  const expectation = 'notes'
  const check = 'count'
  broken.expectations.push({ version: 1, id: expectation, says: 'Show both notes.', sources: [], basis: 'existing', writtenBy: 'hand' })
  broken.recordings.push({
    version: 1, expectation, ifBroken: 'A note is missing',
    steps: [{ as: 'visitor', do: 'request', method: 'GET', path: '/notes', result: 'list' }],
    readings: { count: { as: 'visitor', result: 'list', field: 'body' } }, checks: [{ id: check, reading: 'count', equals: '2' }],
  })
  for (const purpose of ['before', 'first', 'again'] as const) {
    const attempt = { id: 'trial-' + purpose, purpose }
    const build = purpose === 'before' ? 'before' : 'after'
    broken.attempts.push({ ...attempt, build, expectation, steps: [{ number: 1, result: { outcome: 'done' } }], readings: [purpose] })
    broken.readings.push({
      id: purpose, attempt, build, expectation, check, person: 'visitor', place: '/notes', field: ['body'],
      record: '', step: 1, state: 'read', value: purpose === 'before' ? '"2"' : '"1"',
    })
  }
  broken.cases.push({
    expectation, check, answer: 'broken', title: 'A note is missing', old: false, restsOn: ['first', 'again'],
    before: ['before'], failing: broken.builds.after, failed: 2, tried: 2,
  })
  broken.answer = 'broken'
  await initial.finish(broken)
  await writeFile(join(made.after, 'server.mjs'), 'a repair')
  const first = await loadRun(initial.folder)
  expect(first.answer).toBe('broken')
  const digest = first.builds.after.hash
  const recipe = first.builds.after.recipe
  const failing = { folder: 'builds/failing/' + digest, hash: digest }
  let earlier = initial.folder
  for (const message of ['First repair', 'Second repair']) {
    const fix = JSON.stringify({ ...asked, message, earlier: '../runs/' + earlier.split('/').at(-1) })
    const current = await startRun(made.path, fix, { ...made, earlier }, never)
    const prior = current.earlier!
    expect(current.failing.get(digest)).toEqual(failing)
    expect(await loadRun(earlier)).toEqual(prior)
    await rm(earlier, { recursive: true })
    const saved = result(current)
    saved.earlier = 'runs/' + prior.id
    saved.fix = message
    saved.stop = 'out of time'
    saved.recordings = prior.recordings
    saved.expectations = prior.expectations
    saved.cases.push({
      expectation, check, answer: 'could not check', reason: 'out of time', details: 'The check did not finish.', restsOn: [],
      previous: { run: prior.id, answer: prior.cases[0]!.answer, failing: digest, recipe }, failing: { ...failing, recipe },
    })
    await current.finish(saved)
    earlier = current.folder
    expect((await loadRun(earlier)).cases[0]!.failing).toEqual({ ...failing, recipe })
    expect(await readFile(join(earlier, failing.folder, 'server.mjs'), 'utf8')).toBe('first revision')
  }
  await writeFile(join(earlier, failing.folder, 'server.mjs'), 'different')
  await expect(loadRun(earlier)).rejects.toThrow(/builds\/failing\//)
})

test('a changed, missing or redirected piece of evidence names the material to restore', async () => {
  await using made = await builds()
  const run = await startRun(made.path, input, made, never)
  const saved = result(run)
  const temp = await run.attemptFolder('try')
  await writeFile(join(temp, 'report.csv'), 'one')
  const file = await run.keep('try', 'report.csv')
  saved.attempts.push({ id: 'try', purpose: 'look', build: 'before', steps: [], readings: [] })
  saved.seed = { path: 'seed.tar', hash: hash('sha256', 'seed') }
  await writeFile(join(run.folder, 'seed.tar'), 'seed')
  await run.finish(saved)
  expect((await loadRun(run.folder)).seed).toEqual(saved.seed)
  for (const path of [file.path, 'seed.tar', 'builds/after/server.mjs', 'asked.json', 'run.json', 'events.jsonl']) {
    const whole = join(run.folder, path)
    const what = path.startsWith('builds/') ? 'builds/after' : path
    const outside = join(made.path, 'outside')
    await rename(whole, outside)
    await expect(loadRun(run.folder)).rejects.toThrow(what)
    await symlink(outside, whole)
    await expect(loadRun(run.folder)).rejects.toThrow(path)
    await rm(whole)
    await writeFile(whole, 'changed')
    await expect(loadRun(run.folder)).rejects.toThrow(what)
    await rename(outside, whole)
  }
  const files = join(run.folder, 'files')
  await rename(files, join(made.path, 'other'))
  await symlink(join(made.path, 'other'), files)
  await expect(loadRun(run.folder)).rejects.toThrow(/files/)
})

test('a changed recipe, an edited reference and a damaged event log are rejected by name', async () => {
  await using made = await builds()
  const run = await startRun(made.path, input, made, never)
  const saved = result(run)
  await run.add({ kind: 'progress', progress: { kind: 'ready', elapsedMs: 10 } })
  const complete = await run.finish(saved)
  const path = join(run.folder, 'asked.json')
  await writeFile(path, input.replace('server.mjs', 'edited.mjs'))
  await expect(loadRun(run.folder)).rejects.toThrow(/asked\.json/)
  await writeFile(path, input)
  const record = join(run.folder, 'run.json')
  const edited = structuredClone(complete)
  edited.builds.after.recipe = 'a'.repeat(64)
  await writeFile(record, JSON.stringify(edited))
  await expect(loadRun(run.folder)).rejects.toThrow(/asked\.json/)
  await writeFile(record, JSON.stringify({ ...complete, files: [{ path: 'files/unknown/page.png', hash: 'a'.repeat(64) }] }))
  await expect(loadRun(run.folder)).rejects.toThrow(/run\.json.*files/s)
  await writeFile(record, JSON.stringify(complete))
  const journal = join(run.folder, 'events.jsonl')
  const log = await readFile(journal, 'utf8')
  for (const damaged of [log.slice(log.indexOf('\n') + 1), log.slice(0, -2), log + log]) {
    await writeFile(journal, damaged)
    await expect(loadRun(run.folder)).rejects.toThrow(/events\.jsonl/)
  }
})

test.each<[string, boolean, object]>([
  ['its variables in another order', true, { environment: { SIZE: 'A4', COLOR: 'grey' } }],
  ['one more person', true, { people: { Kay: '/sign-in' } }],
  ['a starting value', true, { startData: { note: 'Milk' } }],
  ['another variable', false, { environment: { COLOR: 'grey', SIZE: 'A5' } }],
  ['another image', false, { image: 'node:26' }],
  ['another command', false, { start: ['node', 'server.mjs', 'quiet'] }],
  ['another line to wait for', false, { ready: 'Open' }],
])('a recipe with %s starts the app the same way: %s', async (_what, same, change) => {
  await using made = await builds()
  const recipe = { ...asked.recipe, environment: { COLOR: 'grey', SIZE: 'A4' } }
  const [first, second] = await Promise.all([recipe, { ...recipe, ...change }].map(async recipe => {
    return (await startRun(made.path, JSON.stringify({ ...asked, recipe }), made, never)).builds.after.recipe
  }))
  expect(first === second).toBe(same)
})

test('a repair uses the saved original when pnpm rewrites its install records', async () => {
  await using made = await builds()
  const state = 'node_modules/.pnpm-workspace-state-v1.json'
  const modules = 'node_modules/.modules.yaml'
  await mkdir(join(made.before, 'node_modules'))
  await writeFile(join(made.before, state), '{"lastValidatedTimestamp":1}')
  await writeFile(join(made.before, modules), 'prunedAt: first')
  await symlink('draft.html', join(made.before, 'pages/latest'))
  const run = await startRun(made.path, input, made, never)
  await run.finish(result(run))
  await writeFile(join(made.before, state), '{"lastValidatedTimestamp":2}')
  await writeFile(join(made.before, modules), 'prunedAt: second')
  const fix = JSON.stringify({ ...asked, earlier: 'runs/1' })
  const repair = await startRun(made.path, fix, { ...made, earlier: run.folder }, never)
  expect(repair.builds.before).toEqual(run.builds.before)
  const kept = join(repair.folder, repair.builds.before.folder)
  expect(await readFile(join(kept, state), 'utf8')).toBe('{"lastValidatedTimestamp":1}')
  expect(await readFile(join(kept, modules), 'utf8')).toBe('prunedAt: first')
  expect(await readlink(join(kept, 'pages/latest'))).toBe('draft.html')
  await repair.finish({ ...result(repair), earlier: 'runs/1', fix: asked.message })
  await rm(run.folder, { recursive: true })
  expect((await loadRun(repair.folder)).builds.before).toEqual(run.builds.before)
  await writeFile(join(kept, state), '{"lastValidatedTimestamp":3}')
  await expect(loadRun(repair.folder)).rejects.toThrow(/saved build has changed: builds\/before/)
})

test('a repair that only makes a script executable is a different build', async () => {
  await using made = await builds()
  const script = join(made.after, 'start.sh')
  await writeFile(script, 'node server.mjs\n')
  const run = await startRun(made.path, input, made, never)
  await run.finish(result(run))
  await chmod(script, 0o700)
  const fix = JSON.stringify({ ...asked, earlier: 'runs/1' })
  const repair = await startRun(made.path, fix, { ...made, earlier: run.folder }, never)
  expect(repair.builds.after.hash).not.toBe(run.builds.after.hash)
  await repair.finish({ ...result(repair), earlier: 'runs/1', fix: asked.message })
  expect((await loadRun(repair.folder)).builds).toEqual(repair.builds)
})

test('a different original cannot replace the baseline when a repair starts', async () => {
  await using made = await builds()
  await mkdir(join(made.before, 'node_modules'))
  const state = join(made.before, 'node_modules/.pnpm-workspace-state-v1.json')
  await writeFile(state, '{}')
  const run = await startRun(made.path, input, made, never)
  const saved = await run.finish(result(run))
  const fix = JSON.stringify({ ...asked, earlier: '../runs/1' })
  await writeFile(state, '{"recordedAtNs":2}')
  await writeFile(join(made.before, 'open.sh'), 'echo later')
  await expect(startRun(made.path, fix, { ...made, earlier: run.folder }, never))
    .rejects.toThrow(/original build has changed.*open\.sh.*"before": "\.\.\/runs\/1\/builds\/before"/s)
  expect(await readdir(join(made.path, 'runs'))).toEqual([run.id])
  expect(await loadRun(run.folder)).toEqual(saved)
})

test('reinstalling cannot replace a package or turn an install record into a link', async () => {
  await using made = await builds()
  await mkdir(join(made.before, 'node_modules/paper'), { recursive: true })
  const record = join(made.before, 'node_modules/.modules.yaml')
  const library = join(made.before, 'node_modules/paper/index.js')
  await writeFile(record, 'missing')
  await writeFile(library, 'export default 1')
  const run = await startRun(made.path, input, made, never)
  await run.finish(result(run))
  const fix = JSON.stringify({ ...asked, earlier: 'runs/1' })
  const check = () => startRun(made.path, fix, { ...made, earlier: run.folder }, never)
  await writeFile(library, 'export default 2')
  await expect(check()).rejects.toThrow('node_modules/paper/index.js')
  await writeFile(library, 'export default 1')
  await rm(record)
  await symlink('missing', record)
  await expect(check()).rejects.toThrow('node_modules/.modules.yaml')
})

test('a repair names a file added to or missing from the original and shows how to use the saved copy', async () => {
  await using made = await builds()
  await mkdir(join(made.before, '.next'))
  const id = join(made.before, '.next/BUILD_ID')
  await writeFile(id, 'first')
  const run = await startRun(made.path, input, made, never)
  await run.finish(result(run))
  const fix = { ...asked, earlier: 'runs/1' }
  const check = () => startRun(made.path, JSON.stringify(fix), { ...made, earlier: run.folder }, never)
  await writeFile(id, 'second')
  await expect(check()).rejects.toThrow(/\.next\/BUILD_ID.*"before": "runs\/1\/builds\/before"/s)
  await rm(id)
  await expect(check()).rejects.toThrow('.next/BUILD_ID')
  await writeFile(id, 'first')
  await mkdir(join(made.before, 'node_modules/.cache'), { recursive: true })
  await writeFile(join(made.before, 'node_modules/.cache/bundle'), 'cached')
  await expect(check()).rejects.toThrow('node_modules/.cache/bundle')
  const before = 'runs/1/builds/before'
  const folders = { ...made, before: join(made.path, before), earlier: run.folder }
  const repair = await startRun(made.path, JSON.stringify({ ...fix, before }), folders, never)
  expect(repair.builds).toEqual(run.builds)
})

test('the fix of a run from another folder gets a number of its own', async () => {
  await using made = await builds()
  const run = await startRun(made.path, input, made, never)
  await run.finish(result(run))
  const elsewhere = join(made.path, 'elsewhere')
  await mkdir(elsewhere)
  const fix = JSON.stringify({ ...asked, earlier: '../runs/1' })
  const repair = await startRun(elsewhere, fix, { ...made, earlier: run.folder }, never)
  expect([run.id, repair.id]).toEqual(['1', '2'])
})

test('looking at the builds in Finder changes neither the run nor the baseline of its repair', async () => {
  await using made = await builds()
  const run = await startRun(made.path, input, made, never)
  await run.finish(result(run))
  for (const folder of [made.before, join(run.folder, 'builds/before/pages'), join(run.folder, 'builds/after')]) {
    await writeFile(join(folder, '.DS_Store'), 'icons')
  }
  const fix = JSON.stringify({ ...asked, earlier: 'runs/1' })
  const repair = await startRun(made.path, fix, { ...made, earlier: run.folder }, never)
  expect(repair.builds).toEqual(run.builds)
  expect(await readdir(join(repair.folder, 'builds/before'))).not.toContain('.DS_Store')
})

test('worker names cannot escape the attempt or replace a completed file', async () => {
  await using made = await builds()
  const run = await startRun(made.path, input, made, never)
  const worker = await run.attemptFolder('one')
  for (const name of ['.', '..', '../two/other', '/tmp/file', 'a\\b', 'line\nbreak']) {
    await expect(run.attemptFolder(name)).rejects.toThrow()
    await expect(run.keep('one', name)).rejects.toThrow()
  }
  await symlink(join(made.before, 'open.sh'), join(worker, 'link'))
  await expect(run.keep('one', 'link')).rejects.toThrow(/link/)
  await writeFile(join(worker, 'first.csv'), 'first')
  const file = await run.keep('one', 'first.csv')
  await writeFile(join(worker, 'first.csv'), 'overwrite')
  await expect(run.keep('one', 'first.csv')).rejects.toThrow(/first\.csv/)
  expect(await readFile(join(run.folder, file.path), 'utf8')).toBe('first')
})

test('an invalid input and an output link are refused before writing to any run', async () => {
  await using made = await builds()
  await expect(startRun(made.path, input.replace('"old"', '"file:///old"'), made, never)).rejects.toThrow(/before/)
  await expect(startRun(made.path, input.replace('"old"', '"old", "before":"other"'), made, never)).rejects.toThrow(/Duplicate/)
  await symlink(made.after, join(made.path, 'runs'))
  await expect(startRun(made.path, input, made, never)).rejects.toBeInstanceOf(CannotBegin)
  expect(await readdir(made.after)).toEqual(['server.mjs'])
})

test('an unfinished case and an exploratory visit hide private inputs even in the live journal', async () => {
  await using made = await builds()
  const store = await startRun(made.path, input, made, never)
  const run = result(store)
  const as = 'visitor'
  const fill = (text: string) => ({ as, do: 'type', role: 'textbox', name: 'Code', text } as const)
  const recording: Run['recordings'][number] = {
    version: 1, expectation: 'notes', ifBroken: 'No access',
    steps: [
      { as, do: 'open', path: '/' }, fill('mock-entry'),
      { as, do: 'request', method: 'POST', path: '/join', body: { members: [{ name: 'Luz', newPassword: 'mock-change', pw: 'mock-old' }] } },
      { as, do: 'request', method: 'POST', path: '/code', body: 'mock-code' },
    ],
    control: { number: 2, step: fill('mock-alternate') },
    readings: { page: { as, lines: true } }, checks: [{ id: 'list', reading: 'page', says: 'Notes' }],
  }
  const step = { number: 1, step: fill('mock-visit'), result: { outcome: 'not sent' as const, because: 'No matching field.' } }
  run.expectations.push({ version: 1, id: 'notes', says: 'Show notes.', sources: [], basis: 'existing', writtenBy: 'session' })
  run.recordings.push(recording)
  run.attempts.push({ id: 'visit', purpose: 'look', build: 'after', steps: [step], readings: [] })
  run.stop = 'stopped'
  await store.add({ kind: 'recording', recording })
  await store.add({ kind: 'step', attempt: 'visit', step })
  const log = await events(store.folder)
  expect(JSON.stringify(log)).not.toContain('mock-')
  expect(log[0]).toMatchObject({ recording: {
    steps: [{}, { text: '[private]' }, { body: { members: [{ name: 'Luz', newPassword: '[private]', pw: '[private]' }] } }, { body: '[private]' }],
    control: { step: { text: '[private]' } },
  } })
  const published = await store.finish(run)
  expect(JSON.stringify(published)).not.toContain('mock-')
  expect(await loadRun(store.folder)).toEqual(published)
  const repair = await startRun(made.path, JSON.stringify({ ...asked, earlier: 'runs/1' }), { ...made, earlier: store.folder }, never)
  expect(repair.earlier?.recordings).toEqual([recording])
  expect(repair.earlier?.attempts[0]?.steps[0]?.step).toMatchObject({ text: '[private]' })
  expect((await stat(join(store.folder, 'replay.json'))).mode & 0o777).toBe(0o600)
  await writeFile(join(store.folder, 'replay.json'), '[]')
  await expect(loadRun(store.folder)).rejects.toThrow(/replay\.json/)
})

test('only the redacted diagnostic reaches the result and its event', async () => {
  await using made = await builds()
  const environment = { SESSION_SECRET: 'only-for-this-test' }
  const request = JSON.stringify({ ...asked, recipe: { ...asked.recipe, environment } })
  const run = await startRun(made.path, request, made, never)
  const saved = result(run)
  const attempt = { id: 'boot', purpose: 'start' as const }
  const stop = {
    id: 'halt', attempt, build: 'before' as const, stage: 'start' as const, cause: 'app' as const, command: ['node', 'server.mjs'],
    lastLines: [
      '\u001B[31mCould not read ' + environment.SESSION_SECRET, 'Set-Cookie: session=example', 'Authorization: Bearer example',
      '{"headers":{"cookie":"theme=\\"dark\\"; session=example","authorization":"Bearer example"},"error":"No paper"}',
      '{"token":"example","access_token":"example","error":"No paper"}', 'Error: unrecognized token: "3f2a"',
      '{"body":{"name":"Luz","password":"example","newPassword":"example"}}',
      'unrecognized access_token: "example"', 'Unrecognized refreshToken: "example"',
      'Unrecognized token: "example"', 'unrecognized token: [', '  "example"', ']',
      '{ "set-cookie": [', '  "theme=dark",', '  "session=example; HttpOnly"', '], "error": "No ink" }',
      "{ headers: { 'set-cookie': [ 'session=example; Path=/' ], accept: '*/*' } }", '{"authorization":"Bearer exam',
    ],
  }
  saved.probes = [{ attempt, build: 'before', stop }]
  await run.add({ kind: 'probe', probe: saved.probes[0]! })
  const look = {
    id: 'notice', as: 'visitor',
    result: { path: '/', text: 'Notes', notLoaded: [], scriptErrors: ['Request failed. Cookie: visitor=example'] },
  }
  saved.attempts.push({ id: 'visit', purpose: 'look', build: 'after', steps: [], readings: [], looks: [look] })
  await run.add({ kind: 'look', attempt: 'visit', look })
  saved.expectations.push({ version: 1, id: 'notes', says: 'Show both notes.', sources: [], basis: 'existing', writtenBy: 'hand' })
  saved.cases.push({
    expectation: 'notes', answer: 'could not check', reason: 'does not start', restsOn: [],
    details: "The old build stopped. { refreshToken: 'example' } Could not read " + environment.SESSION_SECRET,
  })
  await run.add({ kind: 'case', case: saved.cases[0]! })
  await run.finish(saved)
  const lastLines = [
    'Could not read [SESSION_SECRET]', 'Set-Cookie: [redacted]', 'Authorization: [redacted]',
    '{"headers":{"cookie":"[redacted]","authorization":"[redacted]"},"error":"No paper"}',
    '{"token":"[redacted]","access_token":"[redacted]","error":"No paper"}', 'Error: unrecognized token: "3f2a"',
    '{"body":{"name":"Luz","password":"[redacted]","newPassword":"[redacted]"}}',
    'unrecognized access_token: [redacted]', 'Unrecognized refreshToken: [redacted]',
    'Unrecognized token: [redacted]', 'unrecognized token: [redacted]',
    '{ "set-cookie": "[redacted]", "error": "No ink" }',
    "{ headers: { 'set-cookie': '[redacted]', accept: '*/*' } }", '{"authorization":"[redacted]"',
  ]
  const log = await events(run.folder)
  const reopened = await loadRun(run.folder)
  expect(log[0]).toMatchObject({ kind: 'probe', probe: { stop: { lastLines } } })
  expect(reopened.probes?.[0]?.stop?.lastLines).toEqual(lastLines)
  const scriptErrors = ['Request failed. Cookie: [redacted]']
  expect(log[1]).toMatchObject({ kind: 'look', look: { result: { scriptErrors } } })
  expect(reopened.attempts[0]?.looks?.[0]?.result.scriptErrors).toEqual(scriptErrors)
  const details = 'The old build stopped. { refreshToken: [redacted] } Could not read [SESSION_SECRET]'
  expect(log[2]).toMatchObject({ kind: 'case', case: { details } })
  expect(reopened.cases).toMatchObject([{ details }])
  expect(await readFile(join(run.folder, 'asked.json'), 'utf8')).toBe(request)
})
