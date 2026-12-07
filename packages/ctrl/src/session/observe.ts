import { withAbort } from '../abort.js'
import type { PlatformAdapter } from '../adapter/platform.js'
import { maskObservedTree, maskObservedValues } from '../mask-observation.js'
import { settle } from '../settle.js'
import type { CtrlObservation, CtrlObserveOptions } from './status.js'

// Best-effort: a failed screenshot is no screenshot.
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
  // Read before masking, with the very object settle returned: the adapter keys its trees on it.
  const fullTree = adapter.fullTreeOf?.(settled.state)
  const screenshot = options.screenshot
    ? await takeScreenshot(adapter, options.signal)
    : undefined
  return {
    id: nextId(),
    state: maskObservedValues(settled.state, options.secretRedactor),
    hash: settled.hash,
    settled: settled.settled,
    ...(screenshot !== undefined ? { screenshot } : {}),
    ...(fullTree !== undefined
      ? { fullTree: maskObservedTree(fullTree, options.secretRedactor) }
      : {}),
  }
}
