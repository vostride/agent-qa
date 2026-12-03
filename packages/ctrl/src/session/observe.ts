import { withAbort } from '../abort.js'
import type { PlatformAdapter } from '../adapter/platform.js'
import { settle } from '../settle.js'
import type { CtrlObservation, CtrlObserveOptions } from './status.js'

// Best-effort, as the loop has always taken it: a failed screenshot is no screenshot.
export async function takeScreenshot(
  adapter: PlatformAdapter,
  signal: AbortSignal | undefined,
): Promise<Buffer | undefined> {
  if (!adapter.screenshot) return undefined
  try {
    return await withAbort(adapter.screenshot(), signal)
  } catch {
    return undefined
  }
}

// Settle's inner polls take no id: the id is drawn only once an observation is returned.
export async function observe(
  adapter: PlatformAdapter,
  options: CtrlObserveOptions,
  nextId: () => string,
): Promise<CtrlObservation> {
  const settled = await settle(() => withAbort(adapter.observe(), options.signal), {
    maxPolls: options.settle?.maxPolls ?? 0,
    intervalMs: options.settle?.intervalMs ?? 0,
    deadline: options.deadline ?? 0,
    signal: options.signal,
  })
  const screenshot = options.screenshot
    ? await takeScreenshot(adapter, options.signal)
    : undefined
  return {
    id: nextId(),
    state: settled.state,
    hash: settled.hash,
    settled: settled.settled,
    ...(screenshot !== undefined ? { screenshot } : {}),
  }
}
