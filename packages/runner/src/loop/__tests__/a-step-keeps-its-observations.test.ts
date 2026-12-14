import { expect, it, vi } from 'vitest'
import { createCtrlSession, type CtrlObservation } from '@vostride/agent-qa-ctrl'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import { executeStep } from '../index.js'
import {
  renderCitationRecord,
  renderStepRecord,
  type VerifierStepRecord,
} from '../step-record.js'
import {
  makeActionPlan,
  makeAdapter,
  makeLoopPorts,
  makePlanner,
  makeStepContext,
  makeVerifier,
} from './loop-harness.js'

const settlePolicy = { maxPolls: 0, planIntervalMs: 0, verifyIntervalMs: 0 }
const stale: ActionResult = {
  success: false,
  error: 'The button was replaced',
  metadata: { binding: { outcome: 'binding-lost', ref: 'e2', inputSent: false } },
}

async function run(firstResult: ActionResult = { success: true }, maxActions = 2) {
  const frames = ['first', 'second', 'final'].map((name) => ({
    state: makeScreenState({ url: `https://example.test/${name}` }),
    screenshot: Buffer.from(name),
  }))
  const pending = [...frames]
  let current = frames[0]!
  const adapter = makeAdapter({
    executeResults: [firstResult, { success: true }],
    screenshot: async () => current.screenshot,
  })
  adapter.observe = async () => {
    current = pending.shift() ?? current
    return current.state
  }
  const session = createCtrlSession(adapter)
  const planner = makePlanner([makeActionPlan({ stepComplete: false }), makeActionPlan()])
  const plan = vi.spyOn(planner, 'plan')
  const verifier = makeVerifier()
  let record: VerifierStepRecord | undefined
  const held: (CtrlObservation | undefined)[] = []
  const context = makeStepContext()
  const result = await executeStep(
    context.stepInstruction,
    makeLoopPorts({
      adapter,
      session,
      planner,
      plannerConfig: { maxActions, maxPlanningTurns: 3, previousStepCount: 0 },
      settlePolicy,
      verifier: {
        async verify(...args) {
          record = args[10]
          for (const { id } of record?.observations ?? []) held.push(session.retained(id))
          return verifier.verify(...args)
        },
      },
    }),
    context,
  )
  if (!record) throw new Error('The verifier received no step record')
  const entries = record.observations ?? []
  return { result, session, frames, plan, record, entries, held }
}

it('keeps both planning screens and their images in order through verification', async () => {
  const { result, frames, entries, held } = await run()
  expect(result.status).toBe('passed')
  expect(entries.map((entry) => entry.for)).toEqual(['plan', 'plan', 'verify'])
  for (const [index, frame] of frames.entries()) {
    expect(held[index]?.id).toBe(entries[index]!.id)
    expect(held[index]?.state).toBe(frame.state)
    expect(held[index]?.screenshot).toEqual(frame.screenshot)
  }
})

it('keeps only the final observation once the step returns', async () => {
  const { session, entries, held } = await run()
  expect(session.retained(entries[0]!.id)).toBeUndefined()
  expect(session.retained(entries[1]!.id)).toBeUndefined()
  expect(held[2]).toBeDefined()
  expect(session.retained(entries[2]!.id)).toBe(held[2])
})

it('releases the earlier observation even when the second action throws', async () => {
  const adapter = makeAdapter()
  const session = createCtrlSession(adapter)
  const observe = vi.spyOn(session, 'observe')
  const planner = makePlanner([
    makeActionPlan({ stepComplete: false }),
    makeActionPlan({ action: { type: 'uniqueValue', prefix: 'user_' } }),
  ])
  const ports = makeLoopPorts({
    adapter,
    session,
    planner,
    settlePolicy,
    uniqueValueGenerator() {
      throw new Error('no entropy')
    },
  })
  await expect(executeStep('Create a user', ports, makeStepContext())).rejects.toThrow('no entropy')
  const [first, last] = await Promise.all(observe.mock.results.map((call) => call.value))
  expect(session.retained(first.id)).toBeUndefined()
  expect(session.retained(last.id)).toBe(last)
})

it(
  'lists the fresh observation once when the planner reuses it after a stale binding',
  async () => {
    const { result, plan, frames, entries, held } = await run(stale)
    expect(result.status).toBe('passed')
    expect(entries.map((entry) => entry.for)).toEqual(['plan', 'stale-binding', 'verify'])
    expect(held[1]?.state).toBe(frames[1]!.state)
    expect(plan.mock.calls[1]![1].url).toBe(held[1]?.state.url)
    expect(held[1]?.screenshot).toEqual(frames[1]!.screenshot)
  },
)

it('keeps the stale binding and the ending when the action limit stops replanning', async () => {
  const { result, frames, entries, held } = await run(stale, 1)
  expect(result.evidence?.limitStop?.limit).toBe('actions')
  expect(result.evidence?.conditionVerdicts?.ending).toBe('limit-stop')
  expect(entries.map((entry) => entry.for)).toEqual(['plan', 'stale-binding', 'ending'])
  expect(held[1]?.state).toBe(frames[1]!.state)
  expect(held[2]?.state).toBe(frames[2]!.state)
  expect(held[2]?.screenshot).toEqual(frames[2]!.screenshot)
})

it('renders the same prompt and citation text with or without the observation list', async () => {
  const { record } = await run()
  const { observations, ...without } = record
  expect(observations).toBeDefined()
  expect(renderStepRecord(record)).toEqual(renderStepRecord(without))
  expect(renderCitationRecord(record)).toEqual(renderCitationRecord(without))
})
