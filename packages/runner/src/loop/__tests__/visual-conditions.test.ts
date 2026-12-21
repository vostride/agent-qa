// Through the real loop, a condition only a picture can settle is
// inconclusive when the verifier was given no image, whatever the model said, and the step cannot
// pass; with an image attached the same condition passes, and a non-visual condition is unaffected.
import { describe, expect, it } from 'vitest'
import type { CitationSource } from '@vostride/agent-qa-schema'
import { executeStep } from '../index.js'
import type { LoopPorts } from '../ports.js'
import { judgeConditions } from '../requested-conditions.js'
import type { ActionPlan, ConditionJudgment, PlanResult, Planner, VerificationResult, Verifier } from '../types.js'
import { makeActionPlan, makeAdapter, makeStepContext, makeLoopPorts } from './loop-harness.js'

const STEP = 'Check the banner is green'
const QUOTE = 'the banner is green'
const TEXT_ONLY = { attachImage: false, captureMode: 'textOnly' as const, promptNote: 'text only' }
const LIMITS = { maxActions: 10, maxPlanningTurns: 10, previousStepCount: 0 }

function condition(
  citations: { source: CitationSource; quote: string }[],
  needs: ConditionJudgment['needs'],
): ConditionJudgment {
  return {
    quote: QUOTE,
    verdict: 'met',
    needs,
    controlRef: '',
    file: { name: '', match: 'none', text: '' },
    citations,
    reasoning: 'The banner is green',
  }
}

function verification(conditions: ConditionJudgment[]): VerificationResult {
  return { conditions, dialogs: [], isAppError: false, reasoning: 'overall' }
}

function verifier(result: VerificationResult): Verifier & { judgeCalls: number } {
  const fake = {
    judgeCalls: 0,
    async verify() {
      return { verification: result }
    },
    async judgeClaim() {
      fake.judgeCalls++
      return { outcome: 'judged' as const, verdict: true, rationale: 'The banner looks green' }
    },
  }
  return fake
}

/** Plans in order; the turn after the last gives up, keeping each turn's failure context. */
function planner(plans: ActionPlan[], seen: (string | undefined)[]): Planner {
  let call = 0
  return {
    async plan(_step, _screen, context): Promise<PlanResult> {
      seen.push(context.failureContext)
      const plan = plans[call] ?? makeActionPlan({
        action: { type: 'delay', ms: 0 },
        stepComplete: false,
        stepFailed: true,
        reasoning: 'The banner colour could not be proven',
      })
      call++
      return { plan }
    },
  }
}

const clickLogIn = makeActionPlan({ action: { type: 'click', ref: 'e2' }, reasoning: 'Look at the banner' })
const visualClaim = makeActionPlan({
  action: { type: 'assertAI', claim: 'the banner is green', mode: 'visual' },
  reasoning: 'Judge the banner colour',
})

async function run(options: {
  result: VerificationResult
  plans: ActionPlan[]
  visionGate?: LoopPorts['visionGate']
  screenshot?: boolean
}) {
  const seen: (string | undefined)[] = []
  const fake = verifier(options.result)
  const ports: LoopPorts = makeLoopPorts({
    adapter: makeAdapter(options.screenshot ? { screenshot: async () => Buffer.from('png') } : {}),
    planner: planner(options.plans, seen),
    verifier: fake,
    plannerConfig: LIMITS,
    ...(options.visionGate ? { visionGate: options.visionGate } : {}),
  })
  const result = await executeStep(STEP, ports, makeStepContext({ stepInstruction: STEP }))
  return { result, seen, judgeCalls: fake.judgeCalls }
}

const finalScreenCitation = [{ source: 'final-screen' as const, quote: 'button "Log in"' }]

describe('visual conditions under a text-only gate', () => {
  it('a visual condition under a text-only gate is inconclusive', async () => {
    const result = verification([condition(finalScreenCitation, 'visual')])
    const { result: step, seen } = await run({ result, plans: [clickLogIn], visionGate: TEXT_ONLY })

    expect(step.status).toBe('failed')
    expect(step.evidence!.conditionVerdicts!.conditions[0]).toMatchObject({
      quote: QUOTE,
      verdict: 'inconclusive',
      judged: 'met',
      guard: 'visual-text-only',
      needs: 'visual',
    })
    expect(seen[1]).toContain('Inconclusive: "the banner is green"')

    const judged = judgeConditions({
      stepText: STEP,
      output: result,
      sources: {
        'start-screen': [],
        'final-screen': [{ text: 'button "Log in"' }],
        action: [],
        read: [],
        carried: [],
      },
      mask: (value) => value,
      imageAttached: false,
      ending: 'completion',
    })
    expect(judged.pass).toBe(false)
    expect(judged.reason.startsWith('Inconclusive:')).toBe(true)
  })

  it('the same condition passes with an image', async () => {
    const result = verification([condition(finalScreenCitation, 'visual')])
    const { result: step } = await run({ result, plans: [clickLogIn], screenshot: true })

    expect(step.status).toBe('passed')
    expect(step.evidence!.conditionVerdicts!.conditions[0]).toMatchObject({ verdict: 'met', needs: 'visual' })
  })

  it('a visual claim under a text-only gate cannot be judged and ends the step', async () => {
    const result = verification([
      condition([{ source: 'read', quote: '"the banner is green" (visual): judged true' }], 'none'),
    ])
    const { result: step, judgeCalls } = await run({ result, plans: [visualClaim], visionGate: TEXT_ONLY })

    expect(judgeCalls).toBe(0)
    expect(step.status).toBe('failed')
    expect(step.evidence!.conditionVerdicts).toEqual({
      ending: 'unresolved',
      conditions: [{
        quote: STEP,
        verdict: 'unverified',
        reason: 'assertAI could not judge "the banner is green": no screenshot to judge a visual claim',
        citations: [],
      }],
    })
  })

  it('a visual read is not evidence when the verify-time image is missing', () => {
    const line = '"the banner is green" (visual): judged true: The banner looks green'
    const judged = judgeConditions({
      stepText: STEP,
      output: verification([condition([{ source: 'read', quote: line }], 'none')]),
      sources: {
        'start-screen': [],
        'final-screen': [],
        action: [],
        read: [{ text: `read 1: assertAI ${line}`, read: 0 }],
        carried: [],
      },
      mask: (value) => value,
      imageAttached: false,
      ending: 'completion',
      guards: {
        finalElements: [],
        platform: 'web',
        imageAttached: false,
        record: {
          actions: [],
          reads: [{
            index: 1,
            kind: 'assertAI',
            text: line,
            claim: 'the banner is green',
            judged: true,
            mode: 'visual',
          }],
        },
      },
    })

    expect(judged.pass).toBe(false)
    expect(judged.evidence.conditions[0]).toMatchObject({
      verdict: 'inconclusive',
      judged: 'met',
      guard: 'visual-text-only',
    })
  })

  it('a non-visual condition passes under a text-only gate', async () => {
    const result = verification([condition(finalScreenCitation, 'none')])
    const { result: step } = await run({ result, plans: [clickLogIn], visionGate: TEXT_ONLY })

    expect(step.status).toBe('passed')
    expect(step.evidence!.conditionVerdicts!.conditions[0].verdict).toBe('met')
  })
})
