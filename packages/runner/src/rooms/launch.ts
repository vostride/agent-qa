import { once } from 'node:events'
import { posix } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import type { Attempt, Build, Cause, Recipe, Stop } from '@vostride/protocol/base'
import type { Seed } from '@vostride/protocol/facts'
import { limits } from '../extensions/process.ts'
import type { Services } from '../extensions/services.ts'
import { fill as put } from '../fill.ts'
import { plain, redact } from '../plain.ts'
import { directory } from '../store/files.ts'
import { dataFolder, saveSeed } from './data.ts'
import { copyAsRoot, docker, DockerError, imageInfo, remove, spawnDocker, type Image } from './docker.ts'
import { options, type Holder } from './holder.ts'

const workdir = '/app'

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
    return paths.map(path => path === root || path.startsWith(root + '/') ? posix.join(workdir, posix.relative(root, path)) : path)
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
    if (path === dataFolder || path.startsWith(dataFolder + '/')) return { conflict: `The volume at ${path} would hide the app’s saved data.` }
    if (path === '/app/.vostride' || path.startsWith('/app/.vostride/')) return { conflict: `The volume at ${path} would put .vostride back in the app.` }
    if (!inBuild(path)) continue
    // Even an empty mount would supply a missing folder or cover a link.
    try {
      await directory(posix.join(folder, posix.relative(workdir, path)))
    } catch {
      return { conflict: `The volume at ${path} needs an existing directory with no symbolic links in its path.` }
    }
    folders.add(image.volumes[index]!)
  }
  return [...folders].flatMap(emptyVolume)
}

const longestLine = 2000
const keptLines = 20
const keptWarnings = 1000

// Shutdown begins with a mark of its own, written just before SIGTERM. Until then a tab can still poll, and the app can end by itself.
const stopping = Number.MAX_SAFE_INTEGER

// Stop the server itself. If Docker stops npm or a shell first, it can cut short the last write or hide its failure.
// In the container, match the listening socket on port 8080 to its process, even when that process has children.
const stopServer = (container: string) => String.raw`
  const { appendFileSync, existsSync, readFileSync, readdirSync, statSync } = require('node:fs')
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
        for (const stream of [1, 2]) appendFileSync('/proc/1/fd/' + stream, ${JSON.stringify(logMark(container, stopping))})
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

export const outOfSpace = /\bENOSPC\b|no space left on device|database or disk is full/i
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

// The log takes another way out of the container than an answer, and on a busy computer a line can arrive much later.
// So the runner puts a mark into the log ahead of each request. What stands behind it was printed after that.
export const logMark = (container: string, mark: number) => `\0${container} ${mark}\n`

function follow(container: string, readyLine: string, keep: (line: string, mark: number) => void, shutdown: () => void, logLimit: number) {
  const child = spawnDocker(['start', '--attach', container])
  const { promise: ready, resolve } = Promise.withResolvers<'ready'>()
  const marked = new RegExp(`\0${container} (\\d+)$`)
  // The last one in each stream so far
  const marks = [0, 0]
  for (const [index, stream] of [child.stdout, child.stderr].entries()) {
    let prefix = ''
    let rest = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      rest += chunk
      if (plain(rest).includes(readyLine)) resolve('ready')
      const lines = rest.split('\n')
      const last = lines.pop()!
      let half = ''
      for (const line of lines) {
        const mark = marked.exec(line)
        // A mark can come in the middle of a line of the app
        half += line.slice(0, mark?.index)
        if (mark) {
          marks[index] = Number(mark[1])
          if (marks[index] === stopping) shutdown()
        } else {
          keep(prefix + half, marks[index]!)
          prefix = ''
          half = ''
        }
      }
      // Only the tail needs scanning for a mark or the ready line again. The extension log
      // needs the beginning too, to count the whole line and mask headers before any cut.
      const pending = half + last
      if (prefix.length < logLimit) prefix += pending.slice(0, -longestLine)
      rest = pending.slice(-longestLine)
    })
    stream.on('end', () => rest && keep(prefix + rest, marks[index]!))
  }
  const end = async () => {
    await once(child, 'close')
    marks.fill(Infinity)
    return 'ended' as const
  }
  return { child, ready, marks, ended: end() }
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

type Health = { cause: Cause; status?: number; exitCode?: number; lastLines: string[]; stopped?: true }
export type App = {
  id: string
  address: string
  beginAction(mark?: number, since?: number): void
  arrived(mark: number): Promise<boolean>
  warnings(cause: Cause): number
  health(probe: boolean): Promise<Health>
  close(): Promise<void>
}
type Failure = { stop: Stop }
type Running = App & AsyncDisposable & {
  stopApp(): Promise<Failure | undefined>
  saveSeed(): Promise<Seed | Failure | undefined>
}
type Launch = {
  folder: string
  recipe: Recipe
  image: string
  run: string
  build: Build
  attempt: Attempt
  holder?: Holder
  signal: AbortSignal
  seconds?: number
  services?: Services
}

export async function launch({ folder, recipe, image, run, build, attempt, holder, signal, seconds = 60, services }: Launch): Promise<Running | Failure> {
  signal.throwIfAborted()
  const id = `vostride-${crypto.randomUUID()}`
  let output: ReturnType<typeof follow> | undefined
  let closing: Promise<void> | undefined
  const cleanup = async () => {
    if (services?.app === id) services.app = undefined
    await remove(id)
    // The Docker client can outlive the container. SIGTERM would be forwarded to the app.
    if (output?.child.kill('SIGKILL')) await output.ended
  }
  const close = () => {
    signal.removeEventListener('abort', close)
    return (closing ??= cleanup())
  }

  const fill = (text: string) => put(text, services?.addresses)
  const command = recipe.start.map(fill)
  const environment = Object.fromEntries(Object.entries(recipe.environment).map(([name, value]) => [name, fill(value)]))
  function unavailable(problem: string): Failure {
    return { stop: {
      id: attempt.id.replace('a', 's'), attempt, build, stage: 'start', command,
      cause: 'extension', lastLines: [redact(plain(problem), environment)],
    } }
  }
  const problem = services?.problem(new Set(services.addresses.keys())) ?? services?.ended()
  if (problem) return unavailable(problem)
  const lastLines: string[] = []
  const actionLines: string[] = []
  let warned: { mark: number, cause: Cause }[] = []
  let action = 0
  let counted = 0
  const warnings = (cause: Cause) => warned.filter(w => w.cause === cause).length
  // A request from before can still be under way. Its warnings count too, but only this action's lines name a reason.
  const beginAction = (mark = action, since = mark) => {
    action = mark
    counted = since
    actionLines.length = 0
    warned = warned.filter(w => w.mark >= since)
  }
  // Both streams bring the mark. The second must not drop what stands behind the first.
  const shutdown = () => { if (action !== stopping) beginAction(stopping) }
  // Keep the full log for an exit, but only this action's diagnostics can explain its failure.
  const actionCause = (state: State) => causeOf(state, actionLines)
  let diskFull = false
  const keep = (line: string, mark = action) => {
    services?.keep(plain(line))
    const text = redact(plain(line), environment)
    diskFull ||= mark === stopping && outOfSpace.test(text)
    for (const [cause, sign] of signs) {
      if (mark < counted || !sign.test(text)) continue
      warned.push({ mark, cause })
      if (warned.length > keptWarnings) warned.shift()
    }
    for (const lines of mark < action ? [lastLines] : [lastLines, actionLines]) {
      lines.push(text.slice(0, longestLine))
      if (lines.length > keptLines) lines.shift()
    }
  }
  // Whether everything is here that the app has printed before this mark
  const arrived = async (mark: number) => {
    const limit = AbortSignal.timeout(5000)
    while (output!.marks.some(last => last < mark)) {
      if (limit.aborted) return false
      await setTimeout(5, undefined, { signal })
    }
    return true
  }
  const stopped = async (stage: Stop['stage'], cause: Cause, more: Pick<Stop, 'exitCode' | 'status'> = {}) => {
    await close()
    const issue = await services?.quiet(true)
    if (issue) return unavailable(issue)
    const text = lastLines.join('\n').trimEnd().replace(/^\n+/, '')
    return { stop: { id: attempt.id.replace('a', 's'), attempt, build, stage, command, cause, ...more, lastLines: text ? text.split('\n') : [] } }
  }
  const failed = async (error: unknown, stage: 'create' | 'data') => {
    await close()
    signal.throwIfAborted()
    if (!(error instanceof DockerError)) throw error
    error.message.split('\n').forEach(line => keep(line))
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
  const stopApp = async () => {
    try {
      const before = await inspect()
      if (!before.Running) {
        await output?.ended
        return await stopped('page', actionCause(before), { exitCode: before.ExitCode })
      }
      // A quick shutdown can take the helper with it. Check the container and the server's output during shutdown.
      const [sent] = await Promise.allSettled([docker(['exec', '--env', 'NODE_OPTIONS=', id, 'node', '--eval', stopServer(id)], { signal })])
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
      const issue = await services?.quiet()
      if (issue) return unavailable(issue)
      return undefined
    } catch (error) {
      return await failed(error, 'data')
    }
  }
  const capture = async () => {
    const failure = await stopApp()
    if (failure) return failure
    // A service can change its files and the app's together. Neither may change between the two copies.
    const issue = await services?.finish()
    if (issue) return unavailable(issue)
    try {
      return await saveSeed(holder?.id ?? id, run, signal, services)
    } catch (error) {
      return await failed(error, 'data')
    }
  }

  try {
    const [flags, info] = await Promise.all([options(run, attempt, signal), imageInfo(image, signal)])
    const alone = [...flags, '--user', 'node', '--network', 'none']
    const mounts = await buildMounts(info, folder, [...alone, '--workdir', workdir], signal)
    signal.throwIfAborted()
    if ('conflict' in mounts) {
      keep(mounts.conflict)
      return await stopped('create', 'volume')
    }
    // Without the signal: Docker would still create it, and nobody would be left to remove it
    await docker([
      ['create', '--name', id, ...(holder?.app ?? alone), '--workdir', workdir, ...mounts, '--entrypoint', ''],
      Object.entries(environment).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
      [info.id, ...command],
    ].flat())
    signal.throwIfAborted()
    await copyAsRoot(folder, `${id}:${workdir}`, signal)
    signal.throwIfAborted()
    if (services) services.app = id
    output = follow(id, fill(recipe.ready), keep, shutdown, services ? limits.bytes : 0)
    signal.addEventListener('abort', close, { once: true })
    const { ended } = output
    const first = await Promise.race([output.ready, ended, setTimeout(seconds * 1000, 'late' as const, { signal, ref: false })])
    // Some say that they are ready a moment before they listen
    const status = first === 'ended' ? undefined : await startPage(id, first === 'ready' ? 10_000 : 0, signal)
    const answers = typeof status === 'number' && status < 500
    if (first === 'ready' && answers) {
      signal.throwIfAborted()
      const issue = await services?.quiet()
      if (issue) {
        await close()
        return unavailable(issue)
      }
      beginAction()
      return { id, address: 'http://127.0.0.1:8080', beginAction, arrived, warnings, health, close, [Symbol.asyncDispose]: close, stopApp, saveSeed: capture }
    }

    // Docker can still say that the app runs when it has already ended and taken the probe along
    if (status instanceof DockerError) await Promise.race([ended, setTimeout(2000, undefined, { signal, ref: false })])
    const state = await inspect()
    if (state.Running) {
      if (first === 'ended') return await stopped('start', 'docker')
      if (status instanceof DockerError) {
        status.message.split('\n').forEach(line => keep(line))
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
