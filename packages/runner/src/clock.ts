// The one place that knows the time of a run. A test hands in its own
export type Clock = { elapsedMs(): number; signal: AbortSignal }

// Counted from the start of the process, so that loading the code is part of the ten minutes
export function startClock(stop: AbortSignal, minutes = 10): Clock {
  const left = Math.max(0, Math.round(minutes * 60_000 - performance.now()))
  return { elapsedMs: () => Math.round(performance.now()), signal: AbortSignal.any([stop, AbortSignal.timeout(left)]) }
}
