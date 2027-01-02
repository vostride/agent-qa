import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { docker, remove, withoutProxies } from './docker.ts'
import { launch } from './launch.ts'

const starts = `
import { createServer } from 'node:http'
createServer((_, answer) => answer.end('Notes')).listen(8080, '127.0.0.1', () => console.log('Notes are open'))`

type Options = { image?: string; command?: string[]; environment?: Record<string, string>; seconds?: number; signal?: AbortSignal; more?: (folder: string) => Promise<void> }

async function start(code: string, { image = 'node:24', command = ['node', 'server.mjs'], environment = {}, seconds = 60, signal = new AbortController().signal, more }: Options = {}) {
  await using folder = await mkdtempDisposable(join(await realpath(tmpdir()), 'vostride-'))
  await writeFile(join(folder.path, 'server.mjs'), code)
  await more?.(folder.path)
  return await launch({
    folder: folder.path,
    recipe: { image, start: command, environment, ready: 'Notes are open', people: {}, startData: {} },
    image,
    run: folder.path,
    build: 'after',
    attempt: { id: 'a1', purpose: 'start' },
    signal,
    seconds,
  })
}

async function open(...how: Parameters<typeof start>) {
  const app = await start(...how)
  if ('stop' in app) throw new Error(app.stop.lastLines.join('\n'))
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe' })
  return { ...app, docker, inside: (code: string) => docker('exec', app.id, 'node', '--eval', code).trim(), [Symbol.asyncDispose]: app.close }
}

const saves = (name: string, { port = 8080, ms = 0 } = {}) => `
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
mkdirSync('/tmp/saved', { recursive: true })
process.on('SIGTERM', () => setTimeout(() => { writeFileSync('/tmp/saved/${name}', ''); process.exit() }, ${ms}))
createServer((_, answer) => answer.end('Notes')).listen(${port}, '127.0.0.1', () => console.log('${port === 8080 ? 'Notes are open' : ''}'))`

// Like supervisord: starts the server again after a second, and loses a signal that comes just then
const supervisor = `
import { spawn } from 'node:child_process'
let server, began
function start() {
  began = performance.now()
  server = spawn('node', ['server.mjs'], { stdio: 'inherit' }).on('exit', () => setTimeout(start, 1000))
}
process.on('SIGTERM', () => {
  if (performance.now() - began > 500) server.removeAllListeners().on('exit', () => process.exit()).kill()
})
start()`

const stopOf = async (...how: Parameters<typeof start>) => {
  const app = await start(...how)
  if (!('stop' in app)) await app.close()
  return 'stop' in app ? app.stop : undefined
}

test('an app gets the variables of its recipe and no others, whatever the settings of Docker say', async () => {
  await using settings = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  const proxy = 'http://ada:hunter2@proxy.example.com:3128'
  await writeFile(join(settings.path, 'config.json'), JSON.stringify({ proxies: { default: { httpProxy: proxy, httpsProxy: proxy, ftpProxy: proxy, allProxy: proxy, noProxy: 'example.com' } } }))
  const host = execFileSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8' }).trim()
  const mine = { DOCKER_CONFIG: process.env.DOCKER_CONFIG, DOCKER_HOST: process.env.DOCKER_HOST }
  Object.assign(process.env, { DOCKER_CONFIG: settings.path, DOCKER_HOST: host, NOTES_SECRET: 'only on this computer' })
  try {
    await using app = await open(starts, { environment: { NOTES_PLACE: '{data}/notes', NOTES_PORT: '{port}' } })
    const names = JSON.parse(app.inside('console.log(JSON.stringify(process.env))'))
    expect(names).toEqual({
      ...{ HOME: '/home/node', HOSTNAME: expect.any(String), NODE_VERSION: expect.any(String), PATH: expect.any(String), YARN_VERSION: expect.any(String) },
      ...{ NOTES_PLACE: '/var/tmp/data/notes', NOTES_PORT: '8080' },
    })
  } finally {
    for (const [name, value] of Object.entries(mine)) value === undefined ? delete process.env[name] : (process.env[name] = value)
  }
})

test('an app that Docker never started is not to blame when the run is stopped', async () => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  const real = execFileSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim()
  // The client that should start the app and follow it is stuck
  const stuck = `[ "$1" = start ] && exec sleep 600\n[ "$1" = inspect ] && ${real} "$@" && exec touch "$0.inspected"`
  await writeFile(join(folder.path, 'docker'), `#!/bin/sh\n${stuck}\nexec ${real} "$@"\n`, { mode: 0o755 })
  vi.stubEnv('PATH', `${folder.path}:${process.env.PATH}`)
  onTestFinished(() => { vi.unstubAllEnvs() })

  const run = new AbortController()
  const stopped = expect(start(starts, { seconds: 1, signal: run.signal })).rejects.toThrow('Stopped')
  try {
    await expect.poll(() => existsSync(join(folder.path, 'docker.inspected')), { timeout: 50_000 }).toBe(true)
    await setTimeout(200)
  } finally {
    run.abort(new Error('Stopped'))
    await stopped
  }
})

test('a network error just before SIGTERM explains why an app ended by itself, but not a failed save', async () => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  const real = execFileSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim()
  // The runner has seen the app running, and the signal comes next
  const request = `case "$*" in exec*SIGTERM*) ${real} exec "$4" node --eval "fetch('http://127.0.0.1:8080/rates').catch(() => {})";; esac`
  await writeFile(join(folder.path, 'docker'), `#!/bin/sh\n${request}\nexec ${real} "$@"\n`, { mode: 0o755 })
  vi.stubEnv('PATH', `${folder.path}:${process.env.PATH}`)
  onTestFinished(() => { vi.unstubAllEnvs() })

  async function stop(more = '') {
    await using app = await open(`
      import { createServer } from 'node:http'
      process.on('SIGTERM', () => process.exit(4))
      createServer(async (request, answer) => {
        if (request.url === '/rates') await fetch('https://rates.example.com')${more}
        answer.end('Notes')
      }).listen(8080, '127.0.0.1', () => console.log('Notes are open'))`)
    return await app.stopApp()
  }
  const [ended, unsaved] = await Promise.all([stop(), stop('.catch(console.error)')])
  expect(ended).toMatchObject({ stop: { cause: 'network', exitCode: 1 } })
  expect(unsaved).toMatchObject({ stop: { cause: 'app', exitCode: 4 } })
})

describe.concurrent('an app in its container', () => {
  test('is shut off from this computer and from everybody else', async () => {
    await using app = await open(starts)
    const [{ HostConfig: limits, Config: config, Mounts: mounts }] = JSON.parse(app.docker('inspect', app.id))
    expect(limits).toMatchObject({ NetworkMode: 'none', Privileged: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'], Memory: 512 * 1024 ** 2, NanoCpus: 1e9, PortBindings: {} })
    expect(config.User).toBe('node')
    expect(mounts).toMatchObject([{ Type: 'volume', Destination: '/app' }])
    expect(app.inside('fetch("https://example.com").catch(({ cause }) => console.log(cause.code))')).toBe('EAI_AGAIN')
    await app.close()
    expect(await docker(['volume', 'ls', '--filter', `name=${mounts[0].Name}`, '--quiet'])).toBe('')
  })

  test('can change none of its own files, whoever they belong to on this computer', async () => {
    await using app = await open(starts, {
      async more(folder) {
        await mkdir(join(folder, 'pages'))
        await writeFile(join(folder, 'pages/start.html'), 'Notes')
        // The tar of a Mac would pack this as a file of its own
        if (process.platform === 'darwin') execFileSync('xattr', ['-w', 'com.example.paper', 'lined', join(folder, 'server.mjs')])
      },
    })
    const owners = app.inside(`
      const files = fs.readdirSync('/app', { recursive: true })
      console.log(JSON.stringify(Object.fromEntries(files.map((file) => [file, fs.statSync('/app/' + file).uid]))))`)
    expect(JSON.parse(owners)).toEqual({ pages: 0, 'pages/start.html': 0, 'server.mjs': 0 })
    const change = (how: string) => app.inside(`try { fs.${how} } catch ({ code }) { console.log(code) }`)
    expect(change("writeFileSync('/app/server.mjs', '')")).toBe('EACCES')
    expect(change("rmSync('/app/pages/start.html')")).toBe('EACCES')
  })

  test.each(['/app', '/site'])('keeps files and permissions from the image’s %s out of the build', async (root) => {
    await using cleanup = new AsyncDisposableStack()
    const source = await docker([
      'create', '--network', 'none', ...withoutProxies, 'node:24', 'sh', '-ec',
      `mkdir -p ${root}/pages /other && touch ${root}/layout.mjs ${root}/pages/old.html /other/keep && chown -R node:node ${root}` +
        (root === '/app' ? '' : ' && ln -s /site /app && mkdir /root/cache && chmod 700 /root'),
    ])
    cleanup.defer(() => remove(source))
    await docker(['start', '--attach', source])
    // Docker keeps each path as it is written here and mounts it from the root.
    const volumes = root === '/app' ? ['/app/', '/app/pages'] : ['/site/pages/', 'other', '/root/cache/']
    const image = await docker(['commit', '--change', 'VOLUME ' + JSON.stringify(volumes), source])
    cleanup.defer(async () => { await docker(['image', 'rm', image]) })

    await using app = await open(starts, {
      image,
      async more(folder) {
        await mkdir(join(folder, 'pages'))
        await writeFile(join(folder, 'pages/new.html'), 'Notes')
        await symlink('layout.mjs', join(folder, 'current'))
      },
    })
    expect(app.inside("console.log(fs.readlinkSync('current'), fs.existsSync('current'))")).toBe('layout.mjs false')
    expect(app.inside("console.log(fs.existsSync('/other/keep'))")).toBe('true')
    expect(app.inside("console.log(fs.readdirSync('pages').join(), fs.readFileSync('pages/new.html', 'utf8'))")).toBe('new.html Notes')
    for (const file of ['server.mjs', 'pages/new.html']) {
      expect(app.inside(`try { fs.unlinkSync('${file}') } catch ({ code }) { console.log(code) }`)).toBe('EACCES')
    }
    const missing = await stopOf(`import './layout.mjs'\n${starts}`, { image, more: folder => mkdir(join(folder, 'pages')) })
    expect(missing).toMatchObject({ stage: 'start', cause: 'app', exitCode: 1 })
    const conflict = { stage: 'create', cause: 'volume', lastLines: [expect.stringContaining('/app/pages')] }
    expect(await stopOf(starts, { image })).toMatchObject(conflict)
    expect(await stopOf(starts, { image, more: folder => symlink('.', join(folder, 'pages')) })).toMatchObject(conflict)
  })

  test.each(['/app/.vostride', '/var/tmp/data', '/var/tmp/data/cache'])('cannot mount an image volume at %s', async path => {
    await using cleanup = new AsyncDisposableStack()
    const source = await docker(['create', '--network', 'none', ...withoutProxies, 'node:24'])
    cleanup.defer(() => remove(source))
    const image = await docker(['commit', '--change', 'VOLUME ' + JSON.stringify([path]), source])
    cleanup.defer(async () => { await docker(['image', 'rm', image]) })
    const stop = await stopOf(starts, { image, more: folder => mkdir(join(folder, '.vostride')) })
    expect(stop).toMatchObject({ stage: 'create', cause: 'volume', lastLines: [expect.stringContaining(path)] })
  })

  test('is asked for its start page, also when it listens only after it says so', async () => {
    await using app = await open(`console.log('Notes are open'); setTimeout(async () => { ${starts.replace("import { createServer } from 'node:http'", "const { createServer } = await import('node:http')")} }, 500)`)
    expect(app.address).toBe('http://127.0.0.1:8080')
  })

  test('stops the server when its workers share the listening socket', async () => {
    await using app = await open(`
      import cluster from 'node:cluster'
      import { createServer } from 'node:http'
      if (cluster.isPrimary) {
        cluster.schedulingPolicy = cluster.SCHED_NONE
        process.on('SIGTERM', () => process.exit(0))
        cluster.on('exit', () => cluster.fork())
        cluster.fork()
      } else {
        createServer((_, response) => response.end('Notes')).listen(8080, () => console.log('Notes are open'))
      }`)
    expect(await app.stopApp()).toBeUndefined()
  })

  const beside = (code: string) => (folder: string) => writeFile(join(folder, 'beside.mjs'), code)
  const worker = saves('worker', { port: 3000, ms: 1500 })
  const logs = worker + "\nprocess.on('SIGTERM', () => setTimeout(() => process.stdout.write('Saving\\n'), 500))"
  test.each([
    ['node --watch', ['node', '--watch', 'server.mjs'], '', ['server']],
    ['node --watch behind yarn', ['yarn', 'exec', 'node', '--', '--watch', 'server.mjs'], '', ['server']],
    ['a supervisor that starts it again', ['node', 'beside.mjs'], supervisor, ['server']],
    ['a script that saves something after it', ['sh', '-c', 'node server.mjs; sleep 3 && touch /tmp/saved/script'], '', ['script', 'server']],
    ['a script with another server', ['sh', '-c', 'node server.mjs & node beside.mjs; exit $?'], saves('beside', { port: 3000, ms: 3000 }), ['beside', 'server']],
    ['a background worker beside a foreground command', ['sh', '-c', 'node server.mjs & node beside.mjs & tail -f /dev/null'], worker, ['server', 'worker']],
    ['a background worker beside node --watch', ['sh', '-c', 'node beside.mjs & node --watch server.mjs'], worker, ['server', 'worker']],
    ['a worker that logs through tee', ['sh', '-c', '(node server.mjs & node beside.mjs) | tee /tmp/log'], logs, ['server', 'worker']],
    ['a worker between tail and tee', ['sh', '-c', 'node server.mjs & tail -f /dev/null | node beside.mjs | tee /tmp/log'], logs, ['server', 'worker']],
    ['a worker that logs through tee beside it', ['bash', '-c', 'exec > >(tee /tmp/log) 2>&1; node server.mjs & node beside.mjs & tail -f /dev/null'], logs, ['server', 'worker']],
    ['a worker between the shell and tee', ['bash', '-c', 'node server.mjs & exec > >(node beside.mjs | tee /tmp/log); tail -f /dev/null; touch /tmp/saved/script'], logs, ['script', 'server', 'worker']],
    ['a script behind yarn with another server', ['yarn', 'exec', '--', 'sh', '-c', '(node server.mjs &); node beside.mjs; exit $?'], saves('beside', { port: 3000, ms: 3000 }), ['beside', 'server']],
    ['a script that never ends', ['sh', '-c', 'node server.mjs & while true; do sleep 60; done'], '', ['server']],
  ])('ends with its data complete when its server leaves %s', async (_name, command, code, saved) => {
    await using app = await open(saves('server'), { command, more: beside(code) })
    expect(await app.stopApp()).toBeUndefined()
    const files = app.docker('cp', `${app.id}:/tmp/saved`, '-').match(/(?<=saved\/)[a-z]+/g)
    expect(new Set(files)).toEqual(new Set(saved))
  })

  test.each([
    ['a script takes too long after it', ['sh', '-c', 'node server.mjs; sleep 60'], { cause: 'docker', exitCode: 137 }],
    ['the server behind it fails', ['sh', '-c', 'node server.mjs & node beside.mjs; exit $?'], { cause: 'app', exitCode: 3 }],
    ['node --watch hides its full disk', ['node', '--watch', 'beside.mjs'], { cause: 'disk' }],
  ])('is not taken as saved when %s', async (_name, command, stop) => {
    const full = starts + "\nprocess.on('SIGTERM', () => { console.error('ENOSPC: cannot save notes'); process.exit(1) })"
    const code = command.includes('--watch') ? full : "process.on('SIGTERM', () => process.exit(3)); setInterval(() => {}, 1000)"
    await using app = await open(saves('server'), { command, more: beside(code) })
    expect(await app.stopApp()).toMatchObject({ stop: { stage: 'data', ...stop } })
  })
})

describe.concurrent('an app that does not start', () => {
  const page = (answer: string) => starts.replace("answer.end('Notes')", answer)
  test.each([
    ['ends', "console.error('No paper'); process.exit(3)", { stage: 'start', cause: 'app', exitCode: 3, lastLines: ['No paper'] }],
    ['lacks one of its own files', "import './paper.mjs'", { stage: 'start', cause: 'app', exitCode: 1 }],
    ['ends when somebody opens it', page("{ throw new Error('No paper') }"), { stage: 'page', cause: 'app', exitCode: 1 }],
    ['ends halfway through the start page', page("{ answer.write('Notes'); setTimeout(() => { throw new Error('No paper') }, 50) }"), { stage: 'page', cause: 'app', exitCode: 1 }],
    ['ends right after the start page', page("answer.end('Notes', () => { throw new Error('No paper') })"), { stage: 'page', cause: 'app', exitCode: 1 }],
    ['sends only the beginning of the page', page("{ answer.write('Notes'); setTimeout(() => answer.destroy(), 50) }"), { stage: 'page', cause: 'app', status: undefined }],
    ['answers with an error', page('{ answer.statusCode = 500; answer.end() }'), { stage: 'page', cause: 'app', status: 500 }],
    ['cuts the line', page('answer.socket.destroy()'), { stage: 'page', cause: 'app', status: undefined }],
    ['lacks a package', "import 'note-paper'", { cause: 'dependency' }],
    ['wants the internet', "await fetch('https://paper.example.com')", { cause: 'network' }],
    ['wants a database', "(await import('node:net')).connect(5432)", { cause: 'network' }],
    ['writes into its own folder', "(await import('node:fs')).writeFileSync('paper', '')", { cause: 'permission' }],
    ['meets a full disk', "throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })", { cause: 'disk' }],
    ['takes all the memory', 'const all = []; for (;;) all.push(Buffer.alloc(5e7, 1))', { cause: 'memory', exitCode: 137 }],
  ])('%s', async (_name, code, stop) => {
    expect(await stopOf(code)).toMatchObject({ id: 's1', build: 'after', command: ['node', 'server.mjs'], ...stop })
  })

  test.each([
    ['says nothing', 'setInterval(() => {}, 1000)', { stage: 'ready', cause: 'app', lastLines: [] }],
    ['says it in other words, which is no bug', starts.replace('Notes are open', 'Notes can be read'), { stage: 'ready', cause: 'recipe', lastLines: ['Notes can be read'] }],
    ['never stops talking', "for (;;) await new Promise((done) => process.stdout.write('paper '.repeat(20_000), done))", { stage: 'ready', cause: 'app' }],
  ])('%s', async (_name, code, stop) => {
    expect(await stopOf(code, { seconds: 5 })).toMatchObject(stop)
  })

  test('has a file that cannot be read, and is not started without it', async () => {
    const stop = await stopOf(starts, { more: (folder) => writeFile(join(folder, 'paper.txt'), 'Notes', { mode: 0 }) })
    expect(stop).toMatchObject({ stage: 'create', cause: 'docker', lastLines: expect.arrayContaining([expect.stringContaining('paper.txt')]) })
  })

  test('prints no secrets and no control characters, and only the end counts', async () => {
    const code = "for (let line = 1; line < 100; line++) console.log(line)\nconsole.log('\\u001B[31mCannot open ' + process.env.NOTES_KEY); process.exit(1)"
    const stop = await stopOf(code, { environment: { NOTES_KEY: 'oak-and-pine' } })
    expect(stop!.lastLines).toHaveLength(20)
    expect(stop!.lastLines.slice(-2)).toEqual(['99', 'Cannot open [NOTES_KEY]'])
  })
})
