// The planner's reasoning is never part of the record; callers mask and redact what they add.
import type { InputEvidence, OperationEvidence, ScreenState } from '@vostride/agent-qa-schema'
import type { Action } from '@vostride/agent-qa-schema'
import { quotedName } from '@vostride/agent-qa-ctrl'
import { displayedName, printedName } from './displayed-name.js'
import {
  asObserved,
  renderInputEvidence,
  renderOperationEvidence,
  textAsFramed,
  verifierActionDescription,
} from './prompts.js'
import type { SourcePart } from './source-parts.js'

export type RecordedActionOutcome = 'success' | 'failure' | 'no-input' | 'refused'

export interface RecordedAction {
  /** 1-based position of the action in the step. */
  index: number
  action: Action
  /** The element the action's ref named on the screen it acted on. */
  element?: { role: string; name: string }
  outcome: RecordedActionOutcome
  // Set when the control core returned `refused`, a ref miss the loop reported to it included;
  // the loop builds no refusal of its own.
  coreRefused?: true
  // Set when the control core could not tell whether input reached the app; the outcome is failure.
  outcomeUnknown?: true
  error?: string
  operationEvidence?: OperationEvidence
}

export type RecordedReadKind = 'assertValue' | 'assertAI' | 'extractAI' | 'reportValue'

export interface RecordedRead {
  /** The 1-based index of the action that read the value. */
  index: number
  kind: RecordedReadKind
  text: string
  assert?: { source: string; op: string; expected?: string; passed: boolean }
  claim?: string
  /** An assertAI read's verdict on its claim. */
  judged?: boolean
  mode?: string
}

export interface CarriedLine {
  stepNumber: number
  actionIndex: number
  text: string
}

interface RecordedObservation {
  id: string
  for: 'plan' | 'stale-binding' | 'verify' | 'ending'
}

export interface VerifierStepRecord {
  startScreen: ScreenState
  observations?: RecordedObservation[]
  actions: RecordedAction[]
  reads: RecordedRead[]
  carried: CarriedLine[]
}

export interface RenderedStepRecord {
  actions: string
  operationEvidence: string
  reads: string
  carried: string
}

export interface RenderedCitationRecord extends RenderedStepRecord {
  actionNames: string[]
  readParts: SourcePart[]
  carriedParts: SourcePart[]
  unshownReadParts: SourcePart[]
}

export const RECORD_ACTION_LINE_CAP = 40
export const RECORD_LINE_CHAR_CAP = 300
export const RECORD_LIST_CAP = 50
const RECORD_HEAD_ACTIONS = 5

export class StepRecordAccumulator {
  private startScreen: ScreenState | undefined
  private readonly observations: RecordedObservation[] = []
  private readonly actions: RecordedAction[] = []
  private readonly reads: RecordedRead[] = []
  private readonly carried: CarriedLine[] = []

  /** Keeps the first settled observation of the step; later calls are ignored. */
  start(screen: ScreenState): void {
    if (this.startScreen === undefined) this.startScreen = screen
  }

  addObservation(id: string, purpose: RecordedObservation['for']): void {
    this.observations.push({ id, for: purpose })
  }

  addAction(entry: Omit<RecordedAction, 'index'>): number {
    const index = this.actions.length + 1
    this.actions.push({ index, ...entry })
    return index
  }

  /** A read belongs to the action about to be recorded. */
  addRead(entry: Omit<RecordedRead, 'index'>): number {
    this.reads.push({ index: this.actions.length + 1, ...entry })
    return this.reads.length - 1
  }

  addCarried(line: CarriedLine): void {
    this.carried.push(line)
  }

  /** The actions recorded so far; unlike `snapshot` it needs no start screen. */
  recordedActions(): RecordedAction[] {
    return [...this.actions]
  }

  snapshot(): VerifierStepRecord {
    if (this.startScreen === undefined) throw new Error('The step record has no start screen')
    return {
      startScreen: this.startScreen,
      observations: [...this.observations],
      actions: [...this.actions],
      reads: [...this.reads],
      carried: [...this.carried],
    }
  }
}

function capLine(line: string): string {
  return line.length > RECORD_LINE_CHAR_CAP ? `${line.slice(0, RECORD_LINE_CHAR_CAP - 1)}…` : line
}

function capList(lines: string[], noun: string): string[] {
  if (lines.length <= RECORD_LIST_CAP) return lines
  const omitted = lines.length - RECORD_LIST_CAP
  return [...lines.slice(0, RECORD_LIST_CAP), `… ${omitted} more ${noun} omitted …`]
}

interface RecordView {
  describe: (action: Action) => string
  /** Whether an action's error text is shown (an error echoes the planner's arguments). */
  showsError: (action: Action) => boolean
  read: (read: RecordedRead, mask: (value: string) => string) => string
  actionNames?: string[]
  readParts?: SourcePart[]
  carriedParts?: SourcePart[]
  unshownReadParts?: SourcePart[]
}

const PROMPT_VIEW: RecordView = {
  describe: verifierActionDescription,
  showsError: () => true,
  read: readLine,
}

// What the planner wrote is never citable; an error echoes the planner's arguments.
const CITATION_VIEW: RecordView = {
  describe: (action) => `${action.type}${fieldOf(action)}`,
  showsError: () => false,
  read: citedReadLine,
}

// The prefix comes from quotedName. Walk whole escapes so an escaped backslash
// never starts a second escape, and stop before any unfinished one.
function plainNamePrefix(body: string): string {
  let end = 0
  while (end < body.length) {
    const width = body[end] !== '\\' ? 1 : body[end + 1] === 'u' ? 6 : 2
    if (end + width > body.length) break
    end += width
  }
  return JSON.parse(`"${body.slice(0, end)}"`) as string
}

function actionPrefix(entry: RecordedAction, view: RecordView): string {
  return `${entry.index}. ${view.describe(entry.action)}`
}

function actionLine(
  entry: RecordedAction,
  view: RecordView,
  mask: (value: string) => string,
): string {
  const prefix = actionPrefix(entry, view)
  let description = prefix
  if (entry.element) {
    const { role, name } = entry.element
    const label = ` (${role} `
    const target = mask(`${label}${printedName(name, mask)})`)
    if (view.actionNames) {
      const plain = displayedName(name, mask)
      // A mask over the quote or the joined target can replace part of the JSON body.
      const intact = target === `${label}${quotedName(plain)})`
      // The request can describe a fill at greater length. The closing parenthesis
      // reserves the cap's last character, so a cut here falls before the closing quote.
      const request = actionPrefix(entry, PROMPT_VIEW)
      const shown = capLine(request + target)
      if (shown.endsWith('…')) {
        const kept = shown.slice(request.length, -1)
        if (intact) {
          const part = plainNamePrefix(kept.slice(label.length + 1))
          if (part) view.actionNames.push(part)
        }
        return capLine(`${prefix}${kept}…`)
      }
      if (intact && plain) view.actionNames.push(plain)
    }
    description += target
  }
  if (entry.outcomeUnknown) {
    const outcome = 'outcome unknown (input may have reached the page)'
    return capLine(`${description} → ${outcome}`)
  }
  const shown = entry.error !== undefined && entry.error.length > 0 && view.showsError(entry.action)
  const error = shown ? `: ${entry.error}` : ''
  const outcome = entry.coreRefused ? 'refused (nothing was sent)' : entry.outcome
  return capLine(`${description} → ${outcome}${error}`)
}

function fieldOf(action: Action): string {
  return 'ref' in action && typeof action.ref === 'string' && action.ref.length > 0
    ? ` on ref="${action.ref}"`
    : ''
}

// Every fill verdict gets a line, even one the notable renderer skips.
function inputLines(entry: InputEvidence, action: Action): string[] {
  const notable = renderInputEvidence(entry)
  if (notable !== undefined) return notable.split('\n')
  const parts = [`input ${entry.inputSent ? 'sent' : 'not sent'}`]
  if (entry.fillVerdict !== undefined) parts.push(`fill verdict ${entry.fillVerdict}`)
  if (entry.submit !== undefined) parts.push(`Enter ${entry.submit}`)
  return [`${entry.verb}${fieldOf(action)}: ${parts.join(', ')}`]
}

function evidenceLines(entry: RecordedAction, mask: (value: string) => string): string[] {
  const evidence = entry.operationEvidence
  if (evidence === undefined) return []
  const lines: string[] = []
  for (const download of evidence.downloads ?? []) {
    lines.push(renderOperationEvidence({ downloads: [download] }))
  }
  for (const write of evidence.clipboard ?? []) {
    lines.push(renderOperationEvidence({ clipboard: [write] }))
  }
  for (const input of evidence.input ?? []) lines.push(...inputLines(input, entry.action))
  return lines.map((line) => capLine(mask(`action ${entry.index}: ${line}`)))
}

function actionLines(
  actions: RecordedAction[],
  view: RecordView,
  mask: (value: string) => string,
): string[] {
  const line = (entry: RecordedAction) => actionLine(entry, view, mask)
  if (actions.length <= RECORD_ACTION_LINE_CAP) return actions.map(line)
  const tail = RECORD_ACTION_LINE_CAP - RECORD_HEAD_ACTIONS
  const omitted = actions.length - RECORD_ACTION_LINE_CAP
  return [
    ...actions.slice(0, RECORD_HEAD_ACTIONS).map(line),
    `… ${omitted} actions omitted …`,
    ...actions.slice(actions.length - tail).map(line),
  ]
}

// The verifier's line before framing, also used in the reason for a narrowed assertion.
export function readLine(read: RecordedRead, mask: (value: string) => string = asObserved): string {
  return capLine(mask(`read ${read.index}: ${read.kind} ${read.text}`))
}

// Only an expected value the read itself shows (a passed equals or contains) is observed text.
const OBSERVED_EXPECTED_OPS: ReadonlySet<string> = new Set(['equals', 'contains'])

// Remove the planner's expectation or claim before applying the frame's marker rewrite.
function citationReadLine(read: RecordedRead, mask: (value: string) => string): string {
  if (read.kind === 'assertValue' && read.assert?.expected !== undefined) {
    const { source, op, expected, passed } = read.assert
    if (!(passed && OBSERVED_EXPECTED_OPS.has(op))) {
      const asked = `${source} ${op} "${expected}"`
      const text = read.text.startsWith(asked)
        ? `${source} ${op}${read.text.slice(asked.length)}`
        : `${source} ${op}: ${passed ? 'passed' : 'failed'}`
      return readLine({ ...read, text }, mask)
    }
  }
  // The judge's rationale is model prose that often restates the claim, not observed text.
  if (read.kind === 'assertAI' && read.judged === false) {
    return readLine({ ...read, text: 'judged false' }, mask)
  }
  return readLine(read, mask)
}

function citedReadLine(read: RecordedRead, mask: (value: string) => string): string {
  return textAsFramed(citationReadLine(read, mask), mask)
}

/** The record as the verifier turn shows it, one string per part. */
export function renderStepRecord(
  record: VerifierStepRecord,
  mask: (value: string) => string = asObserved,
): RenderedStepRecord {
  return renderRecord(record, PROMPT_VIEW, mask)
}

/** The record as the citation sources hold it: only what the app or the runner observed. */
export function renderCitationRecord(
  record: VerifierStepRecord,
  mask: (value: string) => string = asObserved,
): RenderedCitationRecord {
  const actionNames: string[] = []
  const readParts: SourcePart[] = []
  const carriedParts: SourcePart[] = []
  const unshownReadParts: SourcePart[] = []
  const parts = { actionNames, readParts, carriedParts, unshownReadParts }
  const rendered = renderRecord(record, { ...CITATION_VIEW, ...parts }, mask)
  return { ...rendered, ...parts }
}

function renderRecord(
  record: VerifierStepRecord,
  view: RecordView,
  mask: (value: string) => string,
): RenderedStepRecord {
  const evidence = record.actions.flatMap((entry) => evidenceLines(entry, mask))
  const allReads = record.reads.map((read) => view.read(read, mask))
  const reads = capList(allReads, 'reads')
  const carried = capList(
    record.carried.map(({ stepNumber, actionIndex, text }) =>
      capLine(mask(`carried from step ${stepNumber}, action ${actionIndex}: ${text}`)),
    ),
    'carried items',
  )
  view.readParts?.push(
    ...reads.map((text, read) => (read < RECORD_LIST_CAP ? { text, read } : { text })),
  )
  if (view.unshownReadParts) {
    for (let read = RECORD_LIST_CAP; read < allReads.length; read++) {
      view.unshownReadParts.push({ text: allReads[read], read })
    }
  }
  view.carriedParts?.push(...carried.map((line) => ({ text: textAsFramed(line, mask) })))
  return {
    actions: actionLines(record.actions, view, mask).join('\n'),
    operationEvidence: capList(evidence, 'operation evidence lines').join('\n'),
    reads: reads.join('\n'),
    carried: carried.join('\n'),
  }
}
