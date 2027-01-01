import { spawn } from 'node:child_process'
import { hash } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtempDisposable, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Recipe } from '@vostride/protocol/base'
import { startClock } from '../clock.ts'
import { render } from '../report.ts'
import { verify } from '../run.ts'
import { startRun } from '../store.ts'
import { openBuild, prepareBuilds, type ActiveBuild } from './builds.ts'
import { docker, findImage, remove } from './docker.ts'
import { ownership } from './owner.ts'

const recipe = Recipe.parse({
  image: 'node:24', start: ['node', '--no-warnings', 'library.mjs', '{data}', '{port}'],
  ready: 'Library open', environment: { LIBRARY_KEY: 'pretend-library-key' },
})

const library = (edition: string, check = '') => `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
const [data, port] = process.argv.slice(2)
const edition = ${JSON.stringify(edition)}
const empty = !existsSync(data)
${check}
mkdirSync(data + '/copies', { recursive: true, mode: 0o700 })
const db = new DatabaseSync(data + '/library.db')
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS book (id, shelf)')
if (empty) db.prepare('INSERT INTO book VALUES (?, ?)').run(crypto.randomUUID(), edition)
const file = data + '/copies/book.bin'
const receipt = data + '/closed'
process.on('SIGTERM', () => {
  db.close()
  writeFileSync(receipt, edition)
  process.exit(0)
})
createServer((request, response) => {
  if (request.url === '/move') {
    db.prepare("UPDATE book SET shelf = 'Returns'").run()
    writeFileSync(file, Buffer.alloc(200000, 255))
    writeFileSync('/tmp/scratch', 'temporary')
  }
  response.end(JSON.stringify({
    ...db.prepare('SELECT * FROM book').get(), edition,
    copied: existsSync(file) && readFileSync(file).equals(Buffer.alloc(200000, 255)),
    closed: existsSync(receipt) && readFileSync(receipt, 'utf8'),
    scratch: existsSync('/tmp/scratch')
  }))
}).listen(port, '127.0.0.1', () => console.log('Library open'))`

async function books(before = library('East'), after = library('West')) {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'library-'))
  const file = join(path, 'input.json')
  const input = JSON.stringify({ version: 1, before: 'old', after: 'new', message: 'Move a book', recipe })
  await writeFile(file, input)
  const folders = { before: join(path, 'old'), after: join(path, 'new') }
  for (const name of ['before', 'after'] as const) {
    await mkdir(folders[name])
    await writeFile(join(folders[name], 'library.mjs'), name === 'before' ? before : after, { mode: 0o444 })
    await writeFile(join(folders[name], 'package.json'), '{ "scripts": { "start": "node library.mjs /var/tmp/data 8080" } }')
  }
  const { signal } = new AbortController()
  const image = await findImage(recipe.image, signal, () => {})
  return {
    path, file, input, [Symbol.asyncDispose]: remove,
    setup: async () => ({ run: await startRun(path, input, folders, signal), recipe, image, signal }),
    verify: (say: (line: string) => void = () => {}) => verify({ file, root: path, clock: startClock(signal), say }),
  }
}

const request = async (app: ActiveBuild, path = '/') => JSON.parse(await docker([
  'exec', app.id, 'node', '--eval', 'fetch(process.argv[1]).then(r => r.text()).then(console.log)', app.address + path,
]))
const containers = (run: string) => docker(['ps', '--all', '--filter', `label=vostride.run=${run}`, '--format', '{{.Names}}'])

async function opened(options: Parameters<typeof openBuild>[0]) {
  const result = await openBuild(options)
  if ('stop' in result) throw new Error(result.stop.lastLines.join('\n'))
  return result
}

// Starting 17 apps, including three replacements in sequence, can take over a minute on a busy Docker host.
test('four builds on one port keep separate databases, files and original data across restarts and updates', { timeout: 120_000 }, async () => {
  await using input = await books()
  const [one, two] = await Promise.all([input.setup(), input.setup()])
  const [first, second] = await Promise.all([prepareBuilds(one), prepareBuilds(two)])
  for (const prepared of [first, second]) {
    expect(prepared.result).toEqual({ answer: 'works' })
    expect(prepared.probes.map(({ data }) => data)).toEqual([undefined, undefined, 'seed', 'seed'])
    expect(prepared.seed?.path).toBe('seed.tar')
  }
  const seed = first.seed!
  const saved = join(one.run.folder, seed.path)
  expect((await stat(saved)).mode & 0o222).toBe(0)
  expect(hash('sha256', await readFile(saved))).toBe(seed.hash)
  const before = { id: 'a5', purpose: 'before' as const }
  const after = { id: 'a6', purpose: 'first' as const }
  await using old = await opened({ ...one, seed, build: 'before', attempt: before })
  await using changed = await opened({ ...one, seed, build: 'after', attempt: after })
  await using otherOld = await opened({ ...two, seed: second.seed, build: 'before', attempt: before })
  await using otherNew = await opened({ ...two, seed: second.seed, build: 'after', attempt: after })
  const all = [old, changed, otherOld, otherNew]
  expect(new Set(all.map(({ id }) => id)).size).toBe(4)
  // Without an extension only the apps run. Another running container for each would slow every attempt down.
  const running = await docker(['ps', '--filter', `label=vostride.run=${one.run.folder}`, '--format', '{{.Names}}'])
  expect(new Set(running.split('\n'))).toEqual(new Set([old.id, changed.id]))
  expect(new Set(all.map(({ address }) => address))).toEqual(new Set(['http://127.0.0.1:8080']))
  const [original, candidate, other, otherCandidate] = await Promise.all(all.map((app) => request(app)))
  expect(original).toEqual({ id: expect.any(String), shelf: 'East', edition: 'East', closed: 'East', copied: false, scratch: false })
  expect(candidate).toEqual({ ...original, edition: 'West' })
  expect(other.id).not.toBe(original.id)
  expect(otherCandidate).toEqual({ ...other, edition: 'West' })

  const moved = await request(old, '/move')
  expect(moved).toEqual({ ...original, shelf: 'Returns', copied: true, scratch: true })
  expect(await Promise.all([changed, otherOld, otherNew].map((app) => request(app)))).toEqual([candidate, other, otherCandidate])
  const oldId = old.id
  expect(await old.restart()).toMatchObject({ build: 'before' })
  expect(old.id).not.toBe(oldId)
  expect(await request(old)).toEqual({ ...moved, scratch: false })
  const restarted = old.id
  expect(await old.update('after')).toMatchObject({ build: 'after' })
  expect(old.id).not.toBe(restarted)
  expect(await request(old)).toEqual({ ...moved, edition: 'West', scratch: false })
  expect(await old.restart()).toMatchObject({ build: 'after' })
  expect(await request(old)).toEqual({ ...moved, edition: 'West', closed: 'West', scratch: false })
  expect(await containers(one.run.folder)).not.toContain(oldId)
  expect(await containers(one.run.folder)).not.toContain(restarted)
  expect(await request(otherNew)).toEqual(otherCandidate)
  await Promise.all(all.map((app) => app.close()))
  expect(await containers(one.run.folder)).toBe('')
  expect(await containers(two.run.folder)).toBe('')
  expect(hash('sha256', await readFile(saved))).toBe(seed.hash)
  await using fresh = await opened({ ...one, seed, build: 'before', attempt: { id: 'a7', purpose: 'again' } })
  expect(await request(fresh)).toEqual(original)
  await using empty = await opened({ ...one, seed, data: 'empty', build: 'after', attempt: { id: 'a8', purpose: 'look' } })
  expect(await request(empty)).toMatchObject({ shelf: 'West', closed: false })
})

const exit = (when: string) => `if (${when}) { console.error('No shelves for ' + process.env.LIBRARY_KEY); process.exit(4) }`

test.each([
  ['starts only with the old data', 'empty', ['s2', 's4'], ['a1', 'a3'], 6],
  ['starts only without data', '!empty', ['s4', 's6'], ['a3', 'a5'], 6],
  ['never starts', 'true', ['s2', 's4'], ['a1', 'a3'], 8],
] as const)('a new build that %s is checked twice against matching starts', async (_when, condition, stops, before, starts) => {
  await using input = await books(library('East'), library('West', exit(condition)))
  const said: string[] = []
  const result = await input.verify((line) => said.push(line))
  const title = condition === '!empty' ? 'The new build does not start with the old data' : 'The new build does not start'
  expect(result).toMatchObject({
    answer: 'broken', startup: { answer: 'broken', title, failed: 2, tried: 2, restsOn: stops, before },
    image: expect.stringMatching(/^sha256:/), seed: { path: 'seed.tar' },
  })
  expect(said).toContainEqual(expect.stringMatching(new RegExp(`Broken so far: ${title}$`)))
  expect(result.probes).toHaveLength(starts)
  for (const { stop } of result.probes!) {
    if (stop) expect(stop).toMatchObject({ cause: 'app', exitCode: 4, lastLines: ['No shelves for [LIBRARY_KEY]'] })
  }
  const output = render(result)
  expect(output).toContain(`broken  ${title}\n`)
  if (condition === '!empty') expect(output).toContain('1. Restore runs/1/seed.tar into /var/tmp in the container.')
  else expect(output).not.toContain('Restore')
  expect(await containers(join(input.path, 'runs/1'))).toBe('')
})

test('a failed start of the old app on its own data is no evidence against the new one', async () => {
  await using input = await books(library('East', exit('!empty')))
  const result = await input.verify()
  expect(result.probes).toHaveLength(4)
  expect(result.startup).toMatchObject({ answer: 'could not check', restsOn: ['s3'] })
})

test('a damaged seed never turns into an empty installation', async () => {
  await using input = await books()
  const setup = await input.setup()
  const { seed } = await prepareBuilds(setup)
  const path = join(setup.run.folder, seed!.path)
  await chmod(path, 0o600)
  await writeFile(path, '')
  const result = await openBuild({ ...setup, seed, build: 'after', attempt: { id: 'a5', purpose: 'first' } })
  if (!('stop' in result)) await result.close()
  expect(result).toMatchObject({ stop: { stage: 'data', cause: 'docker', build: 'after', lastLines: ['The saved data has changed.'] } })
  await rm(path)
  const missing = await openBuild({ ...setup, seed, build: 'after', attempt: { id: 'a6', purpose: 'again' } })
  if (!('stop' in missing)) await missing.close()
  expect(missing).toMatchObject({ stop: { stage: 'data', cause: 'docker', lastLines: [expect.stringContaining('seed.tar')] } })
  expect(await containers(setup.run.folder)).toBe('')
})

const commands: [string, string[]][] = [
  ['directly', recipe.start],
  ['through npm', ['npm', 'start']],
  ['through yarn', ['yarn', 'start']],
  ['through a shell', ['sh', '-c', 'cd /app && node library.mjs /var/tmp/data 8080']],
]

test.concurrent.each(commands)('an app started %s finishes writing before an update takes the database and its files', async (_how, start) => {
  const slow = library('East').replace('db.close()', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000); db.close()')
  await using input = await books(slow)
  const setup = await input.setup()
  await using app = await opened({ ...setup, recipe: { ...recipe, start }, seed: undefined, build: 'before', attempt: { id: 'a1', purpose: 'look' } })
  expect(await app.update('after')).toMatchObject({ build: 'after' })
  expect(await request(app)).toMatchObject({ closed: 'East', edition: 'West' })
})

test.concurrent.each(commands)('an app started %s can report a failed save before an update', async (_how, start) => {
  const failed = library('East').replace('writeFileSync(receipt, edition)', "console.error('Could not save the receipt'); process.exit(1)")
  await using input = await books(failed)
  const setup = await input.setup()
  await using app = await opened({ ...setup, recipe: { ...recipe, start }, seed: undefined, build: 'before', attempt: { id: 'a1', purpose: 'look' } })
  expect(await app.update('after')).toMatchObject({
    stop: { build: 'before', stage: 'data', exitCode: 1, lastLines: expect.arrayContaining(['Could not save the receipt']) },
  })
  await app.close()
  expect(await containers(setup.run.folder)).toBe('')
})

test('a full disk during shutdown cannot turn an incomplete seed into a broken update', async () => {
  const failed = library('East').replace('writeFileSync(receipt, edition)', "console.error('ENOSPC: cannot save the receipt'); process.exit(1)")
  await using input = await books(failed, library('West', exit("!empty && !existsSync(data + '/closed')")))
  const result = await input.verify()
  expect(result.answer).toBe('could not check')
  expect(result.seed).toBeUndefined()
  expect(result.probes).toHaveLength(2)
  expect(result.probes?.[0]?.stop).toMatchObject({ build: 'before', stage: 'data', cause: 'disk', exitCode: 1 })
  expect(render(result)).toContain('The disk was full.')
})

test('an app that ended by itself is not blamed on Docker or an earlier warning when restarted', async () => {
  const torn = library('East', "console.log('Cached after ENOTFOUND')").replace("if (request.url === '/move')",
    "if (request.url === '/tear') { console.error('A page is torn'); process.exit(5) }\n  if (request.url === '/move')")
  await using input = await books(torn)
  const setup = await input.setup()
  await using app = await opened({ ...setup, seed: undefined, build: 'before', attempt: { id: 'a1', purpose: 'look' } })
  await expect(request(app, '/tear')).rejects.toThrow()
  expect(await app.restart()).toMatchObject({
    stop: { stage: 'page', cause: 'app', exitCode: 5, lastLines: ['Cached after ENOTFOUND', 'Library open', 'A page is torn'] },
  })
  await app.close()
  expect(await containers(setup.run.folder)).toBe('')
})

test.concurrent.each([
  ['is killed', "process.kill(process.pid, 'SIGKILL')"],
  ['ignores SIGTERM', 'return'],
])('the original cannot supply a seed if it %s before finishing the write', async (_how, stop) => {
  const killed = library('East').replace('db.close()', stop)
  await using input = await books(killed)
  const result = await input.verify()
  expect(result.startup?.answer).toBe('could not check')
  expect(render(result)).toContain('The data of the old build could not be saved')
  expect(render(result)).toContain('within ten seconds')
  expect(result.seed).toBeUndefined()
  expect(result.probes?.[0]?.stop).toMatchObject({ build: 'before', stage: 'data', cause: 'docker', exitCode: 137 })
})

test('a saved faulty build gets its own copy, including when it fails to update a changed database', async () => {
  await using input = await books()
  const setup = await input.setup()
  const { seed } = await prepareBuilds(setup)
  const source = library('South', exit("existsSync(data + '/copies/book.bin')"))
  const failing = { folder: join('builds/failing', hash('sha256', source)) }
  await mkdir(join(setup.run.folder, failing.folder), { recursive: true })
  await writeFile(join(setup.run.folder, failing.folder, 'library.mjs'), source)
  const run = { ...setup.run, builds: { ...setup.run.builds, failing } }
  const attempt = { id: 'a5', purpose: 'control' as const }
  await using app = await opened({ ...setup, run, seed, build: 'before', attempt })
  const original = await request(app)
  await request(app, '/move')
  expect(await app.update('before')).toMatchObject({ build: 'before' })
  expect(await request(app)).toMatchObject({ shelf: 'Returns', copied: true })
  expect(await app.update('failing')).toMatchObject({
    stop: { attempt, build: 'failing', stage: 'start', cause: 'app', exitCode: 4, lastLines: ['No shelves for [LIBRARY_KEY]'] },
  })
  await app.close()
  expect(await containers(run.folder)).toBe('')
  await using control = await opened({ ...setup, run, seed, build: 'failing', attempt: { ...attempt, id: 'a6' } })
  expect(await request(control)).toEqual({ ...original, edition: 'South' })
})

test.each(['abort', 'close'])('%s during an update removes both containers without touching a concurrent attempt', async (how) => {
  await using input = await books(library('East'), library('West', 'if (!empty) await new Promise(() => setInterval(() => {}, 1000))'))
  const setup = await input.setup()
  const stop = new AbortController()
  await using other = await opened({ ...setup, seed: undefined, build: 'before', attempt: { id: 'a1', purpose: 'look' } })
  const untouched = await containers(setup.run.folder)
  expect(untouched.split('\n')).toHaveLength(2)
  expect(untouched).toContain(other.id)
  await using app = await opened({ ...setup, seed: undefined, build: 'before', attempt: { id: 'a2', purpose: 'look' }, signal: stop.signal })
  const original = await request(other)
  const update = expect(app.update('after')).rejects.toMatchObject({ name: 'AbortError' })
  try {
    await expect.poll(async () => {
      const running = await docker(['ps', '--filter', `label=vostride.run=${setup.run.folder}`, '--filter', 'label=vostride.attempt=a2',
        '--filter', `ancestor=${setup.image}`, '--format', '{{.Names}}'])
      return !!running && running !== app.id
    }, { timeout: 15_000 }).toBe(true)
    if (how === 'close') {
      await app.close()
      expect(await containers(setup.run.folder)).toBe(untouched)
    }
  } finally {
    stop.abort()
    await update
  }
  await expect.poll(() => containers(setup.run.folder), { timeout: 15_000 }).toBe(untouched)
  expect(await request(other)).toEqual(original)
})

test('the next verification removes a killed runner’s containers and recognizes a reused PID', async () => {
  await using live = await books()
  const setup = await live.setup()
  await using survivor = await opened({ ...setup, seed: undefined, build: 'before', attempt: { id: 'a1', purpose: 'look' } })
  const original = await request(survivor)
  await using input = await books()
  const run = join(input.path, 'runs/1')
  await writeFile(input.file, input.input.replace('Library open', 'Still waiting'))
  const child = spawn(process.execPath, [join(import.meta.dirname, '../main.ts'), input.file], { cwd: input.path, stdio: 'ignore' })
  const exited = once(child, 'exit')
  await using cleanup = new AsyncDisposableStack()
  cleanup.defer(async () => {
    child.kill('SIGKILL')
    await exited
    for (const name of (await containers(run)).split('\n')) if (name) await remove(name)
  })
  await expect.poll(async () => (await containers(run)).split('\n'), { timeout: 15_000 }).toHaveLength(4)
  const volumes = await docker(['inspect', '--format', '{{range .Mounts}}{{if eq .Destination "/var/tmp"}}{{.Name}}{{end}}{{end}}', ...(await containers(run)).split('\n')])
  const shared = new Set(volumes.split('\n'))
  expect(shared.size).toBe(2)
  const first = (await containers(run)).split('\n')[0]!
  const labels = JSON.parse(await docker(['inspect', '--format', '{{json .Config.Labels}}', first]))
  expect(labels).toMatchObject({
    'vostride.pid': String(child.pid), 'vostride.started': expect.any(String), 'vostride.run': run, 'vostride.attempt': expect.stringMatching(/^a[12]$/),
  })
  child.kill('SIGKILL')
  await exited

  const own = await ownership(setup.signal)
  async function created(start: string) {
    const id = `vostride-${crypto.randomUUID()}`
    const labels = own.map((part) => part.startsWith('vostride.started=') ? `vostride.started=${start}` : part)
    await docker(['create', '--name', id, '--network', 'none', '--label', `vostride.run=${run}`, '--label', 'vostride.attempt=a3', ...labels, setup.image, 'node'])
    return id
  }
  const unknown = await created('unknown')
  await writeFile(input.file, input.input)
  // An outstanding docker create can finish after the next verification has already begun.
  let late: Promise<string> | undefined
  const result = await input.verify(() => { late ??= created('Sun Jan 1 00:00:00 2023') })
  await late
  expect(result.startup).toEqual({ answer: 'works' })
  expect(await containers(run)).toBe(unknown)
  for (const volume of shared) expect(await docker(['volume', 'ls', '--filter', `name=${volume}`, '--quiet'])).toBe('')
  expect(await request(survivor)).toEqual(original)
})
