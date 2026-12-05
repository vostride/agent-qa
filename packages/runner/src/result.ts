import type {
  InfrastructureOutcome,
  MemberTestOutcome,
  RecordingEntry,
  StepEvidence,
} from '@vostride/agent-qa-schema'
import type {
  AccessibilityViolation,
  ConsoleLogEntry,
  NetworkLogEntry,
} from '@vostride/agent-qa-ctrl'
import type { Action } from '@vostride/agent-qa-schema'

export type StepStatus = 'passed' | 'failed' | 'healed' | 'skipped' | 'cancelled'
export type TestStatus = 'passed' | 'failed' | 'skipped' | 'cancelled'

export interface StepAnnotation {
  clickPoint?: { x: number; y: number }
  boundingBox?: { x: number; y: number; width: number; height: number }
  failureHighlight?: { x: number; y: number; width: number; height: number }
  type: 'click' | 'fill' | 'tap' | 'hover' | 'scroll' | 'swipe' | 'pinch' | 'navigate' | 'other'
  viewport?: { width: number; height: number }
  startPoint?: { x: number; y: number }
  endPoint?: { x: number; y: number }
  direction?: 'up' | 'down' | 'left' | 'right'
  pinchScale?: 'in' | 'out'
}

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface SubActionTrace {
  index: number
  observation: string
  reasoning: string
  plannedAction: Action
  result: 'success' | 'failure' | 'no-input'
  error?: string
  noInputSent?: { currentState: string }
  screenStateBefore: string
  screenStateAfter?: string
  screenContextBefore?: string
  screenContextAfter?: string
  confidence?: number
  verifierReasoning?: string
  cached: boolean
  tokenUsage?: TokenUsage
  phaseDurations?: {
    observe?: number
    plan?: number
    execute?: number
    verify?: number
  }
  screenshotBefore?: Buffer
  screenshotAfter?: Buffer
  annotation?: StepAnnotation
  data?: unknown
}

export interface StepTrace {
  observation: string
  reasoning: string
  plannedAction: Action
  result: 'success' | 'failure'
  error?: string
  screenStateBefore: string
  screenStateAfter?: string
  screenContextBefore?: string
  screenContextAfter?: string
  confidence?: number
  verifierReasoning?: string
  tokenUsage?: TokenUsage
  phaseDurations?: {
    observe?: number
    plan?: number
    execute?: number
    verify?: number
  }
  subActions?: SubActionTrace[]
}

export interface StepPhaseEvent {
  phase: 'observe' | 'plan' | 'execute' | 'verify'
  subActionIndex?: number
  phaseOrdinal?: number
  text?: string
  confidence?: number
  action?: unknown
  success?: boolean
  duration?: number
}

export interface StepResult {
  id?: string
  name: string
  status: StepStatus
  duration: number
  action?: Action
  observation?: string
  error?: string
  screenshot?: Buffer
  screenshotBefore?: Buffer
  trace?: StepTrace
  // Built as the loop runs; the legacy `trace` is projected from this, never the reverse.
  evidence?: StepEvidence
  retryCount?: number
  capturedVariables?: Record<string, string>
  annotation?: StepAnnotation
  accessibilityViolations?: AccessibilityViolation[]
  consoleLogs?: ConsoleLogEntry[]
  networkLogs?: NetworkLogEntry[]
  variableSnapshot?: Record<string, { value: string; source: string }>
  originalStepName?: string
}

export interface TestResult {
  runId?: string
  name: string
  filePath: string
  status: TestStatus
  steps: StepResult[]
  duration: number
  metadata?: Record<string, unknown>
  retryCount?: number
  recording?: RecordingEntry
  failureSummary?: string
  // Refused on its remote before it started; its fail-fast group runs on, each member records it.
  remoteRefusal?: true
  // The infrastructure, not the app, ended this failed result.
  infrastructure?: InfrastructureOutcome
  // Another attempt could not change this result, so it ends a suite's retries.
  noRetry?: true
  // Every attempt before this one, in order, each detached from the attempts after it.
  earlierAttempts?: EarlierAttempt[]
  // This attempt's own duration, set beside a `duration` that spans every attempt.
  lastAttemptDuration?: number
  /** One detached actual failure, retained only when a subsequent attempt runs. */
  firstFailedAttempt?: {
    /** Zero-based member attempt index, independently of the final retryCount. */
    attempt: number
    result: Omit<TestResult, 'firstFailedAttempt'>
  }
}

export interface EarlierAttempt {
  attempt: number
  outcome: MemberTestOutcome
  // Absent for an attempt the member was skipped in.
  result?: Omit<TestResult, 'earlierAttempts'>
}
