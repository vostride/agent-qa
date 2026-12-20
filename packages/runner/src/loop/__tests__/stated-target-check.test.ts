import { beforeEach, describe, expect, it, vi } from 'vitest'
import { asRef, readTargetRefusalMeta } from '@vostride/agent-qa-schema'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { Action, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { StepResult } from '../../result.js'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import { executeStep } from '../index.js'
import { LLMPlanner } from '../planner.js'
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
import { composeTurnMessages } from '../prompts.js'
import type { LoopPorts } from '../ports.js'
import type { ActionPlan, Planner, StepContext } from '../types.js'
import type { CachedPlanValue } from '../../cache/port.js'
import {
  makeActionPlan,
  makeFakeTokenAccounting,
  makeStepContext,
  makeLoopPorts,
} from './loop-harness.js'
import {
  adapterOver,
  el,
  forgetCalls,
  recordingCache,
  runStep,
  screen as savedScreen,
  scriptedPlanner as savedPlanner,
} from './fixtures/saved-path.js'

vi.mock('ai', async (importActual) => {
  const actual = await importActual<typeof import('ai')>()
  return { ...actual, generateText: vi.fn() }
})

const LOG_IN = { role: 'button', name: 'Log in' }

function click(ref: string | undefined, target: { role: string; name: string }) {
  return {
    toolCalls: [{
      toolName: 'web_click',
      input: {
        ...(ref !== undefined ? { ref } : {}),
        target,
        reasoning: 'Click Log in',
        confidence: 0.9,
        stepComplete: true,
        doesActionAdvanceUsTowardsGoal: true,
      },
    }],
    usage: { inputTokens: 10, outputTokens: 2 },
  }
}

async function scriptModel(responses: unknown[]) {
  const { generateText } = await import('ai')
  const mock = vi.mocked(generateText)
  const queue = [...responses]
  mock.mockImplementation(async () => (queue.length > 1 ? queue.shift() : queue[0]) as never)
  return mock
}

function llmPlanner(): LLMPlanner {
  return new LLMPlanner({} as never, 'web', undefined, undefined, makeFakeTokenAccounting())
}

type RecordingAdapter = PlatformAdapter & { executed: Action[] }

function adapter(screen: ScreenState = makeScreenState()): RecordingAdapter {
  const executed: Action[] = []
  return {
    executed,
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() { return screen },
    async execute(action: Action) {
      executed.push(action)
      return { success: true }
    },
  }
}

function refOf(action: Action | undefined): unknown {
  return (action as { ref?: unknown } | undefined)?.ref
}

function plan(action: ActionPlan['action']): ActionPlan {
  return { reasoning: 'scripted', action, confidence: 0.9, stepComplete: true, stepFailed: false }
}

const GIVE_UP: ActionPlan = {
  reasoning: 'giving up',
  action: { type: 'delay', ms: 0 },
  confidence: 0.9,
  stepComplete: false,
  stepFailed: true,
}

function scriptedPlanner(
  turns: Array<ActionPlan | ((context: StepContext) => ActionPlan)>,
): Planner & { calls: number } {
  const planner = {
    calls: 0,
    async plan(_step: string, _screen: ScreenState, context: StepContext) {
      const turn = turns[Math.min(planner.calls, turns.length - 1)]
      planner.calls++
      return { plan: typeof turn === 'function' ? turn(context) : turn }
    },
  }
  return planner
}

const limits = (maxActions: number, maxPlanningTurns: number) => ({
  maxActions,
  maxPlanningTurns,
  previousStepCount: 0,
})

function refusal(result: StepResult, index = 0): Record<string, unknown> | undefined {
  return result.evidence?.subActions[index]?.result.metadata?.['targetRefusal'] as
    | Record<string, unknown>
    | undefined
}

describe('the stated-target check through the loop', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("a planning turn's ref plus target reaches the check", async () => {
    await scriptModel([click('e1', LOG_IN), click('e2', LOG_IN)])
    const a = adapter()
    const result = await executeStep(
      'Click Log in',
      makeLoopPorts({ adapter: a, planner: llmPlanner(), plannerConfig: limits(10, 10) }),
      makeStepContext(),
    )

    expect(result.status).toBe('passed')
    expect(refOf(a.executed[0])).toBe('e2')
    expect(a.executed).toHaveLength(1)
    expect(a.executed[0]?.type).toBe('click')
    expect(a.executed[0]).not.toHaveProperty('target')
    expect(refusal(result)).toMatchObject({
      kind: 'target-mismatch',
      lane: 'ref',
      path: 'live',
      stated: { role: 'button', name: 'Log in' },
      observed: { role: 'textbox', name: 'Email' },
      inputSent: false,
    })
    expect(refusal(result)?.['reasons']).toContain('role-kind')
    expect(refusal(result, 1)).toBeUndefined()
  })

  async function clickDeleteByRef(name: string) {
    const { state } = buildScreenState({
      platform: 'web',
      nodes: [
        { role: 'button', name: 'Delete 5', bounds: { x: 8, y: 20, width: 180, height: 36 } },
      ],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1,
    })
    const ref = state.elements[0].ref
    if (!ref) throw new Error('Expected a ref for Delete 5')
    await scriptModel([click(ref, { role: 'button', name })])
    const a = adapter(state)
    const result = await executeStep(
      'Click Delete 5',
      makeLoopPorts({ adapter: a, planner: llmPlanner(), plannerConfig: limits(1, 1) }),
      makeStepContext(),
    )
    return { result, ref, executed: a.executed }
  }

  it.each([
    ['parentheses', '(\\t5)'],
    ['square brackets', '[\\t5]'],
  ])('refuses a click for a number in %s when the decoded key is empty', async (_, name) => {
    const { executed, result } = await clickDeleteByRef(name)
    expect(executed).toStrictEqual([])
    expect(refusal(result)).toMatchObject({
      kind: 'target-mismatch',
      lane: 'ref',
      path: 'live',
      stated: { role: 'button', name },
      observed: { role: 'button', name: 'Delete 5' },
      reasons: ['name-no-shared-word'],
      inputSent: false,
    })
  })

  it.each([
    ['after an escaped tab', '\\t5'],
    ['plainly', '5'],
  ])('clicks the ref for a shared digit stated %s', async (_, name) => {
    const { executed, ref, result } = await clickDeleteByRef(name)
    expect(executed).toStrictEqual([{ type: 'click', ref }])
    expect(refusal(result)).toBeUndefined()
  })

  it('the descriptor lane is checked after a loose rung', async () => {
    const a = adapter()
    const result = await executeStep(
      'Click Email',
      makeLoopPorts({
        adapter: a,
        planner: scriptedPlanner([
          plan({ type: 'click', target: { role: 'button', name: 'Email' } }),
          GIVE_UP,
        ]),
        plannerConfig: limits(10, 10),
      }),
      makeStepContext(),
    )

    expect(a.executed).toHaveLength(0)
    const first = result.evidence!.subActions[0]
    expect(first.result.error).toMatch(/^target-mismatch: /)
    expect(refusal(result)).toMatchObject({
      lane: 'ref',
      stated: { role: 'button', name: 'Email' },
      observed: { role: 'textbox', name: 'Email' },
      inputSent: false,
    })
    expect(refusal(result)?.['reasons']).toEqual(['role-kind'])
  })

  it('a drag is checked per lane', async () => {
    const a = adapter()
    const drag = {
      type: 'drag',
      fromRef: 'e1',
      fromTarget: { role: 'textbox', name: 'Email' },
      toRef: 'e2',
      toTarget: { role: 'textbox', name: 'Password' },
    }
    const result = await executeStep(
      'Drag Email onto Password',
      makeLoopPorts({
        adapter: a,
        planner: scriptedPlanner([plan(drag), GIVE_UP]),
        plannerConfig: limits(10, 10),
      }),
      makeStepContext(),
    )

    expect(a.executed).toHaveLength(0)
    expect(refusal(result)).toMatchObject({
      lane: 'toRef',
      stated: { role: 'textbox', name: 'Password' },
      observed: { role: 'button', name: 'Log in' },
      inputSent: false,
    })
    expect(refusal(result)?.['reasons']).toContain('role-kind')
  })

  it('a planned drag whose second lane contradicts its stated target is refused on that lane', async () => {
    const a = adapter()
    const drag: ActionPlan = {
      ...plan({ type: 'drag', fromRef: 'e1', toRef: 'e2' }),
      groundingAttempts: [],
      statedTargets: {
        fromRef: { role: 'textbox', name: 'Email' },
        toRef: { role: 'textbox', name: 'Password' },
      },
    }
    const result = await executeStep(
      'Drag Email onto Password',
      makeLoopPorts({
        adapter: a,
        planner: scriptedPlanner([drag, GIVE_UP]),
        plannerConfig: limits(10, 10),
      }),
      makeStepContext(),
    )

    expect(a.executed).toHaveLength(0)
    expect(refusal(result)).toMatchObject({
      kind: 'target-mismatch',
      lane: 'toRef',
      stated: { role: 'textbox', name: 'Password' },
      observed: { role: 'button', name: 'Log in' },
      inputSent: false,
    })
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 0 })
  })

  it('a refusal is not debited and the re-plan is a planning turn', async () => {
    const model = await scriptModel([click('e1', LOG_IN), click('e2', LOG_IN)])
    const a = adapter()
    const result = await executeStep(
      'Click Log in',
      makeLoopPorts({
        adapter: a,
        planner: llmPlanner(),
        plannerConfig: { maxActions: 1, maxPlanningTurns: 3, previousStepCount: 0 },
      }),
      makeStepContext(),
    )

    expect(result.status).toBe('passed')
    expect(refOf(a.executed[0])).toBe('e2')
    expect(a.executed).toHaveLength(1)
    expect(model).toHaveBeenCalledTimes(2)
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 1, planningCallsUsed: 2 })
  })

  it('both identities are redacted before record', async () => {
    const secret = 'zz-secret-label'
    const masked = 'zz-masked-word'
    const fieldRef = asRef('e1')
    const saveRef = asRef('e2')
    const base = makeScreenState()
    const screen = makeScreenState({
      elements: [
        {
          ...base.elements[0],
          ref: fieldRef,
          name: `${secret} ${masked}`,
          nameNormalized: secret,
          labels: {},
        },
        { ...base.elements[1], ref: saveRef, name: 'Save', nameNormalized: 'save', labels: {} },
      ],
    })
    const contexts: Array<string | undefined> = []
    const a = adapter(screen)
    const ports: LoopPorts = makeLoopPorts({
      adapter: a,
      planner: scriptedPlanner([
        plan({
          type: 'click',
          ref: 'e1',
          target: { role: 'button', name: `Open ${secret} ${masked}` },
        }),
        (context) => {
          contexts.push(context.failureContext)
          return GIVE_UP
        },
      ]),
      plannerConfig: limits(10, 10),
      secretRedactor: new SecretRedactor(new SecretStore({ FIELD_LABEL: secret, FIELD_WORD: masked })),
    })
    const result = await executeStep('Open the secret label', ports, makeStepContext())

    expect(a.executed).toHaveLength(0)
    const block = refusal(result)
    expect(block).toMatchObject({
      stated: { role: 'button', name: 'Open [secret:FIELD_LABEL] [secret:FIELD_WORD]' },
      observed: { role: 'textbox', name: '[secret:FIELD_LABEL] [secret:FIELD_WORD]' },
      inputSent: false,
    })
    const error = result.evidence!.subActions[0].result.error ?? ''
    expect(error).toMatch(/^target-mismatch: /)
    expect(contexts).toHaveLength(1)
    expect(contexts[0]).toContain('target-mismatch: ')
    for (const recorded of [JSON.stringify(block), error, contexts[0] ?? '']) {
      expect(recorded).not.toContain(secret)
      expect(recorded).not.toContain(masked)
    }
  })

  it('a recorded refusal reads back through the schema reader', async () => {
    const base = makeScreenState()
    const screen = makeScreenState({
      elements: [
        { ...base.elements[0], name: '', nameNormalized: '', labels: {} },
        { ...base.elements[1], name: 'Submit', nameNormalized: 'submit', labels: {} },
      ],
    })
    const a = adapter(screen)
    const result = await executeStep(
      'Click Submit',
      makeLoopPorts({
        adapter: a,
        planner: scriptedPlanner([
          plan({ type: 'click', ref: 'e1', target: { role: 'button', name: 'Submit' } }),
          GIVE_UP,
        ]),
        plannerConfig: limits(10, 10),
      }),
      makeStepContext(),
    )

    expect(a.executed).toHaveLength(0)
    const meta = readTargetRefusalMeta(result.evidence?.subActions[0]?.result)
    expect(meta?.kind).toBe('target-mismatch')
    expect(meta).toMatchObject({
      kind: 'target-mismatch',
      lane: 'ref',
      path: 'live',
      stated: { role: 'button', name: 'Submit' },
      observed: { role: 'textbox', name: '' },
      rowStated: false,
      inputSent: false,
    })
    expect(meta?.reasons).toContain('role-kind')
  })

  it('the grounding evidence carries the exact name and the stated identity', async () => {
    const base = makeScreenState()
    const screen = makeScreenState({
      elements: [
        {
          ...base.elements[1],
          ref: asRef('e1'),
          role: 'link',
          name: 'Invoice 946',
          nameNormalized: 'invoice',
          labels: {},
        },
        {
          ...base.elements[1],
          ref: asRef('e2'),
          role: 'link',
          name: 'Invoice 947',
          nameNormalized: 'invoice',
          labels: {},
        },
      ],
    })
    const a = adapter(screen)
    const result = await executeStep(
      'Open invoice 947',
      makeLoopPorts({
        adapter: a,
        planner: scriptedPlanner([
          plan({ type: 'click', ref: 'e2', target: { role: 'link', name: 'Invoice 947' } }),
        ]),
        plannerConfig: limits(10, 10),
      }),
      makeStepContext(),
    )

    expect(a.executed).toHaveLength(1)
    const grounding = result.evidence?.subActions[0]?.grounding
    expect(grounding?.descriptor.name).toBe('Invoice 947')
    expect(grounding?.descriptor).not.toHaveProperty('ordinal')
    expect(grounding?.stated).toEqual({ role: 'link', name: 'Invoice 947' })
    expect(grounding?.stated).not.toHaveProperty('row')
  })

  it('grounding evidence is redacted before record', async () => {
    const secret = 'zz-secret-label'
    const masked = 'zz-masked-word'
    const base = makeScreenState()
    const name = `Pay ${secret} ${masked}`
    const screen = makeScreenState({
      elements: [
        base.elements[0],
        { ...base.elements[1], name, nameNormalized: name.toLowerCase(), labels: {} },
      ],
    })
    const a = adapter(screen)
    const result = await executeStep(
      'Pay',
      makeLoopPorts({
        adapter: a,
        planner: scriptedPlanner([
          plan({ type: 'click', ref: 'e2', target: { role: 'button', name } }),
        ]),
        plannerConfig: limits(10, 10),
        secretRedactor: new SecretRedactor(new SecretStore({ FIELD_LABEL: secret, FIELD_WORD: masked })),
      }),
      makeStepContext(),
    )

    expect(a.executed).toHaveLength(1)
    const grounding = result.evidence?.subActions[0]?.grounding
    expect(grounding?.stated?.name).toBe('Pay [secret:FIELD_LABEL] [secret:FIELD_WORD]')
    expect(grounding?.descriptor.name).toBe('Pay [secret:FIELD_LABEL] [secret:FIELD_WORD]')
    const recorded = JSON.stringify(grounding)
    expect(recorded).not.toContain(secret)
    expect(recorded).not.toContain(masked)
  })
})

describe('the gate through the loop', () => {
  const buttons = [
    { label: 'opening marker', name: `Log in ${APP_OBSERVED_DATA_OPEN}` },
    { label: 'closing marker', name: `Log in ${APP_OBSERVED_DATA_CLOSE}` },
    { label: 'quotes and a marker', name: `Log in "now" ${APP_OBSERVED_DATA_CLOSE}` },
  ]

  function buttonInPrompt(name: string) {
    const { state } = buildScreenState({
      platform: 'web',
      nodes: [{ role: 'button', name, bounds: { x: 8, y: 20, width: 180, height: 36 } }],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
    })
    const observation = composeTurnMessages(makeStepContext(), state).at(-2)?.content
    if (typeof observation !== 'string') throw new Error('Expected the screen as text')
    const printed = observation.match(/- button "(.*)" \[ref=/)?.[1]
    if (!printed) throw new Error('Missing button in the observation')
    expect(printed).toBe(escapeAppObservedDataMarkers(JSON.stringify(name).slice(1, -1)))
    return { state, target: { role: 'button', name: printed } }
  }

  it.each(buttons)(
    'a planning turn clicks the button named as the frame printed it ($label)',
    async ({ name }) => {
      const { state, target } = buttonInPrompt(name)
      await scriptModel([click(undefined, target)])
      const a = adapter(state)
      await executeStep(
        'Click Log in',
        makeLoopPorts({ adapter: a, planner: llmPlanner(), plannerConfig: limits(1, 2) }),
        makeStepContext(),
      )

      expect(a.executed).toMatchObject([{ type: 'click', ref: 'e1' }])
    },
  )

  it.each(buttons)(
    'an out-of-turn plan clicks and records the button named as the frame printed it ($label)',
    async ({ name }) => {
      const { state, target } = buttonInPrompt(name)
      const a = adapter(state)
      const planner = scriptedPlanner([plan({ type: 'click', target }), GIVE_UP])
      const result = await executeStep(
        'Click Log in',
        makeLoopPorts({ adapter: a, planner, plannerConfig: limits(1, 2) }),
        makeStepContext(),
      )

      const action = { type: 'click', ref: 'e1' }
      expect(a.executed).toEqual([action])
      expect(result.evidence?.subActions[0]?.plannedAction).toEqual(action)
    },
  )

  it.each(buttons)(
    'find matches a name as the frame printed it only with the rewrite ($label)',
    async ({ name }) => {
      const { state, target } = buttonInPrompt(name)
      const session = createCtrlSession(adapter(state))
      const observation = await session.observe()
      const query = { observationId: observation.id, ...target }
      expect(session.find({ ...query, nameAsShown: escapeAppObservedDataMarkers })).toMatchObject({
        kind: 'found',
        matches: [{ ref: 'e1', matchedIn: 'name' }],
      })
      expect(session.find(query).kind).toBe('not-found')
    },
  )

  it('a planning turn also clicks a button named with the original marker', async () => {
    const name = `Log in ${APP_OBSERVED_DATA_OPEN}`
    const { state } = buttonInPrompt(name)
    await scriptModel([click(undefined, { role: 'button', name })])
    const a = adapter(state)
    await executeStep(
      'Click Log in',
      makeLoopPorts({ adapter: a, planner: llmPlanner(), plannerConfig: limits(1, 2) }),
      makeStepContext(),
    )

    expect(a.executed).toMatchObject([{ type: 'click', ref: 'e1' }])
  })

  it('an out-of-turn plan whose target names two elements is refused as ambiguous', async () => {
    const base = makeScreenState()
    const edit = { ...base.elements[1], name: 'Edit', nameNormalized: 'edit', labels: {} }
    const screen = makeScreenState({
      elements: [
        { ...edit, ref: asRef('e1') },
        { ...edit, ref: asRef('e2') },
      ],
    })
    const a = adapter(screen)
    const result = await executeStep(
      'Click Edit',
      makeLoopPorts({
        adapter: a,
        planner: scriptedPlanner([
          plan({ type: 'click', target: { role: 'button', name: 'Edit' } }),
          GIVE_UP,
        ]),
        plannerConfig: limits(10, 10),
      }),
      makeStepContext(),
    )

    expect(a.executed).toHaveLength(0)
    expect(result.evidence!.subActions[0].result.error).toBe(
      '2 elements match button "Edit" for tool "click"; the descriptor is ambiguous.',
    )
    expect(result.evidence?.limitUsage).toMatchObject({ actionsUsed: 0 })
  })

  it('a cached replay the gate refuses invalidates its key and the step goes on live', async () => {
    const notes = savedScreen('https://notes.test/draft', [
      el('e1', 'list', 'Notes', 120),
      el('e2', 'list', 'Notes', 200),
      el('e3', 'button', 'Save', 280),
    ])
    const saved = savedScreen('https://notes.test/saved', [el('e1', 'heading', 'Saved', 80)])
    const clickSave = makeActionPlan({
      reasoning: 'Save the draft',
      action: { type: 'click', ref: 'e3' },
      stepComplete: true,
    })
    const cache = recordingCache()
    const first = await runStep({
      cache,
      screens: [notes, saved],
      planner: savedPlanner([clickSave]),
    })
    expect(first.status).toBe('passed')
    const key = cache.sets[0]!
    const scrollNotes = {
      type: 'scroll',
      mode: 'direction',
      direction: 'down',
      amount: 'page',
      retryOpposite: false,
      target: { role: 'list', name: 'Notes' },
    }
    cache.store.set(key, {
      plannedActions: [scrollNotes as unknown as CachedPlanValue['plannedActions'][number]],
      groundedLocator: [],
      completesStep: true,
    })
    forgetCalls(cache)

    const a = adapterOver([notes, saved])
    const planner = savedPlanner([clickSave])
    const step = await runStep({ cache, adapter: a, planner })

    expect(step.status).toBe('passed')
    expect(a.executed).toEqual([{ type: 'click', ref: 'e3' }])
    expect(cache.invalidated).toEqual([key])
    expect(planner.calls).toBe(1)
    const [refused, live] = step.evidence!.subActions
    expect(refused.plan).toBe('Replayed from cache')
    expect(refused.result.error).toBe(
      '2 elements match list "Notes" for tool "scroll"; the descriptor is ambiguous.',
    )
    expect(live.plan).toBe('Save the draft')
  })
})

const NOTES = { role: 'textbox', name: 'Shipping notes' }

function unnamedFieldScreen(platform: ScreenState['platform'], value: string): ScreenState {
  const base = makeScreenState()
  const [field, button] = base.elements
  return makeScreenState({
    platform,
    elements: [{ ...field, name: '', nameNormalized: '', labels: {}, value }, button],
  })
}

function mobileAdapter(screen: ScreenState): RecordingAdapter {
  return { ...adapter(screen), platform: 'android' }
}

describe('what the stated-target check reads of a value', () => {
  it('on a web screen a field value starts no name check, and the click is sent', async () => {
    const a = adapter(unnamedFieldScreen('web', 'alice@example.test'))
    const result = await executeStep(
      'Click the notes field',
      makeLoopPorts({
        adapter: a,
        planner: scriptedPlanner([plan({ type: 'click', ref: 'e1', target: NOTES }), GIVE_UP]),
        plannerConfig: limits(10, 10),
      }),
      makeStepContext(),
    )

    expect(a.executed).toHaveLength(1)
    expect(refOf(a.executed[0])).toBe('e1')
    expect(refusal(result)).toBeUndefined()
  })

  it('on a mobile screen a field value is read, and an unrelated name is refused', async () => {
    const a = mobileAdapter(unnamedFieldScreen('android', 'alice@example.test'))
    const result = await executeStep(
      'Tap the notes field',
      makeLoopPorts({
        adapter: a,
        planner: scriptedPlanner([plan({ type: 'tap', ref: 'e1', target: NOTES }), GIVE_UP]),
        plannerConfig: limits(10, 10),
      }),
      makeStepContext(),
    )

    expect(a.executed).toHaveLength(0)
    expect(refusal(result)).toMatchObject({
      kind: 'target-mismatch',
      lane: 'ref',
      reasons: ['name-no-shared-word'],
      inputSent: false,
    })
  })

  it('on a mobile screen a value masked as a declared secret proves no mismatch', async () => {
    const secret = 'opal-harbour-71'
    const a = mobileAdapter(unnamedFieldScreen('android', secret))
    const result = await executeStep(
      'Tap the notes field',
      makeLoopPorts({
        adapter: a,
        planner: scriptedPlanner([plan({ type: 'tap', ref: 'e1', target: NOTES }), GIVE_UP]),
        plannerConfig: limits(10, 10),
        secretRedactor: new SecretRedactor(new SecretStore({ VAULT_CODE: secret })),
      }),
      makeStepContext(),
    )

    expect(a.executed).toHaveLength(1)
    expect(refOf(a.executed[0])).toBe('e1')
    expect(refusal(result)).toBeUndefined()
  })
})
