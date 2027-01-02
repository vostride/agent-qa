import { once } from 'node:events'
import { aborted } from 'node:util'
import { exec, load, log, openCalls, read, step, uncaught } from '@vostride/protocol/extension'
import { codes, talk, type Handler, type Peer, type TalkError } from '@vostride/protocol/talk'
import { diagnostic, hidePrivate, sensitive } from '../inputs.ts'
import { remove, spawnDocker } from '../rooms/docker.ts'

export const program = '/mnt'
export const limits = { bytes: 8 * 1024 ** 2, calls: openCalls }
export class CallbackError extends Error {}
type Options = {
  container: string, name: string, host?: string, handlers?: Handler[], role?: 'test' | 'after', signal: AbortSignal,
  environment: Record<string, string>, privateValues?: Set<string>
  // The words before what went wrong.
  failed?: string
}

// An error begins with what went wrong and ends with its line. Of the output only the end counts.
function excerpt(text: string, start: number) {
  const clean = text.trim()
  if (clean.length <= start + 2000) return clean
  return [clean.slice(0, start), clean.slice(-2000)].filter(Boolean).join(' … ').toWellFormed()
}

// Cutting first can lose the name of a private header while keeping its value.
export function detail(text: string, environment: Record<string, string>, privateValues: ReadonlySet<string>, kind: 'message' | 'log' | 'crash' = 'log') {
  const clean = diagnostic(hidePrivate(text, privateValues), environment)
  if (kind === 'message') return excerpt(clean, 8000)
  const at = kind === 'crash' ? clean.lastIndexOf(uncaught) : -1
  if (at < 0) return excerpt(clean, 0)
  return [excerpt(clean.slice(at + uncaught.length), 8000), excerpt(clean.slice(0, at), 0)].filter(Boolean).join(' ')
}

// One process for each extension. Messages go through a stream of their own, and what it prints goes to stderr.
export function startExtension({
  container, name, host, handlers, role, signal, environment, privateValues = new Set<string>(), failed = `The extension “${name}” failed.`,
}: Options) {
  const variables = Object.entries({ ...environment, NODE_OPTIONS: '', TZ: 'UTC' }).flatMap(([key, value]) => ['--env', `${key}=${value}`])
  // In a test made-up data is the same each time. After a run the same random name could replace the report before.
  const seed = role === 'after' ? [] : ['--random-seed=1']
  const child = spawnDocker(['exec', '--interactive', ...variables, container, '/bin/sh', '-c', 'exec "$@" 3>&1 1>&2', 'sh',
    '/usr/local/bin/node', ...seed, '--enable-source-maps', `${program}/host.mjs`, `${program}/extension.mjs`, host ?? '', role ?? ''], undefined, true)
  let status: string | undefined
  let removing: Promise<void> | undefined
  let loaded = false
  let said = ''
  let bytes = 0
  // Killing docker exec alone leaves the program and its children running.
  function stop(why: string) {
    if (removing) return
    status = why
    said = ''
    child.kill('SIGKILL')
    removing = remove(container)
    void peer.close()
  }
  const peer = talk({
    input: child.stdout, output: child.stdin, handlers, limits, onInvalid: stop,
    tell: error => error instanceof CallbackError ? error.message : 'Internal error',
    allow: method => loaded && (role === 'test' ? method === log.method || method === exec.method : role === 'after' && method === 'http'),
  })
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    if (removing) return
    bytes += Buffer.byteLength(text)
    if (bytes > limits.bytes) return stop('It printed more than 8 MB.')
    said += text
  })
  const ended = (async () => {
    try {
      const [code, by] = await once(child, 'close')
      status ??= by ? `It ended with ${by}.` : `It has ended with exit code ${code}.`
    } catch (error) {
      status ??= (error as Error).message
    }
  })()
  // A service can print a step's input later, when it answers another request.
  function failure(why: string, output = '') {
    const message = detail(why, environment, privateValues, 'message')
    const log = detail(output, environment, privateValues, child.exitCode === 1 ? 'crash' : 'log')
    return `${failed} ${message} ${log}`.trim()
  }
  const problem = (why: string) => failure(why, said)

  const within = (seconds: number, until = signal, timeout?: AbortSignal): Peer['call'] => async (method, params) => {
    until.throwIfAborted()
    if (status) throw new Error(problem(status))
    if (method.method === read.method || method.method === step.method) {
      const { input } = read.params.parse(params)
      for (const [key, value] of Object.entries(input)) if (value && sensitive(key)) privateValues.add(value)
    }
    const limit = AbortSignal.any([until, timeout ?? AbortSignal.timeout(seconds * 1000)])
    try {
      const answer = await peer.call(method, params, limit)
      if (method.method === load.method) loaded = true
      return answer
    } catch (error) {
      const { code: reason, message } = error as TalkError
      // A closed stream can precede the process's last lines, or the process can stay alive.
      if (reason === codes.closed && !status) await Promise.race([ended, aborted(limit, child)])
      until.throwIfAborted()
      if (limit.aborted) stop(`It did not answer within ${seconds} seconds.`)
      await removing
      throw new Error(status ? problem(status) : failure(message.replace(`${method.method}: `, '')), { cause: error })
    }
  }
  return {
    within, problem,
    ended: () => status === undefined ? undefined : problem(status),
    async finish() {
      if (status) return problem(status)
      // On EOF the host finishes the current turn and exits. Its container stays for the copy.
      child.stdin.end()
      const limit = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      await Promise.race([ended, aborted(limit, child)])
      signal.throwIfAborted()
      if (!status) stop('It did not finish within 10 seconds.')
      if (removing || child.exitCode !== 0) return problem(status!)
    },
    async [Symbol.asyncDispose]() {
      child.kill('SIGKILL')
      await Promise.all([peer.close(), ended, removing])
    },
  }
}
export type Process = ReturnType<typeof startExtension>
