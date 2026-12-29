import { once } from 'node:events'
import { setTimeout } from 'node:timers/promises'
import type { Attempt, Build, Cause, Recipe, Stop } from '@vostride/protocol/base'
import { plain, redact } from '../plain.ts'
import { docker, DockerError, remove, spawnDocker, withoutProxies } from './docker.ts'

const isolation = [
  ['--network', 'none'],
  ['--user', 'node'],
  ['--cap-drop', 'ALL'],
  ['--security-opt', 'no-new-privileges'],
  ['--memory', '512m'],
  ['--cpus', '1'],
].flat()

const longestLine = 2000
const keptLines = 20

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

const signs: [Cause, RegExp][] = [
  ['memory', /JavaScript heap out of memory/],
  ['disk', /\bENOSPC\b|no space left on device|database or disk is full/i],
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
  return { ready, ended: end() }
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

export type App = { id: string; address: string; close(): Promise<void> }
type Launch = {
  folder: string
  recipe: Recipe
  image: string
  run: string
  build: Build
  attempt: Attempt
  signal: AbortSignal
  seconds?: number
}

export async function launch({ folder, recipe, image, run, build, attempt, signal, seconds = 60 }: Launch): Promise<App | { stop: Stop }> {
  signal.throwIfAborted()
  const id = `vostride-${crypto.randomUUID()}`
  let closing: Promise<void> | undefined
  const close = () => (closing ??= remove(id))

  const fill = (text: string) => text.replaceAll('{port}', '8080').replaceAll('{data}', '/tmp/data')
  const command = recipe.start.map(fill)
  const environment = Object.fromEntries(Object.entries(recipe.environment).map(([name, value]) => [name, fill(value)]))
  const lastLines: string[] = []
  const keep = (line: string) => {
    lastLines.push(redact(plain(line), environment).slice(0, longestLine))
    if (lastLines.length > keptLines) lastLines.shift()
  }
  const stopped = async (stage: Stop['stage'], cause: Cause, more: Pick<Stop, 'exitCode' | 'status'> = {}) => {
    await close()
    const text = lastLines.join('\n').trimEnd().replace(/^\n+/, '')
    return { stop: { id: attempt.id.replace('a', 's'), attempt, build, stage, command, cause, ...more, lastLines: text ? text.split('\n') : [] } }
  }

  try {
    // Without the signal: Docker would still create it, and nobody would be left to remove it
    await docker([
      ['create', '--name', id, '--label', `vostride.run=${run}`, '--label', `vostride.attempt=${attempt.id}`, '--pull', 'never'],
      [...isolation, '--workdir', '/app', '--entrypoint', '', ...withoutProxies],
      Object.entries(environment).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
      [image, ...command],
    ].flat())
    signal.throwIfAborted()
    await docker(['cp', '--quiet', `${folder}/.`, `${id}:/app`], { signal, seconds: 300 })

    const { ready, ended } = follow(id, fill(recipe.ready), keep)
    const first = await Promise.race([ready, ended, setTimeout(seconds * 1000, 'late' as const, { signal, ref: false })])
    // Some say that they are ready a moment before they listen
    const status = first === 'ended' ? undefined : await startPage(id, first === 'ready' ? 10_000 : 0, signal)
    const answers = typeof status === 'number' && status < 500
    if (first === 'ready' && answers) return { id, address: 'http://127.0.0.1:8080', close }

    // Docker can still say that the app runs when it has already ended and taken the probe along
    if (status instanceof DockerError) await Promise.race([ended, setTimeout(2000, undefined, { signal, ref: false })])
    const state: State = JSON.parse(await docker(['inspect', '--format', '{{json .State}}', id], { signal }))
    if (state.Running) {
      if (first === 'ended') return await stopped('start', 'docker')
      if (status instanceof DockerError) {
        status.message.split('\n').forEach(keep)
        return await stopped('page', 'docker')
      }
      return await stopped(first === 'ready' ? 'page' : 'ready', answers ? 'recipe' : causeOf(state, lastLines), { status })
    }
    await ended
    return await stopped(first === 'ready' ? 'page' : 'start', causeOf(state, lastLines), { exitCode: state.ExitCode })
  } catch (error) {
    await close()
    signal.throwIfAborted()
    if (!(error instanceof DockerError)) throw error
    error.message.split('\n').forEach(keep)
    return await stopped('create', 'docker')
  }
}
