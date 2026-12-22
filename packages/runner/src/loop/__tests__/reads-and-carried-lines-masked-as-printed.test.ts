import { describe, expect, it } from 'vitest'
import { buildScreenState, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import {
  APP_OBSERVED_DATA_CLOSE,
  APP_OBSERVED_DATA_OPEN,
  escapeAppObservedDataMarkers,
} from '@vostride/agent-qa-safety'
import type { Platform } from '@vostride/agent-qa-schema'
import { metVerification } from '../../testing/condition-verdicts.js'
import { executeStep } from '../index.js'
import { LLMPlanner } from '../planner.js'
import type { CarriedArtifacts } from '../ports.js'
import { buildVerifierCitationSources } from '../prompts.js'
import { LLMVerifier } from '../verifier.js'
import {
  makeAdapter,
  makeFakeTokenAccounting,
  makeLoopPorts,
  makeStepContext,
} from './loop-harness.js'
import { recordingModel } from './recording-model.js'

function screen(platform: Platform) {
  return buildScreenState({
    platform,
    nodes: [{ role: 'text', name: 'Labels', bounds: { x: 12, y: 12, width: 190, height: 38 } }],
    viewport: { width: 390, height: 840 },
    coordSpace: 'viewport',
    timestamp: 1700000000000,
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 840 },
  }).state
}

function redaction(declared: string) {
  const secretRedactor = new SecretRedactor(SecretStore.fromEnvContent(`SYNTHETIC='${declared}'`))
  const mask = (text: string) => secretRedactor.redactString(text)
  const replacement = mask(declared)
  expect(replacement !== declared).toBe(true)
  return { secretRedactor, mask, replacement }
}

async function recordRead(
  platform: Platform,
  declared: string,
  kind: 'reportValue' | 'assertAI',
  values: string[],
  carriedArtifacts?: CarriedArtifacts,
) {
  const step = 'Read the labels'
  const state = screen(platform)
  const { secretRedactor, mask, replacement } = redaction(declared)
  let turns = 0
  const plan = recordingModel(mask, () => {
    const value = values[turns++]
    return {
      type: 'tool-call',
      toolCallId: `read-${turns}`,
      toolName: `common_${kind}`,
      input: JSON.stringify({
        ...(kind === 'reportValue' ? { value } : { claim: value, mode: 'text' }),
        reasoning: step,
        confidence: 0.95,
        stepComplete: turns === values.length,
        doesActionAdvanceUsTowardsGoal: true,
      }),
    }
  })
  const source = carriedArtifacts ? 'carried' : 'read'
  let line = ''
  let omitted = false
  const verify = recordingModel(mask, (text) => {
    const reply = metVerification({ step, after: state })
    if (carriedArtifacts) {
      const heading = `Carried from earlier steps in this test:\n${APP_OBSERVED_DATA_OPEN}\n`
      line = text.split(heading)[1]?.split('\n')[0] ?? ''
    } else {
      line = text.split('\n').find((part) => part.startsWith(`read 1: ${kind} `)) ?? ''
      omitted = text.includes('… 2 more reads omitted …')
    }
    const quote = values.length > 1 ? line.slice('read 1: '.length) : line
    reply.conditions[0].citations = [{ source, quote }]
    return { type: 'text', text: JSON.stringify(reply) }
  })
  const verifier = new LLMVerifier(verify, makeFakeTokenAccounting())
  const ports = makeLoopPorts({
    adapter: { ...makeAdapter({ observeResults: [state] }), platform },
    planner: new LLMPlanner(plan, platform, undefined, undefined, makeFakeTokenAccounting()),
    verifier: {
      verify: verifier.verify.bind(verifier),
      async judgeClaim() {
        return { outcome: 'judged', verdict: true, rationale: 'Labels match' }
      },
    },
    secretRedactor,
    carriedArtifacts,
    plannerConfig: { maxActions: 80, maxPlanningTurns: 80, previousStepCount: 0 },
    settlePolicy: { maxPolls: 0, planIntervalMs: 0, verifyIntervalMs: 0 },
  })
  const context = makeStepContext({
    stepInstruction: step,
    stepNumber: carriedArtifacts ? 2 : 1,
    stepCount: 2,
  })
  const result = await executeStep(step, ports, context)
  const condition = result.evidence?.conditionVerdicts?.conditions[0]
  expect(line.length > 0).toBe(true)
  expect(condition?.citations[0]?.source === source).toBe(true)
  expect(condition?.citations[0]?.found).toBe(true)
  expect(condition?.verdict === 'met').toBe(true)
  expect(result.status === 'passed').toBe(true)
  return { line, omitted, replacement, mask }
}

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('step record with the %s marker', (_, marker) => {
  const value = `pebble ${marker} violet`
  const trailing = `${value}"`
  const declarations = [
    ['the bare value', value],
    ['a trailing quote', trailing],
    ['both quotes', `"${value}"`],
    ['unrelated words', 'other words'],
  ]
  const reports = Array.from({ length: 52 }, (_, i) => i === 0 || i === 51 ? value : `Note ${i}`)

  for (const platform of ['web', 'android', 'ios'] as const) {
    for (const kind of ['reportValue', 'assertAI'] as const) {
      for (const [label, declared] of declarations) {
        it(`cites ${kind} masked as printed on ${platform} with ${label} declared`, async () => {
          const { line, mask } = await recordRead(platform, declared, kind, [value])
          const shown = escapeAppObservedDataMarkers(mask(`"${value}"`))
          const verdict = kind === 'assertAI' ? ' (text): judged true: Labels match' : ''
          expect(line === `read 1: ${kind} ${shown}${verdict}`, 'verifier read').toBe(true)
        })
      }
    }

    it(`cites a report masked as printed on ${platform} and repeated past the cap`, async () => {
      const { line, omitted, replacement } = await recordRead(
        platform, trailing, 'reportValue', reports,
      )
      expect(omitted).toBe(true)
      expect(line === `read 1: reportValue "${replacement}`, 'first report').toBe(true)
    })

    it(`keeps a report masked as printed across the line cut on ${platform}`, async () => {
      const prefix = 'read 1: reportValue "'
      const padding = 'x'.repeat(300 - prefix.length - 10)
      const { line, replacement } = await recordRead(platform, trailing, 'reportValue', [
        padding + value,
      ])
      expect(line.length).toBe(300)
      expect(line.includes('pebble') || line.includes('violet'), 'word across the cut').toBe(false)
      expect(line === (prefix + padding + replacement).slice(0, 299) + '…').toBe(true)
    })

    // No request holds the lines past the cap. Read their parts from the builder.
    it(`keeps an omitted report masked as printed in the citation parts on ${platform}`, () => {
      const state = screen(platform)
      const { mask, replacement } = redaction(trailing)
      const reads = reports.map((report, i) => ({
        index: i + 1,
        kind: 'reportValue' as const,
        text: `"${mask(report)}"`,
      }))
      const sources = buildVerifierCitationSources(
        state, state, { type: 'reportValue', value }, undefined,
        { startScreen: state, actions: [], reads, carried: [] }, mask,
      )
      const last = sources.unshownReads?.find((part) => part.read === 51)
      expect(last !== undefined).toBe(true)
      expect(last?.text === `read 52: reportValue "${replacement}`, 'omitted report').toBe(true)
    })
  }

  it('cites a carried write masked as printed from the action prefix into the text', async () => {
    const declared = `action 1: Clipboard write (writeText): "${marker}`
    const { line, replacement } = await recordRead('web', declared, 'reportValue', ['Done'], {
      downloads: [],
      clipboard: {
        stepNumber: 1,
        actionIndex: 1,
        evidence: {
          source: 'writeText',
          text: `${marker} remainder`,
          readBack: 'matched',
          truncated: false,
        },
      },
    })
    const expected = `carried from step 1, ${replacement} remainder", read back matched`
    expect(line === expected, 'masked carried prefix').toBe(true)
  })
})
