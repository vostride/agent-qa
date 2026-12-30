import { availableParallelism } from 'node:os'

// Runs only so many at once, in the order in which they come.
export function limit(most: number) {
  const waiting: PromiseWithResolvers<void>[] = []
  let running = 0
  return async function take<T>(work: () => Promise<T>) {
    if (running < most) running++
    else {
      const turn = Promise.withResolvers<void>()
      waiting.push(turn)
      await turn.promise
    }
    try {
      return await work()
    } finally {
      const next = waiting.shift()
      if (next) next.resolve()
      else running--
    }
  }
}

// A case plays two apps side by side, and each may take a core of its own.
export const playing = limit(Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2))))
