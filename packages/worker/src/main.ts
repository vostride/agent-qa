import { addAbortListener } from 'node:events'
import { start } from '@vostride/engine/context'
import { handle, talk } from '@vostride/protocol/talk'
import { acting, begin, end, late, look, prepare, read, step, type Begin } from '@vostride/protocol/worker'
import { execute } from './execute.ts'

const shutdown = new AbortController()
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => shutdown.abort())
await using browser = await start(shutdown.signal)
const attempts = new Map<string, ReturnType<typeof open>>()

function open(settings: Begin) {
  const stop = new AbortController()
  const client = execute(browser, settings, stop.signal)
  const pending = new Map<string, Promise<void>>()

  // Reserve both places together for sign-in. Otherwise only calls by the same person wait for one another.
  async function order<T>(people: string[], signal: AbortSignal, run: (worker: typeof client, until: AbortSignal) => Promise<T>) {
    stop.signal.throwIfAborted()
    if (people.some(as => !Object.hasOwn(settings.people, as))) throw new Error('Unknown person')
    const previous = people.map(as => pending.get(as))
    const next = Promise.withResolvers<void>()
    for (const as of people) pending.set(as, next.promise)
    // A cancelled call may already have sent input. Stop this attempt, including its queued work.
    using _ = addAbortListener(signal, () => stop.abort())
    try {
      await Promise.all(previous)
      stop.signal.throwIfAborted()
      const result = await run(client, stop.signal)
      stop.signal.throwIfAborted()
      return result
    } finally {
      for (const as of people) if (pending.get(as) === next.promise) pending.delete(as)
      next.resolve()
    }
  }

  function signIn(people: string[], signal: AbortSignal) {
    return order(people, signal, async worker => {
      try {
        await Promise.all(people.map(worker.client))
        return {}
      } catch (error) {
        // Neither person can start a queued action after the other's sign-in failed.
        stop.abort()
        throw error
      }
    })
  }

  async function close() {
    stop.abort()
    await Promise.all(pending.values())
    await client.close()
    attempts.delete(settings.attempt.id)
  }
  let closing: Promise<void> | undefined
  return { order, signIn, close: () => closing ??= close() }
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
    handle(prepare, ({ attempt, people }, { signal }) => current(attempt).signIn(people, signal)),
    handle(step, ({ attempt, step, privateInput, timed, twice }, { signal }) => {
      if (!('as' in step)) throw new Error('Only the runner can change builds')
      const { as } = step
      return current(attempt).order([as], signal, (worker, until) =>
        worker.step(step, privateInput, timed ? () => runner.call(acting, { attempt, as }, until) : undefined, twice))
    }),
    handle(late, ({ attempt, inputs }, { signal }) => current(attempt).order([inputs[0]!.step.as], signal, worker => worker.late(inputs))),
    handle(look, (input, { signal }) => current(input.attempt).order([input.as], signal, worker => worker.look(input))),
    handle(read, (input, { signal }) => current(input.attempt).order([input.reading.as], signal, worker => worker.read(input))),
    handle(end, async ({ attempt }) => {
      await current(attempt).close()
      return {}
    }),
  ],
})
await runner.closed
await Promise.all(attempts.values().map(attempt => attempt.close()))
