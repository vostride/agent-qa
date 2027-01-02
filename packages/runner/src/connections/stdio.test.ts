import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { text } from 'node:stream/consumers'
import { afterEach, beforeAll, expect, test, vi } from 'vitest'
import { copyAsRoot, docker, remove, withoutProxies } from '../rooms/docker.ts'
import { launcher } from './stdio.ts'

// Answers each line with what it was given and what it can reach. “wait” starts a child and stops halfway. Both are stubborn.
const program = `
  import { spawn } from 'node:child_process'
  import { existsSync, writeFileSync, writeSync } from 'node:fs'
  import { networkInterfaces } from 'node:os'
  import { createInterface } from 'node:readline'
  const write = path => { try { writeFileSync(path, 'ink', { flag: 'wx' }) } catch ({ code }) { return code } }
  const seen = {
    words: process.argv.slice(2), variables: { ...process.env }, folder: process.cwd(), user: process.getuid(),
    networks: Object.keys(networkInterfaces()), docker: existsSync('/var/run/docker.sock'),
    writes: ['/srv/manual/page', '/tmp/page', '/shelf/page'].map(write),
  }
  process.on('SIGTERM', () => {})
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, ask } = JSON.parse(line)
    if (ask === 'crash') {
      const { MANUAL_KEY, PIN, MODE } = process.env
      writeSync(2, (MANUAL_KEY + '\\n').repeat(300))
      throw new Error('No such page ' + PIN + ' ' + MODE)
    }
    if (ask === 'reject') {
      const { MANUAL_KEY, PIN, ACCOUNT, NOTE } = process.env
      writeSync(2, 'Rejected ' + MANUAL_KEY + ' for reader.' + PIN + ' ' + JSON.stringify({ account: ACCOUNT }) + '\\n' + NOTE.replaceAll('\\n', '\\n  '))
      writeSync(2, '\\nmanual://reader:' + PIN + '@shelf\\nmanual://guest:summer-fruit@shelf\\nAuthorization: Bearer summer-fruit\\n')
      process.exit(2)
    }
    if (ask === 'wait') {
      writeSync(2, 'Looking for it\\nwith orch')
      writeSync(1, '{"id":')
      spawn(process.execPath, ['--eval', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { detached: true, stdio: 'inherit' })
    } else console.log(JSON.stringify({ id, ...seen }))
  }`

// Images of somebody else, with an entry point, a folder and a volume of their own and no user called node
let images: Record<'manual' | 'bare' | 'broken' | 'alias', string>
beforeAll(async () => {
  await using files = await mkdtempDisposable(join(tmpdir(), 'manual-'))
  await writeFile(join(files.path, 'serve.mjs'), program)
  async function build(script: string, entry: string, user?: string) {
    const id = `manual-${crypto.randomUUID()}`
    await using building = new AsyncDisposableStack()
    building.defer(() => remove(id))
    await docker([
      'create', '--name', id, '--network', 'none', ...withoutProxies, '--workdir', '/srv/manual', '--entrypoint', '', 'node:26-slim',
      'sh', '-ec', 'userdel node; mkdir /shelf; chown 1000 /shelf; ' + script,
    ])
    await copyAsRoot(files.path, id + ':/srv/manual', AbortSignal.timeout(60_000))
    await docker(['start', '--attach', id])
    const changes = [`ENTRYPOINT ["${entry}", "serve.mjs"]`, 'CMD ["--shelf", "plums"]', 'VOLUME /shelf', 'HEALTHCHECK CMD exit 1']
    if (user) changes.push('USER ' + user)
    return await docker(['commit', ...changes.flatMap(change => ['--change', change]), id])
  }
  const [manual, bare, broken, alias] = await Promise.all([
    build('', 'node'), build('useradd -u 1500 reader; rm /bin/sh', 'node', 'reader'), build('', './missing'),
    // Docker takes the first line for this account, because it ignores the sign U+0085 before a name.
    build("printf '\\302\\205librarian:x:0:0::/:\\nlibrarian:x:1600:1600::/:\\n' >> /etc/passwd", 'node', 'librarian'),
  ])
  images = { manual, bare, broken, alias }
  return async () => { await docker(['image', 'rm', '--force', ...Object.values(images)]) }
}, 120_000)

const containers = (runner = process.pid) => docker([
  'ps', '--all', '--quiet', '--no-trunc', '--filter', 'label=vostride.run=connection', '--filter', `label=vostride.pid=${runner}`,
])
afterEach(async () => {
  vi.unstubAllEnvs()
  expect(await containers()).toBe('')
})

type Launch = ReturnType<typeof launcher>
const live = () => new AbortController().signal
const manual = (args: string[] = [], environment: Record<string, string> = {}): Launch => launcher({ image: images.manual, args, environment })

function client(server: Awaited<ReturnType<Launch>>) {
  const lines = createInterface({ input: server.output })[Symbol.asyncIterator]()
  let id = 0
  return async function ask(what = 'look') {
    server.input.write(JSON.stringify({ id: ++id, ask: what }) + '\n')
    const { value, done } = await lines.next()
    if (done) throw new Error(server.problem())
    const answer = JSON.parse(value)
    expect(answer.id).toBe(id)
    return answer
  }
}

test('a server gets its arguments and variables literally, and Docker shows nothing private', async () => {
  const words = ['--title', '$(id) "*"\n', '', '/bin/sh -c', '/sbin/docker-init -- x']
  const environment = { MANUAL_KEY: ' orchard\n\\n\t$HOME "🍊" \'%s\'\n', vostride: 'two', EMPTY: '', line: 'one' }
  await using server = await manual(words, environment)(live())
  expect(server.problem()).toBeUndefined()
  const { variables, ...seen } = await client(server)()
  expect(seen).toEqual({
    id: 1, words, folder: '/srv/manual', user: 1000, networks: ['lo'], docker: false, writes: ['EROFS', null, null],
  })
  expect(variables).toEqual({
    ...environment, HOME: '/tmp', HOSTNAME: expect.any(String), NODE_VERSION: expect.any(String), PATH: expect.any(String), PWD: '/srv/manual',
  })
  const [details] = JSON.parse(await docker(['inspect', await containers()]))
  expect(JSON.stringify(details)).not.toContain('orchard')
  expect(details.HostConfig).toMatchObject({
    LogConfig: { Type: 'none' }, ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'], PidsLimit: 256,
  })
  expect(details.Mounts).toMatchObject([{ Type: 'volume', Destination: '/shelf' }])
  expect(details.State).not.toHaveProperty('Health')
})

test('an image without a shell works as long as it needs no variables', async () => {
  const launch = (environment: Record<string, string>) => launcher({ image: images.bare, args: [], environment })(live())
  await using server = await launch({})
  expect(await client(server)()).toMatchObject({ words: ['--shelf', 'plums'], user: 1500 })
  await expect(launch({ MANUAL_KEY: 'orchard', FORMAT: 'sh' })).rejects.toThrow(/has no \/bin\/sh/)
})

test('an image that calls root by another name still runs as an ordinary user', async () => {
  await using server = await launcher({ image: images.alias, args: [], environment: {} })(live())
  expect((await client(server)()).user).toBe(1000)
})

test('two projects at once each get the answers of their own server, also after the other has ended', async () => {
  await using open = new AsyncDisposableStack()
  const names = ['harbor', 'meadow']
  const talks = await Promise.all(names.map(async name => client(open.use(await manual([name], { MANUAL_KEY: name })(live())))))
  for (let i = 0; i < 5; i++) {
    const answers = await Promise.all(talks.map(ask => ask()))
    expect(answers.map(({ words, variables }) => [...words, variables.MANUAL_KEY])).toEqual(names.map(name => [name, name]))
  }
  await expect(talks[0]!('crash')).rejects.toThrow(/^The server ended with exit code 1\. .{1900,2000}$/s)
  expect((await talks[1]!()).words).toEqual(['meadow'])
})

test('a server that ends says why without a private value', async () => {
  // Long enough that the limit for its errors cuts it, and with a shorter value inside
  const environment = { PLACE: 'orchard', MANUAL_KEY: 'orchard-plum-'.repeat(60), PIN: '4711', MODE: 'on' }
  await using server = await manual([], environment)(live())
  const ask = client(server)
  await ask()
  await expect(ask('crash')).rejects.toThrow(/^The server ended with exit code 1\. .*No such page \[private\] \[private\]\n/s)
  expect(server.problem()).not.toMatch(/orchard|plum/)
})

test.each([
  ['short, numeric, quoted and multiline', { MANUAL_KEY: 'plum', PIN: '4711', ACCOUNT: 'winter "pear"', NOTE: 'first line\npeat' }],
  // A part of each would be hidden anyway. The rest of it must not stay.
  ['headers, an address and a password with an @', {
    MANUAL_KEY: '{"Authorization":"Bearer plum","X-Shelf-Key":"pear"}', PIN: 'winter@peat/4711', NOTE: 'manual://plum:pear@peat/?key=4711',
  }],
  ['prefixes of a header and an address where the server adds its own credentials', {
    MANUAL_KEY: 'plum', PIN: '4711', NOTE: 'peat', HEADER: 'Authorization: Bearer', ADDRESS: 'manual://guest',
  }],
])('private values stay private in errors: %s', async (_name, environment) => {
  // “on” is also a part of “Authorization:”, and “/” of each address.
  await using server = await manual([], { ...environment, MODE: 'on', ROOT: '/' })(live())
  await expect(client(server)('reject')).rejects.toThrow(/^The server ended with exit code 2\. Rejected /)
  expect(server.problem()).not.toMatch(/plum|4711|winter|pear|first line|peat|summer-fruit/)
})

test('a long numeric value cannot prevent the server from reporting its exit', async () => {
  await using server = await manual([], { ACCOUNT: '2'.repeat(60_000) })(live())
  server.input.end()
  expect(await text(server.output)).toBe('')
  expect(server.problem()).toBe('The server ended with exit code 0.')
})

test('a broken pipe ends the server and not the runner', async () => {
  await using server = await manual()(live())
  server.input.destroy(new Error('Broken pipe'))
  expect(await text(server.output)).toBe('')
  expect(server.problem()).toBe('The server ended with exit code 0.')
  await expect.poll(() => containers(), { timeout: 30_000 }).toBe('')
})

test('a launch that fails says why', async () => {
  const launch = (image: string, environment = {}) => launcher({ image, args: [], environment })(live())
  // Handing these over takes long enough to be mistaken for a program that is running.
  const many = Object.fromEntries(Array.from({ length: 5 }, (_, i) => ['PAGE_' + i, 'orchard '.repeat(12_000)]))
  await Promise.all([
    expect(launch('node:26-slim')).rejects.toThrow(/with its digest/),
    expect(launch('manual@sha256:' + 'd'.repeat(64))).rejects.toThrow(/is not on this computer/),
    expect(launch(images.broken)).rejects.toThrow(/ended with exit code 127\. .*missing failed: No such file/s),
    expect(launch(images.broken, many)).rejects.toThrow(/ended with exit code 127\. .*missing: not found/s),
  ])
})

test.each(['image', 'create', 'start', 'top'])('an interruption during docker %s leaves nothing behind', async step => {
  await using files = await mkdtempDisposable(join(tmpdir(), 'manual-'))
  const path = join(files.path, 'docker')
  await writeFile(path, `#!/bin/sh
PATH=\${PATH#*:}
if [ "$1" != ${step} ]; then exec docker "$@"; fi
touch "$0.begun"
sleep 1
docker "$@"
touch "$0.ended"`, { mode: 0o700 })
  vi.stubEnv('PATH', files.path + ':' + process.env.PATH)
  const stop = new AbortController()
  const stopped = expect(manual([], { MANUAL_KEY: 'orchard' })(stop.signal)).rejects.toThrow('Enough')
  await vi.waitFor(() => expect(existsSync(path + '.begun')).toBe(true), { timeout: 30_000 })
  stop.abort(new Error('Enough'))
  await stopped
  // Docker may finish a create that was cut off, and then nobody would remove its container.
  if (step === 'create') expect(existsSync(path + '.ended')).toBe(true)
})

test('stopping in the middle of an answer takes the server, its stubborn child and its volume away', async () => {
  const stop = new AbortController()
  const launch = manual([], { MANUAL_KEY: 'orchard' })
  await using server = await launch(stop.signal)
  server.input.write('{"ask":"wait"}\n')
  const id = await containers()
  await expect.poll(() => docker(['top', id, '-o', 'pid,args']), { timeout: 30_000 }).toContain('setInterval')
  const volume = await docker(['inspect', '--format', '{{(index .Mounts 0).Name}}', id])
  stop.abort(new Error('Enough'))
  expect(await text(server.output)).toBe('{"id":')
  expect(server.problem()).toBe('The server was stopped. Looking for it')
  await Promise.all([server[Symbol.asyncDispose](), server[Symbol.asyncDispose]()])
  expect(await containers()).toBe('')
  expect(await docker(['volume', 'ls', '--quiet', '--filter', 'name=' + volume])).toBe('')
  await expect(launch(stop.signal)).rejects.toThrow('Enough')
  await using next = await launch(live())
  expect(await client(next)()).toMatchObject({
    words: ['--shelf', 'plums'], variables: { MANUAL_KEY: 'orchard' }, writes: ['EROFS', null, null],
  })
  await server[Symbol.asyncDispose]()
  expect(await containers()).not.toBe('')
})

test('the next launch removes the server of a killed runner and no other', async () => {
  await using mine = await manual(['mine'])(live())
  const ask = client(mine)
  const connection = { image: images.manual, args: [], environment: { MANUAL_KEY: 'orchard' } }
  const runner = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { launcher } from ${JSON.stringify(import.meta.resolve('./stdio.ts'))}
    await launcher(${JSON.stringify(connection)})(new AbortController().signal)
    console.log('Open')`], { stdio: ['ignore', 'pipe', 'inherit'] })
  await once(runner.stdout, 'data')
  expect(await containers(runner.pid)).not.toBe('')
  runner.kill('SIGKILL')
  await once(runner, 'exit')
  await using next = await manual()(live())
  expect(await containers(runner.pid)).toBe('')
  expect((await client(next)()).words).toEqual(['--shelf', 'plums'])
  expect((await ask()).words).toEqual(['mine'])
})
