import { describe, expect, it } from 'vitest'
import { buildScreenState, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import { APP_OBSERVED_DATA_CLOSE, APP_OBSERVED_DATA_OPEN } from '@vostride/agent-qa-safety'
import type { Platform } from '@vostride/agent-qa-schema'
import { metVerification } from '../../testing/condition-verdicts.js'
import { executeStep } from '../index.js'
import { LLMPlanner } from '../planner.js'
import { LLMVerifier } from '../verifier.js'
import { adapterOver } from './fixtures/saved-path.js'
import { makeFakeTokenAccounting, makeLoopPorts, makeStepContext } from './loop-harness.js'
import { nameExamples, recordingModel } from './recording-model.js'

async function openDialogs(
  platform: Platform,
  titles: string[],
  accounts: number,
  secretRedactor: SecretRedactor,
) {
  const step = 'Open the details'
  const screen = {
    platform,
    viewport: { width: 390, height: 840 },
    coordSpace: 'viewport',
    timestamp: 1700000000000,
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 840 },
  } as const
  const bounds = { x: 12, y: 12, width: 190, height: 38 }
  const before = buildScreenState({
    ...screen,
    nodes: [{ role: 'button', name: 'Open', bounds }],
  }).state
  const after = buildScreenState({
    ...screen,
    nodes: titles.map((name, i) => ({
      name,
      role: platform === 'android' ? 'text' : platform === 'ios' ? 'alert' : 'dialog',
      attributes: platform === 'android' ? { 'resource-id': 'android:id/alertTitle' } : undefined,
      bounds: { ...bounds, y: bounds.y + 50 * i },
    })),
  }).state
  const mask = (text: string) => secretRedactor.redactString(text)
  let plans = 0
  const plan = recordingModel(mask, () => ({
    type: 'tool-call',
    toolCallId: `open-${++plans}`,
    toolName: platform === 'web' ? 'web_click' : 'mobile_tap',
    input: JSON.stringify({
      ref: before.elements[0].ref,
      reasoning: 'Select the item',
      confidence: 0.95,
      stepComplete: true,
      doesActionAdvanceUsTowardsGoal: true,
    }),
  }))
  const verify = recordingModel(mask, (text) => {
    const finalScreen = text.split('Screen now (settled, after the last action):')[1]
    const lines = [...finalScreen.matchAll(/^- (?:dialog|alert|text) "(.*)" \[ref=.*$/gm)]
    if (lines.length !== 2) throw new Error('Expected two open dialogs on the final screen')
    const reply = metVerification({ step, after })
    reply.conditions[0].citations = [{ source: 'final-screen', quote: lines[0][0] }]
    reply.dialogs = lines.slice(0, accounts).map((line) => ({
      name: line[1],
      account: 'requested',
      reasoning: 'Requested',
    }))
    return { type: 'text', text: JSON.stringify(reply) }
  })
  const logger = { debug() {}, info() {}, warn() {} }
  const ports = makeLoopPorts({
    adapter: { ...adapterOver([before, after]), platform },
    planner: new LLMPlanner(plan, platform, logger, undefined, makeFakeTokenAccounting()),
    verifier: new LLMVerifier(verify, makeFakeTokenAccounting()),
    secretRedactor,
    plannerConfig: { maxActions: 2, maxPlanningTurns: 2, previousStepCount: 0 },
    settlePolicy: { maxPolls: 0, planIntervalMs: 0, verifyIntervalMs: 0 },
  })
  return executeStep(step, ports, makeStepContext({ stepInstruction: step }))
}

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('two open dialogs with the %s marker', (_, marker) => {
  const { space, LF } = nameExamples(marker)
  const redactor = new SecretRedactor(SecretStore.fromEnvContent(`LABEL=${space.declared}`))
  const literal = redactor.redactString(space.name)
  const encoded = `Open ${encodeURIComponent(space.declared)}`
  const first = ['requested', 'unaccounted']
  const second = ['unaccounted', 'requested']
  const both = ['requested', 'requested']

  for (const platform of ['web', 'android', 'ios'] as const) {
    for (const { label, titles, one, two } of [
      { label: 'literal replacement last', titles: [space.name, literal], one: second, two: both },
      { label: 'literal replacement first', titles: [literal, space.name], one: first, two: both },
      { label: 'encoded value last', titles: [space.name, encoded], one: first, two: both },
      { label: 'encoded value first', titles: [encoded, space.name], one: first, two: both },
      { label: 'unrelated title', titles: [space.name, 'Help'], one: first, two: both },
      { label: 'line break in the value', titles: [space.name, LF.name], one: first, two: first },
      { label: 'identical titles', titles: ['Help', 'Help'], one: both, two: both },
    ]) {
      for (const count of [1, 2]) {
        const copies = count === 1 ? 'one copied account' : 'two copied accounts'
        const expected = count === 1 ? one : two
        it(`checks ${copies} for two open dialogs on ${platform} with ${label}`, async () => {
          const result = await openDialogs(platform, titles, count, redactor)
          const verdict = result.evidence?.conditionVerdicts
          const condition = verdict?.conditions[0]
          expect(condition?.citations[0]?.source).toBe('final-screen')
          expect(condition?.citations[0]?.found).toBe(true)
          expect(condition?.verdict).toBe('met')
          const dialogs = verdict?.openDialogs
          for (const word of space.declared.split(' ')) {
            expect(dialogs?.some(({ name }) => name.includes(word))).toBe(false)
          }
          expect.soft(dialogs?.map(({ account }) => account)).toEqual(expected)
          expect.soft(result.status).toBe(expected.includes('unaccounted') ? 'failed' : 'passed')
        })
      }
    }
  }
})
