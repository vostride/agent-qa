import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtempDisposable, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { describe, expect, test, vi } from 'vitest'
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

// The builds start in pairs. Count only the apps, leaving out their holders.
const tellsTheRound = `case "$*" in create*"--workdir /app"*)
  until mkdir "$0.$((n = n + 1))" 2> /dev/null; do :; done
  shift; set -- create --env "ROUND=$(((n + 1) / 2))" "$@";;
esac`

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

// A retry, an update or replay starts both builds again. On a busy Docker host one round can take over half a minute and two over a minute.
const twoRounds = { timeout: 120_000 }

describe.concurrent('pnpm verify', () => {
  test('a repair posts the same adjacent numbers and compares the exact reply', twoRounds, async () => {
    const first = '8123456789012345678'
    const next = '8123456789012345679'
    const pin = '7123456789012345678'
    const body = `{"items":[${first},${next}],"rate":0.125,"pin":${pin}}`
    const app = (item: string) => `
      import { createServer } from 'node:http'
      import { text } from 'node:stream/consumers'
      createServer(async (request, reply) => {
        const received = await text(request)
        reply.end(received === '${body}' ? '{"item":${item}}' : '{"item":0}')
      }).listen(8080, '127.0.0.1', () => console.log('Ready'))`
    const as = 'visitor'
    const request = 'Return the first item.'
    const recipe = { image: 'node:24', start: ['node', 'server.mjs'], ready: 'Ready' }
    const cases = [{
      expectation: { version: 1, id: 'order', says: request, sources: [{ from: 'request', words: request }] },
      recording: {
        version: 1, expectation: 'order', ifBroken: 'The order starts with the wrong item',
        steps: [{ as, do: 'request', method: 'POST', path: '/order', body: null, result: 'order' }],
        readings: { item: { as, result: 'order', field: 'body', pointer: '/item' } },
        checks: [{ id: 'first', reading: 'item', kind: 'number', equals: first }],
      },
    }]
    const input = JSON.stringify({ ...asked, recipe, request, cases }).replace('"body":null', '"body":' + body)
    await using folder = await notes(app(first), app(next), input)
    for (const id of [1, 2]) {
      const { output, problems, exitCode } = await command(folder.path).ended
      const run = await saved(folder.path, id)
      expect(exitCode).toBe(id === 1 ? 1 : 2)
      expect(run.cases).toMatchObject([{ check: 'first', answer: id === 1 ? 'broken' : 'works' }])
      expect(run.readings).toContainEqual(expect.objectContaining({ build: 'before', value: first }))
      expect(run.readings).toContainEqual(expect.objectContaining({ build: 'after', value: id === 1 ? next : first }))
      const events = await readFile(join(folder.path, 'runs', String(id), 'events.jsonl'), 'utf8')
      expect(output + problems + JSON.stringify(run)).not.toContain(pin)
      for (const text of [JSON.stringify(run.recordings), events]) {
        expect(text).toContain(body.replace(pin, '"[private]"'))
        expect(text).not.toContain(pin)
      }
      if (id === 1) {
        expect(output).toContain(body.replace(pin, '"[private]"'))
        await writeFile(join(folder.path, 'check.json'), JSON.stringify({ ...asked, recipe, after: 'old', earlier: 'runs/1' }))
      } else {
        expect(run.gaps).toMatchObject([{ reason: 'no model' }])
        expect(JSON.stringify(run.cases[0]!.previous!.actual)).toBe(next)
        expect(output).toContain(`With the bug ${next}, now ${first}`)
      }
    }
  })

  test('private steps stay playable on a repair without appearing in the report or journal', { timeout: 120_000 }, async () => {
    const app = (changed: boolean) => `
      import { createServer } from 'node:http'
      createServer(async (request, reply) => {
        let body = ''
        for await (const chunk of request) body += chunk
        if (request.url === '/access') {
          const valid = JSON.parse(body).password === 'mock-api'
          return reply.end(JSON.stringify(valid ? 'Granted' : 'Denied'))
        }
        const valid = new URLSearchParams(body).get('code') === 'mock-form'
        reply.setHeader('Content-Type', 'text/html')
        reply.end('<!doctype html><html lang="en"><title>Library</title><main><h1>Library</h1>' +
          '<form method="post"><label>Reader<input name="reader"></label><label>Code<input type="password" name="code"></label>' +
          '<button>Enter</button></form><p role="status">' + (valid && !${changed} ? 'Welcome' : 'Closed') + '</p></main></html>')
      }).listen(8080, '127.0.0.1', () => console.log('Ready'))`
    const as = 'visitor'
    const request = 'Readers get a welcome message.'
    const recipe = { image: 'node:24', start: ['node', 'server.mjs'], ready: 'Ready' }
    const cases = [{
      expectation: { version: 1, id: 'welcome', says: request, sources: [{ from: 'request', words: request }] },
      recording: {
        version: 1, expectation: 'welcome', ifBroken: 'The library stays closed',
        steps: [
          { as, do: 'request', method: 'POST', path: '/access', body: { reader: 'Nico', password: 'mock-api' }, result: 'access' },
          { as, do: 'open', path: '/' }, { as, do: 'type', role: 'textbox', name: 'Reader', text: 'Nico' },
          { as, do: 'type', role: 'textbox', name: 'Code', text: 'mock-form' },
          { as, do: 'click', role: 'button', name: 'Enter', deciding: true },
        ],
        readings: { message: { as, role: 'status' }, api: { as, result: 'access', field: 'body' } },
        checks: [{ id: 'allowed', reading: 'api', equals: 'Granted', given: true }, { id: 'entered', reading: 'message', equals: 'Welcome' }],
      },
    }]
    const input = JSON.stringify({ ...asked, recipe, request, cases }, null, 2)
    await using folder = await notes(app(false), app(true), input)
    for (const id of [1, 2]) {
      const { output, problems, exitCode } = await command(folder.path).ended
      const path = join(folder.path, 'runs', String(id))
      const run = await saved(folder.path, id)
      expect(run.cases).toMatchObject([{ check: 'entered', answer: id === 1 ? 'broken' : 'works' }])
      expect(exitCode).toBe(id === 1 ? 1 : 2)
      for (const text of [output, problems, JSON.stringify(run), await readFile(join(path, 'events.jsonl'), 'utf8')]) {
        expect(text).not.toContain('mock-')
      }
      if (id === 1) {
        expect(output).toContain('types “Nico” into textbox “Reader”')
        expect(output).toContain('types “[private]” into textbox “Code”')
        expect(output).toContain('sends POST /access {"reader":"Nico","password":"[private]"}')
        expect(await readFile(join(path, 'asked.json'), 'utf8')).toBe(input)
        await writeFile(join(folder.path, 'check.json'), JSON.stringify({ ...asked, recipe, after: 'old', earlier: 'runs/1' }))
      }
    }
  })

  test('two builds that start are no proof that the change works', async () => {
    await using folder = await notes(starts, starts)
    const { output, exitCode } = await command(folder.path).ended
    expect(exitCode).toBe(2)
    expect(output).toMatch(/^COULD NOT CHECK {2}Keep the notes in a file\n/)
    expect(output).toContain('open    The search for other promises, the independent final review\n')
    expect(output).toContain('works   Both builds start\n')
    expect(output).toContain('Not checked: how it looks\nEverything it did: runs/1 · ')
    expect(await saved(folder.path)).toMatchObject({ answer: 'could not check', startup: { answer: 'works' }, gaps: [{ reason: 'no model' }] })
    expect(containers(folder.path)).toBe('')
  })

  test('a finding stays provisional when the result cannot be saved', twoRounds, async () => {
    const recipe = { ...asked.recipe, environment: { SESSION_SECRET: 'mock-recipe' } }
    await using folder = await notes(starts, ends, { ...asked, recipe })
    const env = await dockerThat(folder.path, 'if [ "$1" = create ]; then touch runs/1/run.json.part; fi')
    const { output, problems, exitCode } = await command(folder.path, env).ended
    expect(exitCode).toBe(2)
    expect(problems).toContain('Broken so far: The new build does not start')
    expect(output).toMatch(/^COULD NOT CHECK  .*not saved/)
    expect(output).toContain('already exists')
    expect(output).toContain('Run the verification again')
    expect(output).toContain('earlier')
    expect(output + problems).not.toMatch(/mock-recipe|Everything it did|runs\/1| Done|EEXIST|    at /)
    expect(await readdir(join(folder.path, 'runs/1'))).not.toContain('run.json')
    expect(await readFile(join(folder.path, 'runs/1/events.jsonl'), 'utf8')).not.toContain('"kind":"done"')
    expect(containers(folder.path)).toBe('')
  })

  test('local tar settings cannot leave a package out of the new build', async () => {
    await using folder = await notes(starts, `import 'ink'\n${starts}`)
    const ink = join(folder.path, 'new/node_modules/ink')
    await mkdir(ink, { recursive: true })
    await writeFile(join(ink, 'index.js'), 'module.exports = "blue"')
    const { output } = await command(folder.path, { ...process.env, TAR_OPTIONS: '--exclude=node_modules' }).ended
    expect(output).toContain('works   Both builds start\n')
  })

  test('a new build that ends twice is broken, also at different lines, and everything stays to be seen again', twoRounds, async () => {
    await using folder = await notes(starts, "throw new Error(process.env.ROUND === '1' ? 'No paper' : 'No ink')")
    const { output, problems, exitCode } = await command(folder.path, await dockerThat(folder.path, tellsTheRound)).ended
    expect(exitCode).toBe(1)
    expect(problems).toMatch(/started once more\n\d+:\d\d  Broken so far: The new build does not start\n\d+:\d\d  Done\n/)
    expect(problems).not.toMatch(/No paper|No ink/)
    expect(output).toMatch(/^BROKEN {2}Keep the notes in a file\n\nbroken {2}The new build does not start\n/)
    expect(output).toContain('Found      It ended with exit code 1.\n')
    expect(output).toMatch(/Last lines file:.*Error: No paper\n.*2nd time {3}file:.*Error: No ink\n/s)
    expect(output).toContain('1. Start runs/1/builds/after with: node server.mjs 8080 /var/tmp/data\n')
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

  test('when the old build fails on the retry the steps reproduce that failure', twoRounds, async () => {
    const before = `if (process.env.ROUND === '2') { console.log('No ink'); process.exit(4) }\n${starts}`
    await using folder = await notes(before, "console.log('No paper')", noteCount)
    const { output, exitCode } = await command(folder.path, await dockerThat(folder.path, tellsTheRound)).ended
    expect(exitCode).toBe(2)
    expect(output).toContain('Found      It ended with exit code 4.\n')
    expect(output).toContain('1. Start runs/1/builds/before with: node server.mjs 8080 /var/tmp/data\n')
    expect(output).toContain('Missing    This case did not run. The old build does not start')
    expect(output).toContain('You can    Repeat the verification once both builds start.')
    expect(output).toContain('Old build  No ink\n')
    expect(output).toContain('New build  No paper\n')
  })

  test('a new build that fails once and then starts is not settled', twoRounds, async () => {
    await using folder = await notes(starts, `if (process.env.ROUND === '1') throw new Error('No paper')\n${starts}`)
    const { output, problems, exitCode } = await command(folder.path, await dockerThat(folder.path, tellsTheRound)).ended
    expect(exitCode).toBe(2)
    expect(problems).toContain('The new build did not start. Both are started once more\n')
    expect(problems).not.toContain('Broken so far')
    expect(output).toContain('open    The new build does not always start\n        Found      It failed 1 of 2 times.')
    expect(await saved(folder.path)).toMatchObject({ answer: 'could not check', startup: { reason: 'not settled', restsOn: ['s2'] } })
  })

  test('trouble with Docker is never held against the app', twoRounds, async () => {
    await using folder = await notes(starts, starts)
    const env = await dockerThat(folder.path, `case "$*" in
      create*vostride.attempt=a2*) touch "$0.$3";;
      cp*:/app) if [ -f "$0.\${4%:*}" ]; then echo "Error response from daemon: too busy" >&2; exit 1; fi;;
    esac`)
    const { output, exitCode } = await command(folder.path, env).ended
    expect(exitCode).toBe(2)
    expect(output).toContain('works   Both builds start\n')
    const { probes = [] } = await saved(folder.path)
    expect(probes.map(({ stop }) => stop?.cause)).toEqual([undefined, 'docker', undefined, undefined])
    expect(probes[1]!.stop!.lastLines).toEqual(['Error response from daemon: too busy'])
  })

  test.each([
    ['another removal is in progress', 'echo "Error response from daemon: removal of container $4 is already in progress" >&2; exit 1'],
    ['a second SIGHUP from the terminal ends docker', 'kill -HUP $$'],
    ['a signal ends docker after a warning', 'echo "WARNING: Could not read the Docker configuration" >&2; kill -HUP $$'],
  ])('cleanup removes the containers even if %s', async (_when, first) => {
    await using folder = await notes(ends, ends)
    const env = await dockerThat(folder.path, `case "$1 $4" in
      "rm vostride-"*) if mkdir "$0.$4" 2> /dev/null; then ${first}; fi;;
    esac`)
    const { problems, exitCode } = await command(folder.path, env).ended
    expect(exitCode).toBe(2)
    expect(problems).not.toContain('Docker did not remove a container')
    expect(containers(folder.path)).toBe('')
  })

  test.each([
    ['saved', '*:/var/tmp/data', 'The data of the old build could not be saved', 'the data can be saved'],
    ['copied into the next app', '-a', 'The old build does not start with the old data, so there is nothing to compare the new one with', 'both builds start'],
  ])('a disk that is full when the old data is %s is named', twoRounds, async (_when, third, title, solved) => {
    const keeps = `import { mkdirSync, writeFileSync } from 'node:fs'\nmkdirSync('/var/tmp/data', { recursive: true })\nwriteFileSync('/var/tmp/data/notes', Buffer.alloc(3e6))\n${starts}`
    await using folder = await notes(keeps, keeps, noteCount)
    const env = await dockerThat(folder.path, `case "$1 $3" in "cp "${third}) echo "Error response from daemon: write /var/tmp/data/notes: no space left on device" >&2; exit 1;; esac`)
    const { output, exitCode } = await command(folder.path, env).ended
    expect(exitCode).toBe(2)
    expect(output).toContain(`open    ${title}\n        Found      The disk was full.\n`)
    expect(output).toContain(`Missing    This case did not run. ${title}.\n        You can    Repeat the verification once ${solved}.\n`)
    expect(output).toContain('no space left on device\n')
    expect(containers(folder.path)).toBe('')
  })

  test.each([
    ['saving a service', '*":/service/. -"', false],
    ['saving the app after its service', '*":/var/tmp/data -"', false],
    ['restoring a service', '"-a - "*:/service', true],
  ] as const)('a full disk while %s leaves only complete starting data', twoRounds, async (_when, pattern, restored) => {
    const recipe = { ...asked.recipe, environment: { PRINTER: '{printer.host}:{printer.port}' } }
    await using folder = await notes(starts, starts, { ...asked, recipe })
    const extensions = join(folder.path, 'old/.vostride/extensions')
    await mkdir(extensions, { recursive: true })
    await writeFile(join(extensions, 'printer.ts'), `
      import { writeFileSync } from 'node:fs'
      import { createServer } from 'node:http'
      export default api => api.on('test_start', ({ port, folder }) => {
        writeFileSync(folder + '/queue', 'ready')
        createServer().listen(port)
      })`)
    const env = await dockerThat(folder.path, `case "$*" in "cp --quiet "${pattern}) echo 'no space left on device' >&2; exit 1;; esac`)
    const { output, exitCode } = await command(folder.path, env).ended
    expect(exitCode, output).toBe(2)
    expect(output).toContain('The disk was full.')
    const run = await saved(folder.path)
    expect(run.probes?.find(probe => probe.stop)?.stop).toMatchObject({ stage: 'data', cause: 'disk' })
    expect(run.seed).toBeUndefined()
    expect(await readdir(join(folder.path, 'runs/1/seeds'))).toEqual(restored ? ['printer.tar'] : [])
    expect(Object.keys(run.seeds ?? {})).toEqual(restored ? ['printer'] : [])
    if (restored) expect(output).toContain('runs/1/seeds into /service')
    expect(containers(folder.path)).toBe('')
  })

  test('when startup reports a failed service, a failed save does not change the advice', twoRounds, async () => {
    const before = `process.on('SIGTERM', () => process.exit(1))\n${starts}`
    const after = `await fetch(process.env.NOTIFY_URL)\n${starts}`
    const recipe = { ...asked.recipe, environment: { NOTIFY_URL: 'http://{notify.host}:{notify.port}/' } }
    await using folder = await notes(before, after, { ...noteCount, recipe })
    const extensions = join(folder.path, 'old', '.vostride/extensions')
    await mkdir(extensions, { recursive: true })
    await writeFile(join(extensions, 'notify.ts'), `import { createServer } from 'node:http'
      export default function (api) {
        api.on('test_start', ({ port }) => createServer((_, reply) => reply.writeHead(500).end()).listen(port))
      }`)
    const { output, exitCode } = await command(folder.path).ended
    expect(exitCode).toBe(2)
    expect((await saved(folder.path)).probes?.[0]?.stop).toMatchObject({ build: 'before', stage: 'data' })
    expect(output).toContain('Missing    This case did not run. A service the app needs failed.\n        You can    Repeat the verification once both builds start.\n')
    expect(containers(folder.path)).toBe('')
  })

  test('a logging pipeline cannot hide a full disk while the old app saves', async () => {
    const before = `import { mkdirSync } from 'node:fs'
      mkdirSync('/var/tmp/data', { recursive: true })
      process.on('SIGTERM', () => { console.error('ENOSPC: cannot save notes'); process.exit(1) })
      ${starts}`
    const after = `import { existsSync } from 'node:fs'
      if (existsSync('/var/tmp/data') && !existsSync('/var/tmp/data/notes')) throw new Error('Missing notes')
      ${starts}`
    const start = ['sh', '-c', 'node server.mjs {port} {data} | tee /tmp/notes.log']
    await using folder = await notes(before, after, { ...asked, recipe: { ...asked.recipe, start } })
    const { output, exitCode } = await command(folder.path).ended
    expect(exitCode).toBe(2)
    expect(output).toContain('The disk was full.')
    const run = await saved(folder.path)
    expect(run.probes?.[0]?.stop).toMatchObject({ build: 'before', stage: 'data', cause: 'disk', exitCode: 0 })
    expect(run.seed).toBeUndefined()
    expect(containers(folder.path)).toBe('')
  })

  test('a past disk error at startup does not discard a successful save', twoRounds, async () => {
    const before = `import { mkdirSync } from 'node:fs'
      mkdirSync('/var/tmp/data', { recursive: true })
      console.log('Recovered after ENOSPC')
      ${starts}`
    await using folder = await notes(before, starts)
    const { output } = await command(folder.path).ended
    expect(output).toContain('Both builds start empty and with the old data')
    expect((await saved(folder.path)).seed?.path).toBe('seed.tar')
  })

  test('an old app can finish saving before the process that asked it to stop exits', twoRounds, async () => {
    const saves = `import { mkdirSync } from 'node:fs'
      mkdirSync('/var/tmp/data', { recursive: true })
      ${starts}`
    await using folder = await notes(saves, starts)
    const env = await dockerThat(folder.path, `case "$*" in
      exec*SIGTERM*) if [ -z "$STOPPING" ]; then STOPPING=yes "$0" "$@"; exit 137; fi;;
    esac`)
    const { output } = await command(folder.path, env).ended
    expect(output).toContain('Both builds start empty and with the old data')
    expect((await saved(folder.path)).seed?.path).toBe('seed.tar')
  })

  test('when Docker cannot ask for the new page, two healthy starts are not a regression', twoRounds, async () => {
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

  test('an old page that finishes just before the deadline still counts as a start', twoRounds, async () => {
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

  test('a new build that ends when somebody opens it is broken, also if Docker is late to say that it ended', twoRounds, async () => {
    // Let the request reach the app before reporting the lost probe. Only the app's exit should be late.
    const crash = `{
      answer.destroy()
      setTimeout(() => { throw new Error('No paper') }, 200)
    }`
    await using folder = await notes(starts, starts.replace("answer.end('Notes')", crash), noteCount)
    const env = await dockerThat(folder.path, `case "$*" in
      create*vostride.attempt=a[24]*) touch "$0.$3";;
      exec*) if [ -f "$0.$4" ]; then
        mv "$0.$4" "$0.$4.probed" || exit 1
        "$0" "$@"
        exit 137
      fi;;
    esac`)
    const { output, exitCode } = await command(folder.path, env).ended
    expect((await readdir(join(folder.path, 'bin'))).filter(name => name.endsWith('.probed'))).toHaveLength(2)
    expect(output).toContain('Found      It ended with exit code 1.\n')
    expect(output).toContain('with: node server.mjs 8080 /var/tmp/data\n                   2. Open http://127.0.0.1:8080/\n')
    expect(output).toContain('Missing    This case did not run. The new build does not start.\n')
    expect(output).toContain('You can    Repeat the verification once both builds start.')
    expect(exitCode).toBe(1)
    expect(containers(folder.path)).toBe('')
  })

  test('two at the same time get a folder each', twoRounds, async () => {
    await using folder = await notes(starts, ends)
    const both = await Promise.all([command(folder.path).ended, command(folder.path).ended])
    expect(both.map(({ exitCode }) => exitCode)).toEqual([1, 1])
    expect((await readdir(join(folder.path, 'runs'))).toSorted()).toEqual(['1', '2'])
    expect([(await saved(folder.path, 1)).answer, (await saved(folder.path, 2)).answer]).toEqual(['broken', 'broken'])
    expect(containers(folder.path, 1) + containers(folder.path, 2)).toBe('')
  })

  // A terminal sends it to every process of the command, so the tests do too
  async function stopped({ signal, after, first, when }: { signal: NodeJS.Signals; after: string; first: string; when: (folder: string) => boolean | Promise<boolean> }) {
    await using folder = await notes(starts, after, noteCount)
    const { child, ended } = command(folder.path, await dockerThat(folder.path, first))
    const running = () => child.exitCode === null && child.signalCode === null
    let sent = false
    let result
    try {
      await vi.waitFor(async () => expect(!running() || await when(folder.path)).toBe(true), { timeout: 90_000 })
    } finally {
      if (running()) {
        process.kill(-child.pid!, signal)
        process.kill(-child.pid!, signal)
        sent = true
      }
      result = await ended
    }
    const { output, problems, exitCode } = result
    const printed = problems + output
    expect(sent, `Command ended with ${child.signalCode ?? exitCode} before ${signal}.\n${printed}`).toBe(true)
    expect(exitCode, printed).toBe(2)
    expect(output, printed).toMatch(/^COULD NOT CHECK .*\n\nopen {4}Whether both builds start\n/)
    const run = await saved(folder.path)
    expect(run).toMatchObject({ answer: 'could not check', stop: 'stopped', attempts: [], gaps: [
      { reason: 'stopped' }, { details: 'Verification was stopped before this case started.', remedy: 'Repeat the verification.' },
    ] })
    expect(containers(folder.path)).toBe('')
    return { output, run }
  }

  test.each([
    ['SIGTERM', 'while Docker creates the containers', '[ "$1" = create ] && touch "$0.creating" && sleep 1', (folder: string) => existsSync(join(folder, 'bin/docker.creating'))],
    ['SIGINT', 'while the apps start', '', (folder: string) => containers(folder).split('\n').length > 4],
    ['SIGHUP', 'while Docker is stuck attaching', '[ "$1" = start ] && touch "$0.attaching" && exec sleep 600', (folder: string) => existsSync(join(folder, 'bin/docker.attaching'))],
  ] as const)('%s %s leaves a result and no containers', twoRounds, async (signal, _when, first, when) => {
    await stopped({ signal, after: hangs, first, when })
  })

  test('SIGHUP when only one of them runs leaves a result and no containers', twoRounds, async () => {
    const when = async (folder: string) => {
      const log = join(folder, 'runs/1/events.jsonl')
      return existsSync(log) && (await readFile(log, 'utf8')).includes('"kind":"probe"')
    }
    const { run } = await stopped({ signal: 'SIGHUP', after: hangs, first: '', when })
    expect(run.probes).toEqual([{ build: 'before', attempt: { id: 'a1', purpose: 'start' } }])
  })

  test('stopped before the second time, it still says why the new build did not start', twoRounds, async () => {
    const after = `if (process.env.ROUND === '1') throw new Error('No paper')\n${hangs}`
    const { output } = await stopped({ signal: 'SIGINT', after, first: tellsTheRound, when: (folder) => existsSync(join(folder, 'bin/docker.3')) })
    expect(output).toContain('open    The new build did not start\n        Found      It failed 1 of 1 times. It ended with exit code 1.\n')
    expect(output).toContain(' Error: No paper\n')
  })

  test('when the time is up, the result says so', async () => {
    await using folder = await notes(starts, hangs, noteCount)
    const clock = new AbortController()
    const run = await verify({
      file: join(folder.path, 'check.json'),
      root: folder.path,
      clock: { elapsedMs: () => 600_000, signal: clock.signal },
      say: () => clock.abort(new DOMException('', 'TimeoutError')),
    })
    expect(run).toMatchObject({ answer: 'could not check', stop: 'out of time', elapsedMs: 600_000, attempts: [], gaps: [
      { reason: 'out of time' }, { details: 'Time ran out before this case started.', remedy: 'Repeat the verification.' },
    ] })
    expect(render(run)).toContain('Everything it did: runs/1 · 10 min')
    expect(containers(folder.path)).toBe('')
  })

  test('with a minute and a half left the search still begins', async () => {
    await using folder = await notes(starts, starts)
    const clock = { elapsedMs: () => 510_000, signal: AbortSignal.timeout(50_000) }
    const run = await verify({ file: join(folder.path, 'check.json'), root: folder.path, clock, say: () => {} })
    // Only by asking Claude does it find out that nobody is signed in.
    expect(run.gaps).toMatchObject([{ reason: 'no model' }])
  })

  test('an accident in vostride itself is no verdict', async () => {
    await using folder = await notes(starts, ends)
    const { output, problems, exitCode } = await command(folder.path, await dockerThat(folder.path, '[ "$1" = inspect ] && echo "{" && exit')).ended
    expect({ output, exitCode }).toEqual({ output: '', exitCode: 2 })
    expect(problems).toContain('SyntaxError')
    expect(containers(folder.path)).toBe('')
  })

  test('case errors point to the lines of the offending fields before anything starts', async () => {
    const file = `{
      "version": 1, "before": "old", "after": "new", "message": "Send the bills", "recipe": ${JSON.stringify(asked.recipe)},
      "cases": [{
        "expectation": {"version":1, "id":"bills", "says":"Bills go out once.", "sources":[]},
        "recording": {
          "version":1, "expectation":"bills", "ifBroken":"A bill went out twice",
          "steps":[{"as":"visitor", "do":"open", "path":"/"}, {
            "do":"run", "command":"node send.mjs",
            "as":"Jo", "result":"job"
          }],
          "readings":{"printed":{
            "as":"Jo",
            "result":"jbo", "field":"output"
          }},
          "checks":[{
            "id":"bills", "reading":"printed",
            "gone":true
          }]
        }
      }]
    }`.replaceAll('\n', '\r\n')
    const visitor = file.replace('"as":"Jo",', '').replace('"as":"Jo"', '"as":"visitor"')
    for (const [input, fields] of [
      [file, ['steps[1] (line 9)', 'readings.printed (line 12)']],
      [visitor, ['readings.printed.result (line 13)', 'checks[0].id (line 16)', 'checks[0].gone (line 17)']],
      [visitor.replace('"ifBroken":"A bill went out twice",', ''), ['ifBroken (line 5)']],
    ] as const) {
      await using folder = await notes(starts, starts, input)
      const { output, problems, exitCode } = await command(folder.path).ended
      expect({ output, exitCode }).toEqual({ output: '', exitCode: 3 })
      for (const field of fields) expect(problems).toContain('at cases[0].recording.' + field)
      expect(await readdir(folder.path)).not.toContain('runs')
    }
  })

  test.each([
    ['no JSON', '{', 'Cannot read '],
    ['a duplicate field', JSON.stringify(asked).replace('"old"', '"old", "before":"new"'), 'Duplicate key'],
    ['a field that nobody knows', { ...asked, recipe: { ...asked.recipe, strat: ['node'] } }, 'Unrecognized key: "strat"\n  → at recipe'],
    ['a field that is missing', { ...asked, message: undefined }, 'at message'],
    ['a folder that is not there', { ...asked, after: 'newer' }, 'There is no folder '],
    ['a folder that does not stand beside the file', { ...asked, after: '/new' }, 'Write a folder relative to this file'],
    ['a missing earlier run', { ...asked, cases: [], earlier: 'runs/1' }, 'There is no folder '],
    ['a malformed recording', { ...asked, cases: [{ expectation: {}, recording: {} }] }, 'at cases[0].recording'],
    ['an option of Docker as the image', { ...asked, recipe: { ...asked.recipe, image: '--privileged' } }, 'Write the name of an image'],
  ])('with %s nothing begins', async (_name, file, problem) => {
    await using folder = await notes(starts, starts, file)
    const { output, problems, exitCode } = await command(folder.path).ended
    expect({ output, exitCode }).toEqual({ output: '', exitCode: 3 })
    expect(problems).toContain(problem)
    expect(await readdir(folder.path)).not.toContain('runs')
  })

  test.each([
    { name: 'a link into an unreadable child folder', before: 'old', folder: 'old/pages', mode: 0o000 },
    { name: 'an unreadable build', before: 'old', folder: 'new', mode: 0o100 },
    { name: 'a build that can only be listed', before: 'old', folder: 'old', mode: 0o400 },
    { name: 'an inaccessible parent', before: 'old/pages', folder: 'old', mode: 0o000 },
  ])('with $name the command explains how to grant access before making a run', async ({ before, folder, mode }) => {
    await using app = await notes(starts, starts, { ...asked, before })
    await mkdir(join(app.path, 'old/pages'))
    await writeFile(join(app.path, 'old/pages/home.html'), 'Notes')
    await symlink('pages/home.html', join(app.path, 'old/index.html'))
    const path = join(app.path, folder)
    const original = (await stat(path)).mode & 0o777
    await chmod(path, mode)
    try {
      const { output, problems, exitCode } = await command(app.path).ended
      expect({ output, exitCode }).toEqual({ output: '', exitCode: 3 })
      expect(problems).toContain('Cannot read folder ' + path)
      expect(problems).toMatch(/permission.*read.*enter.*parent/)
      expect(problems).not.toMatch(/\n\s+at /)
      expect(await readdir(app.path)).not.toContain('runs')
      expect((await stat(path)).mode & 0o777).toBe(mode)
    } finally {
      await chmod(path, original)
    }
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

const count = 'The number of notes appears on opening the page.'
const noteCount = {
  ...asked, request: count,
  cases: [{
    expectation: { version: 1, id: 'total', says: count, sources: [{ from: 'request', words: count }] },
    recording: {
      version: 1, expectation: 'total', ifBroken: 'The number of notes is missing',
      steps: [
        { as: 'visitor', do: 'open', path: '/' },
        { as: 'visitor', do: 'wait', reading: { as: 'visitor', role: 'status' }, is: '3 notes' },
      ],
      readings: { count: { as: 'visitor', role: 'status' } },
      checks: [{ id: 'shown', reading: 'count', equals: '3 notes' }],
    },
  }],
}

test('without its browser nothing begins', async () => {
  await using folder = await notes(starts, starts, noteCount)
  const { output, problems, exitCode } = await command(folder.path, {
    ...process.env, PLAYWRIGHT_BROWSERS_PATH: join(folder.path, 'empty'),
  }).ended
  expect(problems).toBe('The browser does not start. Run pnpm test, which installs it and shows what is missing.\n')
  expect(output).toBe('')
  expect(exitCode).toBe(3)
  expect(existsSync(join(folder.path, 'runs'))).toBe(false)
})

test('Ctrl+C during replay keeps the observed prefix and ends the run once', twoRounds, async () => {
  const waiting = starts.replace("answer.end('Notes')", "answer.end('<h1>Notes</h1><p role=\"status\">Counting</p>')")
  await using folder = await notes(waiting, waiting, noteCount)
  const { child, ended } = command(folder.path)
  const log = join(folder.path, 'runs/1/events.jsonl')
  let result
  try {
    await expect.poll(async () => existsSync(log) && (await readFile(log, 'utf8')).includes('"kind":"step"'),
      { timeout: 90_000 }).toBe(true)
  } finally {
    if (child.exitCode === null) process.kill(-child.pid!, 'SIGINT')
    result = await ended
  }
  expect(result.exitCode).toBe(2)
  const run = await saved(folder.path)
  expect(run.stop).toBe('stopped')
  expect(run.gaps.filter(g => !g.expectation)).toMatchObject([
    { reason: 'stopped', untried: ['the search for other promises', 'the independent final review'] },
  ])
  expect(run.attempts).toHaveLength(2)
  expect(run.attempts.some(t => t.steps[0]?.result.outcome === 'done')).toBe(true)
  expect(run.cases).toMatchObject([{ answer: 'could not check', reason: 'stopped' }])
  expect(result.output).toContain(count)
  const events = (await readFile(log, 'utf8')).trim().split('\n').map(line => Event.parse(JSON.parse(line)))
  expect(events.filter(e => e.kind === 'interrupted')).toHaveLength(1)
  expect(events.filter(e => e.kind === 'progress' && e.progress.kind === 'done')).toHaveLength(1)
  expect(containers(folder.path)).toBe('')
})
