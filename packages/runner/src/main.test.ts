import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import { describe, expect, test } from 'vitest'
import { Event } from '@vostride/protocol/facts'
import { render } from './report.ts'
import { verify } from './run.ts'
import { loadRun } from './store.ts'

const starts = `
import { createServer } from 'node:http'
const [port, data] = process.argv.slice(2)
createServer((_, answer) => answer.end('Notes')).listen(port, '127.0.0.1', () => console.log('Notes are at http://127.0.0.1:' + port))`
const ends = "console.log('Opening the notes')\nthrow new Error('There is no file for the notes')"
const hangs = 'setInterval(() => {}, 1000)'
const asked = {
  version: 1,
  before: 'old',
  after: 'new',
  message: 'Keep the notes in a file\n\nThey were gone after a restart.',
  recipe: { image: 'node:24', start: ['node', 'server.mjs', '{port}', '{data}'], ready: 'Notes are at http://127.0.0.1:{port}' },
}

async function notes(before: string, after: string, file: unknown = asked) {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'vostride-'))
  for (const [name, code] of Object.entries({ old: before, new: after })) {
    await mkdir(join(path, name))
    await writeFile(join(path, name, 'server.mjs'), code)
  }
  await writeFile(join(path, 'check.json'), typeof file === 'string' ? file : JSON.stringify(file))
  return { path, [Symbol.asyncDispose]: remove }
}

// A docker in front of the real one. What it does first is a piece of a shell script
async function dockerThat(folder: string, first: string) {
  const real = execFileSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim()
  await mkdir(join(folder, 'bin'))
  await writeFile(join(folder, 'bin/docker'), `#!/bin/sh\n${first}\nexec ${real} "$@"\n`, { mode: 0o755 })
  return { ...process.env, PATH: `${join(folder, 'bin')}:${process.env.PATH}` }
}

// The builds start in pairs, so the third container belongs to the second round
const tellsTheRound = `if [ "$1" = create ]; then
  until mkdir "$0.$((n = n + 1))" 2> /dev/null; do :; done
  shift; set -- create --env "ROUND=$(((n + 1) / 2))" "$@"
fi`

function command(folder: string, env = process.env) {
  const child = spawn(process.execPath, [join(import.meta.dirname, 'main.ts'), 'check.json'], { cwd: folder, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const end = async () => {
    const [output, problems, [exitCode]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')])
    return { output, problems, exitCode }
  }
  return { child, ended: end() }
}

const saved = (folder: string, id = 1) => loadRun(join(folder, `runs/${id}`))
const containers = (folder: string, id = 1) => execFileSync('docker', ['ps', '--all', '--quiet', '--filter', `label=vostride.run=${folder}/runs/${id}`], { encoding: 'utf8' })

describe.concurrent('pnpm verify', () => {
  test('two builds that start are no proof that the change works', async () => {
    await using folder = await notes(starts, starts)
    const { output, exitCode } = await command(folder.path).ended
    expect(exitCode).toBe(2)
    expect(output).toMatch(/^COULD NOT CHECK {2}Keep the notes in a file\n/)
    expect(output).toContain('open    Whether the change does what it says, and breaks nothing else\n')
    expect(output).toContain('works   Both builds start\n')
    expect(output).toContain('Not checked: how it looks\nEverything it did: runs/1 · ')
    expect(await saved(folder.path)).toMatchObject({ answer: 'could not check', startup: { answer: 'works' }, gaps: [{ reason: 'list not finished' }] })
    expect(containers(folder.path)).toBe('')
  })

  test('a new build that ends twice is broken, also at different lines, and everything stays to be seen again', async () => {
    await using folder = await notes(starts, "throw new Error(process.env.ROUND === '1' ? 'No paper' : 'No ink')")
    const { output, problems, exitCode } = await command(folder.path, await dockerThat(folder.path, tellsTheRound)).ended
    expect(exitCode).toBe(1)
    expect(problems).toMatch(/started once more\n\d+:\d\d  Broken so far: The new build does not start\n\d+:\d\d  Done\n/)
    expect(problems).not.toMatch(/No paper|No ink/)
    expect(output).toMatch(/^BROKEN {2}Keep the notes in a file\n\nbroken {2}The new build does not start\n/)
    expect(output).toContain('Found      It ended with exit code 1.\n')
    expect(output).toMatch(/Last lines file:.*Error: No paper\n.*2nd time {3}file:.*Error: No ink\n/s)
    expect(output).toContain('1. Start runs/1/builds/after with: node server.mjs 8080 /tmp/data\n')
    expect(output).toContain('Seen       2 of 2 times. The old build starts.\n')

    await Promise.all(['old', 'new', 'check.json'].map((name) => rm(join(folder.path, name), { recursive: true })))
    const run = await saved(folder.path)
    expect(run).toMatchObject({ answer: 'broken', startup: { failed: 2, tried: 2, restsOn: ['s2', 's4'], before: ['a1', 'a3'] } })
    const log = await readFile(join(folder.path, 'runs/1/events.jsonl'), 'utf8')
    const events = log.trimEnd().split('\n').map(line => Event.parse(JSON.parse(line)))
    expect(events.filter(event => event.kind === 'probe').map(e => e.probe)).toEqual(expect.arrayContaining(run.probes!))
    expect(events.filter(event => event.kind === 'progress').map(e => e.progress.kind)).toEqual(['again', 'broken', 'done'])
    expect(`${render(run)}\n`).toBe(output)
    expect(JSON.parse(await readFile(join(folder.path, 'runs/1/asked.json'), 'utf8'))).toEqual(asked)
    expect(await readFile(join(folder.path, 'runs/1', run.builds.before.folder, 'server.mjs'), 'utf8')).toBe(starts)
    expect(await readFile(join(folder.path, 'runs/1', run.builds.after.folder, 'server.mjs'), 'utf8')).toContain('No paper')
    expect(containers(folder.path)).toBe('')
  })

  test.each([
    ['only the old build ends', starts, ['s1']],
    ['both builds end', ends, ['s1', 's2']],
  ])('%s: there is nothing to compare with', async (_name, after, restsOn) => {
    await using folder = await notes(ends, after)
    const { output, exitCode } = await command(folder.path).ended
    expect(exitCode).toBe(2)
    expect(output).toMatch(/^COULD NOT CHECK .*\n\nopen {4}The old build does not start/)
    expect(output).toContain(' Opening the notes\n')
    expect(output).toContain(' Error: There is no file for the notes\n')
    expect(await saved(folder.path)).toMatchObject({ answer: 'could not check', startup: { reason: 'does not start', restsOn } })
    expect(containers(folder.path)).toBe('')
  })

  test('when both builds end the report names whose lines they are', async () => {
    await using folder = await notes("console.log('No ink')", "console.log('No paper')", { ...asked, message: asked.message.replaceAll('\n', '\r\n') })
    const { output, exitCode } = await command(folder.path).ended
    expect(exitCode).toBe(2)
    expect(output).toMatch(/^COULD NOT CHECK {2}Keep the notes in a file\n/)
    expect(output).toContain('Old build  No ink\n')
    expect(output).toContain('New build  No paper\n')
    expect(output).not.toContain('2nd time')
  })

  test('when the old build fails on the retry the steps reproduce that failure', async () => {
    const before = `if (process.env.ROUND === '2') { console.log('No ink'); process.exit(4) }\n${starts}`
    await using folder = await notes(before, "console.log('No paper')")
    const { output, exitCode } = await command(folder.path, await dockerThat(folder.path, tellsTheRound)).ended
    expect(exitCode).toBe(2)
    expect(output).toContain('Found      It ended with exit code 4.\n')
    expect(output).toContain('1. Start runs/1/builds/before with: node server.mjs 8080 /tmp/data\n')
    expect(output).toContain('Old build  No ink\n')
    expect(output).toContain('New build  No paper\n')
  })

  test('a new build that fails once and then starts is not settled', async () => {
    await using folder = await notes(starts, `if (process.env.ROUND === '1') throw new Error('No paper')\n${starts}`)
    const { output, problems, exitCode } = await command(folder.path, await dockerThat(folder.path, tellsTheRound)).ended
    expect(exitCode).toBe(2)
    expect(problems).toContain('The new build did not start. Both are started once more\n')
    expect(problems).not.toContain('Broken so far')
    expect(output).toContain('open    The new build does not always start\n        Found      It failed 1 of 2 times.')
    expect(await saved(folder.path)).toMatchObject({ answer: 'could not check', startup: { reason: 'not settled', restsOn: ['s2'] } })
  })

  test('trouble with Docker is never held against the app', async () => {
    await using folder = await notes(starts, starts)
    const env = await dockerThat(folder.path, 'case "$*" in cp*builds/after*) mkdir "$0.once" 2> /dev/null && { echo "Error response from daemon: too busy" >&2; exit 1; };; esac')
    const { output, exitCode } = await command(folder.path, env).ended
    expect(exitCode).toBe(2)
    expect(output).toContain('works   Both builds start\n')
    const { probes = [] } = await saved(folder.path)
    expect(probes.map(({ stop }) => stop?.cause)).toEqual([undefined, 'docker', undefined, undefined])
    expect(probes[1]!.stop!.lastLines).toEqual(['Error response from daemon: too busy'])
  })

  test('when Docker cannot ask for the new page, two healthy starts are not a regression', async () => {
    await using folder = await notes(starts, starts)
    const env = await dockerThat(folder.path, `case "$*" in
      create*vostride.attempt=a[24]*) touch "$0.$3";;
      exec*) if [ -f "$0.$4" ]; then echo "Error response from daemon: too busy" >&2; exit 1; fi;;
    esac`)
    const { output, exitCode } = await command(folder.path, env).ended
    expect(exitCode).toBe(2)
    expect(output).toContain('Docker could not run it.')
    expect(output).toContain('Error response from daemon: too busy')
    const { probes = [] } = await saved(folder.path)
    expect(probes.map(({ stop }) => stop?.cause)).toEqual([undefined, 'docker', undefined, 'docker'])
    expect(containers(folder.path)).toBe('')
  })

  test('an old page that finishes just before the deadline still counts as a start', async () => {
    await using folder = await notes(starts, ends)
    // Advance only the page check's clock, leaving 100 ms for the response and the full wait after it.
    await writeFile(join(folder.path, 'old', 'clock.cjs'), `
      const { timers } = require('node:test').mock
      timers.enable({ apis: ['setTimeout'] })
      require('node:diagnostics_channel').subscribe('http.client.response.finish', ({ response }) => {
        timers.tick(39_900)
        response.on('end', () => setImmediate(() => timers.tick(250)))
      })`)
    const env = await dockerThat(folder.path, 'if [ "$1" = exec ]; then shift 3; set -- exec --env NODE_OPTIONS=--require=/app/clock.cjs "$@"; fi')
    const { output, exitCode } = await command(folder.path, env).ended
    expect(output).toContain('Seen       2 of 2 times. The old build starts.')
    expect(exitCode).toBe(1)
  })

  test('a new build that ends when somebody opens it is broken, also if Docker is late to say that it ended', async () => {
    await using folder = await notes(starts, starts.replace("answer.end('Notes')", "{ throw new Error('No paper') }"))
    const env = await dockerThat(folder.path, `case "$*" in
      create*vostride.attempt=a[24]*) touch "$0.$3";;
      exec*) if [ -f "$0.$4" ] && [ -z "$LATE" ]; then (sleep 0.2; LATE=yes "$0" "$@") > /dev/null 2>&1 & exit 137; fi;;
    esac`)
    const { output, exitCode } = await command(folder.path, env).ended
    expect(output).toContain('Found      It ended with exit code 1.\n')
    expect(output).toContain('with: node server.mjs 8080 /tmp/data\n                   2. Open http://127.0.0.1:8080/\n')
    expect(exitCode).toBe(1)
    expect(containers(folder.path)).toBe('')
  })

  test('two at the same time get a folder each', async () => {
    await using folder = await notes(starts, ends)
    const both = await Promise.all([command(folder.path).ended, command(folder.path).ended])
    expect(both.map(({ exitCode }) => exitCode)).toEqual([1, 1])
    expect((await readdir(join(folder.path, 'runs'))).toSorted()).toEqual(['1', '2'])
    expect([(await saved(folder.path, 1)).answer, (await saved(folder.path, 2)).answer]).toEqual(['broken', 'broken'])
    expect(containers(folder.path, 1) + containers(folder.path, 2)).toBe('')
  })

  // A terminal sends it to every process of the command, so the tests do too
  async function stopped({ signal, after, first, when }: { signal: NodeJS.Signals; after: string; first: string; when: (folder: string) => boolean }) {
    await using folder = await notes(starts, after)
    const { child, ended } = command(folder.path, await dockerThat(folder.path, first))
    while (!when(folder.path)) await setTimeout(50)
    process.kill(-child.pid!, signal)
    process.kill(-child.pid!, signal)
    const { output, exitCode } = await ended
    expect(exitCode).toBe(2)
    expect(output).toMatch(/^COULD NOT CHECK .*\n\nopen {4}Whether both builds start\n/)
    expect(await saved(folder.path)).toMatchObject({ answer: 'could not check', stop: 'stopped', gaps: [{ reason: 'stopped' }] })
    expect(containers(folder.path)).toBe('')
    return output
  }

  test.each([
    ['SIGTERM', 'while Docker creates the containers', '[ "$1" = create ] && touch "$0.creating" && sleep 1', (folder: string) => existsSync(join(folder, 'bin/docker.creating'))],
    ['SIGINT', 'while the apps start', '', (folder: string) => containers(folder).split('\n').length > 2],
    ['SIGHUP', 'when only one of them runs', '[ "$1" = exec ] && (sleep 1; touch "$0.asked") > /dev/null 2>&1 &', (folder: string) => existsSync(join(folder, 'bin/docker.asked'))],
  ] as const)('%s %s leaves a result and no containers', async (signal, _when, first, when) => {
    await stopped({ signal, after: hangs, first, when })
  })

  test('stopped before the second time, it still says why the new build did not start', async () => {
    const after = `if (process.env.ROUND === '1') throw new Error('No paper')\n${hangs}`
    const output = await stopped({ signal: 'SIGINT', after, first: tellsTheRound, when: (folder) => existsSync(join(folder, 'bin/docker.3')) })
    expect(output).toContain('open    The new build did not start\n        Found      It failed 1 of 1 times. It ended with exit code 1.\n')
    expect(output).toContain(' Error: No paper\n')
  })

  test('when the time is up, the result says so', async () => {
    await using folder = await notes(starts, hangs)
    const clock = new AbortController()
    const run = await verify({
      file: join(folder.path, 'check.json'),
      root: folder.path,
      clock: { elapsedMs: () => 600_000, signal: clock.signal },
      say: () => clock.abort(new DOMException('', 'TimeoutError')),
    })
    expect(run).toMatchObject({ answer: 'could not check', stop: 'out of time', elapsedMs: 600_000, gaps: [{ reason: 'out of time' }] })
    expect(render(run)).toContain('Everything it did: runs/1 · 10 min')
    expect(containers(folder.path)).toBe('')
  })

  test('an accident in vostride itself is no verdict', async () => {
    await using folder = await notes(starts, ends)
    const { output, problems, exitCode } = await command(folder.path, await dockerThat(folder.path, '[ "$1" = inspect ] && echo "{" && exit')).ended
    expect({ output, exitCode }).toEqual({ output: '', exitCode: 2 })
    expect(problems).toContain('SyntaxError')
    expect(containers(folder.path)).toBe('')
  })

  test.each([
    ['no JSON', '{', 'Cannot read '],
    ['a duplicate field', JSON.stringify(asked).replace('"old"', '"old", "before":"new"'), 'Duplicate key'],
    ['a field that nobody knows', { ...asked, recipe: { ...asked.recipe, strat: ['node'] } }, 'Unrecognized key: "strat"\n  → at recipe'],
    ['a field that is missing', { ...asked, message: undefined }, 'at message'],
    ['a folder that is not there', { ...asked, after: 'newer' }, 'There is no folder '],
    ['a folder that does not stand beside the file', { ...asked, after: '/new' }, 'Write a folder relative to this file'],
    ['cases', { ...asked, cases: [], earlier: 'runs/1' }, 'has “cases” and “earlier”, and vostride cannot do that yet'],
    ['an option of Docker as the image', { ...asked, recipe: { ...asked.recipe, image: '--privileged' } }, 'Write the name of an image'],
  ])('with %s nothing begins', async (_name, file, problem) => {
    await using folder = await notes(starts, starts, file)
    const { output, problems, exitCode } = await command(folder.path).ended
    expect({ output, exitCode }).toEqual({ output: '', exitCode: 3 })
    expect(problems).toContain(problem)
    expect(await readdir(folder.path)).not.toContain('runs')
  })

  test.each([
    ['is closed', 'echo "failed to connect to the docker API" >&2; exit 1', 'Docker does not answer. Open Docker'],
    ['has no such image', '[ "$1" = image ] && exit 1; [ "$1" = pull ] && echo "manifest unknown" >&2 && exit 1', 'Docker cannot get the image node:24.\nmanifest unknown'],
    ...(process.platform === 'darwin' ? [['is too old', 'echo "Docker Desktop 4.99.0 (12345)"; exit', 'vostride needs Docker Desktop 4.103 or newer, and this is Docker Desktop 4.99.0']] : []),
  ])('nothing begins when Docker %s', async (_name, first, problem) => {
    await using folder = await notes(starts, starts)
    const { problems, exitCode } = await command(folder.path, await dockerThat(folder.path, first!)).ended
    expect(exitCode).toBe(3)
    expect(problems).toContain(problem)
    expect(await readdir(folder.path)).not.toContain('runs')
  })

  test('pnpm hands the exit code on', async () => {
    const child = spawn('pnpm', ['verify', 'nothing.json'], { cwd: join(import.meta.dirname, '../../..'), stdio: ['ignore', 'ignore', 'pipe'] })
    const [problems, [exitCode]] = await Promise.all([text(child.stderr), once(child, 'close')])
    expect(problems).toMatch(/^Cannot read .*nothing\.json/m)
    expect(exitCode).toBe(3)
  })
})
