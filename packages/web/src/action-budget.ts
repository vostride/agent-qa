// The options each Playwright call of one action is given: the smaller of the bound and what is
// left of the step when the call is made, and the step's abort signal when there is one, so the
// call itself is cancelled. Playwright reads `timeout: 0` as no timeout at all, so when nothing is
// left no options are given and no call may be made.

import type { ActionResult, ExecuteOptions } from '@vostride/agent-qa-ctrl/adapter'
import type { CutShortMeta } from '@vostride/agent-qa-schema'

export interface CallOptions {
  timeout: number
  signal?: AbortSignal
}

export interface ActionBudget {
  next(): CallOptions | undefined
  read(): CallOptions | undefined
  inputStarted(): boolean
}

export class ActionBudgetSpentError extends Error {
  readonly inputStarted: boolean

  constructor(inputStarted: boolean) {
    super('the step had no time left for the next call of the action')
    this.name = 'ActionBudgetSpentError'
    this.inputStarted = inputStarted
  }
}

export function createActionBudget(
  options: ExecuteOptions | undefined,
  boundMs: number,
): ActionBudget {
  const remaining: unknown = options?.remainingStepMs
  const deadline = typeof remaining === 'number' && Number.isFinite(remaining)
    ? performance.now() + Math.max(0, remaining)
    : undefined
  const signal = options?.abortSignal
  const withSignal = (timeout: number): CallOptions => signal ? { timeout, signal } : { timeout }
  let started = false
  const optionsNow = (): CallOptions | undefined => {
    if (deadline === undefined) return withSignal(boundMs)
    const left = deadline - performance.now()
    return left > 0 ? withSignal(Math.min(boundMs, Math.ceil(left))) : undefined
  }
  return {
    next() {
      const given = optionsNow()
      if (given !== undefined) started = true
      return given
    },
    read: optionsNow,
    inputStarted: () => started,
  }
}

export function spent(budget: ActionBudget): never {
  throw new ActionBudgetSpentError(budget.inputStarted())
}

// A call cut short by the step's abort is told by its type and the signal, never by its text: the
// text holds the abort's reason, which the loop gives as an object.
export function abortedBy(error: unknown, signal: AbortSignal | undefined): boolean {
  return error instanceof Error && error.name === 'AbortError' && signal?.aborted === true
}

// The cancelled sentence when no input was sent, the unknown one otherwise, unless the caller
// keeps an error of its own.
export function cutShortResult(verb: string, cutShort: CutShortMeta, error?: string): ActionResult {
  return {
    success: false,
    error: error ?? (cutShort.input === 'none'
      ? `cancelled-before-input: the ${verb} was cut short before any input reached the page`
      : `outcome-unknown: the ${verb} was cut short after input may have reached the page; whether it took effect is not known`),
    metadata: { cutShort },
  }
}

export function budgetSpentResult(verb: string, inputStarted: boolean): ActionResult {
  return cutShortResult(verb, { by: 'step-budget', input: inputStarted ? 'unknown' : 'none' })
}
