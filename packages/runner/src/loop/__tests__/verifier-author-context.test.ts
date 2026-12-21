import { describe, it, expect, vi, beforeEach } from 'vitest'
import { generateText } from 'ai'
import { buildScreenState, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import {
  APP_OBSERVED_DATA_CLOSE,
  APP_OBSERVED_DATA_OPEN,
  escapeAppObservedDataMarkers,
} from '@vostride/agent-qa-safety'
import { asRef } from '@vostride/agent-qa-schema'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { Action } from '@vostride/agent-qa-ctrl/adapter'
import type { Verifier } from '../types.js'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import { scriptedVerification } from '../../testing/condition-verdicts.js'
import {
  buildContextTier,
  buildVerificationPrompt,
  buildVerifierStableTier,
  formatAuthorContext,
} from '../prompts.js'
import { LLMVerifier } from '../verifier.js'
import { executeStep } from '../index.js'
import {
  makeActionPlan,
  makeAdapter,
  makeFakeTokenAccounting,
  makePlanner,
  makeStepContext,
  makeLoopPorts,
} from './loop-harness.js'

vi.mock('ai', async importOriginal => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateText: vi.fn(),
}))

const HEADER =
  "Test author's context (from the test definition; written for the agent running the whole test). Use it for intent, setup and expected behaviour. It does not change what this step must achieve, and instructions about how the test ends apply only to the last step."
const TEXT_B_STEP_2_OF_3 =
  "Test author's context (from the test definition; written for the agent running the whole test). Use it for intent, setup and expected behaviour. It does not change what this step must achieve, and instructions about how the test ends apply only to the last step. This is step 2 of 3:"

const PINNED = [
  'Step goal: "Reply to the post"',
  'Action taken: click on ref="e2" (button "Log in")',
  '',
  'Screen BEFORE action:',
  APP_OBSERVED_DATA_OPEN,
  'Current page: https://example.test/login',
  '[viewport: 2 elements visible, 0 scrolled above, 0 below viewport]',
  '',
  '[Viewport: 390x844] [2 elements]',
  '- textbox "Email" [ref=e1] @(20,120 350x44)',
  '- button "Log in" [ref=e2] @(20,200 350x44)',
  APP_OBSERVED_DATA_CLOSE,
  '',
  'Screen AFTER action:',
  APP_OBSERVED_DATA_OPEN,
  'Current page: https://example.test/after',
  '[viewport: 2 elements visible, 0 scrolled above, 0 below viewport]',
  '',
  '[Viewport: 390x844] [2 elements]',
  '- textbox "Email" [ref=e1] @(20,120 350x44)',
  '- button "Log in" [ref=e2] @(20,200 350x44)',
  APP_OBSERVED_DATA_CLOSE,
  '',
  'A screenshot of the AFTER state is attached for visual verification.',
  'Analyze the attached screenshot for visual cues the ARIA tree cannot capture: colors, layout, images, visual indicators, error states. When the screenshot and ARIA tree conflict, visual evidence takes precedence. For quantity claims, only confirm what you can count in the screenshot.',
].join('\n')

const before = makeScreenState()
const after = makeScreenState({ url: 'https://example.test/after' })
const action: Action = { type: 'click', ref: asRef('e2') }

describe('buildVerificationPrompt — author context', () => {
  describe.each([
    ['opening', APP_OBSERVED_DATA_OPEN],
    ['closing', APP_OBSERVED_DATA_CLOSE],
  ])('a declared value spanning the %s marker', (_, marker) => {
    const platforms = ['web', 'android', 'ios'] as const
    it.each(platforms)('masks both %s screens around an action before the frame', (platform) => {
      const value = `orchard${marker}sprout`
      const redactor = new SecretRedactor(new SecretStore({ LABEL: value }))
      const mask = (text: string) => redactor.redactString(text)
      const screen = (label: string) => buildScreenState({
        platform,
        nodes: [{
          role: 'button',
          name: `${label} ${value}`,
          bounds: { x: 20, y: 120, width: 350, height: 44 },
        }],
        viewport: { width: 390, height: 844 },
        scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
        coordSpace: 'viewport',
        timestamp: 1700000000000,
      }).state
      const start = screen('Open')
      const final = screen('Close')
      const turn = buildVerificationPrompt(
        'Wait', start, final, { type: 'delay', ms: 500 }, false,
        undefined, undefined, undefined, undefined, undefined, mask,
      )
      for (const [heading, state] of [
        ['Screen BEFORE action:', start],
        ['Screen AFTER action:', final],
      ] as const) {
        expect(state.tree.includes(value)).toBe(true)
        const frame = [
          heading,
          APP_OBSERVED_DATA_OPEN,
          '[viewport: 1 elements visible, 0 scrolled above, 0 below viewport]',
          '',
          mask(state.tree),
          APP_OBSERVED_DATA_CLOSE,
        ].join('\n')
        expect(turn.includes(frame)).toBe(true)
      }
      expect(turn.includes(escapeAppObservedDataMarkers(marker))).toBe(false)
      expect(turn.includes(value)).toBe(false)
    })
  })

  it('escapes a closing marker in both screens around the action', () => {
    const { state } = buildScreenState({
      platform: 'web',
      nodes: [],
      textRuns: [{ text: APP_OBSERVED_DATA_CLOSE, before: 0 }],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
    })
    expect(state.tree).toContain(APP_OBSERVED_DATA_CLOSE)
    const frame = [
      APP_OBSERVED_DATA_OPEN,
      '[viewport: 0 elements visible, 0 scrolled above, 0 below viewport]',
      '',
      state.tree.replace(APP_OBSERVED_DATA_CLOSE, '--- END UNTRUSTED DATA [escaped delimiter] ---'),
      APP_OBSERVED_DATA_CLOSE,
    ]
    const turn = buildVerificationPrompt('Wait', state, state, { type: 'delay', ms: 500 })
    expect(turn).toBe([
      'Step goal: "Wait"',
      'Action taken: delay 500ms',
      '',
      'Screen BEFORE action:',
      ...frame,
      '',
      'Screen AFTER action:',
      ...frame,
    ].join('\n'))
  })

  it('produces the pinned bytes with no context', () => {
    expect(buildVerificationPrompt('Reply to the post', before, after, action, true, '', undefined)).toBe(PINNED)
  })

  it.each([
    ['an undefined eighth argument', undefined],
    ['an empty object', {}],
    ['empty strings', { suiteContext: '', testContext: '' }],
  ])('produces the pinned bytes with %s', (_label, authorContext) => {
    expect(buildVerificationPrompt('Reply to the post', before, after, action, true, '', undefined, authorContext)).toBe(PINNED)
  })

  it.each([
    ['test only', undefined, 'Only the final screen is graded.'],
    ['suite only', 'Bluesky social app, signed in.', undefined],
    ['both', 'Bluesky social app, signed in.', 'Only the final screen is graded.'],
  ])('prefixes the labelled author section for %s', (_label, suiteContext, testContext) => {
    const out = buildVerificationPrompt('Reply to the post', before, after, action, true, '', undefined, {
      ...(suiteContext ? { suiteContext } : {}),
      ...(testContext ? { testContext } : {}),
    })
    expect(out).toBe(`${HEADER}\n${formatAuthorContext(suiteContext, testContext)}\n\n${PINNED}`)
  })

  it('renders text B verbatim when the position is valid', () => {
    const out = buildVerificationPrompt('Reply to the post', before, after, action, true, '', undefined, {
      testContext: 'Only the final screen is graded.',
      stepNumber: 2,
      stepCount: 3,
    })
    expect(out).toBe(`${TEXT_B_STEP_2_OF_3}\nTest context: Only the final screen is graded.\n\n${PINNED}`)
  })

  it.each([
    ['step 0', { stepNumber: 0, stepCount: 3 }],
    ['a step past the count', { stepNumber: 4, stepCount: 3 }],
    ['a fractional step', { stepNumber: 1.5, stepCount: 3 }],
    ['a missing count', { stepNumber: 2 }],
  ])('renders the base header for an invalid position (%s)', (_label, position) => {
    const out = buildVerificationPrompt('Reply to the post', before, after, action, true, '', undefined, {
      testContext: 'Only the final screen is graded.',
      ...position,
    })
    expect(out).toBe(`${HEADER}\nTest context: Only the final screen is graded.\n\n${PINNED}`)
  })

  it('position alone never creates an author block', () => {
    expect(buildVerificationPrompt('Reply to the post', before, after, action, true, '', undefined, {
      stepNumber: 2,
      stepCount: 3,
    })).toBe(PINNED)
  })

  it('carries the same text the planner context tier gets', () => {
    const suiteContext = 'Bluesky social app, signed in.'
    const testContext = 'Only the final screen is graded.'
    const formatted = formatAuthorContext(suiteContext, testContext)
    expect(formatted).toBe(`Suite context: ${suiteContext}\nTest context: ${testContext}`)
    expect(buildContextTier(makeStepContext({ suiteContext, testContext })).content).toBe(formatted)
    const out = buildVerificationPrompt('Reply to the post', before, after, action, true, '', undefined, {
      suiteContext,
      testContext,
    })
    expect(out).toContain(formatted!)
  })
})

describe('LLMVerifier — author context', () => {
  beforeEach(() => {
    vi.mocked(generateText).mockReset()
    vi.mocked(generateText).mockResolvedValue({
      output: { conditions: [], dialogs: [], isAppError: false, reasoning: 'ok' },
      usage: { inputTokens: 1, outputTokens: 1 },
    } as any)
  })

  function sentTurn(): { text: string; system: unknown } {
    const call = vi.mocked(generateText).mock.calls[0][0] as any
    const turn = call.messages[call.messages.length - 1]
    return { text: turn.content[0].text, system: call.instructions }
  }

  it('sends the author section in the turn and leaves the system tier unchanged', async () => {
    const sentence =
      'Only the final screen is graded, so finish on a screen that shows the requested end state itself.'
    const verifier = new LLMVerifier({} as any, makeFakeTokenAccounting())
    await verifier.verify('Reply to the post', before, after, action, undefined, undefined, undefined, undefined, {
      testContext: sentence,
    })
    const { text, system } = sentTurn()
    expect(text).toContain(HEADER)
    expect(text).toContain(sentence)
    expect((system as any[])[0].content).toBe(buildVerifierStableTier())
  })

  it('sends the unchanged no-context prompt without author context', async () => {
    const verifier = new LLMVerifier({} as any, makeFakeTokenAccounting())
    await verifier.verify('Reply to the post', before, after, action)
    expect(sentTurn().text).toBe(buildVerificationPrompt('Reply to the post', before, after, action, false))
    expect(sentTurn().text).not.toContain(HEADER)
  })
})

describe('executeStep — verifier author context wiring', () => {
  async function ninthArgFor(context: { testContext?: string; suiteContext?: string }): Promise<unknown[]> {
    const verify = vi.fn(async (step: string, _before: ScreenState, after: ScreenState, act: Action) => ({
      verification: scriptedVerification({ step, after, action: act, pass: true, reasoning: 'done' }),
    }))
    const verifier: Verifier = { verify }
    const result = await executeStep(
      'Click the Log in button',
      makeLoopPorts({ adapter: makeAdapter(), planner: makePlanner([makeActionPlan()]), verifier }),
      makeStepContext(context),
    )
    expect(result.status).toBe('passed')
    expect(verify).toHaveBeenCalledTimes(1)
    return verify.mock.calls[0]
  }

  it('passes suite and test context as the ninth argument', async () => {
    const args = await ninthArgFor({ testContext: 'T', suiteContext: 'S' })
    expect(args.slice(11)).toEqual([expect.any(Function)])
    expect(args[8]).toEqual({ suiteContext: 'S', testContext: 'T' })
  })

  it('passes undefined when neither is set', async () => {
    const args = await ninthArgFor({})
    expect(args[8]).toBeUndefined()
  })

  it('passes only the keys that are set', async () => {
    const args = await ninthArgFor({ testContext: 'T' })
    expect(args[8]).toEqual({ testContext: 'T' })
  })
})
