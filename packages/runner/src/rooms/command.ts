import { addAbortListener } from 'node:events'
import { PassThrough } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { docker, DockerError } from './docker.ts'

type Request = { container: string; signal: AbortSignal } & (
  | { argv: readonly string[]; script?: never }
  | { script: string; argv?: never }
)
type End = { exitCode: number | null; timedOut: boolean; leftovers: boolean }

const limit = 8 * 1024 ** 2

// Runs on the image's Node. Keep the tail even if a command writes continuously.
async function supervise(bytes: number) {
  const { execFileSync, spawn } = await import('node:child_process')
  const { once } = await import('node:events')
  const { closeSync, constants, openSync, readFileSync, rmSync } = await import('node:fs')
  const { Socket } = await import('node:net')
  const { constants: { signals } } = await import('node:os')
  const { createInterface } = await import('node:readline')
  const { setTimeout } = await import('node:timers/promises')

  function tail() {
    const data = Buffer.allocUnsafe(bytes)
    let end = 0
    let full = false
    return {
      keep(chunk: Buffer) {
        const copied = chunk.copy(data, end)
        end += copied
        if (end === bytes) {
          full = true
          end = chunk.copy(data, 0, copied)
        }
      },
      read() {
        if (!full) return data.subarray(0, end)
        const kept = Buffer.concat([data.subarray(end), data.subarray(0, end)])
        // A wrap can cut through a UTF-8 character.
        return kept.subarray(kept.findIndex(byte => (byte & 0xc0) !== 0x80))
      },
    }
  }

  // Docker's init runs a second time as a subreaper just for this command.
  // Even children which start a new session and clear their environment end up
  // beside us when their parent exits. The app's children never do.
  const init = process.ppid
  function adopted() {
    const children = readFileSync(`/proc/${init}/task/${init}/children`, 'utf8').trim().split(/\s+/).map(Number)
    if (init === 1 || process.ppid !== init || !children.includes(process.pid)) throw Error('Lost the command’s supervisor.')
    return children.filter(pid => pid !== process.pid)
  }

  const [line] = await once(createInterface({ input: process.stdin }), 'line')
  const [program, ...args]: [string, ...string[]] = JSON.parse(line)
  adopted()
  const stdout = tail()
  const stderr = tail()
  const output = tail()
  const result: End = { exitCode: null, timedOut: false, leftovers: false }

  // Node would give the command sockets. A script that opens its output again,
  // such as `tee /dev/stderr`, needs a pipe like the one it gets from a shell.
  function pipe(log: typeof output) {
    const path = `/tmp/command-${process.pid}`
    execFileSync('mkfifo', [path], { env: { PATH: '/usr/bin:/bin' } })
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const write = openSync(path, 'w')
    rmSync(path)
    const stream = new Socket({ fd, readable: true, writable: false })
    // Count bytes after replacing invalid input, and join only complete characters.
    stream.setEncoding('utf8').on('data', (text: string) => {
      const chunk = Buffer.from(text)
      log.keep(chunk)
      output.keep(chunk)
    })
    return { write, closed: once(stream, 'close') }
  }
  const pipes = [pipe(stdout), pipe(stderr)]
  const child = spawn(program, args, { detached: true, stdio: ['ignore', ...pipes.map(({ write }) => write)] })
  for (const { write } of pipes) closeSync(write)
  try {
    await once(child, 'spawn')
  } catch (error) {
    const failure = error as NodeJS.ErrnoException
    const message = Buffer.from(failure.message + '\n')
    stderr.keep(message)
    output.keep(message)
    result.exitCode = failure.code === 'ENOENT' ? 127 : 126
  }

  if (result.exitCode === null) {
    const stop = () => child.kill('SIGKILL')
    const deadline = AbortSignal.timeout(30_000)
    deadline.addEventListener('abort', () => { result.timedOut = stop() })
    if (process.stdin.readableEnded) stop()
    else process.stdin.once('end', stop)
    const [code, signal] = await once(child, 'exit')
    process.stdin.off('end', stop)
    if (!result.timedOut) result.exitCode = code ?? 128 + signals[signal as NodeJS.Signals]

    // A helper can end just after the command and still pass on its output, like
    // the tee in `exec > >(tee log)`. End what is still there a second later. Killing
    // one generation can put another in its place, so check again each time.
    const grace = AbortSignal.timeout(1000)
    const cleanup = AbortSignal.timeout(3000)
    for (let pids = adopted(); pids.length; pids = adopted()) {
      const over = grace.aborted || deadline.aborted || process.stdin.readableEnded
      for (const pid of over ? pids : []) {
        try {
          process.kill(pid, 'SIGKILL')
          result.leftovers = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
      }
      await setTimeout(5, undefined, { signal: cleanup })
    }
    await Promise.all(pipes.map(({ closed }) => closed))
  }
  const streams = [stdout.read(), stderr.read(), output.read()]
  process.stdout.write(JSON.stringify({ ...result, sizes: streams.map(data => data.length) }) + '\n')
  // Wait for the runner to close the pipe. Otherwise a short command can
  // finish before Docker has accepted the end of its input.
  if (!process.stdin.readableEnded) await once(process.stdin, 'end')
  for (const data of streams) process.stdout.write(data)
}

// When Node ends with an error, up to ten calls and the error's own fields follow its message.
function lines(text: string) {
  return text.slice(-4000).trimEnd().split('\n').slice(-20).join('\n')
}

export function lastLines(stdout: string, stderr: string) {
  return [lines(stdout), lines(stderr)].filter(Boolean).join('\n')
}

export async function command({ container, signal, argv, script }: Request) {
  signal.throwIfAborted()
  const input = new PassThrough()
  input.write(JSON.stringify(argv ?? ['/bin/sh', '-c', script]) + '\n')
  // Closing the control pipe stops the command inside Docker. Wait for its
  // reply before returning, since stopping the client alone leaves it running.
  const finish = () => { input.end() }
  using _ = addAbortListener(signal, finish)
  let reply = Buffer.alloc(0)
  try {
    await docker([
      'exec', '--interactive', '--env', 'NODE_OPTIONS=', '--workdir', '/app', container,
      '/sbin/docker-init', '-s', '--', 'node', '--input-type=module', '--eval', `await (${supervise})(${limit})`,
    ], {
      input,
      seconds: 40,
      async receive(stream) {
        stream.once('data', finish)
        try { reply = await buffer(stream) } finally { finish() }
      },
    })
    const end = reply.indexOf(10)
    const { exitCode, timedOut, leftovers, sizes }: End & { sizes: [number, number, number] } =
      JSON.parse(reply.toString('utf8', 0, end))
    const [out, err, both] = sizes
    const start = end + 1
    if (start + out + err + both !== reply.length) throw new DockerError('Incomplete command output.')
    const stdout = reply.toString('utf8', start, start + out)
    const stderr = reply.toString('utf8', start + out, start + out + err)
    const output = reply.toString('utf8', start + out + err)
    return { stdout, stderr, output, exitCode, timedOut, leftovers, lastLines: lastLines(stdout, stderr) }
  } catch (error) {
    throw new DockerError('Could not follow the command to its end.', { cause: error })
  } finally {
    signal.throwIfAborted()
  }
}
