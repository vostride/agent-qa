import { describe, expect, it } from 'vitest'
import { buildScreenState, quotedName, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import type { ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import {
  APP_OBSERVED_DATA_CLOSE,
  APP_OBSERVED_DATA_OPEN,
  escapeAppObservedDataMarkers,
} from '@vostride/agent-qa-safety'
import type { Action, Platform, ScreenState } from '@vostride/agent-qa-schema'
import { metVerification } from '../../testing/condition-verdicts.js'
import { defaultRegistry } from '../../tools/index.js'
import { displayedName } from '../displayed-name.js'
import { executeStep } from '../index.js'
import { LLMPlanner } from '../planner.js'
import { buildVerificationPrompt, buildVerifierCitationSources } from '../prompts.js'
import { RECORD_LINE_CHAR_CAP, type VerifierStepRecord } from '../step-record.js'
import { LLMVerifier } from '../verifier.js'
import {
  makeAdapter,
  makeFakeTokenAccounting,
  makeLoopPorts,
  makeStepContext,
} from './loop-harness.js'
import { nameExamples, recordingModel } from './recording-model.js'

function screen(platform: Platform, role: string, ...names: string[]) {
  const attributes = platform === 'android' && role === 'text'
    ? { 'resource-id': 'android:id/alertTitle' }
    : undefined
  return buildScreenState({
    platform,
    nodes: names.map((name, index) => ({
      role, name, attributes, bounds: { x: 12, y: 12 + index * 50, width: 190, height: 38 },
    })),
    viewport: { width: 390, height: 840 },
    coordSpace: 'viewport',
    timestamp: 1700000000000,
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 840 },
  }).state
}

async function recordRetry(
  platform: Platform,
  declared: string,
  buttons: ScreenState,
  toolName: string,
  refs: { ref: string } | { fromRef: string; toRef: string },
  failure: ActionResult | 'target-mismatch',
) {
  const secretRedactor = new SecretRedactor(SecretStore.fromEnvContent(`LABEL=${declared}`))
  const mask = (text: string) => secretRedactor.redactString(text)
  const step = 'Select the details'
  const fresh = screen(platform, 'button', ...buttons.elements.map(({ name }) => name))
  const done = screen(platform, 'button', 'Done')
  let turns = 0
  let retry = ''
  let verification = ''
  const plan = recordingModel(mask, (text) => {
    if (++turns === 2) retry = text
    return {
      type: 'tool-call',
      toolCallId: `select-${turns}`,
      toolName,
      input: JSON.stringify({
        ...refs,
        ...(turns === 1 && failure === 'target-mismatch'
          ? { target: { role: 'button', name: 'Cancel' } }
          : {}),
        reasoning: 'Select the item',
        confidence: 0.95,
        stepComplete: true,
        doesActionAdvanceUsTowardsGoal: true,
      }),
    }
  })
  const verify = recordingModel(mask, (text) => {
    verification = text
    return { type: 'text', text: JSON.stringify(metVerification({ step, after: done })) }
  })
  const adapter = makeAdapter({
    observeResults: [buttons, fresh, done],
    executeResults: failure === 'target-mismatch' ? undefined : [failure, { success: true }],
  })
  const ports = makeLoopPorts({
    adapter: { ...adapter, platform },
    planner: new LLMPlanner(plan, platform, undefined, undefined, makeFakeTokenAccounting()),
    verifier: new LLMVerifier(verify, makeFakeTokenAccounting()),
    secretRedactor,
    plannerConfig: { maxActions: 3, maxPlanningTurns: 3, previousStepCount: 0 },
    settlePolicy: { maxPolls: 0, planIntervalMs: 0, verifyIntervalMs: 0 },
  })
  const result = await executeStep(step, ports, makeStepContext({ stepInstruction: step }))
  expect(retry.length > 0 && verification.length > 0).toBe(true)
  return { retry, verification, replacement: mask(declared), result }
}

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('a target refusal with the %s marker', (_, marker) => {
  const { name, declared } = nameExamples(marker).LF
  for (const platform of ['web', 'android', 'ios'] as const) {
    it(`masks the cut refusal beside the tree on ${platform}`, async () => {
      const button = screen(platform, 'button', `${'x'.repeat(66)} ${name}`)
      const ref = button.elements[0].ref!
      const tool = platform === 'web' ? 'web_click' : 'mobile_tap'
      const { retry, verification, result } = await recordRetry(
        platform, declared, button, tool, { ref }, 'target-mismatch',
      )
      const action = verification.match(/^1\. (?:click|tap) .*target-mismatch: .*$/m)?.[0]
      const error = result.evidence?.subActions[0]?.result.error
      expect(result.status === 'passed').toBe(true)
      expect(retry.includes('Sub-action 1 failed: target-mismatch: ')).toBe(true)
      expect(action !== undefined && error?.startsWith('target-mismatch: ')).toBe(true)
      for (const word of ['pebble', 'violet']) {
        expect.soft(retry.includes(word), 'next planner request').toBe(false)
        expect.soft(action?.includes(word), 'first verifier action').toBe(false)
        expect.soft(error?.includes(word), 'recorded refusal').toBe(false)
      }
    })
  }
})

function staleBinding(platform: Platform, ref: string): ActionResult {
  return platform === 'web'
    ? {
        success: false,
        error: 'Binding lost',
        metadata: { binding: { outcome: 'binding-lost', ref, inputSent: false } },
      }
    : { success: false, error: `Unknown ref "${ref}"` }
}

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('a stale ref with the %s marker', (_, marker) => {
  const examples = nameExamples(marker)
  const unrelated = { name: examples.space.name, declared: 'other words' }
  for (const platform of ['web', 'android', 'ios'] as const) {
    for (const [input, { name, declared }] of Object.entries({ ...examples, unrelated })) {
      it(`shows the stale name beside the tree on ${platform} with ${input}`, async () => {
        const button = screen(platform, 'button', name)
        const ref = button.elements[0].ref!
        const tool = platform === 'web' ? 'web_click' : 'mobile_tap'
        const { retry, verification, replacement } = await recordRetry(
          platform, declared, button, tool, { ref }, staleBinding(platform, ref),
        )
        const prefix = `ref ${ref}: button `
        const line = retry.split('\n').find((part) => part.startsWith(prefix))
        const tree = retry.match(/^- button (".*") \[ref=/m)?.[1]
        const start = verification.match(/^- button (".*") \[ref=/m)?.[1]
        const action = verification.match(/^1\. (?:tap|click) .* \(button (".*")\) →/m)?.[1]
        expect(!!start && start === action).toBe(true)
        expect.soft(!!tree && line === prefix + tree).toBe(true)
        if (input === 'unrelated') {
          expect(line === prefix + escapeAppObservedDataMarkers(quotedName(name))).toBe(true)
        } else {
          expect.soft(line?.includes(replacement)).toBe(true)
          expect.soft(line?.includes(escapeAppObservedDataMarkers(declared))).toBe(false)
        }
      })
    }

    const drag = defaultRegistry.getForPlatform(platform).find((tool) => tool.type === 'drag')
    if (!drag) continue
    it(`masks both stale drag names beside the tree on ${platform}`, async () => {
      const { name, declared } = examples.LF
      const buttons = screen(platform, 'button', name, `Drop ${name}`)
      const fromRef = buttons.elements[0].ref!
      const toRef = buttons.elements[1].ref!
      const { retry, replacement } = await recordRetry(
        platform, declared, buttons, drag.id, { fromRef, toRef }, staleBinding(platform, toRef),
      )
      for (const [lane, ref] of Object.entries({ fromRef, toRef })) {
        const line = retry.split('\n').find((part) => part.startsWith(`${lane} ${ref}: button `))
        expect.soft(line?.includes(replacement)).toBe(true)
        expect.soft(line?.includes(escapeAppObservedDataMarkers(declared))).toBe(false)
      }
    })
  }
})

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('a covered web button with the %s marker', (_, marker) => {
  it('masks the blocker name beside the tree on the next turn', async () => {
    const { name, declared } = nameExamples(marker).LF
    const button = screen('web', 'button', 'Continue')
    const ref = button.elements[0].ref!
    const covered = {
      success: false,
      error: 'Target covered',
      metadata: {
        blockedTarget: {
          reason: 'covered',
          ref,
          inputSent: false,
          blocker: { role: 'dialog', name },
        },
      },
    }
    const { retry, replacement } = await recordRetry(
      'web', declared, button, 'web_click', { ref }, covered,
    )
    const lines = retry.split('\n')
    const heading = lines.indexOf('What covers it:')
    expect(heading >= 0 && lines[heading + 1] === APP_OBSERVED_DATA_OPEN).toBe(true)
    const line = lines[heading + 2]
    expect.soft(line === `dialog "Open ${replacement}"`).toBe(true)
    expect.soft(line.includes(escapeAppObservedDataMarkers(declared))).toBe(false)
  })
})

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('a read with the %s marker', (_, marker) => {
  const fields = { first: `pebble ${marker}`, second: 'violet' }
  const declared = `${fields.first}, second = ${fields.second}`
  const secretRedactor = new SecretRedactor(new SecretStore({ LABEL: declared }))
  const mask = (text: string) => secretRedactor.redactString(text)
  const replacement = mask(declared)
  const extract: Extract<Action, { type: 'extractAI' }> = {
    type: 'extractAI',
    query: 'read the labels',
    schema: [
      { name: 'first', type: 'string', description: 'first label' },
      { name: 'second', type: 'string', description: 'second label' },
    ],
  }

  async function recordRead(
    { type, ...args }: Extract<Action, { type: 'extractAI' | 'reportValue' | 'assertAI' }>,
    labels = fields,
  ) {
    const step = 'Read the labels'
    const state = screen('web', 'text', 'Labels')
    const plan = recordingModel(mask, () => ({
      type: 'tool-call',
      toolCallId: 'read',
      toolName: `common_${type}`,
      input: JSON.stringify({
        ...args,
        reasoning: 'Read the labels',
        confidence: 0.95,
        stepComplete: true,
        doesActionAdvanceUsTowardsGoal: true,
      }),
    }))
    let request = ''
    const model = recordingModel(mask, (text) => {
      request = text
      return { type: 'text', text: JSON.stringify(metVerification({ step, after: state })) }
    })
    const verifier = new LLMVerifier(model, makeFakeTokenAccounting())
    const ports = makeLoopPorts({
      adapter: makeAdapter({ observeResults: [state] }),
      planner: new LLMPlanner(plan, 'web', undefined, undefined, makeFakeTokenAccounting()),
      verifier: {
        verify: verifier.verify.bind(verifier),
        async extractData() {
          return { outcome: 'extracted', fields: labels }
        },
        async judgeClaim() {
          return { outcome: 'judged', verdict: true, rationale: declared }
        },
      },
      secretRedactor,
      plannerConfig: { maxActions: 3, maxPlanningTurns: 3, previousStepCount: 0 },
      settlePolicy: { maxPolls: 0, planIntervalMs: 0, verifyIntervalMs: 0 },
    })
    await executeStep(step, ports, makeStepContext({ stepInstruction: step }))
    const lines = request.split('\n')
    const heading = lines.indexOf('Values read in this step:')
    expect(heading >= 0 && lines[heading + 1] === APP_OBSERVED_DATA_OPEN).toBe(true)
    const line = lines[heading + 2]
    expect(line.startsWith(`read 1: ${type} `)).toBe(true)
    return line
  }

  it('masks an extractAI read beside the tree after joining its values', async () => {
    const rewritten = escapeAppObservedDataMarkers(declared)
    expect(rewritten.includes(declared)).toBe(false)
    const line = await recordRead(extract)
    expect.soft(line === `read 1: extractAI "read the labels": first = ${replacement}`).toBe(true)
    expect.soft(line.includes(rewritten)).toBe(false)
  })

  it('keeps the extractAI read beside the tree when the joined values differ', async () => {
    const line = await recordRead(extract, { ...fields, second: 'yellow' })
    const first = escapeAppObservedDataMarkers(fields.first)
    const expected = `read 1: extractAI "read the labels": first = ${first}, second = yellow`
    expect(line === expected).toBe(true)
  })

  it('masks a reportValue read beside the tree before the frame', async () => {
    const line = await recordRead({ type: 'reportValue', value: declared })
    expect(line === `read 1: reportValue "${replacement}"`).toBe(true)
  })

  it('masks the claim and rationale of an assertAI read beside the tree', async () => {
    const line = await recordRead({ type: 'assertAI', claim: declared, mode: 'text' })
    const expected = `read 1: assertAI "${replacement}" (text): judged true: ${replacement}`
    expect(line === expected).toBe(true)
  })
})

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

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('the verifier builders with the %s marker', (_, marker) => {
  const { space, LF, 'only once quoted': quoted } = nameExamples(marker)

  function build(
    { name, declared }: { name: string; declared: string },
    options: { fill?: string; record?: boolean; noMask?: boolean } = {},
  ) {
    const redactor = new SecretRedactor(SecretStore.fromEnvContent(`LABEL=${declared}`))
    const mask = (text: string) => redactor.redactString(text)
    const role = options.fill === undefined ? 'button' : 'textbox'
    const state = screen('web', role, name)
    const ref = state.elements[0].ref!
    const action: Action = options.fill === undefined
      ? { type: 'click', ref }
      : { type: 'fill', ref, text: options.fill, clearMode: 'replace', submit: false }
    const element = { role, name: mask(name) }
    const record: VerifierStepRecord | undefined = options.record
      ? {
          startScreen: state,
          actions: [{ index: 1, action, element, outcome: 'success' }],
          reads: [],
          carried: [],
        }
      : undefined
    const supplied = options.noMask ? undefined : mask
    const prompt = buildVerificationPrompt(
      'Open the details', state, state, action, false, undefined, undefined, undefined,
      undefined, record, supplied,
    )
    const sources = buildVerifierCitationSources(state, state, action, undefined, record, supplied)
    const prefix = record ? `1. ${action.type} ` : 'Action taken: '
    const line = prompt.split('\n').find((part) => part.startsWith(prefix))!
    const [shown, plain] = sources.action
    return { line, cited: shown.text, plain: plain?.text, replacement: mask(declared), mask, ref }
  }

  it('masks the Action taken line beside the tree and its plain name without a record', () => {
    const { line, cited, plain, replacement } = build(LF)
    expect(cited === line).toBe(true)
    expect.soft(line.includes(replacement)).toBe(true)
    expect.soft(line.includes(LF.declared)).toBe(false)
    expect.soft(plain === `Open ${replacement}`).toBe(true)
  })

  it('keeps the original marker beside the tree without a record or a mask', () => {
    const { line, cited, plain, ref } = build(space, { noMask: true })
    const expected = `Action taken: click on ref="${ref}" (button ${quotedName(space.name)})`
    expect(line === expected).toBe(true)
    expect(cited === line).toBe(true)
    expect(plain === space.name).toBe(true)
  })

  it('cuts the name beside the tree and its plain citation at the same character', () => {
    const name = `${LF.name} ${'details '.repeat(35)}`
    const { line, cited, plain, mask, replacement } = build(
      { ...LF, name },
      { record: true, fill: 'x'.repeat(130) },
    )
    const target = ' (textbox "'
    expect(line.length === RECORD_LINE_CHAR_CAP && line.endsWith('…')).toBe(true)
    expect(cited.endsWith('…') && cited.includes(target)).toBe(true)
    const kept = line.slice(line.indexOf(target))
    expect(kept === cited.slice(cited.indexOf(target))).toBe(true)
    expect.soft(plain === kept.slice(target.length, -1)).toBe(true)
    expect.soft(plain?.includes(replacement)).toBe(true)
    expect.soft(!!plain && displayedName(name, mask).startsWith(plain)).toBe(true)
  })

  it('keeps a fill template beside the tree while masking the field name', () => {
    const fill = '{{secret:LABEL}}'
    const { line, mask, replacement } = build(LF, { record: true, fill })
    expect(mask(fill) === fill).toBe(false)
    expect(line.includes(`text="${fill}"`)).toBe(true)
    expect(line.includes(`(textbox "Open ${replacement}")`)).toBe(true)
  })

  for (const record of [true, false]) {
    const path = record ? 'with a record' : 'without a record'

    it(`cites only the line beside the tree for a name masked once quoted ${path}`, () => {
      const { line, cited, plain, replacement } = build(quoted, { record })
      expect(cited === line).toBe(true)
      expect.soft(line.includes(replacement)).toBe(true)
      expect.soft(plain === undefined).toBe(true)
    })

    it(`masks the role and name beside the tree together ${path}`, () => {
      const example = { name: space.name, declared: `(button ${quotedName(space.name)})` }
      const { line, cited, plain, replacement } = build(example, { record })
      expect(cited === line).toBe(true)
      expect.soft(line.includes(replacement)).toBe(true)
      expect.soft(plain === undefined).toBe(true)
    })
  }

  it('keeps only the cut line beside the tree when the mask changes the quote', () => {
    const name = `${quoted.name} ${'details '.repeat(35)}`
    const { line, cited, plain, replacement } = build(
      { ...quoted, name },
      { record: true, fill: 'x'.repeat(130) },
    )
    expect(line.endsWith('…') && cited.endsWith('…')).toBe(true)
    expect(line.includes(replacement) && cited.includes(replacement)).toBe(true)
    expect(plain === undefined).toBe(true)
  })
})
