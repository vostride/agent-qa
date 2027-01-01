import { once } from 'node:events'
import { aborted } from 'node:util'
import { read, step } from '@vostride/protocol/extension'
import { codes, talk, type Handler, type Peer, type TalkError } from '@vostride/protocol/talk'
import { diagnostic, hidePrivate, sensitive } from '../inputs.ts'
import { spawnDocker } from '../rooms/docker.ts'

export const program = '/mnt'
type Options = {
  container: string, name: string, host?: string, handlers?: Handler[], signal: AbortSignal,
  environment: Record<string, string>, privateValues?: Set<string>
  // The words before what went wrong.
  failed?: string
}

// One process for each extension. Messages go through a stream of their own, and what it prints goes to stderr.
export function startExtension({
  container, name, host, handlers, signal, environment, privateValues = new Set<string>(), failed = `The extension “${name}” failed.`,
}: Options) {
  const variables = Object.entries({ ...environment, NODE_OPTIONS: '', TZ: 'UTC' }).flatMap(([key, value]) => ['--env', `${key}=${value}`])
  const child = spawnDocker(['exec', '--interactive', ...variables, container, '/bin/sh', '-c', 'exec "$@" 3>&1 1>&2', 'sh',
    '/usr/local/bin/node', '--random-seed=1', '--enable-source-maps', `${program}/host.mjs`, `${program}/extension.mjs`, host ?? ''], undefined, true)
  let said = ''
  child.stderr.setEncoding('utf8').on('data', (text: string) => { said = (said + text).slice(-2000) })
  let status: string | undefined
  const ended = (async () => {
    try {
      const [code, by] = await once(child, 'close')
      status = by ? `It ended with ${by}.` : `It has ended with exit code ${code}.`
    } catch (error) {
      status = (error as Error).message
    }
  })()
  // A service can print a step's input later, when it answers another request.
  function failure(why: string) {
    const message = diagnostic(hidePrivate(why, privateValues), environment)
    return `${failed} ${message}`.trim()
  }
  const last = () => `${status} ${said.trim()}`
  const peer = talk({ input: child.stdout, output: child.stdin, handlers })

  const within = (seconds: number, stop = signal): Peer['call'] => async (method, params) => {
    if (method.method === read.method || method.method === step.method) {
      const { input } = read.params.parse(params)
      for (const [key, value] of Object.entries(input)) if (value && sensitive(key)) privateValues.add(value)
    }
    const limit = AbortSignal.any([stop, AbortSignal.timeout(seconds * 1000)])
    try {
      return await peer.call(method, params, limit)
    } catch (error) {
      const { code: reason, message } = error as TalkError
      // A closed stream can precede the process's last lines, or the process can stay alive.
      if (reason === codes.closed) await Promise.race([ended, aborted(limit, child)])
      stop.throwIfAborted()
      const why = limit.aborted ? `It did not answer within ${seconds} seconds`
        : reason === codes.closed ? last() : message.replace(`${method.method}: `, '')
      throw new Error(failure(why), { cause: error })
    }
  }
  return {
    within,
    problem: (why: string) => failure(why + ' ' + said.trim()),
    ended: () => status === undefined ? undefined : failure(last()),
    async finish() {
      if (status) return failure(last())
      // On EOF the host finishes the current turn and exits. Its container stays for the copy.
      child.stdin.end()
      const limit = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      await Promise.race([ended, aborted(limit, child)])
      signal.throwIfAborted()
      if (!status) return failure('It did not finish within 10 seconds.')
      if (child.exitCode !== 0) return failure(last())
    },
    async [Symbol.asyncDispose]() {
      child.kill('SIGKILL')
      await Promise.all([peer.close(), ended])
    },
  }
}
export type Process = ReturnType<typeof startExtension>
