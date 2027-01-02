import { z } from 'zod'
import { Answer, Build, Control, Id, Input, Lookup, Probe, Stop } from './base.ts'
import { crashId, Decision, effectId, Example, parseData, Proposal, Recording, Source, Step } from './cases.ts'
import { crashAccepted, crashCheck, crashControl, crashed, crashedBefore, savedCrashTitle } from './crashes.ts'
import { Name } from './extension.ts'
import { JsonValue } from './json.ts'
import { checkReferences } from './references.ts'
import { releaseOrder } from './timing.ts'
import { FileName, look, matchesBuild, Reading, StepResult, Trial } from './worker.ts'

export { Control, Probe, Stop } from './base.ts'
export { Reading, Scan, StepResult, Violation } from './worker.ts'

const version = Input.shape.version
const runId = z.string().regex(/^[1-9]\d*$/)
const text = z.string().regex(/\S/)
const index = z.int().positive()
const count = z.int().nonnegative()
const ids = z.array(Id).refine(list => new Set(list).size === list.length, 'Duplicate reference')
const hash = z.string().regex(/^[a-f0-9]{64}$/, 'Expected a SHA-256 hash')
const file = z.string().refine(path => {
  const [root, attempt, name, ...rest] = path.split('/')
  return root === 'files' && Id.safeParse(attempt).success && FileName.safeParse(name).success && !rest.length
}, 'Expected files/<attempt>/<name>')

export const Artifact = z.strictObject({ path: file, hash })
export type Artifact = z.infer<typeof Artifact>

export const Snapshot = z.strictObject({
  folder: z.string(), hash,
  // How the app was started from it
  recipe: hash.optional(),
}).refine(
  s => s.folder === 'builds/before' || s.folder === 'builds/after' || s.folder === 'builds/failing/' + s.hash,
  { path: ['folder'], error: 'Use the folder of this build' },
)
export type Snapshot = z.infer<typeof Snapshot>
const builds = z.strictObject({
  before: Snapshot.safeExtend({ folder: z.literal('builds/before') }),
  after: Snapshot.safeExtend({ folder: z.literal('builds/after') }),
})
export const Seed = z.strictObject({ path: z.literal('seed.tar'), hash })
export type Seed = z.infer<typeof Seed>

export const Reason = z.enum([
  'does not start', 'does not fit', 'effect unknown', 'cannot be read', 'never failed', 'not settled',
  'cannot measure', 'no way to try it', 'needs internet', 'list not finished', 'no promises',
  'no last look', 'no model', 'stopped', 'out of time',
])
export type Reason = z.infer<typeof Reason>

export const Gap = z.strictObject({
  expectation: Id.optional(), reason: Reason, details: text, remedy: text, untried: z.array(text),
})
export type Gap = z.infer<typeof Gap>

export const Progress = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['again', 'ready']), elapsedMs: count }),
  z.strictObject({ kind: z.literal('done'), elapsedMs: count, requires: z.literal('run.json').optional() }),
  z.strictObject({ kind: z.literal('promises'), count, elapsedMs: count }),
  z.strictObject({ kind: z.enum(['checking', 'broken']), title: text, elapsedMs: count }),
])
export type Progress = z.infer<typeof Progress>

export const Startup = z.discriminatedUnion('answer', [
  z.strictObject({ answer: z.literal('works') }),
  z.strictObject({
    answer: z.literal('broken'), title: text, details: text, restsOn: ids.nonempty(), before: ids.nonempty(),
    failed: index, tried: index,
  }),
  z.strictObject({
    answer: z.literal('could not check'), title: text, restsOn: ids.nonempty(), details: text, remedy: text,
    reason: Reason.extract(['does not fit', 'does not start', 'needs internet', 'not settled']),
  }),
])
export type Startup = z.infer<typeof Startup>

export const Order = z.enum(['forward', 'reverse'])
export type Order = z.infer<typeof Order>
const order = Order.optional()
const nextAttempt = z.discriminatedUnion('purpose', [
  z.strictObject({ purpose: z.enum(['first', 'again']), build: z.literal('after'), order }),
  z.strictObject({ purpose: z.literal('before'), build: z.literal('before'), order }),
  z.strictObject({
    purpose: z.literal('control'), build: Build, control: Control.exclude(['on an empty reading']), failing: hash.optional(), order,
  }).refine(t => matchesBuild(t, t.build), { path: ['build'], error: 'Wrong build for this control' })
    .refine(t => !t.failing || t.build === 'failing', { path: ['failing'], error: 'Only a saved build needs its hash' }),
])
export const Next = z.array(z.union([
  nextAttempt, z.strictObject({ ask: z.enum(['second look', 'another recording', 'full recording']) }),
]))
export type Next = z.infer<typeof Next>

// Only the runner knows which revision supplied the words and why they count.
const revision = { run: runId.optional() }
const [message, page, passage] = Source.options
const Quotation = z.discriminatedUnion('from', [
  message.safeExtend(revision), page.safeExtend(revision), passage.safeExtend(revision),
])
export type Quotation = z.infer<typeof Quotation>
const quotations = z.array(Quotation)
const search = { extension: Name, search: text }
export const SavedSource = z.discriminatedUnion('from', [
  ...Quotation.options,
  // A rule that stands nowhere in the project, only in the search that has found a bug with it.
  z.strictObject({ from: z.literal('extension'), ...search, words: text, ...revision }),
])
export type SavedSource = z.infer<typeof SavedSource>
const sources = z.array(SavedSource)
export const SavedExpectation = Proposal.partial({ as: true, surface: true, setup: true, action: true }).extend({
  sources, writtenBy: z.enum(['hand', 'session', 'extension']),
  basis: z.enum(['current', 'existing', 'skill', 'rule', 'idea', 'loss', 'crash']),
  foundBy: z.strictObject(search).optional(),
})
export type SavedExpectation = z.infer<typeof SavedExpectation>
export const Exclusion = z.strictObject({ expectation: Id.optional(), says: text, sources, reason: text })
export type Exclusion = z.infer<typeof Exclusion>

const failure = { id: Id, step: index.optional(), details: text, kept: z.array(FileName).optional() }
export const Failure = z.discriminatedUnion('kind', [
  z.strictObject({ ...failure, kind: z.literal('exit'), exitCode: z.int().optional(), lastLines: z.array(z.string()) }),
  z.strictObject({
    ...failure, kind: z.literal('response'), status: z.int().min(500).max(599), place: text,
    background: z.strictObject({ noRoute: z.boolean() }).optional(),
  }),
  z.strictObject({ ...failure, kind: z.literal('empty page'), place: text, scriptErrors: z.array(text).nonempty() }),
  z.strictObject({ ...failure, kind: z.enum(['no response', 'host', 'network', 'worker', 'extension']), place: text.optional() }),
])
export type Failure = z.infer<typeof Failure>

// What a step has run inside the app. Without an exit code it was stopped. The last lines are those of both outputs.
export const Command = z.strictObject({
  id: Id, step: index, command: text, exitCode: z.int().nullable(),
  timedOut: z.literal(true).optional(), leftovers: z.literal(true).optional(), lastLines: z.string(),
})
export type Command = z.infer<typeof Command>

const timing = z.enum([...Order.options, 'one request', 'two requests', 'late', 'cancelled', 'waited'])
export const PlayedStep = z.strictObject({
  number: index, step: Step.optional(), result: StepResult, timing: timing.optional(),
  missed: z.strictObject({ details: text, remedy: text }).optional(),
}).refine(s => !s.timing || !s.missed, 'Give the observed timing or the reason it was missed')
  .refine(s => !s.timing && !s.missed || s.number > 1 && s.result.outcome === 'done', 'Only a completed group has timing evidence')
export type PlayedStep = z.infer<typeof PlayedStep>
export const Observation = z.strictObject({
  id: Id, as: Id, tab: Id.optional(), step: index.optional(), result: look.result,
})
export type Observation = z.infer<typeof Observation>

export const Trace = Trial.safeExtend({
  build: Build, expectation: Id.optional(), check: Id.optional(), failing: hash.optional(),
  steps: z.array(PlayedStep), readings: ids, looks: z.array(Observation).optional(),
  stop: Stop.optional(), failures: z.array(Failure).optional(), commands: z.array(Command).optional(), lookups: z.array(Lookup).optional(),
  eligible: z.boolean().optional(), reason: Reason.optional(), details: text.optional(), remedy: text.optional(),
}).refine(t => matchesBuild(t, t.build), { path: ['build'], error: 'Wrong build for this attempt' })
  .refine(t => (t.build === 'failing') === !!t.failing, { path: ['failing'], error: 'Identify the saved failing build by hash' })
  .refine(t => !!t.expectation || t.purpose === 'look', { path: ['expectation'], error: 'A replay needs its expectation' })
export type Trace = z.infer<typeof Trace>

// A decision is named by the title of the bug that somebody has accepted.
export const Proof = z.strictObject({ readings: ids.optional(), sources: quotations.optional(), decision: text.optional() })
  .refine(p => !!p.readings?.length || !!p.sources?.length || !!p.decision, 'Give the observations or words behind this conclusion')
export type Proof = z.infer<typeof Proof>

const subject = { expectation: Id, check: Id }
const validation = { version, ...subject, build: Build, old: z.boolean(), because: text, shown: ids }
export const SecondLook = z.discriminatedUnion('word', [
  z.strictObject({ ...validation, word: z.literal('real'), proof: Proof }),
  z.strictObject({ ...validation, word: z.literal('explained'), proof: Proof }),
  z.strictObject({ ...validation, word: z.literal('open'), question: text, proof: Proof }),
  z.strictObject({ ...validation, word: z.literal('unsure'), proof: Proof.optional() }),
])
export type SecondLook = z.infer<typeof SecondLook>

// Whether a sentence was true before the change, where the old build can't take the steps that have failed. The last one
// for a check counts. shown and control name the readings of the example there, as it is and with its control.
const conclusion = { ...subject, because: text, sources: quotations.optional() }
const shown = z.record(Id, Id)
export const Sentence = z.discriminatedUnion('word', [
  z.strictObject({ ...conclusion, word: z.literal('was true'), example: Example, shown, control: shown.optional() }),
  z.strictObject({ ...conclusion, word: z.literal('was not true'), example: Example, shown }),
  z.strictObject({ ...conclusion, word: z.enum(['cannot tell', 'does not promise this']) }),
])
export type Sentence = z.infer<typeof Sentence>

export const Replacement = z.strictObject({ answer: z.enum(['whole', 'less']), why: text })
export type Replacement = z.infer<typeof Replacement>
export const Coverage = z.strictObject({
  diffRead: z.boolean(), gaps: quotations, irrelevant: z.boolean(),
  covered: z.array(z.strictObject({ expectation: Id, restsOn: ids.nonempty() })).optional(),
  because: text.optional(),
})
export type Coverage = z.infer<typeof Coverage>

const previous = z.strictObject({
  run: runId, answer: Answer, actual: JsonValue.optional(), failing: hash.optional(), failed: count.optional(), tried: count.optional(), order,
  // Keep the independent evidence with its original run. It is never a trial or a visit on the repair.
  confirmation: SecondLook.options[0].extend({ run: runId, readings: z.array(Reading).nonempty() }).optional(),
  crash: z.literal(true).optional(),
  crashTitle: text.optional(),
  // The control in which this crash came. Playing the case alone never showed it.
  crashedIn: Control.optional(),
  seen: index.optional(),
  // How the same check has shown before that it can fail.
  control: Control.optional(),
  // A separate crash that has not come back has no attempt to show which recording it belongs to.
  check: Id.optional(),
  // This check had failed repeatedly before the latest build failed it only now and then, perhaps differently.
  established: z.literal(true).optional(),
  // Nobody has confirmed this failure, or any other that this check had before.
  unconfirmed: z.literal(true).optional(),
  // All of this belongs to the check that this one corrects.
  inherited: z.literal(true).optional(),
  // The versions that the failure was seen with. Another one can be blind to it.
  extensions: z.record(Name, hash).optional(),
  // How the failing build was started.
  recipe: hash.optional(),
})
const result = {
  expectation: Id, check: Id.optional(), restsOn: ids, before: ids.optional(), control: Control.optional(),
  // Whether it held on the old build. Missing if that build shows nothing to compare.
  heldBefore: z.boolean().optional(),
  title: text.optional(), old: z.boolean().optional(), picture: file.optional(), failed: count.optional(), tried: count.optional(),
  // How many of the failures were this very error, if the case stopped for another one too.
  seen: index.optional(),
  missing: z.array(z.json()).optional(), tooMuch: z.array(z.json()).optional(), limitation: text.optional(),
  failing: Snapshot.optional(), previous: previous.optional(), next: Next.optional(),
}
export const Case = z.discriminatedUnion('answer', [
  z.strictObject({
    ...result, answer: z.literal('broken'), title: text, restsOn: ids.nonempty(),
    failed: index, tried: index, old: z.boolean(), failing: Snapshot,
  }),
  z.strictObject({ ...result, answer: z.literal('works'), restsOn: ids.nonempty() }),
  z.strictObject({ ...result, answer: z.literal('could not check'), reason: Reason, details: text, remedy: text.optional() }),
]).refine(r => (r.failed === undefined) === (r.tried === undefined) && (r.failed ?? 0) <= (r.tried ?? 0),
  { path: ['failed'], error: 'Give the number of failures out of the attempts tried' })
export type Case = z.infer<typeof Case>

// Use the node's index in the saved scan, so the report uses the very same measurements.
export const Accessibility = z.strictObject({ scan: Id, violation: count, before: Id, picture: file.optional() })
export type Accessibility = z.infer<typeof Accessibility>
const question = z.strictObject({ expectation: Id, question: text, restsOn: ids.nonempty() })
const interrupted = Reason.extract(['stopped', 'out of time'])

// Which version of an extension or a skill a run had, and what the change did to it.
const versioned = {
  side: Build.exclude(['failing']), hash: hash.optional(), change: z.enum(['added', 'edited', 'removed']).optional(), problem: text.optional(),
}
export const SavedExtension = z.strictObject({
  ...versioned, name: text, origin: text, offers: z.array(text).optional(), addresses: z.array(text).optional(),
})
export type SavedExtension = z.infer<typeof SavedExtension>
const use = z.strictObject({ line: index, through: index, action: z.enum(['promise', 'command', 'not done']), reason: text.optional() })
  .refine(u => u.line <= u.through, { path: ['through'], error: 'The last line precedes the first' })
  .refine(u => u.action !== 'not done' || !!u.reason, { path: ['reason'], error: 'Say why this was not done' })
export const SavedSkill = z.strictObject({
  ...versioned, file: text, name: text.optional(), manual: z.literal(true).optional(), opened: z.literal(true).optional(), uses: z.array(use).optional(),
})
export type SavedSkill = z.infer<typeof SavedSkill>
export const SavedSearch = z.strictObject({
  ...search, tried: text.optional(), starts: count, requests: count, found: count, played: count, unplayed: count,
  // Why a find can't be played, and which of the played ones nobody has seen again.
  refused: z.array(text).optional(), unseen: z.array(text).optional(), problem: text.optional(),
}).refine(s => s.found === s.played + s.unplayed + (s.refused?.length ?? 0), { path: ['found'], error: 'Count each find once, as played, unplayed or refused' })
  .refine(s => (s.unseen?.length ?? 0) <= s.played, { path: ['unseen'], error: 'Only what was played can be missing' })
export type SavedSearch = z.infer<typeof SavedSearch>

const event = { version, sequence: index }
export const Event = z.discriminatedUnion('kind', [
  z.strictObject({ ...event, kind: z.literal('progress'), progress: Progress }),
  z.strictObject({ ...event, kind: z.literal('probe'), probe: Probe }),
  z.strictObject({ ...event, kind: z.literal('expectation'), expectation: SavedExpectation }),
  z.strictObject({ ...event, kind: z.literal('recording'), recording: Recording }),
  z.strictObject({ ...event, kind: z.literal('attempt'), attempt: Trial, build: Build })
    .refine(e => matchesBuild(e.attempt, e.build), { path: ['build'], error: 'Wrong build for this attempt' }),
  z.strictObject({ ...event, kind: z.literal('step'), attempt: Id, step: PlayedStep }),
  z.strictObject({ ...event, kind: z.literal('command'), attempt: Id, command: Command }),
  z.strictObject({ ...event, kind: z.literal('lookup'), attempt: Id, lookup: Lookup }),
  z.strictObject({ ...event, kind: z.literal('look'), attempt: Id, look: Observation }),
  z.strictObject({ ...event, kind: z.literal('reading'), reading: Reading }),
  z.strictObject({ ...event, kind: z.literal('failure'), attempt: Id, failure: Failure }),
  z.strictObject({ ...event, kind: z.literal('file'), file: Artifact }),
  z.strictObject({ ...event, kind: z.literal('stop'), stop: Stop }),
  z.strictObject({ ...event, kind: z.literal('notice'), notice: text }),
  // These can come again, and then the last one counts.
  z.strictObject({ ...event, kind: z.literal('extension'), extension: SavedExtension }),
  z.strictObject({ ...event, kind: z.literal('skill'), skill: SavedSkill }),
  z.strictObject({ ...event, kind: z.literal('search'), search: SavedSearch }),
  z.strictObject({ ...event, kind: z.literal('sentence'), sentence: Sentence }),
  z.strictObject({ ...event, kind: z.literal('validation'), validation: SecondLook }),
  z.strictObject({ ...event, kind: z.literal('case'), case: Case }),
  z.strictObject({ ...event, kind: z.literal('coverage'), coverage: Coverage }),
  z.strictObject({ ...event, kind: z.literal('gap'), gap: Gap, proof: Proof.optional() }),
  z.strictObject({ ...event, kind: z.literal('interrupted'), reason: interrupted }),
])
export type Event = z.infer<typeof Event>

const run = z.strictObject({
  version, id: runId, input: z.literal('asked.json'), inputHash: hash.optional(), replayHash: hash.optional(),
  title: text, message: z.string(), request: z.string().optional(),
  earlier: z.string().regex(/^runs\/[1-9]\d*$/).optional(), fix: z.string().optional(),
  messages: z.array(z.strictObject({ run: runId, from: z.enum(['message', 'fix']), words: z.string() })).optional(),
  accepted: z.array(z.strictObject({
    ...subject, title: text, crash: z.enum(['always', 'sometimes']).optional(), control: Control.optional(),
  })).optional(),
  decisions: z.array(Decision), builds, image: z.string().regex(/^sha256:[a-f0-9]{64}$/), seed: Seed.optional(),
  // What each service had saved after the very first start, by the name of its extension.
  seeds: z.record(Name, z.strictObject({ path: text, hash })).optional(),
  rules: version, answer: Answer, elapsedMs: count, stop: interrupted.optional(),
  probes: z.array(Probe).optional(), startup: Startup.optional(),
  notices: z.array(text).optional(), extensions: z.array(SavedExtension).optional(), skills: z.array(SavedSkill).optional(),
  expectations: z.array(SavedExpectation), recordings: z.array(Recording), attempts: z.array(Trace),
  readings: z.array(Reading), files: z.array(Artifact), cases: z.array(Case), searches: z.array(SavedSearch).optional(),
  sentences: z.array(Sentence).optional(), validations: z.array(SecondLook).optional(), replacements: z.array(Replacement.extend(subject)).optional(),
  listFinished: z.boolean(), lastLook: z.boolean(), coverage: Coverage.optional(), exclusions: z.array(Exclusion).optional(),
  warnings: z.array(Accessibility), errors: z.array(Accessibility).optional(), questions: z.array(question),
  oldBugs: z.array(Case), gaps: z.array(Gap), omissions: z.array(text),
})
export type Run = z.infer<typeof run>
export const Run = run.superRefine(checkReferences)

// Failures precede any unfinished retry or control. Resolve the cited observation, never the position of a trial.
export function citedFailure(run: Pick<Run, 'attempts'>, item: Case) {
  if (!item.failed) return
  for (const id of item.restsOn.slice(0, item.failed)) {
    const trace = run.attempts.find(t => t.build === 'after' && t.purpose !== 'look' &&
      (t.readings.includes(id) || t.stop?.id === id || t.failures?.some(f => f.id === id) || t.commands?.some(c => c.id === id)))
    if (trace) return { id, trace, order: releaseOrder(trace) }
  }
}

// A second reader can find that the check was wrong and not the app.
export function explainedFailure({ validations }: Pick<Run, 'validations'>, { expectation, check }: Pick<Case, 'expectation' | 'check'>) {
  return !!validations?.some(v => v.word === 'explained' && v.expectation === expectation && v.check === check)
}

type Judged = Pick<Run, 'builds' | 'readings' | 'attempts' | 'recordings' | 'accepted' | 'expectations' | 'validations'>

// Two checks can have failed on the same files under different recipes. Only the files share a folder.
export function savedBuild(previous: Case['previous']) {
  if (previous?.failing) return { folder: 'builds/failing/' + previous.failing, hash: previous.failing, recipe: previous.recipe }
}

// Keep even an unconfirmed failure with its build. Otherwise that build could pass as its own repair.
export function failingBuild(run: Judged, item: Case) {
  if (item.answer !== 'could not check' || !item.failed) return item.failing
  if (crashed(run, item)) {
    // A crash on both builds, even at different steps, interrupted the check without reproducing the
    // earlier wrong value.
    if (crashedBefore(run, item) && item.failing && !item.previous?.crash) return item.failing
  } else if (explainedFailure(run, item) ||
    (item.old && run.expectations.find(e => e.id === item.expectation)!.basis !== 'current')) {
    // No repair has to show this again, and nothing else that only this check has claimed.
    return knownFailure(item.previous) ? item.failing : undefined
  }
  // An occasional failure needs its own build for controls. Otherwise keep the earlier failure while it is open.
  return item.failed < item.tried! || !item.failing || item.previous?.answer === 'works' ? run.builds.after : item.failing
}

// Carry the evidence forward with its build until a fresh failure replaces it.
export function retainedFailure(run: Pick<Run, 'builds'>, item: Case, build: Case['failing']) {
  if (build?.folder !== run.builds.after.folder && (build || !item.failed)) return item.previous
}

export function knownFailure(previous: Case['previous']) {
  return (previous?.answer === 'broken' || !!previous?.failing) && !previous.unconfirmed
}

// Only a session proposes a replacement. Any other case of a promise written by hand is that person's own.
export function byHand({ writtenBy }: SavedExpectation, recording?: Recording) {
  return writtenBy === 'hand' && !recording?.checks.some(c => c.replaces)
}

// A correction goes on with the failure that it corrects, but that isn't a failure of its own.
export const ownFailure = (previous: Case['previous']) => knownFailure(previous) && !previous?.inherited

// One correction can follow another. All of them stand for the check that was wrong at first.
export function originalCheck(recordings: readonly Recording[]) {
  const replaced = new Map(recordings.flatMap(r => r.checks).map(c => [c.id, c.replaces]))
  return function original(check: string): string {
    const prior = replaced.get(check)
    return prior ? original(prior) : check
  }
}

// A crash is linked to a recording by its first effect. It never excuses the value of that effect.
export function acceptedValues({ accepted }: Pick<Run, 'accepted'>) {
  return accepted?.filter(a => !a.crash) ?? []
}

// A crash that never was confirmed no longer counts if the old build shows it too,
// unless the change promised to end it. No promise is about a control.
function closed(run: Run, item: Case) {
  return item.answer !== 'broken' && !knownFailure(item.previous) && crashedBefore(run, item) &&
    (!!crashControl(run, item) || run.expectations.find(e => e.id === item.expectation)!.basis !== 'current')
}

// Each error of a recording has a history of its own, whether it stood in for a check or had its own case.
function crashIdOf(run: Run, item: Case, check = crashCheck(run, item)) {
  const title = savedCrashTitle(run, item, failingBuild(run, item))
  return check && title && crashId(check, title)
}

export function casesByCheck(run: Run, accepted = run.accepted) {
  const checks = new Map<string, Case>()
  const crashes = new Map<string, Case>()
  for (const item of run.cases) {
    if (item.check) checks.set(item.check, item)
    else if (item.answer !== 'works' && !closed(run, item)) {
      const id = crashIdOf(run, item)
      if (id) crashes.set(id, item)
    }
  }
  // Once a crash has a case of its own or is an old bug, the check that it had stood in for lets go of it.
  const own = new Set(Iterator.concat(crashes.keys(), run.oldBugs.map(item => crashIdOf(run, item))))
  for (const [check, item] of checks) {
    if (own.has(crashIdOf(run, item, check) ?? '')) checks.delete(check)
  }
  const listed = new Set(checks.keys())
  // Drop only the accepted crash, whether it had its own case or stood in for a check.
  for (const open of [checks, crashes]) {
    for (const [id, item] of open) {
      if (item.answer !== 'works' && crashAccepted({ ...run, accepted }, item, effectId(id))) open.delete(id)
    }
  }
  // If the first of two alternating errors was accepted, keep the other one's history for the replay.
  // A check whose value was accepted isn't listed. There the verdict would drop the error with that value.
  for (const [id, item] of crashes) {
    const check = effectId(id)
    if (!listed.has(check) || checks.has(check) || item.answer !== 'broken' || !item.seen || item.failed !== item.tried) continue
    checks.set(check, item)
    crashes.delete(id)
  }
  // A correction can name a crash separately even if it first moved off the check in this repair.
  for (const [check, item] of [...checks]) {
    const id = crashIdOf(run, item, check)
    if (id) checks.set(id, item)
  }
  for (const [id, item] of crashes) checks.set(id, item)
  return { checks, crashes }
}

// When copying a case forward, compare with the actual prior case. Once copied,
// the stored run and its files stand on their own.
export function parseRun(text: string, earlier?: Run): Run {
  const data = parseData(text)
  if (!earlier) return Run.parse(data)
  return run.superRefine((value, ctx) => checkReferences(value, ctx, earlier)).superRefine((value, ctx) => {
    if (ctx.issues.length) return
    const replaced = new Map(value.recordings.flatMap(r => r.checks).map(c => [c.id, c.replaces]))
    const { checks, crashes } = casesByCheck(earlier, value.accepted)
    if (value.earlier !== 'runs/' + earlier.id) {
      ctx.addIssue({ code: 'custom', path: ['earlier'], message: 'Expected the preceding run' })
    }
    if (value.builds.before.hash !== earlier.builds.before.hash) {
      ctx.addIssue({ code: 'custom', path: ['builds', 'before', 'hash'], message: 'The original build has changed' })
    }
    for (const [i, item] of value.cases.entries()) {
      const previous = item.previous
      let check = item.check ?? crashIdOf(value, item)
      // A revised check continues the case of the one that it replaces.
      while (check && !checks.has(check)) check = replaced.get(check)
      // An error that a better case has settled begins anew if it comes back.
      const source = check && (item.check || previous || crashes.has(check)) ? checks.get(check) : undefined
      const build = source && failingBuild(earlier, source)
      const hash = build?.hash
      if (!previous && !hash) continue
      for (const [name, seen] of Object.entries(previous?.extensions ?? {})) {
        if (source?.previous?.extensions?.[name] !== seen && !earlier.extensions?.some(e => e.name === name && e.hash === seen)) {
          ctx.addIssue({ code: 'custom', path: ['cases', i, 'previous', 'extensions', name], message: 'Expected a version of the preceding run' })
        }
      }
      if (!source || source.expectation !== item.expectation || !previous ||
        previous.run !== earlier.id || previous.answer !== source.answer ||
        (previous.crashTitle && previous.crashTitle !== savedCrashTitle(earlier, source, build)) ||
        (previous.crashTitle && !previous.inherited && previous.crashedIn !== crashControl(earlier, source, build)) ||
        (previous.control && previous.control !== (source.control ?? source.previous?.control))) {
        ctx.addIssue({ code: 'custom', path: ['cases', i, 'previous'], message: 'Expected the same check from the preceding run' })
      } else if ((item.answer !== 'broken' && item.failing?.hash !== hash) ||
        (previous.failing && (previous.failing !== hash || previous.recipe !== build?.recipe))) {
        ctx.addIssue({ code: 'custom', path: ['cases', i, 'failing'], message: 'This case failed on a different build' })
      } else if (previous.failed || previous.order) {
        const retained = retainedFailure(earlier, source, build)
        const order = retained ? retained.order : citedFailure(earlier, source)?.order
        if (previous.order !== order) {
          ctx.addIssue({ code: 'custom', path: ['cases', i, 'previous', 'order'], message: 'Expected the order of the cited failure' })
        }
      }
    }
  }).parse(data)
}
