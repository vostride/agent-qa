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

// The session completes the envelope and retains the observation under its next id.
export type IssueObservation = (
  observation: Omit<
    CtrlObservation,
    'id' | 'capturedAt' | 'refMode' | 'viewport' | 'loaded' | 'notLoaded' | 'unchanged' | 'sameAs'
  >,
) => CtrlObservation

// Settle's inner polls take no id: the id is drawn only once an observation is returned.
export async function observe(
  adapter: PlatformAdapter,
  options: CtrlObserveOptions,
  issue: IssueObservation,
): Promise<CtrlObservation> {
  const settled = await settle(() => withAbort(adapter.observe(), options.signal), {
    maxPolls: options.settle?.maxPolls ?? 0,
    intervalMs: options.settle?.intervalMs ?? 0,
    deadline: options.deadline ?? 0,
    signal: options.signal,
  })
  // The adapter keys its tree and frame facts on the state settle returned, before masking.
  const fullTree = adapter.fullTreeOf?.(settled.state)
  const facts = adapter.observationFactsOf?.(settled.state)
  const screenshot = options.screenshot
    ? await takeScreenshot(adapter, options.signal)
    : undefined
  return issue({
    state: maskObservedValues(settled.state, options.secretRedactor),
    hash: settled.hash,
    settled: settled.settled,
    ...(facts !== undefined ? { reader: facts.reader, frames: facts.frames } : {}),
    ...(screenshot !== undefined ? { screenshot } : {}),
    ...(fullTree !== undefined
      ? { fullTree: maskObservedTree(fullTree, options.secretRedactor) }
      : {}),
  })
}
