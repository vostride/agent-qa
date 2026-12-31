// The one place that knows the time of a run. A test hands in its own
export type Clock = { elapsedMs(): number; signal: AbortSignal }
const limit = 10 * 60_000

export const elapsedMs = () => performance.now()
export const epochMs = () => Temporal.Now.instant().epochMilliseconds

export function secondsLeft(clock: Clock) {
  return Math.max(0, (limit - clock.elapsedMs()) / 1000)
}

export function interruption(signal: AbortSignal): 'stopped' | 'out of time' | undefined {
  if (signal.aborted) return signal.reason?.name === 'TimeoutError' ? 'out of time' : 'stopped'
}

// Counted from the start of the process, so that loading the code is part of the ten minutes
export function startClock(stop: AbortSignal): Clock {
  const left = Math.max(0, Math.round(limit - elapsedMs()))
  return { elapsedMs: () => Math.round(elapsedMs()), signal: AbortSignal.any([stop, AbortSignal.timeout(left)]) }
}
