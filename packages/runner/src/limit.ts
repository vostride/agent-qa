import { addAbortListener } from 'node:events'
import { availableParallelism } from 'node:os'

type Turn = PromiseWithResolvers<void> & { size: number }
type Options = { exclusive?: boolean, signal?: AbortSignal }

// Runs only so many at once, in the order in which they come.
export function limit(most: number) {
  const waiting = new Set<Turn>()
  let free = most

  function advance() {
    for (const turn of waiting) {
      if (turn.size > free) break
      free -= turn.size
      waiting.delete(turn)
      turn.resolve()
    }
  }

  return async function take<T>(work: () => Promise<T>, { exclusive, signal }: Options = {}) {
    signal?.throwIfAborted()
    const size = exclusive ? most : 1
    if (!waiting.size && size <= free) free -= size
    else {
      const turn = { ...Promise.withResolvers<void>(), size }
      waiting.add(turn)
      using _ = signal && addAbortListener(signal, () => {
        if (!waiting.delete(turn)) return
        turn.reject(signal.reason)
        advance()
      })
      await turn.promise
    }
    try {
      signal?.throwIfAborted()
      return await work()
    } finally {
      free += size
      advance()
    }
  }
}

// Cases and form variants in the same verification share a queue. Each ordinary case can use two cores.
const queues = new WeakMap<object, ReturnType<typeof limit>>()
export function playing(run: object) {
  return queues.getOrInsertComputed(run, () => limit(Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)))))
}
