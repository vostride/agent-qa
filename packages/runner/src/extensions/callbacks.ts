import { exec, log, step } from '@vostride/protocol/extension'
import type { Command, Trace } from '@vostride/protocol/facts'
import { handle, type Peer } from '@vostride/protocol/talk'
import { elapsedMs } from '../clock.ts'
import { plain } from '../plain.ts'
import { command, lastLines } from '../rooms/command.ts'
import { CallbackError, type Process } from './process.ts'

export type Evidence = {
  trace: Trace, number: number
  add(event: { kind: 'command', attempt: string, command: Command }): Promise<void>
}

type App = { container(): string | undefined, keep(line: string): void, log(): string[], mask(text: string): string }
type Result = Awaited<ReturnType<typeof command>>

// Publish the final status once, in the same order in the trace and journal, even on cancellation.
export async function saveCommand({ trace, number, add }: Evidence, command: string, lines: string, result?: Result) {
  const item: Command = {
    id: crypto.randomUUID(), step: number, command, exitCode: result?.exitCode ?? null, lastLines: lines,
    ...result?.timedOut && { timedOut: true }, ...result?.leftovers && { leftovers: true },
  }
  ;(trace.commands ??= []).push(item)
  await add({ kind: 'command', attempt: trace.id, command: item })
}

// Each command has its own deadline. Count the handler's time only while no command is running.
function deadline(seconds: number) {
  const start = elapsedMs()
  const end = new AbortController()
  const expire = () => end.abort()
  let left = seconds * 1000
  let since = start
  let running = 0
  let timer = setTimeout(expire, left)
  return {
    signal: end.signal,
    pause() {
      const now = elapsedMs()
      if (now - start >= 60_000) throw new CallbackError('After one minute a handler cannot start another command.')
      if (!running++) {
        clearTimeout(timer)
        left -= now - since
      }
      return { [Symbol.dispose]() {
        if (!--running) {
          since = elapsedMs()
          timer = setTimeout(expire, left)
        }
      } }
    },
    [Symbol.dispose]() { clearTimeout(timer) },
  }
}

// A callback can run only in the extension and the call that received its id.
export function callbacks(app: App, signal: AbortSignal) {
  const active = new Map<string, (argv: string[], stop: AbortSignal) => Promise<string>>()
  function find(call: string) {
    const run = active.get(call)
    if (!run) throw new CallbackError('This extension call has ended.')
    return run
  }
  const handlers = [
    handle(exec, ({ call, command }, { signal }) => find(call)(command, signal)),
    handle(log, ({ call }) => {
      find(call)
      return app.log()
    }),
  ]

  const call = (part: Process, evidence?: Evidence): Peer['call'] => async (method, params) => {
    const id = crypto.randomUUID()
    const isStep = method.method === step.method
    const pending = new Set<Promise<string>>()
    let trouble: unknown
    using clock = deadline(30)

    async function run(argv: string[], stop: AbortSignal) {
      const container = app.container()
      if (!container) throw new CallbackError('The app is not running.')
      using _ = clock.pause()
      const shown = argv.map(word => {
        const masked = app.mask(word)
        return /^[\w./:@+-]+$/.test(masked) ? masked : JSON.stringify(masked)
      }).join(' ')
      let result: Result | undefined
      let lines = ''
      try {
        result = await command({ container, argv, signal: AbortSignal.any([signal, stop]) })
        // A header or password can start before the cut.
        lines = lastLines(app.mask(result.stdout), app.mask(result.stderr))
        if (isStep && result.output) {
          for (const line of plain(result.output).replace(/\n$/, '').split('\n')) app.keep(line)
        }
      } finally {
        if (isStep && evidence) await saveCommand(evidence, shown, lines, result)
      }
      if (result.exitCode !== 0) {
        const why = result.timedOut ? 'timed out after 30 seconds' : 'ended with exit code ' + result.exitCode
        throw new CallbackError(`“${shown}” ${why}.` + (lines && '\n' + lines))
      }
      return result.stdout
    }

    active.set(id, (argv, stop) => {
      const job = run(argv, stop)
      pending.add(job)
      void job.then(() => pending.delete(job), error => {
        pending.delete(job)
        // An extension that ends during its command says why itself.
        if (!(error instanceof CallbackError) && !stop.aborted) trouble ??= error
      })
      return job
    })
    const use = part.within(30, signal, clock.signal)
    const [reply] = await Promise.allSettled([use(method, Object.assign({}, params, { call: id }))])
    active.delete(id)
    // A lost reply can close the pipe before the command has been reaped and saved.
    await Promise.allSettled(pending)
    if (trouble) throw trouble
    if (reply.status === 'rejected') throw reply.reason
    return reply.value
  }
  return { handlers, call }
}
