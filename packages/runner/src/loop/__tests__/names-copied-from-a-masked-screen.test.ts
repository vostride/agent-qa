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
import { readTargetRefusalMeta, type Platform } from '@vostride/agent-qa-schema'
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
  const attributes = platform === 'android' && role === 'text'
    ? { 'resource-id': 'android:id/alertTitle' }
    : undefined
  return buildScreenState({
    platform,
    nodes: names.map((name, index) => ({
      role,
      name,
      attributes,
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
  options: {
    cache?: RecordingCache
    openDialogByRef?: boolean
    stated?: { name: string; byRef: boolean }
  } = {},
) {
  const step = 'Open the details'
  const buttons = screen(platform, 'button', names)
  const role = platform === 'android' ? 'text' : platform === 'ios' ? 'alert' : 'dialog'
  const done = options.openDialogByRef
    ? screen(platform, role, names)
    : screen(platform, 'heading', ['Details'])
  const adapter = { ...adapterOver([buttons, done]), platform }
  const mask = (text: string) => secretRedactor.redactString(text)
  let plans = 0
  let refusal: unknown
  const plan = recordingModel(mask, (text) => ({
    type: 'tool-call',
    toolCallId: `open-${++plans}`,
    toolName: platform === 'web' ? 'web_click' : 'mobile_tap',
    input: JSON.stringify({
      ...(options.openDialogByRef || options.stated?.byRef ? { ref: buttons.elements[0].ref } : {}),
      ...(!options.openDialogByRef && {
        target: options.stated ? { role: 'button', name: options.stated.name } : copiedButton(text),
      }),
      reasoning: 'Select the item',
      confidence: 0.95,
      stepComplete: true,
      doesActionAdvanceUsTowardsGoal: true,
    }),
  }))
  const verify = recordingModel(mask, (text) => {
    const reply = metVerification({ step, after: done })
    if (options.openDialogByRef) {
      const line = text.match(/^- (?:dialog|alert|text) "(.*)" \[ref=.*$/m)
      if (!line) throw new Error('Missing dialog on the final screen')
      reply.conditions[0].citations = [{ source: 'final-screen', quote: line[0] }]
      reply.dialogs = [{ name: line[1], account: 'requested', reasoning: 'Requested' }]
    }
    return { type: 'text', text: JSON.stringify(reply) }
  })
  const logger = {
    debug() {},
    info() {},
    warn(_message: string, data?: Record<string, unknown>) {
      refusal ??= data?.code
    },
  }
  const ports = makeLoopPorts({
    adapter,
    cache: options.cache,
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
  const values = { PIN_1: space.declared, USER: 'fern', USER_2: `raven ${marker} moss` }
  const redactor = new SecretRedactor(new SecretStore(values))
  const order = `Order 55 ${values.PIN_1}`
  for (const platform of ['web', 'android', 'ios'] as const) {
    async function refused(name: string, stated: string, byRef: boolean) {
      const run = await chooseButton(platform, [name], redactor, {
        stated: { name: stated, byRef },
      })
      const block = readTargetRefusalMeta(run.result.evidence?.subActions[0]?.result)
      expect(run.executed).toEqual([])
      expect(block?.kind).toBe('target-mismatch')
      return block?.reasons
    }

    it(`refuses a borrowed digit copied from a masked screen on ${platform}`, async () => {
      expect(await refused(order, 'Order 1', true)).toEqual(['name-number'])
    })

    it(`refuses a different replacement copied from a masked screen on ${platform}`, async () => {
      const other = redactor.redactString(values.USER)
      expect(await refused(values.USER_2, other, true)).toEqual(['name-no-shared-word'])
    })

    it(`refuses a partial name copied from a masked screen on ${platform}`, async () => {
      const part = redactor.redactString(values.PIN_1)
      expect(await refused(order, part, false)).toEqual(['name-no-shared-word', 'name-number'])
    })

    it(`checks the trailing number copied from a masked screen on ${platform}`, async () => {
      expect(await refused('Order 55', 'Order 1', true)).toEqual(['name-number'])
    })

    async function sent(name: string) {
      const run = await chooseButton(platform, [name], redactor)
      const block = readTargetRefusalMeta(run.result.evidence?.subActions[0]?.result)
      expect.soft(block?.kind).toBeUndefined()
      expect(run.executed).toMatchObject([run.first])
      expect(run.result.status).toBe('passed')
    }

    it(`acts on a lone replacement copied from a masked screen on ${platform}`, async () => {
      await sent(values.USER_2)
    })

    it(`acts on a name with an extra digit copied from a masked screen on ${platform}`, () =>
      sent(order),
    )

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
      const run = () => chooseButton(platform, [space.name], redactorFor(space.declared), { cache })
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

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('a requested dialog with the %s marker', (_, marker) => {
  const { 'only once quoted': _quoted, ...matching } = nameExamples(marker)
  const unrelated = { name: matching.space.name, declared: 'other words' }
  const cases = { ...matching, unrelated }
  for (const platform of ['web', 'android', 'ios'] as const) {
    async function checkDialog(name: string, redactor: SecretRedactor) {
      const run = await chooseButton(platform, [name], redactor, { openDialogByRef: true })
      const verdict = run.result.evidence?.conditionVerdicts
      expect(verdict?.conditions[0].citations[0]?.found).toBe(true)
      expect(verdict?.conditions[0].verdict).toBe('met')
      expect.soft(verdict?.openDialogs?.[0]?.account).toBe('requested')
      expect.soft(run.result.status).toBe('passed')
      expect(run.executed).toMatchObject([run.first])
    }

    for (const [input, { name, declared }] of Object.entries(cases)) {
      it(`accepts a dialog copied from a masked screen on ${platform} with ${input}`, async () => {
        await checkDialog(name, redactorFor(declared))
      })
    }

    it(`accepts a dialog copied from a masked screen on ${platform} with two values`, async () => {
      const { name, declared } = matching.LF
      const store = SecretStore.fromEnvContent(`LABEL=${declared}\nOTHER=other words`)
      await checkDialog(name, new SecretRedactor(store))
    })
  }
})
