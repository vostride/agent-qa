import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { guardCompletedRunHandoff } from '../index'
import type { CompletedRunHandoff } from '../index'

const fixture = new URL('../../../../test-fixtures/legacy-handoff/handoff.json', import.meta.url)

function legacyHandoff(): CompletedRunHandoff {
  return JSON.parse(readFileSync(fixture, 'utf8'))
}

function loadStep(handoff: CompletedRunHandoff) {
  return guardCompletedRunHandoff(JSON.parse(JSON.stringify(handoff))).tests[0].steps[0]
}

describe('observation ids in a stored handoff', () => {
  it('loads an older run without either observation', () => {
    const step = loadStep(legacyHandoff())
    expect('observation' in step.subActions[0]).toBe(false)
    expect('verifiedObservation' in step).toBe(false)
  })

  it('keeps the observations the sub-action used and the verifier judged', () => {
    const handoff = legacyHandoff()
    const step = handoff.tests[0].steps[0]
    step.subActions[0].observation = { id: 'o1' }
    step.verifiedObservation = { id: 'o2' }

    const loaded = loadStep(handoff)
    expect(loaded.subActions[0].observation).toEqual({ id: 'o1' })
    expect(loaded.verifiedObservation).toEqual({ id: 'o2' })
  })

  it('keeps the different and uncompared image facts on each observation', () => {
    const handoff = legacyHandoff()
    const step = handoff.tests[0].steps[0]
    step.subActions[0].observation = {
      id: 'o1',
      mismatch: { differs: ['scroll'], notCompared: ['document'] },
    }
    step.verifiedObservation = {
      id: 'o2',
      mismatch: { differs: ['viewport'], notCompared: [] },
    }

    const loaded = loadStep(handoff)
    expect(loaded.subActions[0].observation).toEqual(step.subActions[0].observation)
    expect(loaded.verifiedObservation).toEqual(step.verifiedObservation)
  })
})
