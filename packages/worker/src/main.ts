import { addAbortListener } from 'node:events'
import { start } from '@vostride/engine/context'
import { handle, talk } from '@vostride/protocol/talk'
import { begin, end, look, read, step, type Begin } from '@vostride/protocol/worker'
import { execute } from './execute.ts'

const shutdown = new AbortController()
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => shutdown.abort())
await using browser = await start(shutdown.signal)
const attempts = new Map<string, ReturnType<typeof open>>()

function open(settings: Begin) {
  const stop = new AbortController()
  const client = execute(browser, settings, stop.signal)
  let pending = Promise.resolve()

  // A cancelled call may already have sent input. Stop this attempt, including its queued work.
  async function order<T>(signal: AbortSignal, run: (worker: typeof client) => Promise<T>) {
    const previous = pending
    const next = Promise.withResolvers<void>()
    pending = next.promise
    using _ = addAbortListener(signal, () => stop.abort())
    try {
      await previous
      stop.signal.throwIfAborted()
      const result = await run(client)
      stop.signal.throwIfAborted()
      return result
    } finally {
      next.resolve()
    }
  }

  async function close() {
    stop.abort()
    await pending
    await client.close()
    attempts.delete(settings.attempt.id)
  }
  return { order, close }
}

function current(id: string) {
  const attempt = attempts.get(id)
  if (!attempt) throw new Error('Unknown attempt')
  return attempt
}

const runner = talk({
  input: process.stdin, output: process.stdout, signal: shutdown.signal,
  handlers: [
    handle(begin, settings => {
      if (attempts.has(settings.attempt.id)) throw new Error('Duplicate attempt')
      attempts.set(settings.attempt.id, open(settings))
      return {}
    }),
    handle(step, ({ attempt, step, privateInput }, { signal }) => current(attempt).order(signal, worker => worker.step(step, privateInput))),
    handle(look, (input, { signal }) => current(input.attempt).order(signal, worker => worker.look(input))),
    handle(read, (input, { signal }) => current(input.attempt).order(signal, worker => worker.read(input))),
    handle(end, async ({ attempt }) => {
      await current(attempt).close()
      return {}
    }),
  ],
})
await runner.closed
await Promise.all(attempts.values().map(attempt => attempt.close()))
