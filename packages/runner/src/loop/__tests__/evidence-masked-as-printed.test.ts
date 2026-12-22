import { describe, expect, it } from 'vitest'
import { buildScreenState, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import {
  APP_OBSERVED_DATA_CLOSE,
  APP_OBSERVED_DATA_OPEN,
  escapeAppObservedDataMarkers,
} from '@vostride/agent-qa-safety'
import type { Action, ClipboardEvidence, DownloadEvidence } from '@vostride/agent-qa-schema'
import { metVerification } from '../../testing/condition-verdicts.js'
import { executeStep } from '../index.js'
import { LLMPlanner } from '../planner.js'
import type { CarriedArtifacts } from '../ports.js'
import { buildVerificationPrompt, buildVerifierCitationSources } from '../prompts.js'
import { LLMVerifier } from '../verifier.js'
import {
  makeAdapter,
  makeFakeTokenAccounting,
  makeLoopPorts,
  makeStepContext,
} from './loop-harness.js'
import { recordingModel } from './recording-model.js'

function screen(role: string, name: string) {
  return buildScreenState({
    platform: 'web',
    nodes: [{ role, name, bounds: { x: 12, y: 12, width: 190, height: 38 } }],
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

function clipboard(text: string): ClipboardEvidence {
  return { source: 'writeText', text, readBack: 'matched', truncated: false }
}

function download(suggestedFilename: string): DownloadEvidence {
  return { suggestedFilename, extension: '', state: 'completed', size: 1, sha256: 'a'.repeat(64) }
}

const step = 'Select and continue'
const writePrefix = 'action 1: Clipboard write (writeText): "'

async function recordEvidence(
  declared: string,
  metadata: { clipboard: ClipboardEvidence[] } | { download: DownloadEvidence[] } | undefined,
  carriedArtifacts?: CarriedArtifacts,
) {
  const { secretRedactor, mask, replacement } = redaction(declared)
  const start = screen('button', 'Select')
  const more = screen('button', 'Continue')
  const done = screen('heading', 'Done')
  let turns = 0
  let history = ''
  let line = ''
  const source = carriedArtifacts ? 'carried' : 'action'
  const plan = recordingModel(mask, (text) => {
    if (++turns === 2) history = text.match(/^(?:Clipboard write|Download ).*$/m)?.[0] ?? ''
    return {
      type: 'tool-call',
      toolCallId: `select-${turns}`,
      toolName: 'web_click',
      input: JSON.stringify({
        ref: (turns === 1 ? start : more).elements[0].ref,
        reasoning: 'Select the item',
        confidence: 0.95,
        stepComplete: turns === 2,
        doesActionAdvanceUsTowardsGoal: true,
      }),
    }
  })
  const verify = recordingModel(mask, (text) => {
    const reply = metVerification({ step, after: done })
    if (carriedArtifacts) {
      const carried = /^carried from step 1, action 1: (?:Clipboard write|Download ).*$/m
      line = text.match(carried)?.[0] ?? ''
    } else if (declared.startsWith(writePrefix)) {
      // The replacement takes the runner's prefix too.
      const heading = `Operation evidence (by action):\n${APP_OBSERVED_DATA_OPEN}\n`
      line = text.split(heading)[1]?.split('\n')[0] ?? ''
    } else {
      line = text.match(/^action 1: (?:Clipboard write|Download ).*$/m)?.[0] ?? ''
    }
    reply.conditions[0].citations = [{ source, quote: line }]
    return { type: 'text', text: JSON.stringify(reply) }
  })
  const ports = makeLoopPorts({
    adapter: makeAdapter({
      observeResults: [start, more, done],
      executeResults: [{ success: true, metadata }, { success: true }],
    }),
    planner: new LLMPlanner(plan, 'web', undefined, undefined, makeFakeTokenAccounting()),
    verifier: new LLMVerifier(verify, makeFakeTokenAccounting()),
    secretRedactor,
    carriedArtifacts,
    plannerConfig: { maxActions: 2, maxPlanningTurns: 2, previousStepCount: 0 },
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
  return { history, line, replacement, mask }
}

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('operation evidence with the %s marker', (_, marker) => {
  const value = `pebble ${marker} violet`
  const rewritten = escapeAppObservedDataMarkers(value)
  const quoted = [
    ['a trailing quote', `${value}"`],
    ['both quotes', `"${value}"`],
  ]

  for (const kind of ['clipboard write', 'completed download']) {
    const isWrite = kind === 'clipboard write'
    const metadata = isWrite ? { clipboard: [clipboard(value)] } : { download: [download(value)] }
    const declarations = [...quoted, ['the bare value', value], ['unrelated words', 'other words']]
    for (const [label, declared] of declarations) {
      it(`checks a ${kind} masked as printed with ${label} declared`, async () => {
        const { history, line, mask } = await recordEvidence(declared, metadata)
        const shown = escapeAppObservedDataMarkers(mask(`"${value}"`))
        const expected = isWrite
          ? `Clipboard write (writeText): ${shown}, read back matched`
          : `Download ${shown} (no extension): completed, 1 bytes, sha256 ${'a'.repeat(64)}`
        expect.soft(history === expected, 'planner history').toBe(true)
        expect.soft(line === `action 1: ${expected}`, 'verifier evidence').toBe(true)
      })
    }

    for (const [label, declared] of quoted) {
      // Only a direct caller builds a request without a record. The loop always supplies one.
      it(`checks a ${kind} masked as printed without a record for ${label}`, () => {
        const { mask, replacement } = redaction(declared)
        const evidence = isWrite
          ? { clipboard: [clipboard(value)] }
          : { downloads: [download(value)] }
        const before = screen('button', 'Select')
        const after = screen('heading', 'Done')
        const action: Action = { type: 'click', ref: before.elements[0].ref! }
        const request = buildVerificationPrompt(
          step, before, after, action, false, undefined, undefined, undefined,
          evidence, undefined, mask,
        )
        const sources = buildVerifierCitationSources(
          before, after, action, evidence, undefined, mask,
        )
        const line = request.match(/^(?:Clipboard write|Download ).*$/m)?.[0] ?? ''
        expect(sources.action.some(({ text }) => text.split('\n').includes(line))).toBe(true)
        expect.soft(line.includes(replacement), 'evidence without a record').toBe(true)
        expect(line.includes(rewritten)).toBe(false)
      })

      it(`cites a carried ${kind} masked as printed for ${label}`, async () => {
        const origin = { stepNumber: 1, actionIndex: 1 }
        const carried = isWrite
          ? { downloads: [], clipboard: { ...origin, evidence: clipboard(value) } }
          : { downloads: [{ ...origin, evidence: download(value) }] }
        const { line, replacement } = await recordEvidence(declared, undefined, carried)
        expect(line.includes(replacement)).toBe(true)
        expect(line.includes(rewritten)).toBe(false)
      })
    }
  }

  it('keeps a truncated clipboard write masked as printed with a leading quote', async () => {
    const { history, line, replacement } = await recordEvidence(`"${value}`, {
      clipboard: [clipboard(value + 'x'.repeat(2000))],
    })
    expect(history.includes('(truncated)')).toBe(true)
    expect.soft(history.includes(replacement), 'truncated history').toBe(true)
    expect.soft(line.includes(replacement), 'truncated evidence').toBe(true)
    expect.soft(history.includes(rewritten) || line.includes(rewritten)).toBe(false)
    expect(line.length).toBe(300)
  })

  it('keeps a clipboard write masked as printed across the evidence cut', async () => {
    const padding = 'x'.repeat(300 - writePrefix.length - 10)
    const { history, line, replacement } = await recordEvidence(`${value}"`, {
      clipboard: [clipboard(padding + value)],
    })
    expect(line.length).toBe(300)
    const hasWord = line.includes('pebble') || line.includes('violet')
    expect.soft(hasWord, 'word across the cut').toBe(false)
    expect.soft(history.includes(replacement), 'history across the cut').toBe(true)
    expect.soft(line === (writePrefix + padding + replacement).slice(0, 299) + '…').toBe(true)
  })

  it('keeps a clipboard write masked as printed from the action prefix into the text', async () => {
    const { history, line, replacement } = await recordEvidence(writePrefix + marker, {
      clipboard: [clipboard(`${marker} remainder`)],
    })
    expect(history.includes(escapeAppObservedDataMarkers(marker))).toBe(true)
    expect.soft(line.startsWith(`${replacement} remainder`), 'masked action prefix').toBe(true)
    expect(line.includes(escapeAppObservedDataMarkers(marker))).toBe(false)
  })
})
