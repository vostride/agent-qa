import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { command } from './command.ts'
import { docker, DockerError } from './docker.ts'
import { launch } from './launch.ts'

const server = `
  import { spawn } from 'node:child_process'
  import { readFileSync, existsSync } from 'node:fs'
  import { createServer } from 'node:http'
  const worker = () => spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' })
  const workers = [worker()]
  createServer((request, answer) => {
    if (request.url === '/hire') workers.push(worker())
    if (request.url === '/stop') process.exit(23)
    if (workers.some(child => child.exitCode !== null || child.signalCode !== null)) answer.statusCode = 503
    answer.end(existsSync(process.env.SHELF) ? readFileSync(process.env.SHELF) : 'Empty')
  }).listen(8080, '127.0.0.1', () => console.log('Library open'))`

async function library(extra: Record<string, string> = {}) {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'books-'))
  await writeFile(join(folder.path, 'library.mjs'), server)
  const image = 'node:24'
  const environment = { SHELF: '/tmp/shelf', NODE_OPTIONS: '--no-warnings', ...extra }
  const app = await launch({
    folder: folder.path,
    recipe: { image, environment, start: ['node', 'library.mjs'], ready: 'Library open', people: {}, startData: {} },
    image, run: folder.path, build: 'after', attempt: { id: 'a1', purpose: 'start' }, signal: new AbortController().signal,
  })
  if ('stop' in app) throw Error(app.stop.lastLines.join('\n'))
  return app
}

const get = (path: string) => `fetch('http://127.0.0.1:8080${path}').then(r => r.text()).then(console.log)`
const signal = new AbortController().signal

test.concurrent('a job takes literal arguments, shares the app’s files and has no input or Node options', async () => {
  await using app = await library()
  const argument = 'The "Lion" $SHELF; echo {data} *'
  const job = `
    const { writeFileSync, readFileSync } = require('node:fs')
    const { SHELF, NODE_OPTIONS } = process.env
    writeFileSync(SHELF, process.argv[1])
    console.log(process.cwd(), require('node:os').userInfo().username, JSON.stringify(NODE_OPTIONS), readFileSync(0).length)`
  const result = await command({ container: app.id, signal, argv: ['node', '-e', job, argument] })
  expect(result).toEqual({
    stdout: '/app node "" 0\n', stderr: '', output: '/app node "" 0\n', lastLines: '/app node "" 0',
    exitCode: 0, timedOut: false, leftovers: false,
  })
  expect(await docker(['exec', app.id, 'node', '-e', get('/')])).toBe(argument)
})

test.concurrent('a job keeps the recipe’s PATH even when it only includes Node and project tools', async () => {
  const PATH = '/app/node_modules/.bin:/usr/local/bin'
  await using app = await library({ PATH })
  for (const job of [{ argv: ['node', '-p', 'process.env.PATH'] }, { script: 'node -p process.env.PATH' }]) {
    expect(await command({ container: app.id, signal, ...job })).toMatchObject({ exitCode: 0, stdout: PATH + '\n' })
  }
})

test.concurrent('a script runs in one shell and keeps both streams and the order they arrived in', async () => {
  await using app = await library()
  const run = (script: string) => command({ container: app.id, signal, script })
  expect(await run(`TITLE='The {port}'\nread day || echo "$TITLE"
    sleep .1; echo Overdue >&2; sleep .1; printf End; exit 3`)).toEqual({
    stdout: 'The {port}\nEnd', stderr: 'Overdue\n', output: 'The {port}\nOverdue\nEnd', lastLines: 'The {port}\nEnd\nOverdue',
    exitCode: 3, timedOut: false, leftovers: false,
  })
  expect(await run('printf Half; kill -TERM $$')).toMatchObject({ exitCode: 143, output: 'Half', timedOut: false })
  expect(await run('exit 124')).toMatchObject({ exitCode: 124, timedOut: false })
  expect(await run('echo Lent | tee /dev/stderr')).toMatchObject({ exitCode: 0, stdout: 'Lent\n', stderr: 'Lent\n' })
  expect(await command({ container: app.id, signal, argv: ['missing-catalogue'] })).toMatchObject({
    exitCode: 127, lastLines: expect.stringContaining('missing-catalogue'),
  })
  expect((await app.health(true)).status).toBe(200)
})

test.concurrent('the last lines of a job that crashes deep in its code include the error message', async () => {
  await using app = await library()
  const job = "const find = shelf => shelf ? find(shelf - 1) : require('fs').readFileSync('/shelves/lion'); find(12)"
  const result = await command({ container: app.id, signal, argv: ['node', '-e', job] })
  expect(result).toMatchObject({ exitCode: 1, lastLines: expect.stringContaining("Error: ENOENT: no such file or directory, open '/shelves/lion'") })
})

test.concurrent('truncation keeps whole characters within the byte limit, even with invalid input', async () => {
  await using app = await library()
  const result = await command({
    container: app.id, signal, argv: ['node', '-e', "process.stdout.write(Buffer.alloc(3000000, 255)); process.stderr.write('墨'.repeat(3000000))"],
  })
  for (const text of [result.stdout, result.stderr, result.output]) expect(Buffer.byteLength(text)).toBe(8 * 1024 ** 2 - 2)
  expect(result.stderr.includes('�')).toBe(false)
})

test.concurrent('a helper can finish its output just after the command and is no leftover', async () => {
  await using app = await library()
  const result = await command({ container: app.id, signal, script: '(sleep .3; echo Stamped) & echo Lent' })
  expect(result).toMatchObject({ output: 'Lent\nStamped\n', exitCode: 0, leftovers: false })
})

test.concurrent('a detached grandchild with no environment ends, while both the app’s workers stay up', async () => {
  await using app = await library()
  const result = await command({ container: app.id, signal, script: `
    node -e "${get('/hire')}"
    setsid env -i sh -c 'setsid sleep 220 & echo $!'
    sleep 210 & echo $!
  ` })
  expect(result).toMatchObject({ exitCode: 0, leftovers: true, timedOut: false })
  expect(result.stdout).toMatch(/^Empty\n\d+\n\d+\n$/)
  for (const pid of result.stdout.trim().split('\n').slice(1)) {
    await docker(['exec', app.id, 'test', '!', '-d', '/proc/' + pid])
  }
  expect((await app.health(true)).status).toBe(200)
})

test('cancelling a command during output waits for its children to stop', async () => {
  await using app = await library()
  const stop = new AbortController()
  const job = command({ container: app.id, signal: stop.signal, script: `
    sleep 200 & echo "$$ $!" > /tmp/pids
    while :; do echo waiting; done
  ` })
  const ended = expect(job).rejects.toThrow('Enough')
  try {
    await expect.poll(() => docker(['exec', app.id, 'cat', '/tmp/pids']), { timeout: 15_000 }).toMatch(/^\d+ \d+$/)
  } finally {
    stop.abort(Error('Enough'))
    await ended
  }
  await docker(['exec', app.id, 'sh', '-ec', 'for pid in $(cat /tmp/pids); do test ! -d /proc/$pid; done'])
  expect((await app.health(true)).status).toBe(200)
})

test.concurrent('a server that ends first interrupts the command', async () => {
  await using app = await library()
  await expect(command({ container: app.id, signal, script: `node -e "${get('/stop')}"; sleep 200` })).rejects.toThrow(DockerError)
  expect(await docker(['wait', app.id])).toBe('23')
})

test.concurrent('a job that prints forever is stopped in the app after 30 seconds and keeps bounded tails', async () => {
  await using app = await library()
  const result = await command({ container: app.id, signal, script: `
    head -c 9000000 /dev/zero
    echo returned
    head -c 9000000 /dev/zero >&2
    exec node -e "process.on('SIGTERM', () => {}); setInterval(() => console.error('still waiting'), 50)"
  ` })
  expect(result).toMatchObject({ exitCode: null, timedOut: true })
  for (const text of [result.stdout, result.stderr, result.output]) expect(text.length).toBe(8 * 1024 ** 2)
  expect(result.lastLines).toContain('returned')
  expect(result.lastLines).toContain('still waiting')
  expect((await app.health(true)).status).toBe(200)
})
