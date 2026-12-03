// Takes a built session and imports the session's types only, so this entry bundles none of its
// code. Framework-free: a failure throws a plain Error.

import type { Action } from '@vostride/agent-qa-schema'

import { readAssertValueOutcomeMeta } from '../compound/metadata.js'
import type { CtrlSession } from '../session/session.js'
import type { CtrlDispatchResult, CtrlObservation } from '../session/status.js'

// Refs differ from adapter to adapter, so each runner picks its actions from the screen handed in.
export interface SessionWorkflowCase {
  act: (observation: CtrlObservation) => Action
  // Returns an assertValue action.
  check: (observation: CtrlObservation) => Action
}

function describeStatus(result: CtrlDispatchResult): string {
  if (result.status === 'refused') return `refused (${result.reason})`
  return result.error !== undefined ? `${result.status} (${result.error})` : result.status
}

function assertCallerResult(what: string, result: CtrlDispatchResult): void {
  if (typeof result.status !== 'string') throw new Error(`the ${what} carries no status`)
  if (result.decidedBy !== 'caller') {
    throw new Error(
      `the ${what} was recorded as decided by ${String(result.decidedBy)}, not by the caller`,
    )
  }
  if (result.verification !== 'none') {
    throw new Error(
      `the ${what} carries the verification ${String(result.verification)}, not none`,
    )
  }
}

export async function runSessionWorkflow(
  session: CtrlSession,
  workflow: SessionWorkflowCase,
): Promise<void> {
  const first = await session.observe()
  const acted = await session.dispatch(workflow.act(first), { decidedBy: 'caller' })
  assertCallerResult('action', acted)
  if (acted.status !== 'dispatched') {
    throw new Error(`the action was not dispatched: ${describeStatus(acted)}`)
  }

  const second = await session.observe()
  if (second.id === first.id) {
    throw new Error(`the two observations share the id ${first.id}`)
  }
  const checked = await session.dispatch(workflow.check(second), { decidedBy: 'caller' })
  assertCallerResult('check', checked)
  const outcome = readAssertValueOutcomeMeta(checked.result)
  if (outcome === undefined) {
    throw new Error(`the check returned no assertValue outcome: ${describeStatus(checked)}`)
  }
  if (!outcome.passed) {
    throw new Error(
      `the check did not hold: ${outcome.source} ${outcome.op} ` +
        `${JSON.stringify(outcome.expected)}, read ${JSON.stringify(outcome.actual)}`,
    )
  }
}
