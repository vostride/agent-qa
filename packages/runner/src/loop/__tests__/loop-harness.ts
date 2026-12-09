// Framework-free fakes: the test files supply their own `it` and `expect` wrappers.
import type { LanguageModel, LanguageModelUsage, ModelMessage } from 'ai'
import type { ScreenState } from '@vostride/agent-qa-schema'
import type { PlatformAdapter, Action, ActionResult } from '@vostride/agent-qa-ctrl/adapter'
import { bindAdapter, createCtrlSession, type CtrlSession } from '@vostride/agent-qa-ctrl'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import type {
  LoopPorts,
  TokenAccounting,
  RunnerDegradeOptions,
  RunnerDegradeOutcome,
} from '../ports.js'
import type { ActionPlan, PlanResult, Planner, StepContext, Verifier } from '../types.js'
import { DEFAULT_LOOP_SETTLE_POLICY } from '../settle-policy.js'
import type { MemberRunConfig } from '../../run/member-runner.js'
import { toVerificationResult } from '../../testing/condition-verdicts.js'
import type { ScriptedVerdict } from '../../testing/condition-verdicts.js'

export const fakeModel = {} as unknown as LanguageModel

export function makeStepContext(overrides?: Partial<StepContext>): StepContext {
  return {
    stepInstruction: 'Click the Log in button',
    testName: 'Login test',
    previousSteps: [],
    plannerModel: fakeModel,
    verifierModel: fakeModel,
    ...overrides,
  }
}

export function makeActionPlan(overrides?: Partial<ActionPlan>): ActionPlan {
  return {
    reasoning: 'Clicking the Log in button to submit the form',
    action: { type: 'click', ref: 'e2' },
    confidence: 0.95,
    stepComplete: true,
    stepFailed: false,
    ...overrides,
  }
}

export interface FakeAdapterOptions {
  observeResults?: ScreenState[]
  executeResult?: ActionResult
  executeResults?: ActionResult[]
  screenshot?: () => Promise<Buffer | undefined>
}

export function makeAdapter(options?: FakeAdapterOptions): PlatformAdapter {
  let observeCall = 0
  let executeCall = 0
  const observeResults = options?.observeResults ?? [makeScreenState()]
  const executeResults = options?.executeResults
  const singleExecute = options?.executeResult ?? { success: true }

  const adapter: PlatformAdapter = {
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      const idx = Math.min(observeCall, observeResults.length - 1)
      observeCall++
      return observeResults[idx]
    },
    async execute(_action: Action) {
      if (executeResults) {
        const idx = Math.min(executeCall, executeResults.length - 1)
        executeCall++
        return executeResults[idx]
      }
      executeCall++
      return singleExecute
    },
  }
  if (options?.screenshot) adapter.screenshot = options.screenshot
  return adapter
}

export type LoopTestPorts = Partial<LoopPorts> & Pick<LoopPorts, 'planner'> & {
  adapter: PlatformAdapter
}

const builtSessions = new WeakSet<CtrlSession>()

// Every runner test builds the loop's ports here, so a change to what the loop takes lands once.
// A session the test built is kept; otherwise the session is over the adapter named last, and
// built ports handed back with no adapter keep theirs. The result names no adapter.
export function makeLoopPorts(input: LoopTestPorts | LoopPorts): LoopPorts {
  const { adapter, ...rest } = input as Partial<LoopTestPorts>
  const carried = input.session
  let session: CtrlSession
  if (carried !== undefined && !builtSessions.has(carried)) {
    session = carried
  } else if (adapter !== undefined) {
    session = createCtrlSession(adapter)
    builtSessions.add(session)
  } else if (carried !== undefined) {
    session = carried
  } else {
    throw new Error('The loop ports name no adapter and carry no session')
  }
  return {
    ...rest,
    planner: input.planner,
    session,
    settlePolicy: input.settlePolicy ?? DEFAULT_LOOP_SETTLE_POLICY,
  }
}

// A member config as a test writes it: the adapter, which this binds with its session.
export type MemberConfigInput = Omit<MemberRunConfig, 'bound'> & { adapter: PlatformAdapter }

export function withCtrlSession(config: MemberConfigInput): MemberRunConfig {
  const { adapter, ...rest } = config
  return { ...rest, bound: bindAdapter(adapter) }
}

export function makePlanner(plans?: ActionPlan[]): Planner {
  let call = 0
  const list = plans ?? [makeActionPlan()]
  return {
    async plan(): Promise<PlanResult> {
      const idx = Math.min(call, list.length - 1)
      call++
      return { plan: list[idx] }
    },
  }
}

/** Scripted verdicts in order (the last repeats); a `{ success }` entry becomes per-condition output. */
export function makeVerifier(results?: ScriptedVerdict[]): Verifier {
  let call = 0
  const list: ScriptedVerdict[] = results ?? [{ success: true, reasoning: 'Step completed', isAppError: false }]
  return {
    async verify(step, _before, after, action) {
      const idx = Math.min(call, list.length - 1)
      call++
      return { verification: toVerificationResult(list[idx], { step, after, action }) }
    },
  }
}

// Typed against the real `TokenAccounting` port, so drift from its surface is a compile error.

export interface FakeTokenAccountingOptions {
  /** Model context window `C` surfaced via getCeilings(). Default 200_000. */
  contextWindow?: number
  /** Resolved model `maxOutput` (the clamp `default`) surfaced via getCeilings(). Default 8_192. */
  maxOutput?: number
  /** estimate() return — a fixed number, or a function of the messages (default: chars/4 of JSON). */
  estimate?: number | ((messages: ModelMessage[]) => number)
  /** degrade() behavior — defaults to echoing the messages back as an `ok:true` outcome. */
  degrade?: (messages: ModelMessage[], options: RunnerDegradeOptions) => RunnerDegradeOutcome
}

export interface FakeTokenAccounting extends TokenAccounting {
  recordUsageCalls: { usage: LanguageModelUsage; messages: ModelMessage[] }[]
  /** One push per degrade() call — inspect the pin predicate / budget the caller passed. */
  degradeCalls: { messages: ModelMessage[]; options: RunnerDegradeOptions }[]
  /** Re-script the ceilings mid-test (e.g. simulate a mid-run overflow window shrink). */
  setCeilings(ceilings: { contextWindow: number; maxOutput: number }): void
  /** Re-script the estimate return mid-test. */
  setEstimate(estimate: number | ((messages: ModelMessage[]) => number)): void
}

export function makeFakeTokenAccounting(overrides?: FakeTokenAccountingOptions): FakeTokenAccounting {
  let ceilings = {
    contextWindow: overrides?.contextWindow ?? 200_000,
    maxOutput: overrides?.maxOutput ?? 8_192,
  }
  let estimateImpl: number | ((messages: ModelMessage[]) => number) =
    overrides?.estimate ?? ((messages) => Math.ceil(JSON.stringify(messages).length / 4))
  const degradeImpl =
    overrides?.degrade ?? ((messages: ModelMessage[]): RunnerDegradeOutcome => ({ ok: true, messages }))

  const fake: FakeTokenAccounting = {
    recordUsageCalls: [],
    degradeCalls: [],
    estimate(messages) {
      return typeof estimateImpl === 'function' ? estimateImpl(messages) : estimateImpl
    },
    recordUsage(usage, messages) {
      fake.recordUsageCalls.push({ usage, messages })
    },
    getCeilings() {
      return { ...ceilings }
    },
    degrade(messages, options) {
      fake.degradeCalls.push({ messages, options })
      return degradeImpl(messages, options)
    },
    setCeilings(next) {
      ceilings = { ...next }
    },
    setEstimate(next) {
      estimateImpl = next
    },
  }
  return fake
}
