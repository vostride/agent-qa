import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { posix } from 'node:path'
import type { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { setTimeout } from 'node:timers/promises'
import { CannotBegin } from '../cannot-begin.ts'

export class DockerError extends Error {}
class Interrupted extends DockerError {}

// `docker create` puts these into every container if the settings of the Docker client name a proxy, password included
const proxies = ['ALL_PROXY', 'FTP_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'].flatMap((name) => [name, name.toLowerCase()])
export const withoutProxies = proxies.flatMap((name) => ['--env', name])

function start(command: string, args: string[], signal?: AbortSignal, pipe = false) {
  const child = spawn(command, args, {
    stdio: 'pipe',
    // Local tar options can silently exclude files from the build.
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !name.startsWith('VOSTRIDE_') && name !== 'TAR_OPTIONS' && !proxies.includes(name))),
    // In a group of its own, or Ctrl+C would end it in the middle of cleaning up
    detached: true,
    signal,
  })
  if (!pipe) child.stdin.end()
  return child
}

export const spawnDocker = (args: string[], signal?: AbortSignal, pipe?: boolean) => start('docker', args, signal, pipe)

type Options = { signal?: AbortSignal; seconds?: number; input?: Readable; receive?: (output: Readable) => Promise<void> }

async function run(command: string, args: string[], { signal, seconds = 60, input, receive }: Options = {}) {
  const limit = AbortSignal.timeout(seconds * 1000)
  const until = signal ? AbortSignal.any([signal, limit]) : limit
  const child = start(command, args, until, !!input)
  try {
    const [output, problem, [exitCode, killedBy], [sent]] = await Promise.all([
      receive ? receive(child.stdout) : text(child.stdout),
      text(child.stderr),
      once(child, 'close'),
      Promise.allSettled([input && pipeline(input, child.stdin, { signal: until })]),
    ])
    // If Docker stopped reading, only Docker says why
    if (killedBy) throw new Interrupted(problem.trim() || `${command} ${args[0]} ended with ${killedBy}`)
    if (exitCode !== 0) throw new DockerError(problem.trim() || `${command} ${args[0]} ended with exit code ${exitCode}`)
    if (sent.status === 'rejected') throw sent.reason
    return output ? output.trim() : ''
  } catch (error) {
    if (child.exitCode === null) child.kill()
    signal?.throwIfAborted()
    if (error instanceof DockerError) throw error
    if (limit.aborted) throw new DockerError(`${command} ${args[0]} did not answer within ${seconds} seconds`)
    const { code, path } = error as NodeJS.ErrnoException
    throw new DockerError(code === 'ENOENT' && path === command ? `There is no command ${command}` : String(error), { cause: error })
  }
}

export const docker = (args: string[], options?: Options) => run('docker', args, options)

// `docker cp` keeps the number of whoever owns a folder here. On most Linux computers that is 1000, like the user in the container,
// and then an app could change its own code. In this archive root owns everything.
// A Mac's tar would also pack extended attributes, which Docker refuses, and one more file for each that has any
const [tar, asRoot] = process.platform === 'darwin'
  ? ['/usr/bin/tar', ['--uid', '0', '--gid', '0', '--no-mac-metadata', '--no-xattrs']]
  : ['tar', ['--owner', '0', '--group', '0']]

export async function copyAsRoot(folder: string, to: string, signal: AbortSignal) {
  const limits = { signal, seconds: 300 }
  const receive = async (input: Readable) => { await docker(['cp', '--quiet', '-', to], { ...limits, input }) }
  await run(tar, ['-cf', '-', ...asRoot, '--exclude=./.vostride', '-C', folder, '.'], { ...limits, receive })
}

// Check a named account before starting any program from the image. Read the file through the pipe only.
export async function userId(container: string, name: string, signal: AbortSignal) {
  let users = ''
  await docker(['cp', '--quiet', '-L', container + ':/etc/passwd', '-'], {
    signal,
    // Read through EOF. Otherwise tar can exit at the first zero block while Docker still has the pipe open.
    async receive(input) { users = await run(tar, ['--ignore-zeros', '-xOf', '-'], { signal, input }) },
  })
  // Docker ignores spaces before a name, also some that `trim` leaves. So the lowest ID of all lines that could be meant counts.
  const ids = users.split('\n').map(line => line.split(':')).flatMap(([account, , id]) => id && account!.endsWith(name) ? [id] : [])
  if (!ids.length || ids.some(id => /\D/.test(id))) throw new DockerError(`Cannot find the user ID of ${name} in the image.`)
  return Math.min(...ids.map(Number))
}

export async function remove(container: string) {
  const signal = AbortSignal.timeout(30_000)
  while (!signal.aborted) {
    try {
      await docker(['rm', '--force', '--volumes', container], { signal })
      return
    } catch (error) {
      // A terminal that closes sends SIGHUP more than once. One can still end docker before it has a group of its own.
      // Two runs can also find the same abandoned container. With --force, removal succeeds once it is gone.
      const again = error instanceof Interrupted ||
        (error instanceof DockerError && error.message.endsWith(`removal of container ${container} is already in progress`))
      if (!again) break
      await setTimeout(100)
    }
  }
  console.error(`Docker did not remove a container. Do it with: docker rm --force --volumes ${container}`)
}

export async function checkDocker(signal: AbortSignal) {
  const wanted = process.platform === 'darwin' ? 'Docker Desktop 4.103 or newer' : 'Docker'
  let name: string
  try {
    name = await docker(['version', '--format', '{{.Server.Platform.Name}}'], { signal })
  } catch (error) {
    signal.throwIfAborted()
    throw new CannotBegin(`Docker does not answer. Open ${wanted}, and run this again.\n${(error as Error).message}`, { cause: error })
  }
  const version = /^Docker Desktop (\d+\.\d+)/.exec(name)?.[1] ?? '0'
  if (process.platform === 'darwin' && version.localeCompare('4.103', 'en', { numeric: true }) < 0) {
    throw new CannotBegin(`vostride needs ${wanted}, and this is ${name || 'another one'}.`)
  }
}

// Resolve the tag for each run. Only the image ID is safe to reuse across launches.
export type Image = { id: string; volumes: string[]; locations?: Promise<string[]>; account?: Promise<string> }
const images = new Map<string, Image>()

async function inspectImage(name: string, signal: AbortSignal): Promise<Image> {
  // Docker omits Volumes when an image declares none.
  const format = '[{{json .Id}},{{json (index .Config "Volumes")}}]'
  const [id, declared]: [string, object | null] = JSON.parse(await docker(['image', 'inspect', '--format', format, name], { signal }))
  // An image can say /app/ or data. Docker mounts these at /app and /data.
  const image = { id, volumes: Object.keys(declared ?? {}).map(path => posix.resolve('/', path)) }
  images.set(id, image)
  return image
}

export async function imageInfo(image: string, signal: AbortSignal) {
  return images.get(image) ?? await inspectImage(image, signal)
}

export async function findImage(name: string, signal: AbortSignal, say: (line: string) => void) {
  const find = async () => (await inspectImage(name, signal)).id
  try {
    return await find()
  } catch {
    signal.throwIfAborted()
  }
  say(`Getting the image ${name}`)
  try {
    await docker(['pull', '--quiet', name], { signal, seconds: 600 })
    return await find()
  } catch (error) {
    signal.throwIfAborted()
    throw new CannotBegin(`Docker cannot get the image ${name}.\n${(error as Error).message}`, { cause: error })
  }
}
