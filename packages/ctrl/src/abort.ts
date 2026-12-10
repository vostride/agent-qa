// Provider- and storage-neutral: pure AbortSignal plumbing, no host or model imports.

export type AgentAbortScope = 'test' | 'step'

export interface AgentTimeoutAbortReason {
  type: 'agent-qa-timeout'
  scope: AgentAbortScope
  timeoutMs: number
  message: string
}

// The label and shape live only here; the reason factory and the matcher both derive from them.
const TIMEOUT_LABEL: Record<AgentAbortScope, string> = { test: 'Test', step: 'Step' }

function timeoutAbortMessage(scope: AgentAbortScope, timeoutMs: number): string {
  return `${TIMEOUT_LABEL[scope]} timed out after ${timeoutMs}ms`
}

export function createTimeoutAbortReason(scope: AgentAbortScope, timeoutMs: number): AgentTimeoutAbortReason {
  return {
    type: 'agent-qa-timeout',
    scope,
    timeoutMs,
    message: timeoutAbortMessage(scope, timeoutMs),
  }
}

// Anchored to the exact test-scope shape minted by timeoutAbortMessage('test', ms).
// Label is single-sourced from TIMEOUT_LABEL; only the numeric ms varies.
const TEST_TIMEOUT_MESSAGE_PATTERN = new RegExp(`^${TIMEOUT_LABEL.test} timed out after \\d+ms$`)

// The timeout reason object never reaches TestResult; only the failed step's minted message does.
export function isTestTimeoutMessage(message: string): boolean {
  return TEST_TIMEOUT_MESSAGE_PATTERN.test(message)
}

export function getTimeoutAbortReason(signal: AbortSignal | undefined): AgentTimeoutAbortReason | undefined {
  const reason = signal?.reason
  if (!reason || typeof reason !== 'object') return undefined
  const maybeReason = reason as Partial<AgentTimeoutAbortReason>
  return maybeReason.type === 'agent-qa-timeout'
    && (maybeReason.scope === 'test' || maybeReason.scope === 'step')
    && typeof maybeReason.timeoutMs === 'number'
    && typeof maybeReason.message === 'string'
    ? maybeReason as AgentTimeoutAbortReason
    : undefined
}

export async function withAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await promise
  if (signal.aborted) throw signal.reason ?? new Error('Operation aborted')

  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<T>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error('Operation aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
  })

  try {
    return await Promise.race([promise, abortPromise])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export type SettledOnAbort<T> =
  | { settled: true; value: T }
  | { settled: false; cause: 'bound-ran-out' | 'rejected-after-abort' }

// Never races the promise against the abort: once the signal aborts it waits up to boundMs more
// for the promise's own answer. A rejection before any abort is rethrown; one after it is swallowed.
export async function settleOnAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  boundMs: number,
): Promise<SettledOnAbort<T>> {
  if (!signal) return { settled: true, value: await promise }

  let onAbort: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const ranOut = new Promise<SettledOnAbort<T>>((resolve) => {
    const startBound = () => {
      timer = setTimeout(() => resolve({ settled: false, cause: 'bound-ran-out' }), boundMs)
    }
    if (signal.aborted) {
      startBound()
      return
    }
    onAbort = startBound
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const answered = promise.then(
    (value): SettledOnAbort<T> => ({ settled: true, value }),
    (error: unknown): SettledOnAbort<T> => {
      if (signal.aborted) return { settled: false, cause: 'rejected-after-abort' }
      throw error
    },
  )

  try {
    return await Promise.race([answered, ranOut])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
    if (timer !== undefined) clearTimeout(timer)
  }
}
