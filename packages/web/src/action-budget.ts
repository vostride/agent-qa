// The options each Playwright call of one action is given: the smaller of the bound and what is
// left of the step when the call is made. Playwright reads `timeout: 0` as no timeout at all, so
// when nothing is left no options are given and no call may be made.

import type { ActionResult, ExecuteOptions } from '@vostride/agent-qa-ctrl/adapter'
import type { CutShortMeta } from '@vostride/agent-qa-schema'

export interface CallOptions {
  timeout: number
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
  let started = false
  const optionsNow = (): CallOptions | undefined => {
    if (deadline === undefined) return { timeout: boundMs }
    const left = deadline - performance.now()
    return left > 0 ? { timeout: Math.min(boundMs, Math.ceil(left)) } : undefined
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

export function budgetSpentResult(verb: string, inputStarted: boolean): ActionResult {
  const cutShort: CutShortMeta = { by: 'step-budget', input: inputStarted ? 'unknown' : 'none' }
  return {
    success: false,
    error: inputStarted
      ? `outcome-unknown: the ${verb} was cut short after input may have reached the page; whether it took effect is not known`
      : `cancelled-before-input: the ${verb} was cut short before any input reached the page`,
    metadata: { cutShort },
  }
}
