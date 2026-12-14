// At most one capture in flight; a tick during a pending capture is skipped, never queued.

import type { LiveFrame } from '@vostride/agent-qa-schema'
import { imageSizeOf } from '../image-size.js'
import type { LiveStreamCapability, PlatformAdapter } from './platform.js'

/**
 * The timer a snapshot stream runs on. `schedule(delayMs, fn)` arms a one-shot for the next still
 * and returns its cancel handle; `now()` stamps each frame. The default wraps setTimeout, unref'd
 * so it never keeps the process alive; a test passes a deterministic fake.
 */
export interface RunTimerPort {
  schedule(delayMs: number, fn: () => void): () => void
  now(): number
}

// Unref'd, so a pending grace never holds the process open; shared with the live-stream hub.
export function defaultLiveStreamTimer(): RunTimerPort {
  return {
    schedule(delayMs: number, fn: () => void): () => void {
      const handle = setTimeout(fn, delayMs) as unknown as { unref?: () => void }
      handle.unref?.()
      return () => clearTimeout(handle as unknown as ReturnType<typeof setTimeout>)
    },
    now: () => Date.now(),
  }
}

// One still a second, inside the viewer's freshness window.
export const LIVE_SNAPSHOT_INTERVAL_MS = 1_000
export const LIVE_KEEPALIVE_QUIET_MS = 2_000

export function createSnapshotLiveStream(input: {
  capture: () => Promise<Uint8Array | undefined>
  timer?: RunTimerPort
  intervalMs?: number
}): LiveStreamCapability {
  const timer = input.timer ?? defaultLiveStreamTimer()
  const intervalMs = input.intervalMs ?? LIVE_SNAPSHOT_INTERVAL_MS
  let seq = 0
  let emit: ((frame: LiveFrame) => void) | undefined
  let cancelTick: (() => void) | undefined
  let inFlight = false
  // Bumped on every start and stop, so a capture that resolves after a stop (or after a stop and a
  // fresh start) can tell it belongs to a watched interval that is already over.
  let generation = 0

  async function captureOnce(ownGeneration: number): Promise<void> {
    try {
      const bytes = await input.capture()
      if (bytes === undefined || bytes.byteLength === 0) return
      const onFrame = emit
      if (onFrame === undefined || ownGeneration !== generation) return
      const { width, height } = imageSizeOf(bytes)
      onFrame({
        id: ++seq,
        bytes,
        metadata: { width, height, timestamp: timer.now() },
        kind: 'snapshot',
      })
    } catch {
      // A failed capture emits nothing; the next tick tries again.
    } finally {
      inFlight = false
    }
  }

  function tick(): void {
    if (emit === undefined) return
    cancelTick = timer.schedule(intervalMs, tick)
    if (inFlight) return
    inFlight = true
    void captureOnce(generation)
  }

  return {
    kind: 'snapshot',
    async start(onFrame) {
      if (emit !== undefined) return
      emit = onFrame
      generation += 1
      tick()
    },
    async ack() {},
    async stop() {
      emit = undefined
      generation += 1
      const cancel = cancelTick
      cancelTick = undefined
      cancel?.()
    },
  }
}

/** What a run or an editor session registers with its hub: a stream, and what replaces it on a failed start. */
export type LiveStreamRegistration = {
  capability: LiveStreamCapability
  fallback?: LiveStreamCapability
}

// The adapter's own stream wins; a snapshot-only adapter gets no fallback, sparing `screenshot()`.
export function liveStreamFor(
  adapter: Pick<PlatformAdapter, 'liveStream' | 'screenshot'> | undefined,
  options: { timer?: RunTimerPort } = {},
): LiveStreamRegistration | undefined {
  if (adapter === undefined) return undefined
  const own = adapter.liveStream
  if (own?.kind === 'snapshot') return { capability: own }
  const screenshot = adapter.screenshot?.bind(adapter)
  const snapshot =
    screenshot === undefined
      ? undefined
      : createSnapshotLiveStream({
          capture: () => screenshot(),
          ...(options.timer === undefined ? {} : { timer: options.timer }),
        })
  if (own !== undefined) {
    return snapshot === undefined ? { capability: own } : { capability: own, fallback: snapshot }
  }
  return snapshot === undefined ? undefined : { capability: snapshot }
}
