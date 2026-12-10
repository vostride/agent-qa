import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createTimeoutAbortReason,
  getTimeoutAbortReason,
  settleOnAbort,
  withAbort,
  type AgentTimeoutAbortReason,
} from '../abort.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('settleOnAbort', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('answers with the value of a promise given no signal, however long it takes', async () => {
    vi.useFakeTimers()
    const later = deferred<string>()
    let answer: unknown
    void settleOnAbort(later.promise, undefined, 2_000).then((settled) => {
      answer = settled
    })

    await vi.advanceTimersByTimeAsync(60_000)
    expect(answer).toBeUndefined()
    later.resolve('done')
    await vi.advanceTimersByTimeAsync(0)

    expect(answer).toStrictEqual({ settled: true, value: 'done' })
  })

  it('answers with the value of a promise that settles before any abort', async () => {
    const controller = new AbortController()

    const settled = await settleOnAbort(Promise.resolve(42), controller.signal, 2_000)

    expect(settled).toStrictEqual({ settled: true, value: 42 })
  })

  it('answers with the value of a promise that settles within the bound after the abort', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const later = deferred<string>()
    const settling = settleOnAbort(later.promise, controller.signal, 2_000)

    controller.abort(createTimeoutAbortReason('step', 5_000))
    await vi.advanceTimersByTimeAsync(1_999)
    later.resolve('landed')

    expect(await settling).toStrictEqual({ settled: true, value: 'landed' })
  })

  it('answers that the bound ran out once it has passed after the abort, and not before', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    let answer: unknown
    void settleOnAbort(new Promise<string>(() => {}), controller.signal, 2_000).then((settled) => {
      answer = settled
    })

    await vi.advanceTimersByTimeAsync(10_000)
    expect(answer).toBeUndefined()
    controller.abort(new Error('cancelled'))
    await vi.advanceTimersByTimeAsync(1_999)
    expect(answer).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)

    expect(answer).toStrictEqual({ settled: false, cause: 'bound-ran-out' })
  })

  it('starts the bound at once for a signal already aborted', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    const settling = settleOnAbort(new Promise<string>(() => {}), controller.signal, 2_000)

    await vi.advanceTimersByTimeAsync(2_000)

    expect(await settling).toStrictEqual({ settled: false, cause: 'bound-ran-out' })
  })

  it('answers that the promise rejected after the abort, without throwing it', async () => {
    const controller = new AbortController()
    const later = deferred<string>()
    const settling = settleOnAbort(later.promise, controller.signal, 2_000)

    controller.abort(createTimeoutAbortReason('step', 5_000))
    later.reject(new Error('locator.click: [object Object]'))

    expect(await settling).toStrictEqual({ settled: false, cause: 'rejected-after-abort' })
  })

  it('rethrows a rejection that comes before any abort', async () => {
    const controller = new AbortController()
    const failure = new Error('driver crashed')

    await expect(
      settleOnAbort(Promise.reject(failure), controller.signal, 2_000),
    ).rejects.toBe(failure)
  })

  it('leaves no timer and no listener behind on any answer', async () => {
    vi.useFakeTimers()
    const answers = []
    for (const run of ['before', 'within', 'ran-out', 'rejected'] as const) {
      const controller = new AbortController()
      const removed = vi.spyOn(controller.signal, 'removeEventListener')
      const later = deferred<string>()
      const settling = settleOnAbort(later.promise, controller.signal, 2_000)
      if (run === 'before') later.resolve('done')
      else {
        controller.abort(new Error('cancelled'))
        if (run === 'within') later.resolve('done')
        if (run === 'rejected') later.reject(new Error('gone'))
        if (run === 'ran-out') await vi.advanceTimersByTimeAsync(2_000)
      }
      answers.push(await settling)
      expect(vi.getTimerCount()).toBe(0)
      expect(removed).toHaveBeenCalledWith('abort', expect.any(Function))
    }

    expect(answers).toStrictEqual([
      { settled: true, value: 'done' },
      { settled: true, value: 'done' },
      { settled: false, cause: 'bound-ran-out' },
      { settled: false, cause: 'rejected-after-abort' },
    ])
  })

  it('swallows a rejection that arrives after the bound ran out', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const later = deferred<string>()
    const settling = settleOnAbort(later.promise, controller.signal, 2_000)
    controller.abort(new Error('cancelled'))
    await vi.advanceTimersByTimeAsync(2_000)
    const answer = await settling

    later.reject(new Error('landed late'))
    await vi.advanceTimersByTimeAsync(0)

    expect(answer).toStrictEqual({ settled: false, cause: 'bound-ran-out' })
  })
})

describe('withAbort', () => {
  it('rejects with the abort reason when the signal aborts before the wrapped promise resolves', async () => {
    const controller = new AbortController()
    const reason = createTimeoutAbortReason('step', 1234)
    // A promise that never resolves on its own — only the abort can settle the race.
    const never = new Promise<string>(() => {})
    const wrapped = withAbort(never, controller.signal)
    controller.abort(reason)
    await expect(wrapped).rejects.toBe(reason)
  })

  it('resolves the wrapped value when no abort occurs', async () => {
    const controller = new AbortController()
    const result = await withAbort(Promise.resolve('done'), controller.signal)
    expect(result).toBe('done')
  })

  it('resolves without a signal', async () => {
    const result = await withAbort(Promise.resolve(42), undefined)
    expect(result).toBe(42)
  })
})

describe('createTimeoutAbortReason / getTimeoutAbortReason round-trip', () => {
  it('recognizes a reason created for a step timeout and recovers its payload', () => {
    const reason = createTimeoutAbortReason('step', 5000)
    const controller = new AbortController()
    controller.abort(reason)

    const recovered = getTimeoutAbortReason(controller.signal)
    expect(recovered).toEqual<AgentTimeoutAbortReason>({
      type: 'agent-qa-timeout',
      scope: 'step',
      timeoutMs: 5000,
      message: 'Step timed out after 5000ms',
    })
  })

  it('round-trips a test-scoped timeout reason', () => {
    const reason = createTimeoutAbortReason('test', 60000)
    const controller = new AbortController()
    controller.abort(reason)
    expect(getTimeoutAbortReason(controller.signal)).toBe(reason)
    expect(reason.message).toBe('Test timed out after 60000ms')
  })

  it('returns undefined for a non-timeout abort reason', () => {
    const controller = new AbortController()
    controller.abort(new Error('unrelated'))
    expect(getTimeoutAbortReason(controller.signal)).toBeUndefined()
  })

  it('returns undefined for an un-aborted signal', () => {
    const controller = new AbortController()
    expect(getTimeoutAbortReason(controller.signal)).toBeUndefined()
  })
})
