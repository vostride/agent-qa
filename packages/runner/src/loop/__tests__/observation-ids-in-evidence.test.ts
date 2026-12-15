import { expect, it } from 'vitest'
import {
  createCtrlSession,
  createTimeoutAbortReason,
  type CtrlObservation,
} from '@vostride/agent-qa-ctrl'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import type { ScreenState } from '@vostride/agent-qa-schema'
import { CANCELLED_MESSAGE, executeStep } from '../index.js'
import type { VerifierStepRecord } from '../step-record.js'
import {
  makeActionPlan,
  makeAdapter,
  makeLoopPorts,
  makePlanner,
  makeStepContext,
  makeVerifier,
} from './loop-harness.js'

type Entries = NonNullable<VerifierStepRecord['observations']>

async function run({
  plans = [makeActionPlan()],
  stale = false,
  rejectFirst = false,
  shots = [],
  failObserveAt,
  abortSignal,
  onFirstAnswer,
}: {
  plans?: ReturnType<typeof makeActionPlan>[]
  stale?: boolean
  rejectFirst?: boolean
  shots?: ('match' | 'scroll' | 'unknown-document')[]
  failObserveAt?: number
  abortSignal?: AbortSignal
  onFirstAnswer?: () => void
} = {}) {
  const adapter = makeAdapter({
    executeResults: stale
      ? [
          {
            success: false,
            error: 'The button was replaced',
            metadata: { binding: { outcome: 'binding-lost', ref: 'e2', inputSent: false } },
          },
          { success: true },
        ]
      : undefined,
  })
  let observes = 0
  adapter.observe = async () => {
    observes++
    if (observes === failObserveAt) throw new Error('Screen unavailable')
    return makeScreenState({ url: `https://example.test/${observes}` })
  }
  const { viewportWidth, viewportHeight } = makeScreenState().metadata
  const whole = { width: viewportWidth, height: viewportHeight }
  adapter.observationFactsOf = () => ({
    reader: 'aria-snapshot',
    frames: [{ key: '', read: 'read', generation: 1 }],
    measured: { scrollX: 0, scrollY: 0, viewportWidth, viewportHeight },
  })
  let shot = 0
  adapter.captureShot = async () => {
    const change = shots[shot++]
    return {
      image: Buffer.from(`image ${shot}`),
      covers: { x: 0, y: 0, ...whole },
      whole,
      resizeEventSent: false,
      after: {
        ...(change === 'unknown-document' ? {} : { generation: 1 }),
        scrollX: 0,
        scrollY: change === 'scroll' ? 20 : 0,
        viewportWidth,
        viewportHeight,
      },
    }
  }
  const session = createCtrlSession(adapter)
  const verifier = rejectFirst
    ? makeVerifier([
        { success: false, reasoning: 'Try again' },
        { success: true, reasoning: 'Step completed' },
      ])
    : makeVerifier()
  const judgments: {
    entries: Entries
    held: (CtrlObservation | undefined)[]
    state: ScreenState
    image: Buffer | undefined
  }[] = []
  const context = makeStepContext()
  const result = await executeStep(
    context.stepInstruction,
    makeLoopPorts({
      adapter,
      session,
      abortSignal,
      planner: makePlanner(plans),
      settlePolicy: { maxPolls: 0, planIntervalMs: 0, verifyIntervalMs: 0 },
      verifier: {
        async verify(...args) {
          const entries = args[10]?.observations ?? []
          judgments.push({
            entries,
            held: entries.map(({ id }) => session.retained(id)),
            state: args[2],
            image: args[4],
          })
          const answer = await verifier.verify(...args)
          // Let the answer settle before the abort so the loop records the rejection.
          if (judgments.length === 1 && onFirstAnswer) queueMicrotask(onFirstAnswer)
          return answer
        },
      },
    }),
    context,
  )
  for (const { entries, held, state, image } of judgments) {
    expect(held.map((item) => item?.id)).toEqual(entries.map(({ id }) => id))
    expect(held.at(-1)?.state).toBe(state)
    expect(held.at(-1)?.screenshot).toBe(image)
    expect(image).toBeDefined()
  }
  if (!result.evidence) throw new Error('The step recorded no evidence')
  return {
    status: result.status,
    error: result.error,
    evidence: result.evidence,
    entries: judgments.at(-1)?.entries ?? [],
    observes,
  }
}

const twoTurns = [makeActionPlan({ stepComplete: false }), makeActionPlan()]
const giveUp = [makeActionPlan({ stepComplete: false, stepFailed: true })]
const completeThenGiveUp = [makeActionPlan(), ...giveUp]

it('names each planning observation and the one behind the final tree and image', async () => {
  const { evidence, entries } = await run({ plans: twoTurns })
  expect(entries.map((entry) => entry.for)).toEqual(['plan', 'plan', 'verify'])
  expect(evidence.subActions.map((action) => action.observation)).toStrictEqual([
    { id: entries[0].id },
    { id: entries[1].id },
  ])
  expect(evidence.verifiedObservation).toStrictEqual({ id: entries[2].id })
})

it('names the fresh observation the planner used after a stale binding', async () => {
  const { evidence, entries } = await run({ plans: twoTurns, stale: true })
  expect(entries.map((entry) => entry.for)).toEqual(['plan', 'stale-binding', 'verify'])
  expect(evidence.subActions[0].observation?.id).toBe(entries[0].id)
  expect(evidence.subActions[1].observation?.id).toBe(entries[1].id)
})

it('names the planning and ending observations when the planner declares failure', async () => {
  const { evidence, entries } = await run({ plans: giveUp })
  expect(entries.map((entry) => entry.for)).toEqual(['plan', 'ending'])
  expect(evidence.subActions[0].observation?.id).toBe(entries[0].id)
  expect(evidence.verifiedObservation?.id).toBe(entries[1].id)
})

it('replaces the rejected judgment and its mismatch with the accepted one', async () => {
  const { status, evidence, entries } = await run({ rejectFirst: true, shots: ['match', 'scroll'] })
  expect(status).toBe('passed')
  expect(entries.map((entry) => entry.for)).toEqual(['plan', 'verify', 'plan', 'verify'])
  expect(evidence.verifiedObservation).toStrictEqual({ id: entries[3].id })
})

it('omits the verified observation when an ending cannot observe a screen', async () => {
  const { evidence } = await run({ plans: giveUp, failObserveAt: 2 })
  expect(evidence.conditionVerdicts?.ending).toBe('give-up')
  expect('verifiedObservation' in evidence).toBe(false)
})

it(
  'names no verified observation when a give-up after a rejected completion cannot observe its screen',
  async () => {
    const { evidence } = await run({
      plans: completeThenGiveUp,
      rejectFirst: true,
      shots: ['match', 'scroll'],
      failObserveAt: 4,
    })
    expect(evidence.conditionVerdicts?.ending).toBe('give-up')
    const observed = JSON.stringify(evidence.verifiedObservation)
    expect('verifiedObservation' in evidence, observed).toBe(false)
  },
)

it(
  "names the ending's observation when a give-up after a rejected completion observes its screen",
  async () => {
    const { evidence, entries } = await run({
      plans: completeThenGiveUp,
      rejectFirst: true,
      shots: ['match', 'scroll'],
    })
    expect(evidence.conditionVerdicts?.ending).toBe('give-up')
    expect(entries.map((entry) => entry.for)).toEqual(['plan', 'verify', 'plan', 'ending'])
    expect(evidence.verifiedObservation).toStrictEqual({ id: entries[3].id })
  },
)

it.each([
  { ending: 'cancelled', status: 'cancelled' },
  { ending: 'timeout', status: 'failed' },
])(
  'names no verified observation when the step ends as $ending after a rejected completion',
  async ({ ending, status }) => {
    const controller = new AbortController()
    const timeout = ending === 'timeout' ? createTimeoutAbortReason('step', 250) : undefined
    const result = await run({
      rejectFirst: true,
      shots: ['match', 'scroll'],
      abortSignal: controller.signal,
      onFirstAnswer: () => controller.abort(timeout),
    })
    const { evidence, entries } = result
    expect(result.status).toBe(status)
    expect(result.error).toBe(timeout?.message ?? CANCELLED_MESSAGE)
    expect(evidence.conditionVerdicts?.ending).toBe(ending)
    expect(entries.map((entry) => entry.for)).toEqual(['plan', 'verify'])
    expect(evidence.subActions).toMatchObject([
      { observation: { id: entries[0].id }, result: { success: true } },
    ])
    const observed = JSON.stringify(evidence.verifiedObservation)
    expect('verifiedObservation' in evidence, observed).toBe(false)
  },
)

it('records a mismatch without another observe or a different verdict', async () => {
  const control = await run()
  const { status, evidence, entries, observes } = await run({
    shots: ['unknown-document', 'scroll'],
  })
  expect(evidence.subActions[0].observation).toStrictEqual({
    id: entries[0].id,
    mismatch: { differs: [], notCompared: ['document'] },
  })
  expect(evidence.verifiedObservation).toStrictEqual({
    id: entries[1].id,
    mismatch: { differs: ['scroll'], notCompared: [] },
  })
  expect(status).toBe(control.status)
  expect(evidence.verifierVerdict).toEqual(control.evidence.verifierVerdict)
  expect(evidence.conditionVerdicts).toEqual(control.evidence.conditionVerdicts)
  expect(observes).toBe(control.observes)
})
