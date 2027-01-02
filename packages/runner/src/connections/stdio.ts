import { addAbortListener, once } from 'node:events'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { setTimeout } from 'node:timers/promises'
import { hideSecrets } from '../inputs.ts'
import { plain } from '../plain.ts'
import { docker, DockerError, remove, spawnDocker, userId } from '../rooms/docker.ts'
import { options } from '../rooms/holder.ts'
import { reap } from '../rooms/owner.ts'

// The image belongs to somebody else. Its digest or ID says exactly which one was approved. The environment is private.
type Connection = { image: string, args: string[], environment: Record<string, string> }
type Server = { input: Writable, output: Readable, problem(): string | undefined } & AsyncDisposable

const pinned = /^(?:[^\s@-][^\s@]*@)?sha256:[\da-f]{64}$/
const keptCharacters = 64 * 1024

// Docker shows the variables and the command of a container to everybody who can ask it. So private variables come through
// the pipe, a line for each and then an empty one. `read` takes nothing beyond its line. The rest is for the program.
// Keep the assignments in the shell until the last read, which could otherwise overwrite an exported variable.
const bootstrap = `set -e
set -- '' "$@"
while IFS= read -r vostride || exit; [ "$vostride" ]; do
  set -- "$(printf '%b.' "$vostride")" "$@"
done
while [ "$1" ]; do
  export "\${1%.}"
  shift
done
shift
exec "$@"`
const unusual = /[^ -[\]-~]/g
const octal = (byte: string) => '\\0' + byte.charCodeAt(0).toString(8).padStart(3, '0')
const encoded = (text: string) => Buffer.from(text).toString('latin1').replaceAll(unusual, octal) + '\n'

async function configuration(image: string, signal: AbortSignal) {
  if (!pinned.test(image)) throw new Error(`Name the image ${image} with its digest, such as manual@sha256:…, or by its ID.`)
  try {
    const config: { Entrypoint?: string[], Cmd?: string[], User?: string } | null =
      JSON.parse(await docker(['image', 'inspect', '--format', '{{json .Config}}', image], { signal }))
    return { entry: config?.Entrypoint ?? [], command: config?.Cmd ?? [], user: config?.User ?? '' }
  } catch (error) {
    if (!(error instanceof DockerError) || !/no such image/i.test(error.message)) throw error
    throw new Error(`The image ${image} is not on this computer. Pull or load it first. vostride does not fetch it.`, { cause: error })
  }
}

// Docker's init is there before the program, and so are our shell and what that has just ended. `docker top` shows
// each process in one line, with single spaces.
const before = ['/sbin/docker-init ', '/bin/sh -c ' + bootstrap.replaceAll(/\s+/g, ' '), '[']
async function running(id: string, signal: AbortSignal) {
  try {
    const processes = await docker(['top', id, '-o', 'pid,args'], { signal })
    const commands = processes.split('\n').slice(1).map(row => row.replace(/^\d+ +/, ''))
    return commands.length > 1 && commands.some(command => !before.some(start => command.startsWith(start)))
  } catch (error) {
    // Docker refuses while the container isn't running.
    if (error instanceof DockerError) return false
    throw error
  }
}

// A setting can contain a whole header or just its prefix, such as “Authorization: Bearer”.
// Match both the setting and the server's credentials on the original text before hiding either.
function masked(text: string, secrets: Set<string>) {
  const shown = text.split('')
  function hide(value: string, at: number) {
    shown.fill('\0', at, at + value.length)
    return value
  }
  hideSecrets(text, {}, hide)
  for (const value of secrets) text.replaceAll(value, hide)
  return shown.join('').replaceAll(/\0+/g, '[private]')
}

// Keeps the last of what a server prints beside the protocol, for the sentence that says how it ended.
function follow(child: ReturnType<typeof spawnDocker>, secrets: Set<string>) {
  let status: string | undefined
  let said = ''
  let cut = false
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    said += text
    cut ||= said.length > keptCharacters
    said = said.slice(-keptCharacters)
  })
  // Without a listener, writing to a server that has ended would end the runner too.
  child.stdin.on('error', () => {})
  const ended = (async () => {
    try {
      const [[code, by]] = await Promise.all([once(child, 'exit'), finished(child.stderr)])
      const why = code === 137 ? ', perhaps because it needed more than 512 MB of memory' : ''
      status = by ? 'was stopped' : `ended with exit code ${code}${why}`
    } catch (error) {
      status = `could not be followed. ${(error as Error).message}`
    }
  })()
  return {
    ended,
    missingShell: () => said.includes('exec /bin/sh failed: No such file'),
    problem() {
      if (!status) return
      // Half a line can hold half of a private value. The limit cuts the first line, and a client that is killed the last one.
      const start = cut ? said.indexOf('\n') + 1 || said.length : 0
      const end = child.signalCode ? said.lastIndexOf('\n') + 1 : said.length
      const message = masked(plain(said.slice(start, end)), secrets)
      return `The server ${status}. ${message.trim().slice(-2000).toWellFormed()}`.trim()
    },
  }
}

// Each launch has a container and a pipe of its own, and the signal stops it at any time, not only until it has started.
// Whatever ends before the program is running is a launch that failed. An end after that is the server's own.
export function launcher({ image, args, environment }: Connection) {
  const variables = Object.entries(environment)
  // Servers can log a value directly or in JSON. A sign such as “/” is no secret.
  const secrets = new Set(variables
    .flatMap(([, value]) => [...plain(value).split('\n'), JSON.stringify(value).slice(1, -1)])
    .filter(text => /[\p{L}\p{N}]|.{6}/u.test(text)))

  return async function launch(signal: AbortSignal): Promise<Server> {
    signal.throwIfAborted()
    // A runner that was killed can have left a server behind, and nobody else may look for it here.
    const [flags, { entry, command, user }] = await Promise.all([
      options('connection', { id: 'server' }, signal), configuration(image, signal), reap(signal),
    ])
    const program = [...entry, ...args.length ? args : command]
    if (!program.length) throw new Error(`The image ${image} starts no program by itself. Name it in the arguments.`)
    const id = `vostride-${crypto.randomUUID()}`
    await using opened = new AsyncDisposableStack()
    opened.defer(() => remove(id))
    // Wait for create even on cancellation, so removal cannot overtake it.
    const create = (account: string) => docker([
      'create', '--name', id, ...flags, '--interactive', '--network', 'none', '--log-driver', 'none', '--no-healthcheck',
      '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m', '--pids-limit', '256', '--env', 'HOME=/tmp',
      '--user', account,
      ...(variables.length ? ['--entrypoint', '/bin/sh', image, '-c', bootstrap, 'sh', ...program] : [image, ...args]),
    ])
    const name = user.split(':')[0]!
    const root = !name || name === 'root' || Number(name) === 0
    await create(root ? '1000:1000' : user)
    // A named account can also have UID zero. Docker fixes the account at creation.
    if (!root && !/^\d+$/.test(name) && await userId(id, name, signal) === 0) {
      await remove(id)
      signal.throwIfAborted()
      await create('1000:1000')
    }
    signal.throwIfAborted()

    const child = spawnDocker(['start', '--attach', '--interactive', id], undefined, true)
    const { ended, problem, missingShell } = follow(child, secrets)
    opened.defer(async () => {
      // Docker would pass any other signal on to the server.
      child.kill('SIGKILL')
      await ended
    })
    // It ends only when `problem` can say why.
    const output = new PassThrough()
    void pipeline(child.stdout, async function* (chunks: AsyncIterable<Buffer>) { yield* chunks; await ended }, output).catch(() => {})
    if (variables.length) child.stdin.write(variables.map(([name, value]) => encoded(`${name}=${value}`)).join('') + '\n')

    const limit = AbortSignal.timeout(60_000)
    const until = AbortSignal.any([signal, limit])
    try {
      while (!await running(id, until)) {
        const failed = problem()
        if (failed && variables.length && missingShell()) {
          throw new Error(`The image ${image} has no /bin/sh, which hands over the variables. Use an image with one or leave them out.`)
        }
        if (failed) throw new Error(failed)
        await Promise.race([ended, setTimeout(50, undefined, { signal: until })])
      }
    } catch (error) {
      signal.throwIfAborted()
      if (limit.aborted) throw new Error('The server did not start within 60 seconds.', { cause: error })
      throw error
    }

    const resources = opened.move()
    let closing: Promise<void> | undefined
    const close = () => closing ??= resources.disposeAsync()
    resources.use(addAbortListener(signal, close))
    void ended.then(close)
    return { input: child.stdin, output, problem, [Symbol.asyncDispose]: close }
  }
}
