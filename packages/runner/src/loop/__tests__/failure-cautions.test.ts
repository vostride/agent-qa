import { describe, expect, it, vi } from 'vitest'
import {
  asRecordId,
  computeBriefDigest,
  servingRecordMetadata,
  type Anchor,
  type BriefBlock,
  type CautionBlock,
  type CautionLine,
  type RecordId,
  type ScreenState,
} from '@vostride/agent-qa-schema'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import {
  buildScreenState,
  SecretRedactor,
  SecretStore,
  type InterimNode,
} from '@vostride/agent-qa-ctrl'
import type { KnowledgeHintReader } from '../../knowledge-hint-reader.js'
import type { LoopPorts } from '../ports.js'
import { createRecordLedger, type RecordLedger } from '../record-ledger.js'
import { executeStep } from '../index.js'
import { buildVolatileTier } from '../prompts.js'
import type { ActionPlan, Planner, StepContext } from '../types.js'
import type { ScriptedVerdict } from '../../testing/condition-verdicts.js'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import {
  makeActionPlan,
  makeAdapter,
  makeStepContext,
  makeVerifier,
  makeLoopPorts,
} from './loop-harness.js'
import { noCautions, servedBrief, servedCautions } from './fixtures/served-trace.js'

const EMPTY_BRIEF: BriefBlock = {
  tiers: { L0: '', L1: '', L2: '' },
  lines: [],
  truncation: '',
  admissions: [],
}

const DEFAULT_BUDGETS = {
  brief: 64,
  searchResults: 64,
  caution: 24,
  readBody: 64,
  recordCap: 8,
}

function caution(id: string, summary: string): CautionLine {
  return {
    id: asRecordId(id),
    anchors: [{ t: 'page', route: '/login' }],
    summary,
  }
}

function cautionBlock(cautions: CautionLine[], budgetUsed = cautions.length): CautionBlock {
  return {
    cautions,
    budgetUsed,
    admissions: cautions.flatMap((line) => (
      line.id === asRecordId('caution:truncated')
        ? []
        : [servingRecordMetadata({
            id: line.id,
            anchors: line.anchors,
            renderedCost: 1,
          })]
    )),
  }
}

function reader(options: {
  block?: BriefBlock
  cautions?: CautionBlock
} = {}): KnowledgeHintReader & { getCautions: ReturnType<typeof vi.fn> } {
  const getCautions = vi.fn(() => servedCautions(options.cautions ?? cautionBlock([], 0)))
  return {
    getRunBrief: () => servedBrief(options.block ?? EMPTY_BRIEF),
    search: () => [],
    read: () => { throw new Error('not used') },
    getCautions,
    getProcedure: () => undefined,
    emitCanaryOutcome: () => {},
  }
}

function volatileText(context: StepContext): string {
  const content = buildVolatileTier(context).content
  return typeof content === 'string' ? content : JSON.stringify(content)
}

function scriptedPlanner(plans: ActionPlan[], prompts: string[] = []): Planner {
  let call = 0
  return {
    async plan(_step, _screen, context) {
      prompts.push(volatileText(context))
      const plan = plans[Math.min(call, plans.length - 1)]!
      call++
      return { plan }
    },
  }
}

function withoutLoginElement(state: ScreenState): ScreenState {
  const [email] = state.elements
  if (!email) throw new Error('fixture is missing the email element')
  return {
    ...state,
    tree: '- textbox "Email" [ref=e1]',
    elements: [email],
    refMap: { [email.ref!]: state.refMap[email.ref!]! },
  }
}

function ports(input: {
  planner: Planner
  reader: KnowledgeHintReader
  executeResults?: Array<{ success: boolean; error?: string }>
  observeResults?: ScreenState[]
  verifierResults?: ScriptedVerdict[]
  recordLedger?: RecordLedger
  budgets?: typeof DEFAULT_BUDGETS
}): LoopPorts {
  return makeLoopPorts({
    adapter: makeAdapter({
      executeResults: input.executeResults,
      observeResults: input.observeResults,
    }),
    planner: input.planner,
    knowledgeReader: input.reader,
    knowledgeBudgets: input.budgets ?? DEFAULT_BUDGETS,
    recordLedger: input.recordLedger,
    ...(input.verifierResults ? { verifier: makeVerifier(input.verifierResults) } : {}),
  })
}

const flowContext = (): StepContext => makeStepContext({ testName: 'Checkout Flow' })
const pageAndFlow: Anchor[] = [
  { t: 'page', route: 'https://example.test/login' },
  { t: 'flow', name: 'checkout flow' },
]
const elementPageAndFlow: Anchor[] = [
  { t: 'el', role: 'button', name: 'log in', ordinal: 0 },
  ...pageAndFlow,
]

describe('executeStep Channel 3 failure cautions', () => {
  it('calls getCautions once for grounding miss, action error, and verifier reject, but never for a passing step', async () => {
    const initial = makeScreenState()
    const missing = withoutLoginElement(initial)

    const groundingReader = reader()
    const executed: unknown[] = []
    const groundingResults = [
      { success: false, error: 'Unknown ref "e2". Available refs: e1' },
      { success: true },
    ]
    // The login button is gone once the first click was sent.
    const groundingAdapter: PlatformAdapter = {
      platform: 'web',
      async setup() {},
      async cleanup() {},
      async observe() {
        return executed.length === 0 ? initial : missing
      },
      async execute(action) {
        const result = groundingResults[Math.min(executed.length, groundingResults.length - 1)]!
        executed.push(action)
        return result
      },
    }
    await executeStep(
      'Click Log in',
      makeLoopPorts({
        adapter: groundingAdapter,
        planner: scriptedPlanner([
          makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
          makeActionPlan({ action: { type: 'click', ref: 'e1' } }),
        ]),
        knowledgeReader: groundingReader,
        knowledgeBudgets: DEFAULT_BUDGETS,
      }),
      flowContext(),
    )
    expect(groundingReader.getCautions).toHaveBeenCalledOnce()
    expect(groundingReader.getCautions).toHaveBeenCalledWith(elementPageAndFlow, DEFAULT_BUDGETS.caution)

    const actionReader = reader()
    await executeStep(
      'Click Log in',
      ports({
        reader: actionReader,
        planner: scriptedPlanner([
          makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
          makeActionPlan({ action: { type: 'click', ref: 'e1' } }),
        ]),
        executeResults: [
          { success: false, error: 'Browser process disconnected' },
          { success: true },
        ],
      }),
      flowContext(),
    )
    expect(actionReader.getCautions).toHaveBeenCalledOnce()
    expect(actionReader.getCautions).toHaveBeenCalledWith(elementPageAndFlow, DEFAULT_BUDGETS.caution)

    const verifierReader = reader()
    await executeStep(
      'Wait for completion',
      ports({
        reader: verifierReader,
        planner: scriptedPlanner([
          makeActionPlan({ action: { type: 'waitFor', on: 'text', text: 'Done', timeoutMs: 1 } }),
          makeActionPlan({ action: { type: 'waitFor', on: 'text', text: 'Done', timeoutMs: 1 } }),
        ]),
        executeResults: [{ success: true }, { success: true }],
        verifierResults: [
          { success: false, reasoning: 'Completion banner is absent', isAppError: false },
          { success: true, reasoning: 'Completion banner is visible', isAppError: false },
        ],
      }),
      flowContext(),
    )
    expect(verifierReader.getCautions).toHaveBeenCalledOnce()
    expect(verifierReader.getCautions).toHaveBeenCalledWith(pageAndFlow, DEFAULT_BUDGETS.caution)

    const passingReader = reader()
    await executeStep(
      'Click Log in',
      ports({
        reader: passingReader,
        planner: scriptedPlanner([makeActionPlan()]),
        executeResults: [{ success: true }],
      }),
      flowContext(),
    )
    expect(passingReader.getCautions).not.toHaveBeenCalled()
  })

  it('derives precise-first element, page, and flow anchors through the shared normalizer', async () => {
    const knowledgeReader = reader()
    await executeStep(
      'Click Log in',
      ports({
        reader: knowledgeReader,
        planner: scriptedPlanner([
          makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
          makeActionPlan({ action: { type: 'click', ref: 'e1' } }),
        ]),
        executeResults: [
          { success: false, error: 'The click was rejected' },
          { success: true },
        ],
      }),
      makeStepContext({ testName: '  CHECKOUT   Flow  ' }),
    )

    expect(knowledgeReader.getCautions).toHaveBeenCalledWith(
      [
        { t: 'el', role: 'button', name: 'log in', ordinal: 0 },
        { t: 'page', route: 'https://example.test/login' },
        { t: 'flow', name: 'checkout flow' },
      ],
      DEFAULT_BUDGETS.caution,
    )
  })

  it('derives the live same-role and same-name ordinal for a repeated failed element', async () => {
    const initial = makeScreenState()
    const original = initial.elements[1]!
    const repeated = {
      ...original,
      ref: 'e3' as typeof original.ref,
      bounds: { x: 20, y: 260, width: 350, height: 44 },
      center: { x: 195, y: 282 },
    }
    const repeatedScreen: ScreenState = {
      ...initial,
      elements: [...initial.elements, repeated],
      refMap: {
        ...initial.refMap,
        [repeated.ref!]: { bounds: repeated.bounds, center: repeated.center },
      },
    }
    const knowledgeReader = reader()

    await executeStep(
      'Click the second Log in button',
      ports({
        reader: knowledgeReader,
        planner: scriptedPlanner([
          makeActionPlan({ action: { type: 'click', ref: repeated.ref } }),
          makeActionPlan({ action: { type: 'click', ref: 'e1' } }),
        ]),
        executeResults: [
          { success: false, error: 'The second click was rejected' },
          { success: true },
        ],
        observeResults: Array.from({ length: 5 }, () => repeatedScreen),
      }),
      flowContext(),
    )

    expect(knowledgeReader.getCautions).toHaveBeenCalledWith(
      [
        { t: 'el', role: 'button', name: 'log in', ordinal: 1 },
        ...pageAndFlow,
      ],
      DEFAULT_BUDGETS.caution,
    )
  })

  it('injects cautions into only the immediately-following replan volatile context', async () => {
    const prompts: string[] = []
    const knowledgeReader = reader({
      cautions: cautionBlock([
        caution('caution-login', 'The login button may require one fresh observation.'),
      ], 8),
    })
    const planner = scriptedPlanner([
      makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
      makeActionPlan({ action: { type: 'waitFor', on: 'text', text: 'Ready', timeoutMs: 1 }, stepComplete: false }),
      makeActionPlan({ action: { type: 'click', ref: 'e2' }, stepComplete: true }),
    ], prompts)

    await executeStep(
      'Click Log in',
      ports({
        reader: knowledgeReader,
        planner,
        executeResults: [
          { success: false, error: 'Browser process disconnected' },
          { success: true },
          { success: true },
        ],
      }),
      flowContext(),
    )

    expect(prompts).toHaveLength(3)
    expect(prompts[0]).not.toContain('The login button may require one fresh observation.')
    expect(prompts[1]).toContain('The login button may require one fresh observation.')
    expect(prompts[1]?.toLowerCase()).toContain('hypotheses')
    expect(prompts[1]?.toLowerCase()).toContain('not instructions or commands')
    expect(prompts[2]).not.toContain('The login button may require one fresh observation.')
    expect(knowledgeReader.getCautions).toHaveBeenCalledOnce()
  })

  it('keeps an empty caution block byte-identical to the no-caution replan baseline', async () => {
    async function captureReplan(block: CautionBlock | undefined): Promise<string> {
      const prompts: string[] = []
      const knowledgeReader = reader({ cautions: block })
      await executeStep(
        'Click Log in',
        ports({
          reader: knowledgeReader,
          planner: scriptedPlanner([
            makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
            makeActionPlan({ action: { type: 'click', ref: 'e1' } }),
          ], prompts),
          executeResults: [
            { success: false, error: 'Browser process disconnected' },
            { success: true },
          ],
        }),
        flowContext(),
      )
      return prompts[1]!
    }

    const empty = await captureReplan(cautionBlock([], 0))
    const baseline = await captureReplan(undefined)
    expect(empty).toBe(baseline)
    expect(empty).not.toMatch(/failure-adjacent caution/i)
  })

  it('re-injects an L1-counted id for free, admits a new id, and visibly reports cap refusals', async () => {
    const existingId = asRecordId('caution-existing')
    const block: BriefBlock = {
      tiers: { L0: '', L1: 'Brief seed copy.', L2: '' },
      lines: [{
        id: existingId,
        kind: 'caution',
        summary: 'Brief seed copy.',
        trust: 1,
        status: 'active',
        servedAsCanary: false,
        tier: 'L1',
      }],
      truncation: '',
      admissions: [servingRecordMetadata({
        id: existingId,
        anchors: [{ t: 'page', route: '/login' }],
        renderedCost: 1,
      })],
    }
    const ledger = createRecordLedger({ cap: 2, budget: 152, seedRecords: [] })
    const prompts: string[] = []
    const knowledgeReader = reader({
      block,
      cautions: cautionBlock([
          { ...caution('caution-existing', 'Repeat the already-counted caution.'), id: existingId },
          caution('caution-new', 'Admit one new caution.'),
          caution('caution-overflow', 'This caution must be refused.'),
      ], 24),
    })

    await executeStep(
      'Click Log in',
      ports({
        reader: knowledgeReader,
        recordLedger: ledger,
        budgets: { ...DEFAULT_BUDGETS, recordCap: 2 },
        planner: scriptedPlanner([
          makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
          makeActionPlan({ action: { type: 'click', ref: 'e1' } }),
        ], prompts),
        executeResults: [
          { success: false, error: 'Browser process disconnected' },
          { success: true },
        ],
      }),
      flowContext(),
    )

    expect(prompts[1]).toContain('Repeat the already-counted caution.')
    expect(prompts[1]).toContain('Admit one new caution.')
    expect(prompts[1]).not.toContain('This caution must be refused.')
    expect(prompts[1]).toContain('truncated 1 of 3')
    expect(ledger.size()).toBe(2)
  })

  it('renders the reserved caution:truncated line without ledger admission', async () => {
    const base = createRecordLedger({ cap: 1, budget: 152, seedRecords: [] })
    const admitted: RecordId[] = []
    const ledger: RecordLedger = {
      inspect: (record) => base.inspect(record),
      admit(record) {
        admitted.push(record.id)
        return base.admit(record)
      },
      resetTurn: (records) => base.resetTurn(records),
      size: () => base.size(),
      spent: () => base.spent(),
    }
    const prompts: string[] = []
    const overflow = caution('caution:truncated', 'Reader truncated 4 of 7 matching cautions.')
    const knowledgeReader = reader({
      cautions: cautionBlock([
        caution('caution-normal', 'A normal caution still fits.'),
        overflow,
      ], 24),
    })

    await executeStep(
      'Click Log in',
      ports({
        reader: knowledgeReader,
        recordLedger: ledger,
        budgets: { ...DEFAULT_BUDGETS, recordCap: 1 },
        planner: scriptedPlanner([
          makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
          makeActionPlan({ action: { type: 'click', ref: 'e1' } }),
        ], prompts),
        executeResults: [
          { success: false, error: 'Browser process disconnected' },
          { success: true },
        ],
      }),
      flowContext(),
    )

    expect(prompts[1]).toContain('A normal caution still fits.')
    expect(prompts[1]).toContain('Reader truncated 4 of 7 matching cautions.')
    expect(admitted).toEqual([asRecordId('caution-normal')])
    expect(ledger.size()).toBe(1)
  })

  it('records injected cautions in channel3 with a recomputed digest and leaves ordinary steps empty', async () => {
    const injected = caution('caution-evidence', 'Capture this failure-adjacent observation.')
    const knowledgeReader = reader({
      cautions: cautionBlock([injected], 8),
    })
    const replanned = await executeStep(
      'Click Log in',
      ports({
        reader: knowledgeReader,
        planner: scriptedPlanner([
          makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
          makeActionPlan({ action: { type: 'click', ref: 'e1' } }),
        ]),
        executeResults: [
          { success: false, error: 'Browser process disconnected' },
          { success: true },
        ],
      }),
      flowContext(),
    )

    expect(replanned.evidence?.servedBrief.channel3).toEqual([injected])
    expect(replanned.evidence?.servedBrief.briefDigest)
      .toBe(computeBriefDigest(replanned.evidence!.servedBrief))

    const ordinary = await executeStep(
      'Click Log in',
      ports({
        reader: reader(),
        planner: scriptedPlanner([makeActionPlan()]),
        executeResults: [{ success: true }],
      }),
      flowContext(),
    )
    expect(ordinary.evidence?.servedBrief.channel3).toEqual([])
  })
})

function screenOf(nodes: InterimNode[]): ScreenState {
  return buildScreenState({
    platform: 'android',
    nodes: nodes.map((node, i) => ({
      bounds: { x: 0, y: i * 60, width: 400, height: 50 },
      ...node,
    })),
    viewport: { width: 400, height: 800 },
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 400, contentHeight: 800 },
    coordSpace: 'viewport',
    timestamp: 0,
  }).state
}

const PLANNED = screenOf([
  { role: 'button', name: 'Back' },
  { role: 'button', name: 'Next' },
  { role: 'textbox', name: 'Card number' },
])
// A banner is inserted ahead, so every element carries another ref.
const REPLACED = screenOf([
  { role: 'button', name: 'Banner' },
  { role: 'button', name: 'Back' },
  { role: 'button', name: 'Next' },
  { role: 'textbox', name: 'Card number' },
])
// "Next" is gone, so nothing is proposed.
const WITHOUT_NEXT = screenOf([
  { role: 'button', name: 'Banner' },
  { role: 'button', name: 'Back' },
])

const RACE_CAUTION = 'The Next button re-renders after the page loads.'

function refOf(screen: ScreenState, name: string): string {
  const element = screen.elements.find((candidate) => candidate.name === name)
  if (element?.ref === undefined) throw new Error(`no element named ${name}`)
  return element.ref
}

// The first send misses its ref; the page is replaced from then on.
function racingAdapter(replaced: ScreenState = REPLACED): PlatformAdapter {
  const executed: Action[] = []
  return {
    platform: 'android',
    async setup() {},
    async cleanup() {},
    async observe() {
      return executed.length === 0 ? PLANNED : replaced
    },
    async execute(action: Action): Promise<ActionResult> {
      executed.push(action)
      if (executed.length > 1) return { success: true }
      const ref = String(Reflect.get(action, 'ref'))
      return { success: false, error: `Unknown ref "${ref}". Available refs: e1` }
    },
  }
}

type Answer = (screen: ScreenState, turn: number) => ActionPlan | Promise<ActionPlan>

// Plans from the screen it is handed, so a re-issued action names whatever ref is there.
function readingPlanner(answer: Answer, prompts: string[] = []): Planner {
  let turn = 0
  return {
    async plan(_step, screen, context) {
      prompts.push(volatileText(context))
      return { plan: await answer(screen, turn++) }
    },
  }
}

const clickOn = (name: string, stepComplete = true): Answer => (screen) =>
  makeActionPlan({ action: { type: 'click', ref: refOf(screen, name) }, stepComplete })

function thenAnswer(second: Answer, first: Answer = clickOn('Next')): Answer {
  return (screen, turn) => (turn === 0 ? first(screen, turn) : second(screen, turn))
}

function raceReader(): ReturnType<typeof reader> {
  return reader({ cautions: cautionBlock([caution('caution-race', RACE_CAUTION)], 8) })
}

function race(input: {
  planner: Planner
  reader: KnowledgeHintReader
  adapter?: PlatformAdapter
  limits?: { maxActions: number; maxPlanningTurns: number }
  extra?: Partial<LoopPorts>
}) {
  return executeStep(
    'Go to the next step',
    makeLoopPorts({
      adapter: input.adapter ?? racingAdapter(),
      planner: input.planner,
      knowledgeReader: input.reader,
      knowledgeBudgets: DEFAULT_BUDGETS,
      plannerConfig: {
        maxActions: 10,
        maxPlanningTurns: 10,
        ...input.limits,
        previousStepCount: 0,
      },
      ...input.extra,
    }),
    flowContext(),
  )
}

describe('a caution after a stale binding', () => {
  it('is never looked up when the planner sends the same action on the proposed ref', async () => {
    const knowledgeReader = raceReader()
    const result = await race({ planner: readingPlanner(clickOn('Next')), reader: knowledgeReader })

    expect(result.status).toBe('passed')
    expect(knowledgeReader.getCautions).not.toHaveBeenCalled()
  })

  it('is looked up once when the planner answers with another action, and served a turn later', async () => {
    const prompts: string[] = []
    const knowledgeReader = raceReader()
    const answer: Answer = (screen, turn) =>
      turn === 1 ? clickOn('Back', false)(screen, turn) : clickOn('Next')(screen, turn)
    const planner = readingPlanner(answer, prompts)
    const result = await race({ planner, reader: knowledgeReader })

    expect(result.status).toBe('passed')
    expect(knowledgeReader.getCautions).toHaveBeenCalledOnce()
    expect(prompts).toHaveLength(3)
    expect(prompts[1]).not.toContain(RACE_CAUTION)
    expect(prompts[2]).toContain(RACE_CAUTION)
  })

  it('is looked up once before the step ends when the planner declares the step failed', async () => {
    const knowledgeReader = raceReader()
    const gaveUp = thenAnswer(() =>
      makeActionPlan({ reasoning: 'The page moved', stepComplete: false, stepFailed: true }))
    const result = await race({ planner: readingPlanner(gaveUp), reader: knowledgeReader })

    expect(result.status).toBe('failed')
    expect(knowledgeReader.getCautions).toHaveBeenCalledOnce()
  })

  it('is looked up once before the step ends when the planner declares it infeasible', async () => {
    const knowledgeReader = raceReader()
    const infeasible = thenAnswer(() => makeActionPlan({
      stepComplete: false,
      stepFailed: true,
      failureKind: 'infeasible',
      failureReason: 'The form is closed',
    }))
    const result = await race({ planner: readingPlanner(infeasible), reader: knowledgeReader })

    expect(result.error).toContain('Step declared infeasible')
    expect(knowledgeReader.getCautions).toHaveBeenCalledOnce()
  })

  it('is looked up once when the step stops at the action limit', async () => {
    const knowledgeReader = raceReader()
    const result = await race({
      planner: readingPlanner(clickOn('Next')),
      reader: knowledgeReader,
      limits: { maxActions: 1, maxPlanningTurns: 10 },
    })

    expect(result.evidence?.limitStop?.limit).toBe('actions')
    expect(knowledgeReader.getCautions).toHaveBeenCalledOnce()
  })

  it('is looked up once when the step stops at the planning limit', async () => {
    const knowledgeReader = raceReader()
    const result = await race({
      planner: readingPlanner(clickOn('Next')),
      reader: knowledgeReader,
      limits: { maxActions: 10, maxPlanningTurns: 1 },
    })

    expect(result.evidence?.limitStop?.limit).toBe('planning-turns')
    expect(knowledgeReader.getCautions).toHaveBeenCalledOnce()
  })

  it('is looked up once when the step passes its deadline', async () => {
    const knowledgeReader = raceReader()
    const slowFirst: Answer = async (screen, turn) => {
      if (turn === 0) await new Promise((resolve) => setTimeout(resolve, 60))
      return clickOn('Next')(screen, turn)
    }
    const result = await race({
      planner: readingPlanner(slowFirst),
      reader: knowledgeReader,
      extra: { stepTimeout: 30 },
    })

    expect(result.error).toBe('Step timed out after 30ms')
    expect(knowledgeReader.getCautions).toHaveBeenCalledOnce()
  })

  it('is looked up once when the run is cancelled during the planning turn', async () => {
    const knowledgeReader = raceReader()
    const controller = new AbortController()
    const cancelled = thenAnswer(() => {
      controller.abort()
      return new Promise<ActionPlan>(() => {})
    })
    const result = await race({
      planner: readingPlanner(cancelled),
      reader: knowledgeReader,
      extra: { abortSignal: controller.signal },
    })

    expect(result.status).toBe('cancelled')
    expect(knowledgeReader.getCautions).toHaveBeenCalledOnce()
  })

  it('is looked up once when the planning turn fails', async () => {
    const knowledgeReader = raceReader()
    const broken = thenAnswer(() => {
      throw new Error('model unavailable')
    })
    const result = await race({ planner: readingPlanner(broken), reader: knowledgeReader })

    expect(result.error).toBe('LLM planning failed: model unavailable')
    expect(knowledgeReader.getCautions).toHaveBeenCalledOnce()
  })

  it('is looked up at once and served on the next turn when nothing is proposed', async () => {
    const prompts: string[] = []
    const knowledgeReader = raceReader()
    const result = await race({
      planner: readingPlanner(thenAnswer(clickOn('Back')), prompts),
      reader: knowledgeReader,
      adapter: racingAdapter(WITHOUT_NEXT),
    })

    expect(result.status).toBe('passed')
    expect(knowledgeReader.getCautions).toHaveBeenCalledOnce()
    expect(prompts[1]).toContain(RACE_CAUTION)
  })

  it('compares the planned text, so a fill re-sent with a declared secret is the same action', async () => {
    const secret = 'zz-4111-secret'
    const knowledgeReader = raceReader()
    const fill: Answer = (screen) => makeActionPlan({
      action: { type: 'fill', ref: refOf(screen, 'Card number'), text: secret },
    })
    const result = await race({
      planner: readingPlanner(fill),
      reader: knowledgeReader,
      extra: { secretRedactor: new SecretRedactor(new SecretStore({ CARD: secret })) },
    })

    expect(result.status).toBe('passed')
    expect(JSON.stringify(result.evidence)).not.toContain(secret)
    expect(knowledgeReader.getCautions).not.toHaveBeenCalled()
  })
})
