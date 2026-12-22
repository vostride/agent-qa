import { describe, expect, it } from 'vitest'
import {
  buildScreenState,
  createCtrlSession,
  SecretRedactor,
  SecretStore,
} from '@vostride/agent-qa-ctrl'
import {
  APP_OBSERVED_DATA_CLOSE,
  APP_OBSERVED_DATA_OPEN,
  escapeAppObservedDataMarkers,
} from '@vostride/agent-qa-safety'
import type { Platform } from '@vostride/agent-qa-schema'
import { metVerification } from '../../testing/condition-verdicts.js'
import { nameShownWith } from '../displayed-name.js'
import { executeStep } from '../index.js'
import { LLMPlanner } from '../planner.js'
import { framedScreen } from '../prompts.js'
import { LLMVerifier } from '../verifier.js'
import { adapterOver, recordingCache, type RecordingCache } from './fixtures/saved-path.js'
import { makeFakeTokenAccounting, makeLoopPorts, makeStepContext } from './loop-harness.js'
import { nameExamples, recordingModel } from './recording-model.js'

function screen(platform: Platform, role: string, names: string[]) {
  return buildScreenState({
    platform,
    nodes: names.map((name, index) => ({
      role,
      name,
      bounds: { x: 12, y: 12 + index * 50, width: 190, height: 38 },
    })),
    viewport: { width: 390, height: 840 },
    coordSpace: 'viewport',
    timestamp: 1700000000000,
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 840 },
  }).state
}

function redactorFor(declared: string) {
  return new SecretRedactor(SecretStore.fromEnvContent(`LABEL=${declared}`))
}

function copiedButton(text: string) {
  const name = text.match(/^- button "(.*)" \[ref=/m)?.[1]
  if (!name) throw new Error('Missing button in the observation')
  return { role: 'button', name }
}

async function chooseButton(
  platform: Platform,
  names: string[],
  secretRedactor: SecretRedactor,
  cache?: RecordingCache,
) {
  const step = 'Open the details'
  const buttons = screen(platform, 'button', names)
  const done = screen(platform, 'heading', ['Details'])
  const adapter = { ...adapterOver([buttons, done]), platform }
  const mask = (text: string) => secretRedactor.redactString(text)
  let plans = 0
  let refusal: unknown
  const plan = recordingModel(mask, (text) => ({
    type: 'tool-call',
    toolCallId: `open-${++plans}`,
    toolName: platform === 'web' ? 'web_click' : 'mobile_tap',
    input: JSON.stringify({
      target: copiedButton(text),
      reasoning: 'Select the item',
      confidence: 0.95,
      stepComplete: true,
      doesActionAdvanceUsTowardsGoal: true,
    }),
  }))
  const verify = recordingModel(mask, () => ({
    type: 'text',
    text: JSON.stringify(metVerification({ step, after: done })),
  }))
  const logger = {
    debug() {},
    info() {},
    warn(_message: string, data?: Record<string, unknown>) {
      refusal ??= data?.code
    },
  }
  const ports = makeLoopPorts({
    adapter,
    cache,
    planner: new LLMPlanner(plan, platform, logger, undefined, makeFakeTokenAccounting()),
    verifier: new LLMVerifier(verify, makeFakeTokenAccounting()),
    secretRedactor,
    plannerConfig: { maxActions: 3, maxPlanningTurns: 3, previousStepCount: 0 },
    settlePolicy: { maxPolls: 0, planIntervalMs: 0, verifyIntervalMs: 0 },
  })
  const result = await executeStep(step, ports, makeStepContext({ stepInstruction: step }))
  const first = { type: platform === 'web' ? 'click' : 'tap', ref: buttons.elements[0].ref }
  return { first, executed: adapter.executed, refusal, plans, result }
}

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('a target with the %s marker', (_, marker) => {
  const { 'only once quoted': _quoted, ...matching } = nameExamples(marker)
  const { space, LF } = matching
  const unrelated = { name: space.name, declared: 'other words' }
  for (const platform of ['web', 'android', 'ios'] as const) {
    for (const [input, { name, declared }] of Object.entries({ ...matching, unrelated })) {
      it(`acts on a name copied from a masked screen on ${platform} with ${input}`, async () => {
        const run = await chooseButton(platform, [name], redactorFor(declared))
        expect.soft(run.refusal).toBeUndefined()
        expect(run.executed).toMatchObject([run.first])
        expect(run.result.status).toBe('passed')
      })
    }

    it(`refuses an ambiguous name copied from a masked screen on ${platform}`, async () => {
      const run = await chooseButton(platform, [space.name, LF.name], redactorFor(space.declared))
      expect(run.executed).toEqual([])
      expect(run.refusal).toBe('descriptor_ambiguous')
    })

    it(`prefers the literal name copied from a masked screen on ${platform}`, async () => {
      const redactor = redactorFor(space.declared)
      const literal = redactor.redactString(space.name)
      const run = await chooseButton(platform, [literal, space.name], redactor)
      expect(run.refusal).toBeUndefined()
      expect(run.executed).toMatchObject([run.first])
    })

    it(`decodes a quoted name copied from a masked screen on ${platform}`, async () => {
      const name = `Open "details" ${space.declared}`
      const run = await chooseButton(platform, [name], redactorFor(space.declared))
      expect.soft(run.refusal).toBeUndefined()
      expect(run.executed).toMatchObject([run.first])
    })

    it(`replays a button copied from a masked screen on ${platform}`, async () => {
      const cache = recordingCache()
      const run = () => chooseButton(platform, [space.name], redactorFor(space.declared), cache)
      const live = await run()
      expect(live.executed).toMatchObject([live.first])
      expect(live.result.status).toBe('passed')
      const replay = await run()
      expect(replay.plans).toBe(0)
      expect(replay.result.evidence?.cacheStatus).toBe('hit')
      expect(replay.executed).toMatchObject([replay.first])
      expect(replay.result.status).toBe('passed')
    })

    it(`finds a name copied from a masked screen on ${platform} with the run's mask`, async () => {
      const redactor = redactorFor(LF.declared)
      const mask = (text: string) => redactor.redactString(text)
      const button = screen(platform, 'button', [LF.name])
      const session = createCtrlSession({ ...adapterOver([button]), platform })
      const { id, state } = await session.observe()
      const target = copiedButton(framedScreen(state.tree, mask))
      const query = { observationId: id, ...target }
      const rewrite = escapeAppObservedDataMarkers
      expect(session.find({ ...query, nameAsShown: rewrite }).kind).toBe('not-found')
      const found = session.find({ ...query, nameAsShown: nameShownWith(mask) })
      expect(found.kind).toBe('found')
      if (found.kind === 'found') {
        expect(found.matches.map(({ ref }) => ref)).toEqual([button.elements[0].ref])
      }
    })
  }
})
