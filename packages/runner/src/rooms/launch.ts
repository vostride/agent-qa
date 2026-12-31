import { once } from 'node:events'
import { posix } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import type { Attempt, Build, Cause, Recipe, Stop } from '@vostride/protocol/base'
import type { Seed } from '@vostride/protocol/facts'
import { elapsedMs } from '../clock.ts'
import { plain, redact } from '../plain.ts'
import { directory } from '../store/files.ts'
import { restore, saveSeed, type Data } from './data.ts'
import { copyAsRoot, docker, DockerError, imageInfo, remove, spawnDocker, withoutProxies, type Image } from './docker.ts'
import { ownership } from './owner.ts'

const workdir = '/app'
const isolation = [
  ['--init'],
  ['--network', 'none'],
  ['--user', 'node'],
  ['--cap-drop', 'ALL'],
  ['--security-opt', 'no-new-privileges'],
  ['--memory', '512m'],
  ['--cpus', '1'],
].flat()

// --mount reads CSV. A comma in an image's path must not introduce another option.
const emptyVolume = (path: string) => ['--mount', `type=volume,volume-nocopy,"dst=${path.replaceAll('"', '""')}"`]
const inBuild = (path: string) => path === workdir || path.startsWith(workdir + '/')

// An image can link /app to /site and declare /site/pages. Linux lists the real
// mount points, even for unrelated volumes the app cannot enter, like /root/cache.
const resolveVolumes = String.raw`
  const fs = require('node:fs')
  const mounted = new Set(fs.readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n')
    .map(line => line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, digits) => String.fromCharCode(parseInt(digits, 8)))))
  for (const path of process.argv.slice(1)) process.stdout.write((mounted.has(path) ? path : fs.realpathSync(path)) + '\0')`

// Resolve once in isolation, before copying any build or passing its environment.
async function volumeLocations(image: Image, options: string[], signal: AbortSignal) {
  if (image.volumes.every(inBuild)) return image.volumes
  const id = `vostride-${crypto.randomUUID()}`
  try {
    await docker([
      'create', '--name', id, ...options, ...emptyVolume(workdir), '--entrypoint', 'node', '--env', 'NODE_OPTIONS=',
      image.id, '--eval', resolveVolumes, '--', workdir, ...image.volumes,
    ])
    const output = await docker(['start', '--attach', id], { signal })
    const [root, ...paths] = output.split('\0')
    if (!root?.startsWith('/') || paths.pop() !== '' || paths.length !== image.volumes.length || !paths.every(posix.isAbsolute)) {
      throw new DockerError('Could not find where the image mounts its volumes.')
    }
    return paths.map(path => path === root || path.startsWith(root + '/') ? posix.join(workdir, posix.relative(root, path)) : '')
  } finally {
    await remove(id)
  }
}

// Docker would fill each volume from the image, even one mounted inside an empty /app.
// Start with root-owned, empty volumes. They go away with the container.
async function buildMounts(image: Image, folder: string, options: string[], signal: AbortSignal) {
  // Both builds start together.
  const locations = await (image.locations ??= volumeLocations(image, options, signal))
  const folders = new Set([workdir])
  for (const [index, path] of locations.entries()) {
    if (!inBuild(path)) continue
    // Even an empty mount would supply a missing folder or cover a link.
    try {
      await directory(posix.join(folder, posix.relative(workdir, path)))
    } catch {
      return { conflict: path }
    }
    folders.add(image.volumes[index]!)
  }
  return [...folders].flatMap(emptyVolume)
}

const longestLine = 2000
const keptLines = 20
const keptWarnings = 1000

// Stop the server itself. If Docker stops npm or a shell first, it can cut short the last write or hide its failure.
// In the container, match the listening socket on port 8080 to its process, even when that process has children.
const stopServer = String.raw`
  const { existsSync, readFileSync, readdirSync, statSync } = require('node:fs')
  const sockets = new Set()
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    if (!existsSync(table)) continue
    for (const row of readFileSync(table, 'utf8').split('\n')) {
      const [, local, , state, , , , , , inode] = row.trim().split(/\s+/)
      if (state === '0A' && local.endsWith(':1F90')) sockets.add(Number(inode))
    }
  }
  // Workers can inherit the listening socket. In a fresh container the server has the lower PID.
  const pids = readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number)
  for (const pid of pids.sort((a, b) => a - b)) {
    if (pid === process.pid) continue
    const folder = '/proc/' + pid + '/fd/'
    for (const fd of readdirSync(folder)) {
      const file = statSync(folder + fd, { throwIfNoEntry: false })
      if (file?.isSocket() && sockets.has(file.ino)) {
        process.kill(pid, 'SIGTERM')
        process.exit()
      }
    }
  }
  throw Error('The app was no longer listening on port 8080.')`

// Runs in the container, because nothing from outside reaches the app. It stays a moment after the page: an app that ends right then takes it along
const askStartPage = `
  const patience = Number(process.argv[1])
  const until = performance.now() + patience
  const noAnswer = () => process.exit()
  const deadline = setTimeout(noAnswer, 30_000 + patience).unref()
  const ask = () => require('node:http')
    .get({ host: '127.0.0.1', port: 8080 }, response => {
      response.on('error', noAnswer)
      response.on('end', () => {
        clearTimeout(deadline)
        setTimeout(() => { console.log(response.statusCode); process.exit() }, 250)
      })
      response.resume()
    })
    .on('error', ({ code }) => code === 'ECONNREFUSED' && performance.now() < until ? setTimeout(ask, 50) : noAnswer())
  ask()`

const outOfSpace = /\bENOSPC\b|no space left on device|database or disk is full/i
const signs: [Cause, RegExp][] = [
  ['memory', /JavaScript heap out of memory/],
  ['disk', outOfSpace],
  ['network', /\b(EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND)\b/],
  ['dependency', /Cannot find package '|Cannot find module '[^./]|\bERR_DLOPEN_FAILED\b/],
  ['permission', /\b(EACCES|EPERM|EROFS)\b/],
]

type State = { Running: boolean; ExitCode: number; OOMKilled: boolean; Error: string }

function causeOf({ ExitCode, OOMKilled, Error }: State, lines: string[]): Cause {
  if (OOMKilled) return 'memory'
  // 126 and 127 say that the command itself can't be run. An app can't end itself with 137, somebody else did
  if ((Error && ExitCode !== 126 && ExitCode !== 127) || ExitCode === 137) return 'docker'
  return signs.find(([, sign]) => sign.test(lines.join('\n')))?.[0] ?? 'app'
}

function follow(container: string, readyLine: string, keep: (line: string) => void) {
  const child = spawnDocker(['start', '--attach', container])
  const { promise: ready, resolve } = Promise.withResolvers<'ready'>()
  for (const stream of [child.stdout, child.stderr]) {
    let rest = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      rest += chunk
      if (plain(rest).includes(readyLine)) resolve('ready')
      const lines = rest.split('\n')
      rest = lines.pop()!.slice(-longestLine)
      lines.forEach(keep)
    })
    stream.on('end', () => rest && keep(rest))
  }
  const end = async () => {
    await once(child, 'close')
    return 'ended' as const
  }
  return { child, ready, ended: end() }
}

async function startPage(container: string, patienceMs: number, signal: AbortSignal) {
  try {
    // An empty reply means the probe ran but the app did not answer. A failed exec proves neither.
    const status = await docker(['exec', '--env', 'NODE_OPTIONS=', container, 'node', '--eval', askStartPage, String(patienceMs)], { signal })
    return status ? Number(status) : undefined
  } catch (error) {
    // An app that ends takes the probe with it. Check the container before blaming Docker.
    if (error instanceof DockerError) return error
    throw error
  }
}

type Health = { cause: Cause; status?: number; exitCode?: number; lastLines: string[] }
export type App = {
  id: string
  address: string
  beginAction(since?: number): void
  warnings(cause: Cause): number
  health(probe: boolean): Promise<Health>
  close(): Promise<void>
}
type Failure = { stop: Stop }
type Running = App & AsyncDisposable & {
  stopForCopy(): Promise<{ from: string } | Failure>
  saveSeed(): Promise<Seed | Failure | undefined>
}
type Launch = {
  folder: string
  recipe: Recipe
  image: string
  run: string
  build: Build
  attempt: Attempt
  data?: Data
  signal: AbortSignal
  seconds?: number
}

export async function launch({ folder, recipe, image, run, build, attempt, data, signal, seconds = 60 }: Launch): Promise<Running | Failure> {
  signal.throwIfAborted()
  const id = `vostride-${crypto.randomUUID()}`
  let output: ReturnType<typeof follow> | undefined
  let closing: Promise<void> | undefined
  const cleanup = async () => {
    await remove(id)
    // The Docker client can outlive the container. SIGTERM would be forwarded to the app.
    if (output?.child.kill('SIGKILL')) await output.ended
  }
  const close = () => {
    signal.removeEventListener('abort', close)
    return (closing ??= cleanup())
  }

  const fill = (text: string) => text.replaceAll('{port}', '8080').replaceAll('{data}', '/tmp/data')
  const command = recipe.start.map(fill)
  const environment = Object.fromEntries(Object.entries(recipe.environment).map(([name, value]) => [name, fill(value)]))
  const lastLines: string[] = []
  let actionLines = 0
  let warned: { at: number, cause: Cause }[] = []
  const warnings = (cause: Cause) => warned.filter(w => w.cause === cause).length
  // A request from before can still be under way. Its warnings count too, but only this action's lines name a reason.
  const beginAction = (since = Infinity) => {
    actionLines = 0
    warned = warned.filter(w => w.at >= since)
  }
  // Keep the full log for an exit, but only this action's diagnostics can explain its failure.
  const actionCause = (state: State) => causeOf(state, actionLines ? lastLines.slice(-actionLines) : [])
  let diskFull = false
  const keep = (line: string) => {
    const text = redact(plain(line), environment)
    diskFull ||= outOfSpace.test(text)
    for (const [cause, sign] of signs) {
      if (!sign.test(text)) continue
      warned.push({ at: elapsedMs(), cause })
      if (warned.length > keptWarnings) warned.shift()
    }
    lastLines.push(text.slice(0, longestLine))
    actionLines++
    if (lastLines.length > keptLines) lastLines.shift()
  }
  const stopped = async (stage: Stop['stage'], cause: Cause, more: Pick<Stop, 'exitCode' | 'status'> = {}) => {
    await close()
    const text = lastLines.join('\n').trimEnd().replace(/^\n+/, '')
    return { stop: { id: attempt.id.replace('a', 's'), attempt, build, stage, command, cause, ...more, lastLines: text ? text.split('\n') : [] } }
  }
  const failed = async (error: unknown, stage: 'create' | 'data') => {
    await close()
    signal.throwIfAborted()
    if (!(error instanceof DockerError)) throw error
    error.message.split('\n').forEach(keep)
    return await stopped(stage, outOfSpace.test(error.message) ? 'disk' : 'docker')
  }
  const inspect = async (): Promise<State> => JSON.parse(await docker(['inspect', '--format', '{{json .State}}', id], { signal }))
  const health = async (probe: boolean): Promise<Health> => {
    // A broken browser connection alone says nothing about whether the app still answers.
    const status = probe ? await startPage(id, 0, signal) : undefined
    if (status instanceof DockerError) await Promise.race([output?.ended, setTimeout(2000, undefined, { signal, ref: false })])
    const state = await inspect()
    if (!state.Running) await output?.ended
    const cause = actionCause(state)
    if (!state.Running) return { cause, exitCode: state.ExitCode, lastLines: [...lastLines] }
    if (status instanceof DockerError) return { cause: 'docker', lastLines: [] }
    return { cause, status, lastLines: [] }
  }
  const stopForCopy = async () => {
    try {
      const before = await inspect()
      if (!before.Running) {
        await output?.ended
        return await stopped('page', actionCause(before), { exitCode: before.ExitCode })
      }
      // A quick shutdown can take the helper with it. Check the container and the server's output during shutdown.
      beginAction()
      diskFull = false
      const [sent] = await Promise.allSettled([docker(['exec', '--env', 'NODE_OPTIONS=', id, 'node', '--eval', stopServer], { signal })])
      signal.throwIfAborted()
      const limit = AbortSignal.timeout(10_000)
      try {
        await docker(['wait', id], { signal: AbortSignal.any([signal, limit]) })
      } catch (error) {
        if (sent.status === 'rejected') throw sent.reason
        if (!limit.aborted) throw error
        await docker(['kill', id], { signal })
      }
      const state = await inspect()
      if (state.Running) throw new DockerError('The app is still running. Its data cannot be copied.')
      await output?.ended
      if (state.OOMKilled || (state.ExitCode !== 0 && state.ExitCode !== 143)) {
        return await stopped('data', actionCause(state), { exitCode: state.ExitCode })
      }
      // A logging pipeline can exit successfully even when the server ran out of space.
      if (diskFull) return await stopped('data', 'disk', { exitCode: state.ExitCode })
      return { from: id }
    } catch (error) {
      return await failed(error, 'data')
    }
  }
  const capture = async () => {
    const source = await stopForCopy()
    if ('stop' in source) return source
    try {
      return await saveSeed(source.from, run, signal)
    } catch (error) {
      return await failed(error, 'data')
    }
  }

  try {
    const [labels, info] = await Promise.all([ownership(signal), imageInfo(image, signal)])
    const options = [
      '--label', `vostride.run=${run}`, '--label', `vostride.attempt=${attempt.id}`, '--pull', 'never',
      ...labels, ...isolation, '--workdir', workdir, ...withoutProxies,
    ]
    const mounts = await buildMounts(info, folder, options, signal)
    signal.throwIfAborted()
    if ('conflict' in mounts) {
      keep(`The volume at ${mounts.conflict} needs an existing directory with no symbolic links in its path.`)
      return await stopped('create', 'volume')
    }
    // Without the signal: Docker would still create it, and nobody would be left to remove it
    await docker([
      ['create', '--name', id, ...options, ...mounts, '--entrypoint', ''],
      Object.entries(environment).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
      [info.id, ...command],
    ].flat())
    signal.throwIfAborted()
    await copyAsRoot(folder, `${id}:${workdir}`, signal)
    if (data) {
      try {
        await restore(data, id, run, signal)
      } catch (error) {
        return await failed(error, 'data')
      }
    }

    signal.throwIfAborted()
    output = follow(id, fill(recipe.ready), keep)
    signal.addEventListener('abort', close, { once: true })
    const { ended } = output
    const first = await Promise.race([output.ready, ended, setTimeout(seconds * 1000, 'late' as const, { signal, ref: false })])
    // Some say that they are ready a moment before they listen
    const status = first === 'ended' ? undefined : await startPage(id, first === 'ready' ? 10_000 : 0, signal)
    const answers = typeof status === 'number' && status < 500
    if (first === 'ready' && answers) {
      signal.throwIfAborted()
      beginAction()
      return { id, address: 'http://127.0.0.1:8080', beginAction, warnings, health, close, [Symbol.asyncDispose]: close, stopForCopy, saveSeed: capture }
    }

    // Docker can still say that the app runs when it has already ended and taken the probe along
    if (status instanceof DockerError) await Promise.race([ended, setTimeout(2000, undefined, { signal, ref: false })])
    const state = await inspect()
    if (state.Running) {
      if (first === 'ended') return await stopped('start', 'docker')
      if (status instanceof DockerError) {
        status.message.split('\n').forEach(keep)
        return await stopped('page', 'docker')
      }
      return await stopped(first === 'ready' ? 'page' : 'ready', answers ? 'recipe' : causeOf(state, lastLines), { status })
    }
    await ended
    signal.throwIfAborted()
    return await stopped(first === 'ready' ? 'page' : 'start', causeOf(state, lastLines), { exitCode: state.ExitCode })
  } catch (error) {
    return await failed(error, 'create')
  }
}
