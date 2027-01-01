import { z } from 'zod'
import { Answer, Build, Control, Id, Input, Lookup, Probe, Stop } from './base.ts'
import { crashId, Decision, parseData, Proposal, Recording, Source, Step } from './cases.ts'
import { crashAccepted, crashCheck, crashed, crashedBefore, savedCrashTitle } from './crashes.ts'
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

export const Snapshot = z.strictObject({ folder: z.string(), hash }).refine(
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
  z.strictObject({ kind: z.enum(['again', 'ready', 'done']), elapsedMs: count }),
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
export const SavedSource = z.discriminatedUnion('from', [
  message.safeExtend(revision), page.safeExtend(revision), passage.safeExtend(revision),
])
export type SavedSource = z.infer<typeof SavedSource>
const sources = z.array(SavedSource)
export const SavedExpectation = Proposal.partial({ as: true, surface: true, setup: true, action: true }).extend({
  sources, writtenBy: z.enum(['hand', 'session']), basis: z.enum(['current', 'existing', 'idea', 'loss', 'crash']),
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
  stop: Stop.optional(), failures: z.array(Failure).optional(), lookups: z.array(Lookup).optional(),
  eligible: z.boolean().optional(), reason: Reason.optional(), details: text.optional(), remedy: text.optional(),
}).refine(t => matchesBuild(t, t.build), { path: ['build'], error: 'Wrong build for this attempt' })
  .refine(t => (t.build === 'failing') === !!t.failing, { path: ['failing'], error: 'Identify the saved failing build by hash' })
  .refine(t => !!t.expectation || t.purpose === 'look', { path: ['expectation'], error: 'A replay needs its expectation' })
export type Trace = z.infer<typeof Trace>

// A decision is named by the title of the bug that somebody has accepted.
export const Proof = z.strictObject({ readings: ids.optional(), sources: sources.optional(), decision: text.optional() })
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

export const Replacement = z.strictObject({ answer: z.enum(['whole', 'less']), why: text })
export type Replacement = z.infer<typeof Replacement>
export const Coverage = z.strictObject({
  diffRead: z.boolean(), gaps: sources, irrelevant: z.boolean(),
  covered: z.array(z.strictObject({ expectation: Id, restsOn: ids.nonempty() })).optional(),
  because: text.optional(),
})
export type Coverage = z.infer<typeof Coverage>

const previous = z.strictObject({
  run: runId, answer: Answer, actual: z.json().optional(), failing: hash.optional(), failed: count.optional(), tried: count.optional(), order,
  // Keep the independent evidence with its original run. It is never a trial or a visit on the repair.
  confirmation: SecondLook.options[0].extend({ run: runId, readings: z.array(Reading).nonempty() }).optional(),
  crash: z.literal(true).optional(),
  crashTitle: text.optional(),
  // How the same check has shown before that it can fail.
  control: Control.optional(),
  // A separate crash that has not come back has no attempt to show which recording it belongs to.
  check: Id.optional(),
  // This check had failed repeatedly before the latest build failed it only once, perhaps differently.
  established: z.literal(true).optional(),
  // All of this belongs to the check that this one corrects.
  inherited: z.literal(true).optional(),
})
const result = {
  expectation: Id, check: Id.optional(), restsOn: ids, before: ids.optional(), control: Control.optional(),
  title: text.optional(), old: z.boolean().optional(), picture: file.optional(), failed: count.optional(), tried: count.optional(),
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

const event = { version, sequence: index }
export const Event = z.discriminatedUnion('kind', [
  z.strictObject({ ...event, kind: z.literal('progress'), progress: Progress }),
  z.strictObject({ ...event, kind: z.literal('probe'), probe: Probe }),
  z.strictObject({ ...event, kind: z.literal('expectation'), expectation: SavedExpectation }),
  z.strictObject({ ...event, kind: z.literal('recording'), recording: Recording }),
  z.strictObject({ ...event, kind: z.literal('attempt'), attempt: Trial, build: Build })
    .refine(e => matchesBuild(e.attempt, e.build), { path: ['build'], error: 'Wrong build for this attempt' }),
  z.strictObject({ ...event, kind: z.literal('step'), attempt: Id, step: PlayedStep }),
  z.strictObject({ ...event, kind: z.literal('look'), attempt: Id, look: Observation }),
  z.strictObject({ ...event, kind: z.literal('reading'), reading: Reading }),
  z.strictObject({ ...event, kind: z.literal('failure'), attempt: Id, failure: Failure }),
  z.strictObject({ ...event, kind: z.literal('file'), file: Artifact }),
  z.strictObject({ ...event, kind: z.literal('stop'), stop: Stop }),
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
  accepted: z.array(z.strictObject({ ...subject, title: text, crash: z.enum(['always', 'sometimes']).optional() })).optional(),
  decisions: z.array(Decision), builds, image: z.string().regex(/^sha256:[a-f0-9]{64}$/), seed: Seed.optional(),
  rules: version, answer: Answer, elapsedMs: count, stop: interrupted.optional(),
  probes: z.array(Probe).optional(), startup: Startup.optional(),
  expectations: z.array(SavedExpectation), recordings: z.array(Recording), attempts: z.array(Trace),
  readings: z.array(Reading), files: z.array(Artifact), cases: z.array(Case),
  validations: z.array(SecondLook).optional(), replacements: z.array(Replacement.extend(subject)).optional(),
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
    const trace = run.attempts.find(t => (t.purpose === 'first' || t.purpose === 'again') &&
      (t.readings.includes(id) || t.stop?.id === id || t.failures?.some(f => f.id === id)))
    if (trace) return { id, trace, order: releaseOrder(trace) }
  }
}

// A single failure among passes is not a verdict. A repair still needs
// the build that showed it to test whether the recording is reliable.
export function failingBuild(run: Pick<Run, 'builds' | 'readings' | 'attempts' | 'recordings' | 'accepted'>, item: Case) {
  if (item.answer === 'could not check' && item.failed === 1 && item.tried! > 1) {
    // A crash on both builds, even at different steps, interrupted the check without reproducing the
    // earlier wrong value.
    const shared = crashed(run, item) && crashedBefore(run, item)
    if (shared && item.failing && !item.previous?.crash) return item.failing
    return run.builds.after
  }
  return item.failing
}

// Carry the evidence forward with its build until a fresh failure replaces it.
export function retainedFailure(run: Pick<Run, 'builds'>, item: Case, build: Case['failing']) {
  if (build?.folder !== run.builds.after.folder && (build || !item.failed)) return item.previous
}

export function knownFailure(previous: Case['previous']) {
  return (previous?.answer === 'broken' || !!previous?.failing) && (previous.failed !== 1 || !!previous.established)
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
// unless the change promised to end it.
function closed(run: Run, item: Case) {
  return item.answer !== 'broken' && !knownFailure(item.previous) && run.expectations.find(e => e.id === item.expectation)!.basis !== 'current' &&
    crashedBefore(run, item)
}

export function casesByCheck(run: Run, accepted = run.accepted) {
  const checks = new Map<string, Case>()
  const crashes = new Map<string, Case>()
  for (const item of run.cases) {
    if (item.check) checks.set(item.check, item)
    else if (item.answer !== 'works' && (item.previous?.crash || crashed(run, item))) {
      const check = crashCheck(run, item)
      if (check && !closed(run, item)) crashes.set(check, item)
    }
  }
  // Once a crash has a case of its own, the check that it had stood in for lets go of it.
  for (const check of crashes.keys()) {
    const item = checks.get(check)
    if (item?.previous?.crash && !item.failed) checks.delete(check)
  }
  // Drop only the accepted crash, whether it had its own case or stood in for a check.
  for (const open of [checks, crashes]) {
    for (const [check, item] of open) {
      if (item.answer !== 'works' && crashAccepted({ ...run, accepted }, item, check)) open.delete(check)
    }
  }
  // A correction can name a crash separately even if it first moved off the check in this repair.
  for (const [check, item] of [...checks]) {
    if (crashed(run, item) || (!item.failed && item.previous?.crash)) checks.set(crashId(check), item)
  }
  for (const [check, item] of crashes) checks.set(crashId(check), item)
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
      let check = item.check ?? crashCheck(value, item)
      const crash = item.check || !check ? undefined : crashes.get(check)
      // A revised check continues the case of the one that it replaces.
      while (check && !checks.has(check)) check = replaced.get(check)
      // A crash alone had the place of its check, and gets a case of its own once that check fails too.
      const source = crash ?? (check && (item.check || previous?.crash) ? checks.get(check) : undefined)
      const build = source && failingBuild(earlier, source)
      const hash = build?.hash
      if (!previous && !hash) continue
      if (!source || source.expectation !== item.expectation || !previous ||
        previous.run !== earlier.id || previous.answer !== source.answer ||
        (previous.crashTitle && previous.crashTitle !== savedCrashTitle(earlier, source, build)) ||
        (previous.control && previous.control !== (source.control ?? source.previous?.control))) {
        ctx.addIssue({ code: 'custom', path: ['cases', i, 'previous'], message: 'Expected the same check from the preceding run' })
      } else if ((item.answer !== 'broken' && item.failing?.hash !== hash) ||
        (previous.failing && previous.failing !== hash)) {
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
