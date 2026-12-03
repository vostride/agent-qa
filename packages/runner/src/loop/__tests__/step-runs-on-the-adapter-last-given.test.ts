import { describe, expect, it } from 'vitest'
import { asRef } from '@vostride/agent-qa-schema'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import type { Action, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { executeStep } from '../index.js'
import {
  makeAdapter,
  makeLoopPorts,
  makePlanner,
  makeStepContext,
  type LoopTestPorts,
} from './loop-harness.js'

const planned: Action = { type: 'click', ref: asRef('e2') }

function recordingAdapter(): { adapter: PlatformAdapter; executed: Action[] } {
  const executed: Action[] = []
  const adapter = makeAdapter()
  const execute = adapter.execute.bind(adapter)
  adapter.execute = async (action, options) => {
    executed.push(action)
    return execute(action, options)
  }
  return { adapter, executed }
}

describe('a step runs on the adapter its ports were last given', () => {
  it('ports built from a literal run the step on its adapter', async () => {
    const only = recordingAdapter()

    await executeStep(
      'Click the Log in button',
      makeLoopPorts({ adapter: only.adapter, planner: makePlanner() }),
      makeStepContext(),
    )

    expect(only.executed).toEqual([planned])
  })

  it('built ports spread with an adapter named after them run on the named one', async () => {
    const first = recordingAdapter()
    const second = recordingAdapter()
    const built = makeLoopPorts({ adapter: first.adapter, planner: makePlanner() })

    await executeStep(
      'Click the Log in button',
      makeLoopPorts({ ...built, adapter: second.adapter }),
      makeStepContext(),
    )

    expect(first.executed).toEqual([])
    expect(second.executed).toEqual([planned])
  })

  it('built ports spread with no adapter named run the step on the first adapter', async () => {
    const first = recordingAdapter()
    const built = makeLoopPorts({ adapter: first.adapter, planner: makePlanner() })

    await executeStep('Click the Log in button', { ...built, stepTimeout: 0 }, makeStepContext())

    expect(first.executed).toEqual([planned])
  })

  it('an adapter replaced on a ports object before handing it over is the one used', async () => {
    const first = recordingAdapter()
    const second = recordingAdapter()
    const object: LoopTestPorts = { adapter: first.adapter, planner: makePlanner() }
    object.adapter = second.adapter

    await executeStep('Click the Log in button', makeLoopPorts(object), makeStepContext())

    expect(first.executed).toEqual([])
    expect(second.executed).toEqual([planned])
  })

  it('a method replaced on the adapter after the ports were built is the one called', async () => {
    const original = recordingAdapter()
    const built = makeLoopPorts({ adapter: original.adapter, planner: makePlanner() })
    const replaced: Action[] = []
    original.adapter.execute = async (action) => {
      replaced.push(action)
      return { success: true }
    }

    await executeStep('Click the Log in button', built, makeStepContext())

    expect(original.executed).toEqual([])
    expect(replaced).toEqual([planned])
  })

  it('a session the test supplies is the one used, not the adapter named beside it', async () => {
    const underSession = recordingAdapter()
    const beside = recordingAdapter()
    const session = createCtrlSession(underSession.adapter)

    await executeStep(
      'Click the Log in button',
      makeLoopPorts({ adapter: beside.adapter, session, planner: makePlanner() }),
      makeStepContext(),
    )

    expect(underSession.executed).toEqual([planned])
    expect(beside.executed).toEqual([])
  })
})
