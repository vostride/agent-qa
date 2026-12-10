import type { Action } from '@vostride/agent-qa-schema'

import { redactSecretValue } from '../secrets.js'
import type { CtrlDispatchContext, CtrlRefusalReason } from './status.js'

export type CoordinateRefusalReason = Extract<
  CtrlRefusalReason,
  'coordinate-observation-missing' | 'coordinate-observation-stale' | 'coordinate-transform-missing'
>

export interface CoordinateRefusal {
  reason: CoordinateRefusalReason
  sentence: string
}

// A multiTap or a pinch that names a ref, and a swipe by direction, press where an element is.
export function isCoordinateAction(action: Action): boolean {
  const fields = action as unknown as Record<string, unknown>
  switch (action.type) {
    case 'tapCoordinate':
      return true
    case 'multiTap':
    case 'pinch':
      return typeof fields.x === 'number' && typeof fields.y === 'number'
    case 'swipe':
      return fields.mode === 'path'
    default:
      return false
  }
}

// The transform's presence is read; nothing is converted with it.
export function coordinateRefusal(
  action: Action,
  context: CtrlDispatchContext,
  latestObservationId: string | undefined,
): CoordinateRefusal | undefined {
  if (!isCoordinateAction(action)) return undefined
  const verb = action.type
  const { observationId } = context
  if (observationId === undefined) {
    return {
      reason: 'coordinate-observation-missing',
      sentence:
        `${verb} names a point, but no observation it was read from: a coordinate action needs `
        + "the id of the session's latest observation. Nothing was sent.",
    }
  }
  if (observationId !== latestObservationId) {
    const named = redactSecretValue(observationId, context.secretRedactor)
    return {
      reason: 'coordinate-observation-stale',
      sentence:
        `${verb} names a point read from observation ${named}, which is not the session's latest `
        + 'observation: read the point again from the latest one. Nothing was sent.',
    }
  }
  if (context.transform === undefined) {
    return {
      reason: 'coordinate-transform-missing',
      sentence:
        `${verb} names a point, but no transform from the observation to the input: a coordinate `
        + 'action needs one. Nothing was sent.',
    }
  }
  return undefined
}
