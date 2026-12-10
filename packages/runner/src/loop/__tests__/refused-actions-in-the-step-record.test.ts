import { describe, expect, it } from 'vitest'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import { executeStep } from '../index.js'
import type { LoopPorts } from '../ports.js'
import { composeTurnMessages } from '../prompts.js'
import { renderStepRecord, type VerifierStepRecord } from '../step-record.js'
import type { ActionPlan, Planner, StepContext, Verifier } from '../types.js'
import { makeActionPlan, makeLoopPorts, makeStepContext, makeVerifier } from './loop-harness.js'

type HistoryEntry = NonNullable<StepContext['subActionHistory']>[number]

const GIVE_UP: ActionPlan = makeActionPlan({
  reasoning: 'giving up',
  action: { type: 'delay', ms: 0 },
  stepComplete: false,
  stepFailed: true,
})

function turn(action: Record<string, unknown> & { type: string }): ActionPlan {
  return makeActionPlan({ reasoning: 'scripted', action: action as never, stepComplete: true })
}

interface RunOptions {
  platform?: PlatformAdapter['platform']
  execute?: (action: Action) => ActionResult
  ports?: Partial<LoopPorts>
}

// Each planning turn's history is copied before the loop changes it; the last turn repeats.
async function run(plans: ActionPlan[], options: RunOptions = {}) {
  const screen = makeScreenState()
  const executed: Action[] = []
  const calls: string[] = []
  const adapter: PlatformAdapter = {
    platform: options.platform ?? 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      calls.push('observe')
      return screen
    },
    async execute(action: Action) {
      calls.push('execute')
      executed.push(action)
      return options.execute?.(action) ?? { success: true }
    },
  }
  const contexts: StepContext[] = []
  let call = 0
  const planner: Planner = {
    async plan(_step, _screen, context) {
      calls.push('plan')
      contexts.push({ ...context, subActionHistory: [...(context.subActionHistory ?? [])] })
      const plan = plans[Math.min(call, plans.length - 1)]
      call++
      return { plan }
    },
  }
  const verified: Parameters<Verifier['verify']>[] = []
  const scripted = makeVerifier([{ success: false, reasoning: 'not done', isAppError: false }])
  const verifier: Verifier = {
    async verify(...args) {
      verified.push(args)
      return scripted.verify(...args)
    },
  }
  await executeStep(
    'Do the thing',
    makeLoopPorts({
      adapter,
      planner,
      verifier,
      plannerConfig: { maxActions: 5, maxPlanningTurns: 5, previousStepCount: 0 },
      ...options.ports,
    }),
    makeStepContext(),
  )
  const last = verified.at(-1)
  const record = last?.[10] as VerifierStepRecord | undefined
  const lines = record !== undefined ? renderStepRecord(record).actions.split('\n') : []
  const history = contexts.at(-1)?.subActionHistory ?? []
  const prompt = contexts.length > 0
    ? composeTurnMessages(contexts.at(-1)!, screen)
      .map((message) => String(message.content))
      .join('\n')
    : ''
  const historyLine = (entry: HistoryEntry | undefined) =>
    entry === undefined
      ? undefined
      : prompt.split('\n').find((line) => line.startsWith('  ') && line.includes(entry.action))
  return { executed, calls, contexts, lines, history, historyLine, verifiedAction: last?.[3] }
}

type Run = Awaited<ReturnType<typeof run>>

// The record masks a secret template in the error; the planner's history keeps the error as sent.
function expectRefused(outcome: Run, error: string, recorded = error): void {
  expect(outcome.lines[0]).toMatch(/^1\. /)
  expect(outcome.lines[0]?.endsWith(` → refused (nothing was sent): ${recorded}`)).toBe(true)
  const entry = outcome.history[0]
  expect(entry).toMatchObject({ result: 'refused', error })
  expect(outcome.historyLine(entry)).toBe(
    `  ⊘ ${entry?.action} (scripted) — REFUSED (nothing was sent): ${error.slice(0, 120)}`,
  )
}

const TOKEN = 'tok-9f8e7d6c'

function secretPorts(): Partial<LoopPorts> {
  const secretStore = new SecretStore({ TOKEN })
  return { secretStore, secretRedactor: new SecretRedactor(secretStore) }
}

describe('an action the core refused', () => {
  it('a literal secret marker reads refused and nothing was sent', async () => {
    const outcome = await run(
      [turn({ type: 'fill', ref: 'e1', text: '[secret:TOKEN]' }), GIVE_UP],
      { ports: secretPorts() },
    )

    expect(outcome.executed).toEqual([])
    const refusal = (template: string) =>
      'This action contains the masked placeholder [secret:TOKEN]; it would type the placeholder '
      + `text. Use ${template} to type the secret.`
    expectRefused(outcome, refusal('{{secret:TOKEN}}'), refusal('[secret:TOKEN]'))
  })

  it('a secret template nothing is declared for reads refused and nothing was sent', async () => {
    const outcome = await run(
      [turn({ type: 'fill', ref: 'e1', text: '{{secret:NEVER}}' }), GIVE_UP],
      { ports: secretPorts() },
    )

    expect(outcome.executed).toEqual([])
    expectRefused(outcome, 'Secret not found: NEVER')
  })

  it('an upload path the resolver cannot resolve reads refused and nothing was sent', async () => {
    const outcome = await run(
      [turn({ type: 'fileUpload', ref: 'e2', files: ['../outside.pdf'] }), GIVE_UP],
      {
        ports: {
          resolveUploadPath: () => {
            throw new Error('Upload path is outside the workspace: ../outside.pdf')
          },
        },
      },
    )

    expect(outcome.executed).toEqual([])
    expectRefused(outcome, 'Upload path is outside the workspace: ../outside.pdf')
  })

  it('a fill the adapter refused before typing reads refused', async () => {
    const error = 'The target is not editable; nothing was typed.'
    const outcome = await run([turn({ type: 'fill', ref: 'e2', text: 'hello' }), GIVE_UP], {
      execute: () => ({
        success: false,
        error,
        metadata: {
          fillRefusal: { verb: 'fill', cause: 'not-editable', evidence: 'no-editable-signal' },
        },
      }),
    })

    expectRefused(outcome, error)
  })

  it('a shell the driver lacks reads refused', async () => {
    const error = 'keyevent needs adb shell, which is disabled for this run.'
    const outcome = await run([turn({ type: 'keyevent', keycode: 'KEYCODE_BACK' }), GIVE_UP], {
      platform: 'android',
      execute: () => ({
        success: false,
        error,
        metadata: {
          shellAction: { verb: 'keyevent', outcome: 'unavailable', reason: 'adb-shell-disabled' },
        },
      }),
    })

    expectRefused(outcome, error)
  })

  it('a storage state with no store bound reads refused and nothing was sent', async () => {
    const outcome = await run([
      turn({ type: 'storageState', op: 'save', name: 'signed-in' }),
      GIVE_UP,
    ])

    expect(outcome.executed).toEqual([])
    expectRefused(
      outcome,
      'storageState persistence unavailable: no storage-state store is bound to this run.',
    )
  })

  it('a storage state that is not found reads refused and nothing was sent', async () => {
    const outcome = await run(
      [turn({ type: 'storageState', op: 'restore', name: 'signed-in' }), GIVE_UP],
      {
        ports: {
          storageState: {
            save: async (name) => ({ name, fingerprint: 'f' }),
            load: async () => undefined,
          },
        },
      },
    )

    expect(outcome.executed).toEqual([])
    expectRefused(
      outcome,
      'storageState "signed-in" not found under the run\'s .agent-qa/storage-states directory.',
    )
  })

  it('openApp on web reads refused and nothing was sent', async () => {
    const outcome = await run([turn({ type: 'openApp', appName: 'Settings' }), GIVE_UP])

    expect(outcome.executed).toEqual([])
    expectRefused(
      outcome,
      'openApp is not executable on web — use navigate(url) with the target '
        + "app's web address instead.",
    )
  })

  it('a model verb with no judge bound reads refused and nothing was sent', async () => {
    const outcome = await run([
      turn({ type: 'assertAI', claim: 'the banner is visible', mode: 'text' }),
      GIVE_UP,
    ])

    expect(outcome.executed).toEqual([])
    expectRefused(
      outcome,
      'assertAI is not dispatched by the control core: the run loop answers it. Nothing was sent.',
    )
  })

  it('a stale observation the adapter reports reads refused and gives the next turn its block', async () => {
    const error = 'The element under ref e2 changed since it was observed. Nothing was sent.'
    const outcome = await run([turn({ type: 'click', ref: 'e2' }), GIVE_UP], {
      execute: () => ({
        success: false,
        error,
        metadata: { binding: { outcome: 'stale-observation', ref: 'e2', inputSent: false } },
      }),
    })

    expectRefused(outcome, error)
    expect(outcome.executed).toHaveLength(1)
    // The core's settled fresh observe is the only one before the next planning turn.
    const sent = outcome.calls.indexOf('execute')
    expect(outcome.calls.slice(sent + 1, outcome.calls.indexOf('plan', sent))).toEqual([
      'observe',
      'observe',
    ])
    expect(outcome.contexts[1]?.staleBinding).toContain('Sub-action 1 named ref e2.')
    expect(outcome.contexts[1]?.failureContext).toBeUndefined()
  })

  it('a refused action is not the action handed to the verifier at an ending', async () => {
    const click = { type: 'click', ref: 'e2' }
    const outcome = await run([
      makeActionPlan({ reasoning: 'scripted', action: click as never, stepComplete: false }),
      makeActionPlan({
        reasoning: 'scripted',
        action: { type: 'openApp', appName: 'Settings' } as never,
        stepComplete: false,
      }),
      GIVE_UP,
    ])

    expect(outcome.executed).toEqual([click])
    expect(outcome.verifiedAction).toEqual(click)
    expect(outcome.lines[1]).toMatch(/^2\. .* → refused \(nothing was sent\): openApp is not/)
  })

  it('an action that was sent and failed still reads failure', async () => {
    const outcome = await run([turn({ type: 'click', ref: 'e2' }), GIVE_UP], {
      execute: () => ({ success: false, error: 'Element is not visible' }),
    })

    expect(outcome.lines[0]?.endsWith(' → failure: Element is not visible')).toBe(true)
    const entry = outcome.history[0]
    expect(entry).toMatchObject({ result: 'failure', error: 'Element is not visible' })
    expect(outcome.historyLine(entry)).toBe(
      `  ✗ ${entry?.action} (scripted) — FAILED: Element is not visible`,
    )
  })

  it('an action the step budget cut short before its first input reads refused and nothing was sent', async () => {
    const error = 'cancelled-before-input: the click was cut short before any input reached the '
      + 'page'
    const outcome = await run([turn({ type: 'click', ref: 'e2' }), GIVE_UP], {
      execute: () => ({
        success: false,
        error,
        metadata: { cutShort: { by: 'step-budget', input: 'none' } },
      }),
    })

    expectRefused(outcome, error)
    expect(outcome.history[0]).toEqual({
      action: outcome.history[0]?.action,
      reasoning: 'scripted',
      result: 'refused',
      error,
    })
  })

  it('an action whose outcome is not known reads outcome unknown in its line and in the history', async () => {
    const error = 'outcome-unknown: the click was cut short after input may have reached the page; '
      + 'whether it took effect is not known'
    const outcome = await run([turn({ type: 'click', ref: 'e2' }), GIVE_UP], {
      execute: () => ({
        success: false,
        error,
        metadata: { cutShort: { by: 'timeout', input: 'sent' } },
      }),
    })

    expect(outcome.lines[0]).toBe(
      '1. click on ref="e2" (button "Log in") → outcome unknown (input may have reached the '
        + 'page)',
    )
    const entry = outcome.history[0]
    expect(entry).toMatchObject({ result: 'failure', outcomeUnknown: true, error })
    expect(outcome.historyLine(entry)).toBe(
      `  ✗ ${entry?.action} (scripted) — OUTCOME UNKNOWN (input may have reached the page): `
        + error.slice(0, 120),
    )
  })

  it('a gate refusal reads refused, nothing was sent, and the next turn reads the failure', async () => {
    const outcome = await run([
      turn({ type: 'click', target: { role: 'button', name: 'Archive' } }),
      GIVE_UP,
    ])

    expect(outcome.executed).toEqual([])
    const error = 'no element matching button "Archive" for tool "click" — re-observe or refine '
      + 'the descriptor'
    expectRefused(outcome, error)
    expect(outcome.contexts[1]?.failureContext).toContain(`Sub-action 1 failed: ${error}`)
  })

  it('a stated-target refusal reads refused, nothing was sent, in its line and in the history', async () => {
    const outcome = await run([
      turn({ type: 'click', ref: 'e1', target: { role: 'button', name: 'Log in' } }),
      GIVE_UP,
    ])

    expect(outcome.executed).toEqual([])
    const entry = outcome.history[0]
    expect(entry?.result).toBe('refused')
    expect(outcome.lines[0]).toBe(
      '1. click on ref="e1" (textbox "Email") → refused (nothing was sent): target-mismatch: ref '
        + 'e1 is textbox "Email", but the stated target is button "Log in" (role-kind, '
        + 'name-no-shared-word). No input was sent. Re-observe the screen and use the ref of the '
        + 'element you mean, or state the element this ref…',
    )
    expect(outcome.historyLine(entry)).toBe(
      `  ⊘ ${entry?.action} (scripted) — REFUSED (nothing was sent): ${entry?.error?.slice(0, 120)}`,
    )
  })
})
