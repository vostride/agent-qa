import { describe, it, expect, vi } from 'vitest'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { PlatformAdapter, Action, ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import { SecretRedactor, SecretStore, buildScreenState } from '@vostride/agent-qa-ctrl'
import {
  APP_OBSERVED_DATA_CLOSE,
  APP_OBSERVED_DATA_OPEN,
  escapeAppObservedDataMarkers,
} from '@vostride/agent-qa-safety'
import { executeStep } from '../index.js'
import type { CarriedArtifacts } from '../ports.js'
import { buildVerificationPrompt, composeTurnMessages } from '../prompts.js'
import type { Planner, StepContext, Verifier } from '../types.js'
import { buildAgentScreenState } from './screen-fixtures.js'
import {
  makeActionPlan,
  makeLoopPorts,
  makePlanner,
  makeStepContext,
  makeVerifier,
} from './loop-harness.js'

const SECRET = 'opal-harbour-71'
const MARKER = '[secret:VAULT_CODE]'
const BOUNDS = { x: 0, y: 0, width: 300, height: 40 }

function redactor(value = SECRET): SecretRedactor {
  return new SecretRedactor(new SecretStore({ VAULT_CODE: value }))
}

function recordingAdapter(
  observation: ScreenState,
  calls: Action[],
  firstResult?: ActionResult,
): PlatformAdapter {
  return {
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      return observation
    },
    async execute(action: Action): Promise<ActionResult> {
      calls.push(action)
      if (calls.length === 1 && firstResult) return firstResult
      return { success: true }
    },
  }
}

function screenPlanner(
  screens: ScreenState[],
  contexts: StepContext[],
  action: Record<string, unknown> & { type: string },
  planAgain = false,
): Planner {
  return {
    async plan(_step, screen, context) {
      screens.push(screen)
      contexts.push({ ...context, subActionHistory: [...(context.subActionHistory ?? [])] })
      const stepComplete = !planAgain || contexts.length > 1
      return { plan: makeActionPlan({ action, stepComplete }) }
    },
  }
}

async function run(
  observation: ScreenState,
  action: Record<string, unknown> & { type: string },
  value = SECRET,
  options: {
    firstResult?: ActionResult
    carriedArtifacts?: CarriedArtifacts
    planAgain?: boolean
  } = {},
) {
  const calls: Action[] = []
  const screens: ScreenState[] = []
  const contexts: StepContext[] = []
  const verify = vi.fn(makeVerifier().verify)
  const ports = makeLoopPorts({
    adapter: recordingAdapter(observation, calls, options.firstResult),
    planner: screenPlanner(screens, contexts, action, options.planAgain),
    verifier: { verify },
    carriedArtifacts: options.carriedArtifacts,
    plannerConfig: { maxActions: 4, maxPlanningTurns: 4, previousStepCount: 0 },
    secretRedactor: redactor(value),
  })
  const result = await executeStep('Fill in the vault code', ports, makeStepContext())
  const request = (withRecord = true) => verifierRequest(verify.mock.calls[0], withRecord).text
  return { calls, screens, contexts, result, request }
}

function verifierRequest(args: Parameters<Verifier['verify']>, withRecord = true) {
  const [
    step, before, after, action, shot, , note, predicate, author, evidence, record, mask,
  ] = args
  const text = buildVerificationPrompt(
    step, before, after, action, !!shot, note, predicate, author, evidence,
    withRecord ? record : undefined, mask,
  )
  return { text, after, record }
}

describe('a declared secret inside an observed value', () => {
  it('masks a value the verifier reasoning holds only once folded in step evidence', async () => {
    const value = 'juniper orchard'
    const secretRedactor = redactor(value)
    const state = buildAgentScreenState({
      platform: 'web',
      elements: [{ role: 'button', name: 'Open vault', bounds: BOUNDS }],
    })
    const action = { type: 'click', ref: 'e1' }
    const ports = makeLoopPorts({
      adapter: recordingAdapter(state, []),
      planner: makePlanner([makeActionPlan({ action, stepComplete: true })]),
      verifier: makeVerifier([{ success: true, reasoning: 'Opened the juniper  orchard vault' }]),
      secretRedactor,
    })
    const result = await executeStep('Open the vault', ports, makeStepContext())
    const condition = result.evidence?.conditionVerdicts?.conditions[0]
    expect(condition?.verdict).toBe('met')
    expect.soft(condition?.reason.includes(value)).toBe(false)
    expect(condition?.reason.includes(secretRedactor.redactString(value))).toBe(true)
  })

  it.each([
    {
      reader: 'the judge',
      method: 'judgeClaim',
      action: { type: 'assertAI', claim: 'the vault button is visible', mode: 'text' },
    },
    {
      reader: 'the extractor',
      method: 'extractData',
      action: {
        type: 'extractAI',
        query: 'read the button label',
        schema: [{ name: 'label', type: 'string', description: 'the button label' }],
      },
    },
  ] as const)("hands $reader the run's mask before the frame", async ({ method, action }) => {
    const { state } = buildScreenState({
      platform: 'web',
      nodes: [{ role: 'button', name: `Vault ${SECRET}`, bounds: BOUNDS }],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
    })
    const verifier = {
      ...makeVerifier(),
      judgeClaim: vi.fn<NonNullable<Verifier['judgeClaim']>>().mockResolvedValue({
        outcome: 'judged',
        verdict: true,
        rationale: 'the button is visible',
      }),
      extractData: vi.fn<NonNullable<Verifier['extractData']>>().mockResolvedValue({
        outcome: 'extracted',
        fields: { label: 'Vault' },
      }),
    }
    const ports = makeLoopPorts({
      adapter: recordingAdapter(state, []),
      planner: makePlanner([makeActionPlan({ action, stepComplete: true })]),
      verifier,
      secretRedactor: redactor(),
    })
    await executeStep('Read the vault button', ports, makeStepContext())
    const [, screen, options] = verifier[method].mock.calls[0]
    expect(screen.tree.includes(SECRET)).toBe(true)
    expect(typeof options.mask === 'function').toBe(true)
    const masked = options.mask?.(screen.tree)
    expect(masked === screen.tree.replace(SECRET, MARKER)).toBe(true)
    expect(masked?.includes(SECRET)).toBe(false)
  })

  describe.each([
    ['opening', APP_OBSERVED_DATA_OPEN],
    ['closing', APP_OBSERVED_DATA_CLOSE],
  ])('a declared value spanning the %s marker', (_, marker) => {
    const value = `orchard${marker}sprout`
    const click = { type: 'click', ref: 'e1' }
    const button = (name: string) => buildAgentScreenState({
      platform: 'web',
      elements: [{ role: 'button', name, bounds: BOUNDS }],
    })
    const download = {
      suggestedFilename: `report-${value}.csv`,
      extension: '.csv',
      size: 18,
      sha256: 'a'.repeat(64),
      state: 'completed',
    } as const
    const downloadResult = { success: true, metadata: { download: [download] } }
    const downloadLine =
      `Download "report-${value}.csv" (.csv): completed, 18 bytes, sha256 ${download.sha256}`

    function checkLine(text: string, heading: string, line: string) {
      const start = [heading, APP_OBSERVED_DATA_OPEN, ''].join('\n')
      const section = text.split(start)[1] ?? ''
      const end = section.indexOf(`\n${APP_OBSERVED_DATA_CLOSE}`)
      expect(end > 0).toBe(true)
      const lines = section.slice(0, end).split('\n')
      expect(lines.includes(line.replace(value, MARKER))).toBe(true)
      expect(text.includes(escapeAppObservedDataMarkers(line))).toBe(false)
      expect(text.includes(value)).toBe(false)
    }

    it('masks an acted element name in the step record before the frame', async () => {
      const { request } = await run(button(`Open ${value}`), click, value)
      checkLine(
        request(),
        'Actions in this step:',
        `1. click on ref="e1" (button "Open ${value}") → success`,
      )
    })

    it('masks action error text in the step record before the frame', async () => {
      const { request } = await run(button('Open'), click, value, {
        firstResult: { success: false, error: `Cannot open ${value}` },
        planAgain: true,
      })
      checkLine(
        request(),
        'Actions in this step:',
        `1. click on ref="e1" (button "Open") → failure: Cannot open ${value}`,
      )
    })

    it('masks a carried line in the step record before the frame', async () => {
      const { request } = await run(button('Open'), click, value, {
        carriedArtifacts: {
          downloads: [{ stepNumber: 1, actionIndex: 2, evidence: download }],
        },
      })
      checkLine(
        request(),
        'Carried from earlier steps in this test:',
        `carried from step 1, action 2: ${downloadLine}`,
      )
    })

    it('masks operation evidence in the step record before the frame', async () => {
      const { request } = await run(button('Export'), click, value, { firstResult: downloadResult })
      checkLine(
        request(),
        'Operation evidence (by action):',
        `action 1: ${downloadLine}`,
      )
      checkLine(
        request(false),
        'Operation evidence from the actions taken in this step:',
        downloadLine,
      )
    })

    it('masks a value read by assertValue in the step record before the frame', async () => {
      const action = {
        type: 'assertValue', expr: 'document.title', op: 'contains', expected: 'Item',
      }
      const { request } = await run(button('Open'), action, value, {
        firstResult: { success: true, data: `Item ${value}` },
      })
      checkLine(
        request(),
        'Values read in this step:',
        `read 1: assertValue expr contains "Item": passed (read "Item ${value}")`,
      )
    })

    it('masks a reportValue read in the step record before the frame', async () => {
      const { request } = await run(button('Open'), { type: 'reportValue', value }, value)
      checkLine(
        request(),
        'Values read in this step:',
        `read 1: reportValue "${value}"`,
      )
    })

    it('masks download evidence in the history before the frame', async () => {
      const { contexts, screens } = await run(button('Export'), click, value, {
        firstResult: downloadResult,
        planAgain: true,
      })
      const evidence = contexts[1].subActionHistory?.[0]?.evidence
      const frame = [
        APP_OBSERVED_DATA_OPEN,
        downloadLine.replace(value, MARKER),
        APP_OBSERVED_DATA_CLOSE,
      ].join('\n')
      expect(evidence === frame).toBe(true)
      const turn = composeTurnMessages(contexts[1], screens[1])
        .map((message) => String(message.content))
        .join('\n')
      expect(turn.includes(`Operation evidence: ${frame}`)).toBe(true)
      expect(turn.includes(escapeAppObservedDataMarkers(downloadLine))).toBe(false)
      expect(turn.includes(value)).toBe(false)
    })

    for (const stepFailed of [false, true]) {
      const path = stepFailed ? 'when the planner gives up' : 'after a click'
      it(`masks the verifier's request before the frame ${path}`, async () => {
        const secretRedactor = redactor(value)
        const { state } = buildScreenState({
          platform: 'web',
          nodes: [{ role: 'button', name: `Open ${value}`, bounds: BOUNDS }],
          viewport: { width: 390, height: 844 },
          scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
          coordSpace: 'viewport',
          timestamp: 1700000000000,
        })
        const verify = vi.fn(makeVerifier().verify)
        const plan = makeActionPlan({
          action: { type: 'click', ref: 'e1' },
          stepComplete: !stepFailed,
          stepFailed,
        })
        const ports = makeLoopPorts({
          adapter: recordingAdapter(state, []),
          planner: makePlanner([plan]),
          verifier: { verify },
          secretRedactor,
        })
        await executeStep('Open the vault', ports, makeStepContext())
        const { after, record, text: request } = verifierRequest(verify.mock.calls[0])
        expect(record?.observations?.at(-1)?.for).toBe(stepFailed ? 'ending' : 'verify')
        const line = after.tree.split('\n').find((part) => part.startsWith('- button '))!
        expect(line.includes(value)).toBe(true)
        const final = request.split('Screen now (settled, after the last action):\n')[1]
        expect(final.includes(secretRedactor.redactString(line))).toBe(true)
        expect(request.includes(line)).toBe(false)
        expect(request.includes(value)).toBe(false)
      })
    }
  })

  it.each([
    ['opening', APP_OBSERVED_DATA_OPEN],
    ['closing', APP_OBSERVED_DATA_CLOSE],
  ])("masks the %s marker in the planner's observation before the frame", async (_, marker) => {
    const value = `orchard${marker}sprout`
    const { state } = buildScreenState({
      platform: 'web',
      nodes: [{ role: 'button', name: `Open ${value}`, bounds: BOUNDS }],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
    })
    const { screens, contexts } = await run(state, { type: 'click', ref: 'e1' }, value)
    const printed = screens[0].tree.split('\n').find((line) => line.startsWith('- button '))
    if (!printed) throw new Error('Expected a button line')
    expect(printed.includes(value)).toBe(true)
    const content = composeTurnMessages(contexts[0], screens[0]).at(-2)?.content
    if (typeof content !== 'string') throw new Error('Expected a text observation')
    expect(content.includes(`- button "Open ${MARKER}"`)).toBe(true)
    expect(content.includes(printed)).toBe(false)
    expect(content.includes(value)).toBe(false)
  })

  it('the planner never reads a declared secret, nor does the recorded state', async () => {
    const { state: observation } = buildScreenState({
      platform: 'web',
      nodes: [{ role: 'textbox', name: 'Vault code', value: SECRET, bounds: BOUNDS }],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
    })
    expect(observation.tree).toContain(`value: ${JSON.stringify(SECRET)}`)
    const { screens, result } = await run(observation, { type: 'click', ref: 'e1' })
    expect(screens).toHaveLength(1)
    expect(screens[0].elements[0].value).toBe(MARKER)
    expect(screens[0].tree).toContain(`value: ${JSON.stringify(MARKER)}`)
    expect(screens[0].tree).not.toContain(SECRET)
    expect(JSON.stringify(screens[0])).not.toContain(SECRET)
    const stateBefore = result.evidence?.subActions[0]?.stateBefore
    expect(stateBefore?.elements[0].value).toBe(MARKER)
    expect(stateBefore?.tree).toContain(`value: ${JSON.stringify(MARKER)}`)
    expect(stateBefore?.tree).not.toContain(SECRET)
    expect(JSON.stringify(stateBefore)).not.toContain(SECRET)
  })

  it('a select already on an option labelled with a secret is still skipped', async () => {
    const observation = buildAgentScreenState({
      platform: 'web',
      elements: [{ ref: 'e1', role: 'combobox', name: 'Vault', value: SECRET, bounds: BOUNDS }],
    })
    observation.elements[0].selectedOptions = [{ label: SECRET, value: 'vault-opal' }]
    const { calls, result } = await run(observation, { type: 'select', ref: 'e1', value: SECRET })
    expect(calls).toHaveLength(0)
    const sub = result.evidence?.subActions[0]
    expect(sub?.operationEvidence?.input?.[0]).toEqual({
      verb: 'select',
      inputSent: false,
      currentState: MARKER,
      property: 'value',
    })
    expect(sub?.result.metadata?.['idempotentNoop']).toEqual({
      currentState: MARKER,
      property: 'value',
      inputSent: false,
    })
  })
})
