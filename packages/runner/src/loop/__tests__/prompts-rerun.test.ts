import { describe, it, expect } from 'vitest'
import type { ModelMessage } from 'ai'
import { composeTurnMessages } from '../prompts.js'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { StepContext } from '../types.js'
import { buildAgentScreenState } from './screen-fixtures.js'

function makeScreenState(): ScreenState {
  return buildAgentScreenState({
    tree: '- button "Submit" [ref=e1]',
    elements: [{ ref: 'e1', role: 'button', name: 'Submit', attributes: {} }],
    timestamp: 0,
    metadata: { coordSpace: 'viewport', viewportWidth: 0, viewportHeight: 0 },
  })
}

function makeContext(overrides: Partial<StepContext> = {}): StepContext {
  return {
    stepInstruction: 'click submit',
    testName: 'checkout test',
    previousSteps: [],
    plannerModel: {} as any,
    verifierModel: {} as any,
    ...overrides,
  }
}

// Concatenate the text parts of the per-turn ModelMessage[] into one rendered string
// so the existing content assertions run unchanged against the turn content.
function renderTurn(messages: ModelMessage[]): string {
  return messages
    .map((m) =>
      typeof m.content === 'string'
        ? m.content
        : m.content
            .map((part) => ('text' in part && typeof part.text === 'string' ? part.text : ''))
            .join(''),
    )
    .join('\n')
}

const ADAPT = 'Adapt based on why the previous attempt failed rather than repeating the same approach.'

describe('re-run context block', () => {
  const screenState = makeScreenState()

  it('renders the attempt number, the failure summary and the adapt sentence, and claims nothing carries forward', () => {
    const ctx = makeContext({
      isRerun: true,
      rerunAttempt: 2,
      previousFailureSummary: 'step 4 timed out waiting for the confirmation toast',
    })
    const result = renderTurn(composeTurnMessages(ctx, screenState))

    expect(result).toContain('re-run attempt 2')
    expect(result).toContain('The previous attempt failed at: step 4 timed out waiting for the confirmation toast')
    expect(result).toContain(ADAPT)
    expect(result).not.toContain('carry')
    expect(result).not.toContain('start fresh')
  })

  it('renders the attempt banner and the adapt sentence alone when no failure summary or fresh start is stated', () => {
    const ctx = makeContext({ isRerun: true, rerunAttempt: 3 })
    const result = renderTurn(composeTurnMessages(ctx, screenState))

    expect(result).toContain('re-run attempt 3')
    expect(result).toContain('A previous attempt of this test failed')
    expect(result).not.toContain('The previous attempt failed at')
    expect(result).toContain(`failed.\n${ADAPT}`)
    expect(result).not.toContain('carry')
  })

  it('says the browser, its storage and working memory start fresh on a browser re-run', () => {
    const ctx = makeContext({
      isRerun: true,
      rerunAttempt: 1,
      previousFailureSummary: 'step 2 failed: the cart was empty',
      rerunFreshStart: 'browser',
    })
    const result = renderTurn(composeTurnMessages(ctx, screenState))

    expect(result).toContain('re-run attempt 1')
    expect(result).toContain('The previous attempt failed at: step 2 failed: the cart was empty')
    expect(result).toContain(
      `The browser, its storage and working memory start fresh: nothing the earlier attempt did remains. ${ADAPT}`,
    )
    expect(result).not.toContain('carry')
  })

  it('says the app was reopened with its data cleared on an app re-run that resets its data', () => {
    const ctx = makeContext({ isRerun: true, rerunAttempt: 1, rerunFreshStart: 'app-reset' })
    const result = renderTurn(composeTurnMessages(ctx, screenState))

    expect(result).toContain(
      `The app was reopened with its data cleared, and working memory starts fresh: nothing the earlier attempt did remains. ${ADAPT}`,
    )
    expect(result).not.toContain('browser')
  })

  it('says the app was reopened and its data was kept on an app re-run that preserves its data', () => {
    const ctx = makeContext({ isRerun: true, rerunAttempt: 1, rerunFreshStart: 'app-preserved' })
    const result = renderTurn(composeTurnMessages(ctx, screenState))

    expect(result).toContain(`The app was reopened and its data was kept. Working memory starts fresh. ${ADAPT}`)
    expect(result).not.toContain('nothing the earlier attempt did remains')
  })

  it('produces turn content identical to a non-rerun turn when isRerun is absent (no re-run wording leaks)', () => {
    const baseline = makeContext()
    const withAbsentRerunFields = makeContext({
      isRerun: false,
      rerunAttempt: undefined,
      previousFailureSummary: undefined,
    })

    const baselinePrompt = renderTurn(composeTurnMessages(baseline, screenState))
    const absentPrompt = renderTurn(composeTurnMessages(withAbsentRerunFields, screenState))

    expect(absentPrompt).toBe(baselinePrompt)
    expect(absentPrompt).not.toContain('re-run attempt')
    expect(absentPrompt).not.toContain('RE-RUN CONTEXT')
  })
})
