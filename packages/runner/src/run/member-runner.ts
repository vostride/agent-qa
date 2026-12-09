// Order matters: inline hooks, interpolation, runJS, template check, then executeStep.

import type { LanguageModel } from 'ai'
import type { StepModelScopeFactory, StepModelScopeKey } from './ports.js'
import { computeToolSchemaDigest, RecordingEntrySchema } from '@vostride/agent-qa-schema'
import type {
  DeclaredModelProfile,
  RecordingEntry,
  TestRetryScheduledPayload,
  VideoMode,
} from '@vostride/agent-qa-schema'
import type {
  Action,
  ActionResult,
  RecordingCapability,
  RecordingStop,
  RuntimeAuthStateConfig,
} from '@vostride/agent-qa-ctrl/adapter'
import type { AccessibilityViolation } from '@vostride/agent-qa-ctrl/adapter'
import type { EarlierAttempt, StepResult, TestResult } from '../result.js'
import type {
  CarriedArtifacts,
  EvidenceArtifactStorePort,
  LoopLogger,
  LoopPorts,
  ProcedureFlowCarry,
  ScreenshotCompressor,
  SecretRedactorPort,
  SecretResolver,
  WorkingMemoryPort,
} from '../loop/ports.js'
import type { ActionPlanCache } from '../cache/port.js'
import type { StorageStatePort } from '@vostride/agent-qa-ctrl'
import type { KnowledgeHintReader } from '../knowledge-hint-reader.js'
import type { UniqueValueGenerator } from '@vostride/agent-qa-ctrl'
import type { CtrlBoundAdapter } from '@vostride/agent-qa-ctrl'
import type {
  ExtractionMethod,
  Planner,
  PlannerConfig,
  RerunFreshStart,
  StepContext as RunnerStepContext,
  VariableExtractor,
  Verifier,
} from '../loop/types.js'
import type {
  ConfigDigests,
  HookExecutorPort,
  MemberEventSink,
  MemberEvidenceContext,
  MemberRerun,
} from './ports.js'
import type { HookDefinition } from '../hooks/types.js'
import { VariableStore } from '../variables/store.js'
import { interpolateVariables, interpolateVariablesWithProvenance, findUnresolvedTemplates } from '../variables/interpolate.js'
import { createExtractor } from '../variables/extractor.js'
import { CANCELLED_MESSAGE, executeStep as defaultExecuteStep } from '../loop/index.js'
import { DEFAULT_LOOP_SETTLE_POLICY } from '../loop/settle-policy.js'
import { withAbort, createTimeoutAbortReason, getTimeoutAbortReason } from '@vostride/agent-qa-ctrl'
import { maskObservedValues, redactSecretValue } from '@vostride/agent-qa-ctrl'
import { parseHookInline, stripHookInline, parseRunJSInline, parseAppiumInline } from './inline-steps.js'
import { generateFailureSummary } from './failure-summary.js'
import { deriveMemberOutcome } from './verdict.js'
import { mayStartAnotherAttempt } from './retry-rule.js'
import { describeBoundSurface } from '../tools/builder.js'
import { defaultRegistry } from '../tools/index.js'
import { createStepReadFinalizer } from './step-read-finalization.js'

const BROWSER_CLOSED_SUMMARY = 'The browser closed before this test finished.'
// The longest a member waits for an adapter to classify a dropped remote session.
const REMOTE_DISCONNECT_SETTLE_BOUND_MS = 3_000

async function settleWithin(settling: () => Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  try {
    await Promise.race([Promise.resolve().then(settling).catch(() => undefined), bound])
  } finally {
    clearTimeout(timer)
  }
}

/** A single member-test step — a bare instruction or an object carrying per-step knobs. */
export interface MemberStepSpec {
  step: string
  timeout?: number
  capture?: {
    variable: string
    method?: ExtractionMethod
    pattern?: string
    selector?: string
    description?: string
  }
}

// Every producer that states a step's text derives it here, so pending and announced texts match.
export function memberStepText(step: string | MemberStepSpec): string {
  return typeof step === 'string' ? step : step.step
}

/** The runner-owned member-test shape (a core-independent subset of TestDefinition). */
export interface MemberTest {
  testId: string
  name: string
  filePath: string
  url?: string
  context?: string
  steps: Array<string | MemberStepSpec>
}

/** The injected runJS handler; the CLI owns page.evaluate and platform checks. */
export type RunJsHandler = (
  code: string,
  ctx: { abortSignal: AbortSignal },
) => Promise<{ value: string; error?: string }>

/** The injected appium handler; the CLI resolves secrets and calls the adapter. */
export type AppiumScriptHandler = (
  action: Action,
  ctx: { abortSignal: AbortSignal },
) => Promise<ActionResult>

/** The injected accessibility handler; the CLI owns page acquisition and the web module. */
export type AccessibilityCheckHandler = (
  opts: { standard?: 'wcag2a' | 'wcag2aa' | 'wcag2aaa'; disableRules?: string[]; exclude?: string[] },
  ctx: { abortSignal: AbortSignal },
) => Promise<AccessibilityViolation[]>

/** The injected failure-screenshot writer. The CLI owns the adapter screenshot capture. */
export type FailureScreenshotWriter = (
  ctx: { abortSignal: AbortSignal },
) => Promise<Buffer | undefined>

/**
 * Everything runMemberTest needs, all injected at the CLI composition root. The sink,
 * abortSignal, and testIndex are the per-member context the shell binds (so runMemberTest
 * slots cleanly behind {@link MemberTestExecutor}); the rest are the run-scoped host impls
 * the CLI already builds for the loop.
 */
export interface MemberRunConfig {
  // --- loop host impls (assembled into LoopPorts) ---
  // The member runner's own calls use its adapter, and the loop reaches that adapter only through
  // its session. Built by the caller once per adapter, never here: a member runs once per test.
  bound: CtrlBoundAdapter
  planner: Planner
  verifier?: Verifier
  cache?: ActionPlanCache
  modelProfiles?: {
    planner: DeclaredModelProfile
    verifier?: DeclaredModelProfile
  }
  onEvidenceContext?: (context: MemberEvidenceContext) => void
  workingMemory?: WorkingMemoryPort
  storageState?: StorageStatePort
  compressor?: ScreenshotCompressor
  knowledgeReader?: KnowledgeHintReader
  knowledgeBudgets?: {
    brief: number
    searchResults: number
    caution: number
    readBody: number
    recordCap: number
  }
  knowledgeAsOfBuild?: number
  // Typed off LoopPorts, so the shell and the loop share one spelling of the contract.
  knowledgeRetrievalRung?: LoopPorts['knowledgeRetrievalRung']
  recordLedger?: LoopPorts['recordLedger']
  beginMemoryTurn?: LoopPorts['beginMemoryTurn']
  drainMemoryReadTraces?: LoopPorts['drainMemoryReadTraces']
  uniqueValueGenerator?: UniqueValueGenerator
  guardBlob?: (value: unknown) => string | undefined
  configDigests?: ConfigDigests
  evidenceArtifacts?: EvidenceArtifactStorePort

  // --- models ---
  plannerModel: LanguageModel
  verifierModel: LanguageModel
  /** The host closes over resolved model/accounting configuration, never a current-step pointer. */
  stepModelScope?: { runId: StepModelScopeKey['runId']; create: StepModelScopeFactory }

  // --- variable seeds (seeding order preserved: env → inline → suite → cli → hook) ---
  envFileVars?: Record<string, string>
  inlineVars?: Record<string, string>
  suiteVars?: Record<string, string>
  cliVars?: Record<string, string>
  hookSetupVars?: Record<string, string>
  variableStore?: VariableStore

  // --- inline hooks ---
  hookExecutor?: HookExecutorPort
  inlineHookDefs?: Map<string, HookDefinition>
  hookEnvVars?: Record<string, string>
  hookSecretEnv?: Record<string, string>
  hookAuthState?: RuntimeAuthStateConfig

  // --- injected handlers ---
  runJs?: RunJsHandler
  appiumScript?: AppiumScriptHandler
  accessibilityCheck?: AccessibilityCheckHandler
  persistFailureScreenshot?: FailureScreenshotWriter

  // --- secrets (runner stays store-neutral: a fn + structural ports only) ---
  resolveSecrets?: (text: string) => string
  secretStore?: SecretResolver
  secretRedactor?: SecretRedactorPort

  // --- per-member context bound by the run shell ---
  sink: MemberEventSink
  testIndex: number
  abortSignal: AbortSignal

  // --- run config ---
  captureScreenshots?: boolean
  video?: VideoMode
  accessibility?: {
    enabled: boolean
    standard?: 'wcag2a' | 'wcag2aa' | 'wcag2aaa'
    runAfter?: 'every-step' | 'test-end'
    failOnViolation?: boolean
    disableRules?: string[]
    exclude?: string[]
  }
  timeouts?: { step?: number; test?: number; navigation?: number }
  retries?: number
  // A suite member's one attempt takes this from the shell; a later attempt of this loop has its own.
  rerun?: MemberRerun
  // The host states what a re-run attempt starts afresh; the planner is told only that.
  rerunFreshStart?: RerunFreshStart
  // Runs once a test has passed, before its video is settled. The result it returns is the member's.
  afterPass?: (result: TestResult) => Promise<TestResult>
  // Runs at the top of every attempt; a failed answer is that attempt's result and no step runs.
  beginAttempt?: (attempt: number) => Promise<AttemptStart>
  // Runs after every attempt that began, once its video is settled; a throw is ignored.
  endAttempt?: (attempt: number, result: TestResult) => Promise<void>
  keepEarlierAttempt?: (entry: EarlierAttempt) => void
  plannerConfig?: PlannerConfig
  logger?: LoopLogger
  logCapture?: { console?: boolean; network?: boolean }
  vision?: { screenshotSize?: number; effectiveResolution?: number }
  visionGate?: { attachImage: boolean; captureMode: 'full' | 'textOnly'; promptNote: string }
  contextWindow?: number
  suiteContext?: string
  resolveUploadPath?: (rawPath: string) => string

  // --- warn seam (the CLI routes this to the bus runWarning leg) ---
  onWarn?: (message: string) => void

  // --- testability seams (default to the runner-owned impls) ---
  executeStep?: typeof defaultExecuteStep
  extractorFactory?: (model: LanguageModel | undefined, method: string) => VariableExtractor
}

export type AttemptStart =
  | { hookSetupVars?: Record<string, string> }
  | { failed: TestResult }

interface RerunContext {
  attempt: number
  previousFailureSummary?: string
}

type AttemptRecording =
  | RecordingEntry
  | ({ state: 'staged'; durationMs?: number } & RecordingStop)

type StartedRecording =
  | { state: 'started'; capability: RecordingCapability; zeroMs?: number }
  | RecordingEntry

async function startAttemptRecording(config: MemberRunConfig): Promise<StartedRecording> {
  if (!config.video || config.video === 'never') return { state: 'absent', reason: 'not-captured' }
  const capability = config.bound.adapter.recording
  if (!capability) return { state: 'absent', reason: 'unsupported' }
  try {
    const { zeroMs } = await capability.start()
    return { state: 'started', capability, ...(zeroMs !== undefined ? { zeroMs } : {}) }
  } catch {
    return { state: 'absent', reason: 'failed' }
  }
}

async function stopAttemptRecording(started: StartedRecording): Promise<AttemptRecording> {
  if (started.state !== 'started') return started
  const stoppedAt = performance.now()
  try {
    const staged = await started.capability.stop()
    if (!staged) return { state: 'absent', reason: 'failed' }
    return {
      state: 'staged', ...staged,
      ...(started.zeroMs !== undefined ? { durationMs: Math.round(stoppedAt - started.zeroMs) } : {}),
    }
  } catch {
    return { state: 'absent', reason: 'failed' }
  }
}

function settleMemberRecording(
  recording: AttemptRecording,
  config: MemberRunConfig,
  discard: boolean,
): RecordingEntry {
  if (recording.state !== 'staged') return recording
  let persisted = false
  try {
    if (discard) return { state: 'absent', reason: 'not-captured' }
    if (!config.evidenceArtifacts?.persistRecording) return { state: 'absent', reason: 'failed' }
    const { ref, byteLength } = config.evidenceArtifacts.persistRecording(recording.stagingPath)
    const entry = RecordingEntrySchema.parse({
      state: 'present', ref, byteLength, contentType: recording.contentType,
      ...(recording.durationMs !== undefined ? { durationMs: recording.durationMs } : {}),
    })
    persisted = true
    return entry
  } catch {
    return { state: 'absent', reason: 'failed' }
  } finally {
    if (!persisted) {
      try { config.evidenceArtifacts?.discardRecording?.(recording.stagingPath) } catch {}
    }
  }
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message)
  }
  return String(error)
}

function createTimeoutStepResult(name: string, scope: 'test' | 'step', timeoutMs: number): StepResult {
  const error = createTimeoutAbortReason(scope, timeoutMs).message
  const plannedAction = { type: 'waitFor', on: 'text', text: '', timeoutMs: 0 } as unknown as Action
  return {
    name,
    status: 'failed',
    duration: 0,
    error,
    trace: {
      observation: '',
      reasoning: error,
      plannedAction,
      result: 'failure',
      error,
      screenStateBefore: '',
    },
  }
}

function createAbortedStepResult(
  name: string,
  duration: number,
  signal: AbortSignal,
  action?: Action,
  observation = '',
  reasoning?: string,
): StepResult | undefined {
  if (!signal.aborted) return undefined
  const plannedAction = action ?? ({ type: 'waitFor', on: 'text', text: '', timeoutMs: 0 } as unknown as Action)
  const timeoutReason = getTimeoutAbortReason(signal)
  const error = timeoutReason?.message ?? CANCELLED_MESSAGE
  return {
    name,
    status: timeoutReason ? 'failed' : 'cancelled',
    duration,
    action: plannedAction,
    error,
    trace: {
      observation,
      reasoning: reasoning ?? error,
      plannedAction,
      result: 'failure',
      error,
      screenStateBefore: '',
    },
  }
}

/** One attempt of ONE member test; the shell, not this, emits testStarted and testFinished. */
async function runMemberAttempt(
  member: MemberTest,
  config: MemberRunConfig,
  toolSchemaDigest: string,
  rerunContext?: RerunContext,
): Promise<{ result: TestResult; recording: AttemptRecording }> {
  const startTime = performance.now()
  const steps: StepResult[] = []
  const previousSteps: {
    instruction: string
    outcome: string
    reasoning?: string
    plannedAction?: string
    verifierResponse?: string
  }[] = []

  const runnerLog = config.logger?.createScopedLogger('runner')
  // The capture-over-non-capture warning goes through the injected warn seam; no console calls.
  const variableStore = config.variableStore ?? new VariableStore({
    onWarn: (message: string) => {
      config.onWarn?.(message)
      runnerLog?.warn(message)
    },
  })
  // A handed store arrives seeded, so only this member's hook values go in; a store built here
  // is seeded env → inline → suite → cli → hook (last write wins).
  if (!config.variableStore) {
    if (config.envFileVars) variableStore.setAll(config.envFileVars, 'env')
    if (config.inlineVars) variableStore.setAll(config.inlineVars, 'inline')
    if (config.suiteVars) variableStore.setAll(config.suiteVars, 'suite')
    if (config.cliVars) variableStore.setAll(config.cliVars, 'cli')
  }
  if (config.hookSetupVars) variableStore.setAll(config.hookSetupVars, 'hook')

  const executeStep = config.executeStep ?? defaultExecuteStep
  const makeExtractor = config.extractorFactory ?? createExtractor
  const resolveSecrets = config.resolveSecrets ?? ((text: string) => text)

  // Crypto-free per-invocation id minting (no node:crypto). Deterministic within a member.
  let idCounter = 0
  const makeId = (kind: string): string => `${kind}-t${config.testIndex}-${idCounter++}`

  // Redact each value separately so the general result walker cannot discard prototype-named keys.
  const snapshotVariables = (): StepResult['variableSnapshot'] => Object.fromEntries(
    Object.entries(variableStore.snapshot()).map(
      ([name, entry]) => [name, { ...entry, value: redactSecretValue(entry.value, config.secretRedactor) }],
    ),
  )

  // A failure decided before a step scope exists (navigation timeout, deadline between steps)
  // still gets exactly one announced, finalized row, so the durable row set equals steps[].
  const recordBeforeStart = (stepIndex: number, stepText: string, unredacted: StepResult) => {
    config.sink.stepStarted({ stepIndex, stepText })
    const finalizer = createStepReadFinalizer(config, stepIndex, member.name, toolSchemaDigest)
    const result = redactSecretValue(unredacted, config.secretRedactor)
    result.id = makeId('step')
    result.variableSnapshot = snapshotVariables()
    finalizer.finish(result)
    steps.push(result)
  }

  let testFailed = false
  const testTimeout = config.timeouts?.test
  const testDeadline = testTimeout ? startTime + testTimeout : 0
  const testAbortController = new AbortController()
  const testDeadlineTimer = testTimeout
    ? setTimeout(() => {
        if (!testAbortController.signal.aborted) {
          testAbortController.abort(createTimeoutAbortReason('test', testTimeout))
        }
      }, testTimeout)
    : undefined

  // The run shell owns SIGINT; the external abort chains into this test's abort.
  let cancelled = false
  let activeStepController: AbortController | undefined
  const cancelWith = (reason: Error) => {
    cancelled = true
    if (!testAbortController.signal.aborted) testAbortController.abort(reason)
    if (activeStepController && !activeStepController.signal.aborted) {
      activeStepController.abort(testAbortController.signal.reason ?? reason)
    }
  }
  const onExternalAbort = () =>
    cancelWith((config.abortSignal.reason as Error | undefined) ?? new Error('Test cancelled by run'))
  if (config.abortSignal.aborted) {
    onExternalAbort()
  } else {
    config.abortSignal.addEventListener('abort', onExternalAbort, { once: true })
  }

  // Navigate to the test URL (secret resolution via the injected fn — store-neutral).
  let shouldRunSteps = true
  if (member.url && !testAbortController.signal.aborted) {
    const interpolatedUrl = interpolateVariables(member.url, variableStore)
    const navigateAction = {
      type: 'navigate',
      to: 'url',
      url: resolveSecrets(interpolatedUrl),
    } as unknown as Action
    try {
      await withAbort(config.bound.adapter.execute(navigateAction), testAbortController.signal)
    } catch (err) {
      const aborted = createAbortedStepResult(
        'Navigate to test URL',
        performance.now() - startTime,
        testAbortController.signal,
        navigateAction,
        '',
        'Navigate to test URL',
      )
      if (!aborted) throw err
      if (aborted.status === 'failed') recordBeforeStart(0, 'Navigate to test URL', aborted)
      testFailed = aborted.status !== 'cancelled'
      shouldRunSteps = false
    }
  }

  // One cell per member, shared by reference with every step; loop-side state only.
  const procedureFlow: { carry?: ProcedureFlowCarry } = {}
  // This member's downloads and latest clipboard write, carried to its later steps.
  const carriedArtifacts: CarriedArtifacts = { downloads: [] }

  const startedRecording = await startAttemptRecording(config)
  let recording: AttemptRecording
  let completedAttempt = false
  try {

  for (let stepIndex = 0; shouldRunSteps && stepIndex < member.steps.length; stepIndex++) {
    if (cancelled) break
    const stepDef = member.steps[stepIndex]
    const rawInstruction = memberStepText(stepDef)
    if (testDeadline && testTimeout && performance.now() >= testDeadline) {
      recordBeforeStart(stepIndex, rawInstruction, createTimeoutStepResult(rawInstruction, 'test', testTimeout))
      testFailed = true
      break
    }

    const perStepTimeout = typeof stepDef !== 'string' ? stepDef.timeout : undefined
    const stepTimeout = perStepTimeout ?? config.timeouts?.step
    const stepAbortController = new AbortController()
    activeStepController = stepAbortController
    const deadlineTimers: ReturnType<typeof setTimeout>[] = []
    const abortStepWithTestReason = () => {
      if (!stepAbortController.signal.aborted) {
        stepAbortController.abort(testAbortController.signal.reason ?? new Error('The run was cancelled before this test finished.'))
      }
    }
    const abortForTimeout = (scope: 'test' | 'step', timeoutMs: number) => {
      if (!stepAbortController.signal.aborted) {
        stepAbortController.abort(createTimeoutAbortReason(scope, timeoutMs))
      }
    }
    const clearStepScope = () => {
      for (const timer of deadlineTimers) clearTimeout(timer)
      testAbortController.signal.removeEventListener('abort', abortStepWithTestReason)
      if (activeStepController === stepAbortController) activeStepController = undefined
    }
    if (testAbortController.signal.aborted) {
      abortStepWithTestReason()
    } else {
      testAbortController.signal.addEventListener('abort', abortStepWithTestReason, { once: true })
    }
    if (testDeadline && testTimeout) {
      const remainingTestTime = testDeadline - performance.now()
      if (remainingTestTime <= 0) abortForTimeout('test', testTimeout)
      else deadlineTimers.push(setTimeout(() => abortForTimeout('test', testTimeout), remainingTestTime))
    }
    if (stepTimeout) {
      deadlineTimers.push(setTimeout(() => abortForTimeout('step', stepTimeout), stepTimeout))
    }

    const stepId = makeId('step')
    const modelScope = config.stepModelScope?.create({
      runId: config.stepModelScope.runId, testIndex: config.testIndex, stepIndex,
    })
    const finalizer = createStepReadFinalizer(config, stepIndex, member.name, toolSchemaDigest)
    // Inline hooks and runJS are already work for this step. Announce it before either can
    // finish, fail, or abort; no step scope exists for a pre-start cancellation/deadline.
    config.sink.stepStarted({ stepIndex, stepText: rawInstruction })
    const recordResult = (result: StepResult) => {
      result.id = stepId
      // Sample only once all attempted extraction/inline work has settled.
      result.variableSnapshot = snapshotVariables()
      const modelFacts = modelScope?.finish()
      // Populated here only, never a second time; the snapshot also feeds the final-event binding.
      if (modelFacts && result.trace) {
        delete result.trace.tokenUsage
        if (modelFacts.inputTokens !== undefined && modelFacts.outputTokens !== undefined) {
          result.trace.tokenUsage = {
            promptTokens: modelFacts.inputTokens, completionTokens: modelFacts.outputTokens,
            totalTokens: modelFacts.inputTokens + modelFacts.outputTokens,
          }
        }
      }
      try {
        finalizer.finish(result, modelFacts)
      } finally {
        modelScope?.dispose()
      }
      steps.push(result)
    }

    // 1. Inline hooks run before interpolation, merge vars, then strip.
    let inlineHookFailed = false
    let inlineHookAbortResult: StepResult | undefined
    if (config.hookExecutor && config.inlineHookDefs) {
      const executor = config.hookExecutor
      const inlineHookCalls = parseHookInline(rawInstruction)
      for (const call of inlineHookCalls) {
        const hookDef = config.inlineHookDefs.get(call.hookId)
        if (!hookDef) continue
        const hookExecId = makeId('hook')
        const allVars = Object.fromEntries(variableStore.getAll())
        config.sink.hookStarted({
          hookName: hookDef.name,
          phase: 'inline',
          hookExecutionId: hookExecId,
          hookId: hookDef.id,
          testIndex: config.testIndex,
          stepIndex,
        })
        try {
          const result = await withAbort(
            executor.execute(hookDef, {
              env: { ...config.hookEnvVars, ...allVars },
              secretEnv: config.hookSecretEnv ?? {},
              secretRedactor: config.secretRedactor,
              authState: config.hookAuthState,
            }),
            stepAbortController.signal,
          )
          config.sink.hookFinished({
            hookName: hookDef.name,
            phase: 'inline',
            hookExecutionId: hookExecId,
            hookId: hookDef.id,
            testIndex: config.testIndex,
            stepIndex,
            status: result.success ? 'passed' : 'failed',
            durationMs: result.duration,
            stdout: result.stdout,
            stderr: result.stderr,
            variables: result.variables,
            ...(result.error !== undefined ? { error: result.error } : {}),
            kind: 'hook',
          })
          if (result.success) {
            variableStore.setAll(result.variables, 'hook')
          } else {
            inlineHookFailed = true
            break
          }
        } catch (err) {
          const error = getErrorMessage(err)
          inlineHookAbortResult = createAbortedStepResult(
            rawInstruction,
            performance.now() - startTime,
            stepAbortController.signal,
          )
          config.sink.hookFinished({
            hookName: hookDef.name,
            phase: 'inline',
            hookExecutionId: hookExecId,
            hookId: hookDef.id,
            testIndex: config.testIndex,
            stepIndex,
            status: 'failed',
            durationMs: 0,
            stdout: '',
            stderr: '',
            variables: {},
            error,
            kind: 'hook',
          })
          inlineHookFailed = true
          break
        }
      }
    }

    if (inlineHookFailed) {
      recordResult(inlineHookAbortResult ?? {
        name: rawInstruction,
        status: 'failed',
        duration: 0,
        error: 'Inline hook execution failed',
        trace: {
          observation: '',
          reasoning: 'Inline hook execution failed before step could run',
          plannedAction: { type: 'waitFor', on: 'text', text: '', timeoutMs: 0 } as unknown as Action,
          result: 'failure',
          error: 'Inline hook execution failed',
          screenStateBefore: '',
        },
      })
      testFailed = inlineHookAbortResult?.status !== 'cancelled'
      clearStepScope()
      break
    }

    const instructionAfterHooks = config.hookExecutor && config.inlineHookDefs
      ? stripHookInline(rawInstruction)
      : rawInstruction

    // 2. INTERPOLATION — {{env:VAR}} resolves against the store (hooks already merged).
    const originalStepName = instructionAfterHooks
    // The provenance variant returns the same text plus the binding names that produced it.
    const interpolated = interpolateVariablesWithProvenance(instructionAfterHooks, variableStore)
    let instruction = interpolated.text
    const interpolatedVariables = interpolated.substitutions
    let hasTemplateVars = originalStepName !== instruction

    // 3. runJS resolves on the interpolated text through the injected handler.
    const runJSMatches = parseRunJSInline(instruction)
    let runJSAbortResult: StepResult | undefined
    if (runJSMatches.length > 0) {
      for (const match of runJSMatches) {
        if (!config.runJs) {
          instruction = instruction.replace(match.fullMatch, '[runJS error: no runJS handler available]')
          continue
        }
        const runJSStart = performance.now()
        let jsValue: string
        let jsError: string | undefined
        try {
          const out = await withAbort(
            config.runJs(match.code, { abortSignal: stepAbortController.signal }),
            stepAbortController.signal,
          )
          jsValue = out.value
          jsError = out.error
        } catch (err) {
          jsError = getErrorMessage(err)
          jsValue = `[runJS error: ${jsError}]`
        }
        instruction = instruction.replace(match.fullMatch, jsValue)
        config.sink.hookFinished({
          hookName: match.code.slice(0, 200),
          phase: 'inline',
          hookExecutionId: makeId('runjs'),
          testIndex: config.testIndex,
          stepIndex,
          status: jsError ? 'failed' : 'passed',
          durationMs: performance.now() - runJSStart,
          stdout: jsError ? '' : jsValue,
          stderr: jsError ?? '',
          variables: {},
          ...(jsError !== undefined ? { error: jsError } : {}),
          kind: 'runjs',
        })
        if (stepAbortController.signal.aborted) {
          runJSAbortResult = createAbortedStepResult(instruction, performance.now() - runJSStart, stepAbortController.signal)
          break
        }
      }
      hasTemplateVars = true
    }

    if (runJSAbortResult) {
      recordResult(runJSAbortResult)
      testFailed = runJSAbortResult.status !== 'cancelled'
      clearStepScope()
      break
    }

    // Appium directives skip the template check, or no appium step would reach its handler.
    const appiumAction = parseAppiumInline(instruction)

    // 4. The unresolved-template check runs after runJS and skips appium directives.
    const unresolvedTemplates = appiumAction ? [] : findUnresolvedTemplates(instruction)
    if (unresolvedTemplates.length > 0) {
      const errorLines = unresolvedTemplates.map(t => `  - ${t.pattern}: ${t.message}`)
      const errorMsg = `Unresolved template variable(s):\n${errorLines.join('\n')}`
      recordResult({
        name: instruction,
        status: 'failed',
        duration: 0,
        error: errorMsg,
        trace: {
          observation: '',
          reasoning: errorMsg,
          plannedAction: { type: 'waitFor', on: 'text', text: '', timeoutMs: 0 } as unknown as Action,
          result: 'failure',
          error: errorMsg,
          screenStateBefore: '',
        },
      })
      testFailed = true
      clearStepScope()
      break
    }

    runnerLog?.info('Step started', { stepIndex, totalSteps: member.steps.length, testName: member.name })

    const context: RunnerStepContext = {
      stepInstruction: instruction,
      testName: member.name,
      testContext: member.context,
      suiteContext: config.suiteContext,
      stepNumber: stepIndex + 1,
      stepCount: member.steps.length,
      previousSteps: previousSteps.slice(-(config.plannerConfig?.previousStepCount ?? 5)),
      plannerModel: modelScope?.plannerModel ?? config.plannerModel,
      verifierModel: modelScope?.verifierModel ?? config.verifierModel,
      modelId:
        typeof config.plannerModel === 'object' && config.plannerModel && 'modelId' in config.plannerModel
          ? (config.plannerModel as { modelId: string }).modelId
          : undefined,
      variables: redactSecretValue(Object.fromEntries(variableStore.getAll()), config.secretRedactor),
      // Verbatim, deliberately unredacted — the emit fold matches these values by exact
      // string equality against the (also unmasked) plannedAction. Empty ⇒ nothing stamped.
      ...(interpolatedVariables.length > 0 ? { interpolatedVariables } : {}),
      isRerun: rerunContext !== undefined,
      rerunAttempt: rerunContext?.attempt,
      previousFailureSummary: rerunContext?.previousFailureSummary,
      ...(rerunContext !== undefined && config.rerunFreshStart !== undefined
        ? { rerunFreshStart: config.rerunFreshStart } : {}),
      plannerConfig: config.plannerConfig,
      contextWindow: config.contextWindow,
    }

    const ports: LoopPorts = {
      session: config.bound.session,
      ...(startedRecording.state === 'started' && startedRecording.zeroMs !== undefined
        ? { recordingZeroMs: startedRecording.zeroMs } : {}),
      planner: modelScope?.planner ?? config.planner,
      verifier: modelScope ? modelScope.verifier : config.verifier,
      cache: config.cache,
      modelProfiles: config.modelProfiles,
      toolSchemaDigest,
      workingMemory: config.workingMemory,
      storageState: config.storageState,
      compressor: config.compressor,
      knowledgeReader: config.knowledgeReader,
      procedureFlow,
      carriedArtifacts,
      knowledgeBudgets: config.knowledgeBudgets,
      knowledgeAsOfBuild: config.knowledgeAsOfBuild,
      knowledgeRetrievalRung: config.knowledgeRetrievalRung,
      recordLedger: config.recordLedger,
      beginMemoryTurn: config.beginMemoryTurn,
      drainMemoryReadTraces: config.drainMemoryReadTraces,
      uniqueValueGenerator: config.uniqueValueGenerator,
      guardBlob: config.guardBlob,
      plannerConfig: config.plannerConfig,
      stepTimeout,
      settlePolicy: DEFAULT_LOOP_SETTLE_POLICY,
      logger: config.logger,
      logCapture: config.logCapture,
      vision: config.vision,
      visionGate: config.visionGate,
      onSetVariable: (name: string, value: string) => variableStore.set(name, value, 'step'),
      resolveUploadPath: config.resolveUploadPath,
      abortSignal: stepAbortController.signal,
      secretStore: config.secretStore,
      secretRedactor: config.secretRedactor,
      events: finalizer.events,
      configDigests: config.configDigests,
      evidenceArtifacts: config.evidenceArtifacts,
    }

    let result: StepResult
    let completedExecution: StepResult | undefined
    try {
      // 5. Execute: appium through the injected handler, otherwise the loop.
      if (appiumAction && config.appiumScript) {
        const stepStart = performance.now()
        try {
          const actionResult = await withAbort(
            config.appiumScript(appiumAction, { abortSignal: stepAbortController.signal }),
            stepAbortController.signal,
          )
          result = {
            name: instruction,
            status: actionResult.success ? 'passed' : 'failed',
            duration: performance.now() - stepStart,
            action: redactSecretValue(appiumAction, config.secretRedactor),
            error: redactSecretValue(actionResult.error, config.secretRedactor),
            trace: {
              observation: 'Inline appium command (LLM bypassed)',
              reasoning: 'Direct execution of {{appium: ...}} syntax',
              plannedAction: redactSecretValue(appiumAction, config.secretRedactor),
              result: actionResult.success ? 'success' : 'failure',
              error: redactSecretValue(actionResult.error, config.secretRedactor),
              screenStateBefore: '',
            },
          }
          if (actionResult.data !== undefined) {
            result.observation = `Script returned: ${JSON.stringify(actionResult.data)}`
          }
        } catch (err) {
          result = createAbortedStepResult(
            instruction,
            performance.now() - stepStart,
            stepAbortController.signal,
            appiumAction,
            'Inline appium command (LLM bypassed)',
            'Direct execution of {{appium: ...}} syntax',
          ) ?? {
            name: instruction,
            status: 'failed',
            duration: performance.now() - stepStart,
            action: appiumAction,
            error: getErrorMessage(err),
            trace: {
              observation: 'Inline appium command (LLM bypassed)',
              reasoning: 'Direct execution of {{appium: ...}} syntax',
              plannedAction: appiumAction,
              result: 'failure',
              error: getErrorMessage(err),
              screenStateBefore: '',
            },
          }
        }
      } else {
        // The real loop owns its abort funnel and must finish recording before publication.
        // An injected executor may not cooperate, so only that seam needs an outer race.
        const execution = executeStep(instruction, ports, context)
        result = config.executeStep
          ? await withAbort(execution, stepAbortController.signal)
          : await execution
      }

      completedExecution = result
      result.originalStepName = hasTemplateVars ? originalStepName : undefined
      const abortResultForCurrentStep = () =>
        createAbortedStepResult(
          result.name,
          result.duration,
          stepAbortController.signal,
          result.action,
          result.trace?.observation,
          result.trace?.reasoning,
        )

      const abortedAfterExecution = abortResultForCurrentStep()
      if (abortedAfterExecution) result = { ...result, ...abortedAfterExecution }

      // Failure/after screenshot via the injected writer.
      if (config.captureScreenshots === true && stepAbortController.signal.aborted) {
        const aborted = abortResultForCurrentStep()
        if (aborted) result = { ...result, ...aborted }
      } else if (config.captureScreenshots === true && config.persistFailureScreenshot) {
        try {
          const screenshot = await withAbort(
            config.persistFailureScreenshot({ abortSignal: stepAbortController.signal }),
            stepAbortController.signal,
          )
          if (screenshot) result.screenshot = screenshot
        } catch (err) {
          const aborted = abortResultForCurrentStep()
          if (aborted) result = { ...result, ...aborted }
          else throw err
        }
      }

      // Accessibility check via the injected handler (web only, when enabled).
      if (
        !stepAbortController.signal.aborted
        && config.accessibility?.enabled
        && config.bound.adapter.platform === 'web'
      ) {
        const runAfter = config.accessibility.runAfter ?? 'every-step'
        const shouldRun =
          runAfter === 'every-step' || (runAfter === 'test-end' && stepIndex === member.steps.length - 1)
        if (shouldRun && !config.accessibilityCheck) {
          finalizer.accessibilityUnsupported()
        } else if (shouldRun && config.accessibilityCheck) {
          try {
            const violations = await withAbort(
              config.accessibilityCheck(
                {
                  standard: config.accessibility.standard,
                  disableRules: config.accessibility.disableRules,
                  exclude: config.accessibility.exclude,
                },
                { abortSignal: stepAbortController.signal },
              ),
              stepAbortController.signal,
            )
            result.accessibilityViolations = violations
            finalizer.recordAccessibility(violations)
            if (config.accessibility.failOnViolation && violations.length > 0) {
              const critical = violations.filter(v => v.impact === 'critical').length
              const serious = violations.filter(v => v.impact === 'serious').length
              if (critical + serious > 0) {
                result.status = 'failed'
                result.error = `Accessibility violations found: ${critical} critical, ${serious} serious`
              }
            }
          } catch {
            finalizer.accessibilityFailed()
            const aborted = abortResultForCurrentStep()
            if (aborted) result = { ...result, ...aborted }
            // else: never fail the step on an accessibility-check error.
          }
        }
      }

      // Capture through the injected verifier model, which createExtractor threads.
      if (!stepAbortController.signal.aborted && result.status !== 'failed' && typeof stepDef !== 'string' && stepDef.capture) {
        const method = stepDef.capture.method ?? 'ai'
        const extractor = makeExtractor(modelScope?.verifierModel ?? config.verifierModel, method)
        try {
          const observed = await withAbort(
            config.bound.adapter.observe(),
            stepAbortController.signal,
          )
          // A selector or regex capture reads the state as observed: a captured value is the
          // test's own data for later steps. A model-read capture is handed the masked state, but
          // its prompt is built from the tree, the address, the metadata and the bounds, and the
          // tree prints no value, so the mask changes nothing that prompt reads today.
          const screenState = method === 'ai'
            ? maskObservedValues(observed, config.secretRedactor)
            : observed
          const captureResult = await withAbort(
            extractor.extract(
              {
                method,
                variableName: stepDef.capture.variable,
                pattern: stepDef.capture.pattern,
                selector: stepDef.capture.selector,
                description: stepDef.capture.description,
              },
              screenState,
            ),
            stepAbortController.signal,
          )
          if (captureResult.success && captureResult.value) {
            variableStore.set(captureResult.variableName, captureResult.value)
            result.capturedVariables = { [captureResult.variableName]: captureResult.value }
          }
        } catch (err) {
          const aborted = abortResultForCurrentStep()
          if (aborted) result = { ...result, ...aborted }
          else throw err
        }
      }

      result = redactSecretValue(result, config.secretRedactor)

      if (result.status === 'failed') {
        runnerLog?.warn('Step failed', { stepIndex, status: result.status, duration: result.duration, error: result.error })
      } else {
        runnerLog?.info('Step completed', { stepIndex, status: result.status, duration: result.duration })
      }

      // Per-step device-log drain BEFORE persistence.
      const adapterWithPoll = config.bound.adapter as { pollDeviceLogs?: () => Promise<void> }
      if (!stepAbortController.signal.aborted && typeof adapterWithPoll.pollDeviceLogs === 'function') {
        try {
          await withAbort(adapterWithPoll.pollDeviceLogs(), stepAbortController.signal)
        } catch (err) {
          const aborted = abortResultForCurrentStep()
          if (aborted) result = { ...result, ...aborted }
          finalizer.consoleFailed()
        }
      }
      finalizer.captureConsole(result, stepAbortController.signal)
      await finalizer.captureNetwork(result, stepAbortController.signal)
      const abortedAfterCapture = abortResultForCurrentStep()
      if (abortedAfterCapture) result = { ...result, ...abortedAfterCapture }

      result.id = stepId
    } catch (error) {
      const message = getErrorMessage(error)
      result = { ...completedExecution, ...(createAbortedStepResult(instruction, 0, stepAbortController.signal) ?? {
        name: instruction, status: 'failed', duration: 0,
        error: config.secretRedactor ? config.secretRedactor.redactString(message) : message,
      }) }
      // completedExecution predates the normal path's redaction; nothing raw may be recorded.
      result = redactSecretValue(result, config.secretRedactor)
    } finally {
      clearStepScope()
    }

    recordResult(result)

    if (result.status === 'failed') {
      testFailed = true
      break
    }

    const outcomeParts: string[] = [result.status]
    if (result.capturedVariables) {
      outcomeParts.push(
        `(captured: ${Object.entries(result.capturedVariables).map(([k, v]) => `${k}=${v}`).join(', ')})`,
      )
    }
    previousSteps.push({
      instruction,
      outcome: outcomeParts.join(' '),
      reasoning: result.trace?.reasoning || undefined,
      plannedAction: result.trace?.plannedAction ? String(result.trace.plannedAction.type) : undefined,
      verifierResponse: result.trace?.verifierReasoning,
    })
  }

  completedAttempt = true
  } finally {
    recording = await stopAttemptRecording(startedRecording)
    if (!completedAttempt) settleMemberRecording(recording, config, true)
    config.abortSignal.removeEventListener('abort', onExternalAbort)
    if (testDeadlineTimer) clearTimeout(testDeadlineTimer)
  }

  const adapterFlags = config.bound.adapter as {
    isBrowserDisconnected?: boolean
    disconnectSummary?: string
    settleDisconnect?: () => Promise<void>
  }
  const isDisconnected = adapterFlags.isBrowserDisconnected === true
  // A dropped remote is named at once; waiting lets its probe say whether the service ended it.
  if (isDisconnected && !cancelled && adapterFlags.disconnectSummary !== undefined
    && typeof adapterFlags.settleDisconnect === 'function') {
    await settleWithin(() => adapterFlags.settleDisconnect!(), REMOTE_DISCONNECT_SETTLE_BOUND_MS)
  }

  // A closed browser is not a cancel; a disconnect alone fails the member without guessing a cause.
  const failureSummary = isDisconnected && !cancelled
    ? adapterFlags.disconnectSummary ?? BROWSER_CLOSED_SUMMARY
    : testFailed
      ? generateFailureSummary(steps)
      : cancelled
        ? `Test cancelled after ${steps.length} step(s)`
        : undefined

  return { recording, result: {
    runId: undefined,
    name: member.name,
    filePath: member.filePath,
    status: cancelled ? 'cancelled' : isDisconnected || testFailed ? 'failed' : 'passed',
    steps,
    duration: performance.now() - startTime,
    failureSummary: failureSummary || undefined,
    ...(isDisconnected && !cancelled && failureSummary !== undefined
      ? { infrastructure: { cause: 'session-disconnected' as const, message: failureSummary } }
      : {}),
  } }
}

// Attempts run inside the member; the final attempt's TestResult leaves, with `retryCount` and the
// attempts before it.
export async function runMemberTest(
  member: MemberTest,
  config: MemberRunConfig,
): Promise<TestResult> {
  const startTime = performance.now()
  const toolSchemaDigest = computeToolSchemaDigest(describeBoundSurface(defaultRegistry, {
    platform: config.bound.adapter.platform,
  }))
  const verifierProfile = config.modelProfiles?.verifier
  config.onEvidenceContext?.({
    ...(config.modelProfiles?.planner !== undefined
      ? { modelProfile: config.modelProfiles.planner }
      : {}),
    ...(verifierProfile !== undefined
      ? { verifierIdentity: { provider: verifierProfile.provider, modelId: verifierProfile.modelId } }
      : {}),
    toolSchemaDigest,
  })
  // The rule alone ends the loop, so a count it cannot compare reads as no retry.
  const retries = config.retries ?? 0
  const maxRetries = Number.isFinite(retries) && retries > 0 ? Math.floor(retries) : 0
  const earlierAttempts: EarlierAttempt[] = []
  let previousFailureSummary: string | undefined
  let previous: TestRetryScheduledPayload['previous']

  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) {
      config.sink.testRetryScheduled({
        testId: member.testId,
        testIndex: config.testIndex,
        attempt,
        maxAttempts: maxRetries + 1,
        ...(previousFailureSummary !== undefined ? { reason: previousFailureSummary } : {}),
        ...(previous !== undefined ? { previous } : {}),
      })
    }
    const rerunContext: RerunContext | undefined =
      attempt > 0 ? { attempt, previousFailureSummary } : config.rerun
    const start = config.beginAttempt ? await config.beginAttempt(attempt) : undefined
    let attemptResult: TestResult
    let recording: AttemptRecording
    if (start && 'failed' in start) {
      attemptResult = start.failed
      recording = { state: 'absent', reason: 'not-captured' }
    } else {
      const attemptConfig = start?.hookSetupVars !== undefined
        ? { ...config, hookSetupVars: start.hookSetupVars }
        : config
      ;({ result: attemptResult, recording } =
        await runMemberAttempt(member, attemptConfig, toolSchemaDigest, rerunContext))
    }
    const passedAttempt = attemptResult.status === 'passed'
    const result = passedAttempt && config.afterPass
      ? await config.afterPass(attemptResult)
      : attemptResult
    const outcome = deriveMemberOutcome(result)
    // A test that passed is not run again when afterPass fails it.
    const mayRetry = (): boolean => !passedAttempt && mayStartAnotherAttempt({
      attempt,
      maxRetries,
      cancelled: config.abortSignal.aborted,
      members: [{ result, outcome, quarantined: false }],
    })
    const willRetry = mayRetry()
    // Each attempt's video is judged on that attempt alone. A healed test's status is passed, so
    // on-failure reads the derived outcome.
    const entry = settleMemberRecording(recording, config,
      config.video === 'on-failure' && outcome === 'passed')
    if (config.endAttempt) {
      try {
        await config.endAttempt(attempt, result)
      } catch {}
    }

    // Asked again: a cancel that landed while the attempt's end ran starts no other attempt.
    if (!willRetry || !mayRetry()) {
      return {
        ...result, recording: entry, duration: performance.now() - startTime, retryCount: attempt,
        ...(earlierAttempts.length > 0
          ? { earlierAttempts, lastAttemptDuration: result.duration }
          : {}),
      }
    }

    // Detached, so a later attempt cannot change what this one kept.
    const { earlierAttempts: _earlier, ...ended } = result
    const kept: EarlierAttempt = {
      attempt, outcome, result: structuredClone({ ...ended, recording: entry }),
    }
    earlierAttempts.push(kept)
    config.keepEarlierAttempt?.(kept)

    previousFailureSummary = result.failureSummary || undefined
    previous = {
      outcome,
      durationMs: result.duration,
      recording: entry,
      ...(result.infrastructure !== undefined ? { infrastructure: result.infrastructure } : {}),
    }
  }
}
