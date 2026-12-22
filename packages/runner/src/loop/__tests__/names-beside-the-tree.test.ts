import { describe, expect, it } from 'vitest'
import { buildScreenState, quotedName, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import {
  APP_OBSERVED_DATA_CLOSE,
  APP_OBSERVED_DATA_OPEN,
  escapeAppObservedDataMarkers,
} from '@vostride/agent-qa-safety'
import type { Platform } from '@vostride/agent-qa-schema'
import { metVerification } from '../../testing/condition-verdicts.js'
import { executeStep } from '../index.js'
import { LLMPlanner } from '../planner.js'
import { LLMVerifier } from '../verifier.js'
import {
  makeAdapter,
  makeFakeTokenAccounting,
  makeLoopPorts,
  makeStepContext,
} from './loop-harness.js'
import { nameExamples, recordingModel } from './recording-model.js'

function screen(platform: Platform, role: string, name: string) {
  const attributes = platform === 'android' && role === 'text'
    ? { 'resource-id': 'android:id/alertTitle' }
    : undefined
  return buildScreenState({
    platform,
    nodes: [{ role, name, attributes, bounds: { x: 12, y: 12, width: 190, height: 38 } }],
    viewport: { width: 390, height: 840 },
    coordSpace: 'viewport',
    timestamp: 1700000000000,
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 840 },
  }).state
}

async function checkAction(
  platform: Platform,
  { name, declared }: { name: string; declared: string },
  unrelated = false,
) {
  const secretRedactor = new SecretRedactor(SecretStore.fromEnvContent(`LABEL=${declared}`))
  const mask = (text: string) => secretRedactor.redactString(text)
  const replacement = mask(declared)
  const button = screen(platform, 'button', name)
  const role = platform === 'android' ? 'text' : platform === 'ios' ? 'alert' : 'dialog'
  const dialog = screen(platform, role, name)
  const step = 'Open the details'
  const ref = button.elements[0].ref
  const verb = platform === 'web' ? 'click' : 'tap'
  const plan = recordingModel(mask, () => ({
    type: 'tool-call',
    toolCallId: 'open',
    toolName: platform === 'web' ? 'web_click' : 'mobile_tap',
    input: JSON.stringify({
      ref,
      reasoning: 'Select the item',
      confidence: 0.95,
      stepComplete: true,
      doesActionAdvanceUsTowardsGoal: true,
    }),
  }))
  const requests: string[] = []
  const verify = recordingModel(mask, (text) => {
    requests.push(text)
    const reply = metVerification({ step })
    const final = text.match(/^- (?:dialog|alert|text) "(.*)" \[ref=.*$/m)
    const action = text.split('\n').find((line) => line.startsWith(`1. ${verb} `))
    if (!final || !action) throw new Error('Missing the final screen or the action')
    reply.conditions[0].citations = [
      { source: 'final-screen', quote: final[0] },
      { source: 'action', quote: action },
    ]
    reply.dialogs = [{ name: final[1], account: 'requested', reasoning: 'Requested' }]
    return { type: 'text', text: JSON.stringify(reply) }
  })
  const ports = makeLoopPorts({
    adapter: { ...makeAdapter({ observeResults: [button, dialog] }), platform },
    planner: new LLMPlanner(plan, platform, undefined, undefined, makeFakeTokenAccounting()),
    verifier: new LLMVerifier(verify, makeFakeTokenAccounting()),
    secretRedactor,
    plannerConfig: { maxActions: 3, maxPlanningTurns: 3, previousStepCount: 0 },
    settlePolicy: { maxPolls: 0, planIntervalMs: 0, verifyIntervalMs: 0 },
  })
  const result = await executeStep(step, ports, makeStepContext({ stepInstruction: step }))
  const condition = result.evidence?.conditionVerdicts?.conditions[0]
  expect(condition?.verdict).toBe('met')
  expect(condition?.citations.map(({ source, found }) => ({ source, found }))).toEqual([
    { source: 'final-screen', found: true },
    { source: 'action', found: true },
  ])
  const lines = requests[0].split('\n')
  const action = lines.find((line) => line.startsWith(`1. ${verb} `))!
  for (const kind of ['button', role]) {
    const line = lines.find((entry) => entry.startsWith(`- ${kind} `))
    expect(line?.includes(replacement)).toBe(!unrelated)
  }
  if (unrelated) {
    const printed = escapeAppObservedDataMarkers(quotedName(name))
    expect(action === `1. ${verb} on ref="${ref}" (button ${printed}) → success`).toBe(true)
  } else {
    expect.soft(action.includes(replacement)).toBe(true)
    expect.soft(action.includes(escapeAppObservedDataMarkers(declared))).toBe(false)
  }
}

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('an action with the %s marker', (_, marker) => {
  const { space, 'only once quoted': quoted, ...breaks } = nameExamples(marker)
  for (const platform of ['web', 'android', 'ios'] as const) {
    it(`masks the name beside the tree on ${platform} with one space`, async () => {
      await checkAction(platform, space)
    })

    for (const [input, example] of Object.entries(breaks)) {
      it(`masks the name beside the tree on ${platform} with ${input}`, async () => {
        await checkAction(platform, example)
      })
    }

    it(`masks a name beside the tree on ${platform} that matches only once quoted`, async () => {
      await checkAction(platform, quoted)
    })

    it(`keeps the rewrite beside the tree on ${platform} for an unrelated value`, async () => {
      await checkAction(platform, { name: space.name, declared: 'other words' }, true)
    })
  }
})
