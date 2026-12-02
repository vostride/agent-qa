import { describe, expect, it, vi } from 'vitest'
import { screenStateHash } from '@vostride/agent-qa-schema'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { LoopPorts, ScreenshotCompressor } from '../ports.js'
import { executeStep } from '../index.js'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import {
  makeActionPlan,
  makeAdapter,
  makePlanner,
  makeStepContext,
  makeVerifier,
  makeLoopPorts,
  type LoopTestPorts,
} from './loop-harness.js'

function ports(overrides: LoopTestPorts): LoopPorts {
  return makeLoopPorts(overrides)
}

function makeCompressor(): ScreenshotCompressor {
  return {
    compress: vi.fn(async () => ({
      buffer: Buffer.from('compressed'),
      imageWidth: 800,
      imageHeight: 600,
    })),
    dimensions: vi.fn(async () => ({ width: 1280, height: 720 })),
  }
}

function visionState(): ScreenState {
  return makeScreenState({
    metadata: {
      captureMode: 'textOnly',
      coordSpace: 'viewport',
      viewportWidth: 1280,
      viewportHeight: 720,
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 1280, contentHeight: 720 },
    },
  })
}

// Every observe returns a state with its own timestamp, so a record names the call it came from.
function observingAdapter() {
  const adapter = makeAdapter({
    executeResults: [
      { success: false, error: 'The click landed on nothing' },
      { success: true },
    ],
    screenshot: async () => Buffer.from('raw'),
  })
  const execute = adapter.execute.bind(adapter)
  const observed: ScreenState[] = []
  const lastObservedAtDispatch: ScreenState[] = []
  adapter.observe = async () => {
    const state = { ...visionState(), timestamp: 1_000 + observed.length }
    observed.push(state)
    return state
  }
  adapter.execute = async (action, options) => {
    lastObservedAtDispatch.push(observed[observed.length - 1])
    return execute(action, options)
  }
  return { adapter, lastObservedAtDispatch }
}

// A failed first action keeps its sub-action open, so the next observation becomes its
// stateAfter as well as the second sub-action's stateBefore.
async function runFailedThenCompletedAction(attachImage: boolean) {
  const { adapter, lastObservedAtDispatch } = observingAdapter()
  const result = await executeStep(
    'Click Log in',
    ports({
      adapter,
      planner: makePlanner([makeActionPlan({ stepComplete: false }), makeActionPlan()]),
      verifier: makeVerifier(),
      compressor: makeCompressor(),
      vision: { effectiveResolution: 1024, screenshotSize: 100_000 },
      visionGate: { attachImage, captureMode: 'full', promptNote: '' },
    }),
    makeStepContext(),
  )
  expect(result.status).toBe('passed')
  const subActions = result.evidence?.subActions ?? []
  expect(subActions).toHaveLength(2)
  const after = subActions[0].stateAfter
  const before = subActions[1].stateBefore
  expect(after).toBeDefined()
  expect(lastObservedAtDispatch).toHaveLength(2)
  const [firstPlannedFrom, secondPlannedFrom] = lastObservedAtDispatch
  expect(secondPlannedFrom.timestamp).not.toBe(firstPlannedFrom.timestamp)
  return { after: after!, before, plannedFrom: secondPlannedFrom }
}

describe('one observation recorded on both sides of an action', () => {
  it('with an image attached, records the observation twice with different capture metadata and so under two hashes', async () => {
    const { after, before, plannedFrom } = await runFailedThenCompletedAction(true)

    expect(after.timestamp).toBe(plannedFrom.timestamp)
    expect(before.timestamp).toBe(plannedFrom.timestamp)
    expect(after.metadata.captureMode).toBe('textOnly')
    expect(before.metadata.captureMode).toBe('full')
    expect(screenStateHash(before)).not.toBe(screenStateHash(after))
  })

  it('with no image attached, records the observation twice under one hash', async () => {
    const { after, before, plannedFrom } = await runFailedThenCompletedAction(false)

    expect(after.timestamp).toBe(plannedFrom.timestamp)
    expect(before.timestamp).toBe(plannedFrom.timestamp)
    expect(screenStateHash(before)).toBe(screenStateHash(after))
  })
})
