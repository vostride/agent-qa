import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import { CannotBegin } from '../cannot-begin.ts'

export class DockerError extends Error {}

// `docker create` puts these into every container if the settings of the Docker client name a proxy, password included
const proxies = ['ALL_PROXY', 'FTP_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'].flatMap((name) => [name, name.toLowerCase()])
export const withoutProxies = proxies.flatMap((name) => ['--env', name])

export function spawnDocker(args: string[], signal?: AbortSignal, pipe = false) {
  const child = spawn('docker', args, {
    stdio: 'pipe',
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !proxies.includes(name))),
    // In a group of its own, or Ctrl+C would end it in the middle of cleaning up
    detached: true,
    signal,
  })
  if (!pipe) child.stdin.end()
  return child
}

export async function docker(args: string[], { signal, seconds = 60 }: { signal?: AbortSignal; seconds?: number } = {}) {
  const limit = AbortSignal.timeout(seconds * 1000)
  const child = spawnDocker(args, signal ? AbortSignal.any([signal, limit]) : limit)
  try {
    const [output, problem, [exitCode]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')])
    if (exitCode === 0) return output.trim()
    throw new DockerError(problem.trim() || `docker ${args[0]} ended with exit code ${exitCode}`)
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof DockerError) throw error
    if (limit.aborted) throw new DockerError(`docker ${args[0]} did not answer within ${seconds} seconds`)
    throw new DockerError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'There is no command docker' : String(error))
  }
}

export async function remove(container: string) {
  try {
    await docker(['rm', '--force', '--volumes', container], { seconds: 30 })
  } catch {
    console.error(`Docker did not remove a container. Do it with: docker rm --force --volumes ${container}`)
  }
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

export async function findImage(name: string, signal: AbortSignal, say: (line: string) => void) {
  const find = () => docker(['image', 'inspect', '--format', '{{.Id}}', name], { signal })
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
