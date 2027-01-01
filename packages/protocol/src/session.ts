import { z } from 'zod'
import { Build, Id } from './base.ts'
import { Actions, Proposal, Read, Recording, recordingFor, ReplacementTarget, Source, Step } from './cases.ts'
import {
  Coverage, Exclusion, Gap, Observation, Order, PlayedStep, Proof, Reading, Replacement, Run,
  SavedExpectation, SecondLook, StepResult, type Trace,
} from './facts.ts'
import { end, look, Trial } from './worker.ts'
import { releaseOrder, twoPeople, when } from './timing.ts'

const text = z.string().regex(/\S/)
const side = Build.exclude(['failing'])
const diff = z.string().max(60_000)
const people = z.array(Id).nonempty()
const seconds = z.number().positive().max(600)
const words = {
  request: Run.shape.request,
  messages: z.array(Run.shape.messages.unwrap().element.omit({ run: true })).nonempty(),
  readme: z.array(z.strictObject({ build: side, text: z.string().max(25_000) })).max(2),
  diff, decisions: Run.shape.decisions.optional(),
}

export const Brief = z.strictObject({
  related: z.array(text), working: z.array(text), untried: z.array(text), diff,
})
export type Brief = z.infer<typeof Brief>

// What other sessions left open. The runner keeps the sources of a promise, so its entry comes back without them.
export const Remaining = z.strictObject({
  promises: z.array(Proposal.extend({ checks: z.array(z.strictObject({ id: ReplacementTarget, because: text })) })),
  missed: z.array(Source), because: text.optional(),
})
export type Remaining = z.infer<typeof Remaining>

export const Picture = z.strictObject({
  mimeType: z.enum(['image/png', 'image/jpeg']), data: z.base64(),
}).refine(({ mimeType, data }) => data.startsWith(mimeType === 'image/png' ? 'iVBORw0KGgo' : '/9j/'), 'Expected image bytes')
export type Picture = z.infer<typeof Picture>

// A reader sees what people did and what the app returned, without the first reader's judgments or files.
const privateEvidence = { kept: true, scan: true } as const
const [done, notSent, unknown] = StepResult.options
const result = z.discriminatedUnion('outcome', [
  done.omit(privateEvidence), notSent.omit(privateEvidence), unknown.omit(privateEvidence),
])
const privateReading = {
  ...privateEvidence, attempt: true, build: true, expectation: true, check: true, expected: true,
} as const
const [read, absent, many, unread] = Reading.options
const reading = z.discriminatedUnion('state', [
  read.omit(privateReading), absent.omit(privateReading), many.omit(privateReading), unread.omit(privateReading),
])
const attempt = z.strictObject({
  id: Id, build: Build, expectation: Id.optional(),
  steps: z.array(PlayedStep.safeExtend({ step: Step, result })),
  readings: z.array(reading),
  looks: z.array(Observation.extend({ result: look.result.omit(privateEvidence) })).optional(),
})
const expectation = SavedExpectation.omit({ writtenBy: true, basis: true, foundBy: true, loss: true })
const recording = z.strictObject(Recording.shape).omit({ ifBroken: true, madeWith: true })
const trials = z.strictObject({
  repeat: Id, failed: z.int().nonnegative(), tried: z.int().positive(), first: z.array(Id),
  before: z.enum(['missing control', 'depends on order']).optional(),
}).refine(t => t.failed <= t.tried, 'Give the number of failures out of the attempts tried')

// A recording recovered from a visit includes only completed steps through its last cited reading.
export function challengeExample(recording: Pick<Recording, 'steps'>, trace: Pick<Trace, 'steps' | 'purpose'>) {
  return trace.purpose === 'look' ? { steps: trace.steps.filter(s => s.result.outcome === 'done').slice(0, recording.steps.length) } : trace
}

export const Job = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('discover'), seconds: seconds.max(480), people, ...words, brief: Brief.optional(), remaining: Remaining.optional(),
  }),
  z.strictObject({
    mode: z.literal('challenge'), seconds, people, ...words, expectation, recording, check: Id, order: Order.optional(), trials: trials.optional(),
    attempts: z.array(attempt.extend({
      purpose: Trial.shape.purpose, control: Trial.shape.control, pictures: z.array(Picture).optional(),
    })).nonempty(),
  }).refine(j => {
    const { steps } = j.recording
    if (!steps.some(when)) return !j.order && !j.trials
    const example = j.attempts.find(a => a.id === j.trials?.repeat)
    if (example?.build !== 'after' || j.order && !twoPeople(steps)) return false
    if (releaseOrder(challengeExample(j.recording, example)) !== j.order) return false
    return j.trials?.failed ? example.purpose === 'first' || example.purpose === 'again' : example.purpose === 'look'
  }, 'Repeat the timing observed on the new build')
    .refine(j => j.recording.expectation === j.expectation.id && j.recording.checks.some(c => c.id === j.check) &&
      j.attempts.every(a => !a.expectation || a.expectation === j.expectation.id), 'Show only the case being challenged'),
  z.strictObject({ mode: z.literal('replacement'), seconds, people, expectation, original: recording, replacement: recording })
    .refine(j => j.original.expectation === j.expectation.id && j.replacement.expectation === j.expectation.id,
      'Both recordings must check the same promise'),
  z.strictObject({ mode: z.literal('coverage'), seconds, people, ...words, attempts: z.array(attempt) }),
])
export type Job = z.infer<typeof Job>

const report = {
  accepted: z.array(Id).refine(ids => new Set(ids).size === ids.length, 'Duplicate call ID'),
  version: text.optional(), rounds: z.int().nonnegative().optional(),
  usage: z.record(Id, z.number().nonnegative()).optional(),
}
export const SessionResult = z.union([
  z.strictObject({ ...report, answer: Replacement.optional() }),
  z.strictObject({
    ...report, reason: z.enum(['limit', 'refused', 'too long', 'not reachable', 'unusable']), detail: text,
  }),
])
export type SessionResult = z.infer<typeof SessionResult>
export const job = { method: 'job', params: Job, result: SessionResult } as const

const offset = z.int().nonnegative().optional()
const { file, line } = Source.options[2].shape
const nonempty = (items: object) => Object.keys(items).length > 0
const seen = z.strictObject({ attempt: Id, readings: z.record(Id, Id).refine(nonempty, 'Name the readings from that visit') })
const sources = z.array(Source)
const exclusion = Exclusion.pick({ says: true, reason: true }).extend({ sources })
const proof = Proof.safeExtend({ sources: sources.optional() })
const { old, because } = SecondLook.options[0].shape

function call<const Name extends string, Input extends z.ZodObject>(name: Name, input: Input) {
  return z.strictObject({ id: Id, name: z.literal(name), input })
}

// The outer JSON-RPC id is local to the pipe. This id identifies a model call across deliveries.
export const ToolCall = z.discriminatedUnion('name', [
  call('act', z.strictObject({ steps: Actions })),
  call('begin', z.strictObject({ build: side })),
  call('cannot', Gap.pick({ reason: true, details: true, remedy: true }).extend({ expectation: Id, proof: proof.optional() })),
  call('diff', z.strictObject({ since: z.enum(['before', 'previous']).optional(), file: file.optional(), offset })),
  call('end', end.params),
  call('expect', z.strictObject({ recording: recordingFor(), seen: seen.optional() })),
  call('files', z.strictObject({ build: side, offset })),
  call('look', look.params.omit({ attempt: true }).extend({ search: text.optional() })),
  call('promises', z.strictObject({
    entries: z.array(Proposal), exclusions: z.array(exclusion), irrelevant: z.literal(true).optional(),
  })),
  call('read', z.strictObject({ readings: z.record(Id, Read).refine(nonempty, 'Give at least one reading') })),
  call('review', Coverage.extend({ gaps: sources })),
  call('source', z.strictObject({
    build: side, file: file.optional(), search: text.optional(), line: line.optional(), through: line.optional(), offset,
  }).refine(s => !!s.file || !!s.search, 'Give a file or text to search for')),
  call('validate', z.strictObject({
    word: z.enum(['real', 'explained', 'open', 'unsure']), old, because, proof: proof.optional(), question: text.optional(),
  }).refine(v => v.word === 'unsure' || v.proof?.readings?.length || (v.word === 'explained' && (v.proof?.decision ||
      v.proof?.sources?.some(s => s.from === 'request' || s.from === 'message' || s.from === 'fix'))),
    'Give readings from your visit, or for an announced change quote the request or message')
    .refine(v => !v.old || (v.proof?.readings?.length ?? 0) >= 2, 'An old failure needs readings on both builds')
    .refine(v => (v.word === 'open') === !!v.question, 'Give a question only for an open answer')),
])
export type ToolCall = z.infer<typeof ToolCall>

export const ToolResult = z.union([
  z.strictObject({ text: z.string(), pictures: z.array(Picture).optional() }),
  z.strictObject({ refused: text }),
])
export type ToolResult = z.infer<typeof ToolResult>
export const tool = { method: 'tool', params: ToolCall, result: ToolResult } as const

// A case is played on data of its own, and the others only read. So Claude may ask for several at once.
export const together: ReadonlySet<ToolCall['name']> = new Set(['diff', 'expect', 'files', 'source'])

const inspect = ['diff', 'files', 'source'] as const
const visit = ['act', 'begin', 'end', 'look', 'read'] as const
export const allowed: Record<Job['mode'], readonly ToolCall['name'][]> = {
  challenge: [...inspect, ...visit, 'validate'],
  coverage: [...inspect, 'review'],
  discover: [...inspect, ...visit, 'cannot', 'expect', 'promises'],
  replacement: [],
}
