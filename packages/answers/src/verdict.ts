import { effectId, type Asked, type Recording } from '@vostride/protocol/cases'
import { acceptedCrashes, crashCheck, crashTitle, failedStart } from '@vostride/protocol/crashes'
import { acceptedValues, byHand, explainedFailure, knownFailure, originalCheck, ownFailure, savedBuild } from '@vostride/protocol/facts'
import type {
  Accessibility, Case, Control, Gap, Progress, Reading, Run, SavedExpectation, Scan, SecondLook, Violation,
} from '@vostride/protocol/facts'
import { listFor, readingsFor, witnessedPairs } from '@vostride/protocol/measurements'
import { occasional, openFailure, reproduces, unchanged } from '@vostride/protocol/occasional'
import { valueDecision } from '@vostride/protocol/references'
import { missedTiming } from '@vostride/protocol/timing'
import { backgroundRequests } from './attempts/trials.ts'

export type Facts = Pick<Run,
  'builds' | 'startup' | 'stop' | 'expectations' | 'recordings' | 'attempts' | 'readings' | 'cases' | 'validations' |
  'replacements' | 'listFinished' | 'lastLook' | 'coverage' | 'decisions' | 'accepted' | 'exclusions' | 'gaps' | 'omissions'
> & {
  accessibility: Asked['accessibility']
  introduced: Accessibility[]
  irrelevant?: boolean // Discovery's own conclusion, before the independent review.
  reported?: Progress[]
}

type Change = Omit<Extract<Progress, { count: number }>, 'elapsedMs'> | Omit<Extract<Progress, { title: string }>, 'elapsedMs'>
type Verdict = Pick<Run, 'answer' | 'expectations' | 'cases' | 'oldBugs' | 'questions' | 'decisions' |
  'warnings' | 'errors' | 'exclusions' | 'omissions' | 'gaps'> & { progress: Change[] }

export function violationTitle(node: Violation) {
  const contrast = node.rule === 'color-contrast' || node.rule === 'contrast'
  return (contrast ? 'Text is too pale' : node.rule) + ' — ' + (node.text ? `“${node.text}”` : node.target.join(' '))
}

function evidence(facts: Facts) {
  const readings = new Map(facts.readings.map(r => [r.id, r]))
  const recording = new Map(facts.recordings.flatMap(r => r.checks.map(c => [c.id, r] as const)))
  const unavailable = facts.attempts.filter(a => a.build === 'before' && a.purpose !== 'look' && a.steps.some(s => s.result.outcome === 'not sent'))
  const observed = new Set<string>()
  const trials = new Map<string, { attempt: string, crash?: string, control?: Control }>()
  const scans = new Map<string, Violation[]>()
  function keep(scan?: Scan) {
    if (scan?.id && scan.state === 'complete') scans.set(scan.id, scan.violations)
  }
  for (const attempt of facts.attempts) {
    for (const { result } of attempt.steps) keep(result.scan)
    for (const { result } of attempt.looks ?? []) keep(result.scan)
    if (attempt.build !== 'after') continue
    const { control } = attempt
    // An app crash can end the attempt before it has a reading to compare. In a control it counts as well.
    if (attempt.purpose !== 'look') {
      for (const failure of attempt.failures ?? []) {
        // An update attempt runs on the original build until the switch.
        const replay = attempt.check ? recording.get(attempt.check) : facts.recordings.find(r => r.expectation === attempt.expectation)
        const update = (replay?.steps.findIndex(s => s.do === 'update') ?? -1) + 1
        if ((failure.step ?? attempt.steps.at(-1)?.number ?? 0) < update) continue
        const crash = crashTitle(failure)
        if (crash) trials.set(failure.id, { attempt: attempt.id, crash, control })
      }
      if (attempt.stop?.cause === 'app' && attempt.stop.build === 'after') {
        trials.set(attempt.stop.id, { attempt: attempt.id, crash: failedStart, control })
      }
    }
    if (control || attempt.stop || attempt.reason) continue
    for (const look of attempt.looks ?? []) observed.add(look.id)
    for (const id of attempt.readings) {
      const reading = readings.get(id)
      if (reading?.state !== 'read' && reading?.state !== 'not there') continue
      const entry = reading.check ? recording.get(reading.check) : undefined
      const check = entry?.checks.find(c => c.id === reading.check)
      let primary = true
      if (entry && check?.or) {
        const pair = readingsFor(entry, check, attempt, readings)
        if (pair.size !== 2 || pair.values().some(r => r.state !== 'read' && r.state !== 'not there')) continue
        primary = id === pair.get(check.reading)?.id
      }
      observed.add(id)
      if (primary && attempt.purpose !== 'look' && attempt.eligible !== false) trials.set(id, { attempt: attempt.id })
    }
  }
  for (const reading of facts.readings) keep(reading.scan)
  const covered = new Set(facts.coverage?.covered?.filter(c =>
    c.restsOn.some(id => observed.has(id) || trials.has(id))).map(c => c.expectation))
  function failure(item: Extract<Case, { answer: 'broken' }>) {
    if (item.failed < 2 || item.next?.some(n => !('ask' in n) || n.ask !== 'second look')) return
    const proof = item.restsOn.map(id => trials.get(id))
    if (proof.some(p => !p) || new Set(proof.map(p => p?.attempt)).size < item.failed) return
    if (proof.some(p => !!p?.crash !== !!proof[0]?.crash)) return
    // A new action may be absent on the original build. The attempt still has to be there.
    if (!item.before?.length && !unavailable.some(a => a.expectation === item.expectation &&
      (!a.check || !item.check || recording.get(a.check) === recording.get(item.check)))) return
    return proof[0]
  }
  const hasCrash = (item: Case) => item.previous?.crash || item.restsOn.some(id => trials.get(id)?.crash)
  // Nothing is left to try where an accepted crash comes every time.
  function acceptedCrash(item: Case) {
    const check = crashCheck(facts, item)
    const stops = item.restsOn.map(id => {
      const { crash = '', control } = trials.get(id) ?? {}
      return facts.decisions.some(d => d.title === crash) && acceptedCrashes(facts, check, control).get(crash)
    })
    if (stops.length && stops.every(often => often === 'always')) return true
    // A race needs all of its five trials, so the ones that passed beside it are not enough.
    return item.answer === 'could not check' && item.reason === 'not settled' && !item.failed && stops.some(Boolean)
  }
  function backgroundBugs(groups: ReturnType<typeof backgroundRequests>['old']) {
    const bugs = new Map<string, Case>()
    for (const { fresh, before } of groups) {
      const sample = fresh[0]!.trace
      const entry = sample.check ? recording.get(sample.check) : facts.recordings.find(r => r.expectation === sample.expectation)
      if (!entry) continue
      const eligible = (t: Run['attempts'][number]) => !missedTiming(entry.steps, t)
      const candidates = fresh.filter(r => eligible(r.trace))
      if (candidates.length < 2) continue
      const { trace, failure } = candidates[0]!
      const title = trials.get(failure.id)?.crash
      // An error that came back counts against the repair, also where another page or case meets it.
      if (!title || bugs.has(title) || facts.cases.some(c => c.restsOn.includes(failure.id) ||
        c.answer === 'broken' && c.old && c.restsOn.some(id => trials.get(id)?.crash === title))) continue
      const check = entry.checks.find(c => !c.given)?.id
      if (acceptedCrashes(facts, check).has(title)) continue
      // As for any separate crash, a passing trial needs a reading of the first effect.
      const tried = facts.attempts.filter(t => !t.control && t.expectation === trace.expectation && t.check === trace.check && eligible(t) &&
        (t.failures?.some(f => trials.has(f.id)) || t.stop && trials.has(t.stop.id) ||
          t.readings.some(id => readings.get(id)?.check === check && trials.has(id)))).length
      const image = failure.kept?.find(name => /\.(?:png|jpe?g|webp)$/i.test(name))
      bugs.set(title, {
        answer: 'broken', old: true, title, expectation: trace.expectation!, failing: facts.builds.after,
        restsOn: candidates.map(r => r.failure.id), before: before.map(r => r.failure.id), failed: candidates.length, tried,
        ...(image && { picture: 'files/' + trace.id + '/' + image }),
      })
    }
    return bugs.values().toArray()
  }
  return { readings, failure, hasCrash, acceptedCrash, scans, covered, backgroundBugs }
}

// Visits can prove a second reader's conclusion, never supply another fresh trial.
function supports(look: SecondLook, readings: Map<string, Reading>, recording?: Recording) {
  if (look.word === 'unsure') return false
  const seen = new Set(look.shown)
  const builds = new Set<string>()
  const cited = []
  for (const id of look.proof.readings ?? []) {
    const r = readings.get(id)
    if (!seen.has(id) || !r || r.attempt.purpose !== 'look' ||
      (r.expectation && (r.expectation !== look.expectation || r.check !== look.check)) ||
      (r.build !== 'after' && !(look.old && r.build === 'before'))) return false
    if (r.state !== 'read' && r.state !== 'not there' && !recording?.checks.some(c =>
      (c.given || c.id === look.check) && listFor(c, r).state === 'read')) return false
    builds.add(r.build)
    cited.push(r)
  }
  return builds.has('after') && (!look.old || builds.has('before')) && (!recording || witnessedPairs(recording, look.check, cited, look.old))
}

function review(item: Case, facts: Facts, readings: Map<string, Reading>, corrections = new Set<string>()) {
  const looks = (facts.validations ?? []).filter(v =>
    v.check === item.check && v.expectation === item.expectation && v.build === 'after')
  const recording = facts.recordings.find(r => r.checks.some(c => c.id === item.check))
  const proved = looks.filter(v => supports(v, readings, recording))
  const explained = proved.find(v => v.word === 'explained')
  const reviews = (facts.replacements ?? []).filter(r => r.expectation === item.expectation && corrections.has(r.check))
  const announcement = looks.find(v => v.word === 'explained' &&
    v.proof.sources?.some(s => s.from === 'request' || s.from === 'message' || s.from === 'fix'))
  return {
    pending: !looks.length,
    real: proved.some(v => v.word === 'real'),
    old: proved.some(v => v.word === 'real' && v.old),
    question: proved.find(v => v.word === 'open')?.question,
    explained, announcement,
    whole: reviews.some(r => r.answer === 'whole'),
    reason: reviews.find(r => r.answer === 'less')?.why ?? explained?.because ?? looks.find(v => v.word === 'unsure')?.because,
  }
}

// A crash and a wrong value on the same check cannot confirm each other, and neither can two different values.
function confirmedBefore(item: Case, proof?: { crash?: string }) {
  return ownFailure(item.previous) && (!proof || !!item.previous?.crash === !!proof.crash) &&
    !item.next?.some(n => 'ask' in n && n.ask === 'second look')
}

function unresolved(item: Case, details: string, remedy: string): Case {
  // A candidate that hasn't been confirmed is not the last known failing build.
  const { failing, ...rest } = item
  const saved = savedBuild(item.previous) ?? (failing?.folder.startsWith('builds/failing/') && failing)
  return {
    ...rest, answer: 'could not check', reason: 'not settled', details, remedy,
    ...(saved && { failing: saved }),
  }
}

function promised(e: SavedExpectation) {
  return e.basis === 'existing' || e.basis === 'current'
}

function optional(e: SavedExpectation) {
  return e.basis === 'idea' && !e.loss
}

function order(a = '', b = '') {
  return a < b ? -1 : a > b ? 1 : 0
}

function completion(facts: Facts, promises: SavedExpectation[], covered: Set<string>, gaps: Gap[], broken: boolean) {
  const { listFinished, lastLook, coverage, startup, stop } = facts
  // Whoever ran the search knows best why it ended early.
  const told = new Set(gaps.filter(g => !g.expectation).map(g => g.reason))
  const remaining: string[] = []
  if (!listFinished) remaining.push('the search for other promises')
  if (!lastLook) remaining.push('the independent final review')
  if (stop && !told.has(stop)) {
    gaps.push({
      reason: stop, details: stop === 'stopped' ? 'Verification was stopped.' : 'The ten minutes were over.',
      remedy: 'Run the verification again.', untried: remaining,
    })
  }
  if (coverage?.gaps.length) {
    gaps.push({
      reason: 'list not finished', details: 'The final review found promises that were missed.',
      remedy: 'Check the missing cases and repeat the review.', untried: coverage.gaps.map(s => s.words).toSorted(),
    })
  }
  if (stop || (startup && startup.answer !== 'works') || told.has('no model')) return false
  if (!listFinished) {
    if (!told.has('list not finished')) gaps.push({
      reason: 'list not finished', details: 'The search for promises did not finish.',
      remedy: 'Run the verification again.', untried: remaining,
    })
    return false
  }

  const outside = !!facts.irrelevant && !promises.length && !facts.recordings.length
  const open = new Set(gaps.map(g => g.expectation))
  const missing = promises.filter(e => !covered.has(e.id) && !open.has(e.id))
  if (!outside && !promises.length) {
    gaps.push({
      reason: 'no promises', details: 'No promise was found to check for this change.',
      remedy: 'Describe what someone using the app should be able to do.', untried: [],
    })
  }
  // A review that found something missing says only that.
  const agrees = outside ? coverage?.irrelevant && coverage.because :
    !coverage?.irrelevant && (coverage?.gaps.length || !missing.length)
  // Only a good answer needs it. Nothing that it could add makes a broken change less broken.
  if (!broken && !told.has('no last look') && (!lastLook || !coverage?.diffRead || !agrees)) {
    gaps.push({
      reason: 'no last look', details: 'The independent review did not establish what the change affects and what was tried.',
      remedy: 'Repeat the final review with the change and its evidence.',
      untried: lastLook && missing.length ? missing.map(e => e.says) : ['the independent final review'],
    })
  }
  return outside
}

// Cases are the latest assessments, one per check. All readings, including those of
// corrected checks, stay in the run. Only the answers used by the report change.
export function decide(facts: Facts): Verdict {
  const { startup, reported = [], decisions } = facts
  const { readings, failure, hasCrash, acceptedCrash, scans, covered, backgroundBugs } = evidence(facts)
  const progress: Change[] = []
  const cases: Case[] = []
  const questions: Run['questions'] = []
  const exclusions = [...(facts.exclusions ?? [])]
  const omissions = new Set(facts.omissions)
  const assessments = Map.groupBy(facts.cases, c => c.expectation)
  const expectations = facts.expectations.toSorted((a, b) => order(a.id, b.id))
  // Identical words can cover several roles. An exclusion concerns only one of them.
  const excluded = new Set(exclusions.map(x => x.expectation))
  const active = expectations.filter(e => {
    if (!excluded.has(e.id) || e.loss || (e.basis !== 'existing' && e.basis !== 'idea')) return true
    return assessments.get(e.id)?.some(c => c.failed || hasCrash(c) || knownFailure(c.previous) || occasional(c.previous) ||
      unchanged(facts, c.previous))
  })
  const required = new Set(active.filter(e => !optional(e)).map(e => e.id))
  const gaps = facts.gaps.filter(g => !g.expectation || required.has(g.expectation))
  const background = backgroundRequests(facts.attempts.filter(t => t.expectation && required.has(t.expectation)))
  gaps.push(...background.gaps)
  const oldBugs = backgroundBugs(background.old)
  const promises: SavedExpectation[] = []
  const introduced = facts.introduced.toSorted((a, b) => order(a.scan, b.scan) || a.violation - b.violation)
  const errors = facts.accessibility === 'error' ? introduced : []
  const warnings = facts.accessibility === 'warning' ? introduced : []

  function announce(kind: 'checking' | 'broken', title: string) {
    if (!reported.some(p => p.kind === kind && p.title === title) && !progress.some(p => p.kind === kind && p.title === title)) {
      progress.push({ kind, title })
    }
  }
  if (startup?.answer === 'broken') announce('broken', startup.title)

  const recordings = Map.groupBy(facts.recordings, r => r.expectation)
  const original = originalCheck(facts.recordings)
  const confirmedLoss = new Set<string>()
  for (const e of active) {
    const results = (assessments.get(e.id) ?? []).toSorted((a, b) => order(a.check, b.check))
    const checks = (recordings.get(e.id) ?? []).flatMap(r => r.checks.filter(c => !c.given).map(c => ({ ...c, title: r.ifBroken, own: byHand(e, r) })))
    const byId = new Map(checks.map(c => [c.id, c]))
    // A title can recur on a different check in a later repair.
    const accepted = new Map(acceptedValues(facts).filter(a => a.expectation === e.id && byId.has(a.check) &&
      decisions.some(d => d.title === a.title)).map(a => [a.check, a.title]))
    // A second reader can recognise an accepted bug in another case.
    const recognised = new Map(facts.validations?.filter(v => v.expectation === e.id && v.word === 'explained' &&
      valueDecision(facts, v.proof.decision)).map(v => [v.check, v.because]))
    const intended = [...accepted.keys(), ...recognised.keys()]
    // A weaker check has nothing left to show once the bug that its replacement found is accepted.
    const replaced = new Set<string | undefined>()
    for (const id of intended) {
      for (let old = byId.get(id)?.replaces; old; old = byId.get(old)?.replaces) replaced.add(old)
    }
    const pending = new Set(byId.keys()).difference(accepted)
    const passed = new Map(results.filter(r => r.answer === 'works' && !r.next?.length).map(r => [r.check, r]))
    const corrections = checks.filter(c => c.replaces && passed.has(c.id))
    // The original needs no reader. Once it has met its own crash every time, a correction that missed it is done too.
    // That also holds for a crash with a case of its own, which a different failure has moved off the check.
    const complete = results.flatMap(item => {
      const check = item.check ?? item.previous?.check
      if (!check || item.answer !== 'works' || item.next?.length) return []
      return !byId.get(check)?.replaces ||
        facts.replacements?.some(v => v.expectation === e.id && v.check === check && v.answer === 'whole') ? { item, check } : []
    })
    // Once a failure is confirmed, the other recordings of the same effect have nothing left to show.
    const confirmed = new Set(results.flatMap(r => {
      const proof = r.answer === 'broken' && r.check && !intended.includes(r.check) && failure(r)
      return proof && (proof.crash || confirmedBefore(r, proof) || review(r, facts, readings).real) ? original(r.check!) : []
    }))
    let dismissed = 0
    function add(item: Case) {
      if (item.answer === 'could not check' && replaced.has(item.check) && !ownFailure(item.previous) && !hasCrash(item)) {
        dismissed++
        return
      }
      cases.push(item)
      if (item.answer === 'broken') announce('broken', item.title)
      if (item.answer === 'could not check') {
        gaps.push({
          expectation: e.id, reason: item.reason, details: item.details, untried: [e.says],
          remedy: item.remedy ?? 'Try the case again with a recording that shows the result.',
        })
      }
    }

    for (const item of results) {
      const check = item.check ? byId.get(item.check) : undefined
      if (item.check) pending.delete(item.check)
      const proof = item.answer === 'broken' ? failure(item) : undefined
      const title = proof?.crash ?? check?.title
      const sameFailure = confirmedBefore(item, proof)
      if (check && accepted.get(check.id) === title && !proof?.crash) {
        dismissed++
        continue
      }
      if (acceptedCrash(item) && (!item.previous?.failed || item.previous.answer === 'works')) {
        dismissed++
        continue
      }
      if (item.answer === 'works') {
        // What held beside the accepted failure has not shown that it could fail by itself.
        if (intended.length && !item.control && !item.previous?.control) dismissed++
        else if (!optional(e)) add(item.next?.length
          ? unresolved(item, 'The comparison is unfinished.', 'Complete the remaining trials.')
          : item)
        continue
      }

      const because = item.check && recognised.get(item.check)
      if (because) {
        exclusions.push({ says: e.says, sources: [], reason: because })
        dismissed++
        continue
      }
      const open = openFailure(item)
      // Nothing stands in for a case written by hand that can no longer be played.
      const stays = check?.own && !item.tried
      if (open && !stays) {
        // A crash can name a check that was itself a replacement. A wrong value settles only what it names.
        const place = (id: string) => item.previous?.crash ? effectId(original(id)) : original(id)
        const target = place(open)
        if (complete.some(r => (r.check === target || place(r.check) === target) && reproduces(r.item, item))) continue
      }
      // A case that never showed what came only sometimes says nothing about it, and neither does another bug.
      // The crash beside a fresh failure has a case of its own, and a correction only goes on with the check that it corrects.
      const prior = item.previous
      const unproven = (unchanged(facts, prior) || occasional(prior) && !prior!.inherited) && (open || !prior!.crash) &&
        !(prior!.unconfirmed && explainedFailure(facts, item))
      const corrected = new Set(corrections.filter(c => item.check && c.id !== item.check && original(c.id) === original(item.check) &&
        (!unproven || reproduces(passed.get(c.id)!, item))).map(c => c.id))
      const opinion = review(item, facts, readings, corrected)
      const settled = !stays && (opinion.whole || !unproven && !!item.check && !hasCrash(item) && confirmed.has(original(item.check)))
      if (item.answer === 'could not check') {
        const needsProof = item.failed || item.next?.some(n => 'ask' in n && n.ask !== 'another recording')
        if (settled && !sameFailure && (!needsProof || opinion.explained)) continue
        if (!optional(e) || hasCrash(item)) add(item)
        else if (facts.stop && (item.reason === facts.stop || !facts.attempts.length)) omissions.add(e.says)
        continue
      }
      if (!title || !proof || (e.basis === 'crash' && !proof.crash)) {
        if (!optional(e) || hasCrash(item)) add(unresolved(item, 'The failure was not reproduced with an old build comparison.', 'Repeat the case on both builds.'))
        continue
      }
      if (optional(e) && !proof.crash) {
        if (!opinion.explained) questions.push({
          expectation: e.id, question: opinion.question ?? 'Should this hold? ' + e.says, restsOn: item.restsOn,
        })
        continue
      }

      const needsReview = !proof.crash && !sameFailure && (!check?.own || e.basis === 'idea' ||
        item.next?.some(n => 'ask' in n && n.ask === 'second look'))
      if (needsReview && !opinion.real) {
        const { announcement, explained, reason } = opinion
        if (explained && settled && !sameFailure) continue
        if (announcement?.proof?.sources && e.basis !== 'current' && !sameFailure) {
          exclusions.push({ says: e.says, sources: announcement.proof.sources, reason: announcement.because })
          continue
        }
        if (opinion.pending && !facts.stop) announce('checking', title)
        add(unresolved({ ...item, title },
          reason ?? 'The failure still needs independent confirmation.',
          explained ? 'Check the entire promise with a corrected recording.' : 'Have another session try the same action and read the result.'))
        continue
      }

      if (e.basis === 'idea' && e.loss && !proof.crash) confirmedLoss.add(e.id)
      const { next, ...finding } = item
      const old = item.old || opinion.old
      // A promise of the change says nothing about an error that came only in a control.
      if (old && (e.basis !== 'current' || proof.control) && !sameFailure) {
        oldBugs.push({ ...finding, title, old })
        const stillOpen = unproven && knownFailure(prior) && prior?.answer !== 'works'
        if (prior?.failing && !prior.crash && (proof.crash || stillOpen)) {
          const details = proof.crash ? 'A crash on both builds interrupted the earlier check.'
            : 'The old bug on both builds does not show that the earlier failure is gone.'
          add(unresolved({ ...finding, old }, details,
            'Repeat the check on the repair and use the saved failing build as a control.'))
        }
      } else add({ ...finding, title, old })
    }

    if ((intended.length || dismissed) && dismissed === results.length && !pending.size) continue
    if (promised(e)) promises.push(e)
    if (!optional(e) && (!results.length || (pending.size && e.basis !== 'crash')) && !gaps.some(g => g.expectation === e.id)) {
      gaps.push({
        expectation: e.id, reason: facts.stop ?? 'not settled', details: 'This promise has not been fully checked.',
        remedy: 'Try the remaining checks on both builds.', untried: [e.says],
      })
    }
  }

  const prior = reported.findLast(p => p.kind === 'promises')
  if ((promises.length || facts.listFinished) && prior?.count !== promises.length) {
    progress.unshift({ kind: 'promises', count: promises.length })
  }
  for (const { scan, violation } of errors) {
    const node = scans.get(scan)?.[violation]
    if (node) announce('broken', violationTitle(node))
  }
  const broken = startup?.answer === 'broken' || !!errors.length || cases.some(c => c.answer === 'broken')
  const outside = completion(facts, promises, covered, gaps, broken)
  const answer = broken ? 'broken' : gaps.length || startup?.answer === 'could not check' ? 'could not check'
    : outside ? 'nothing to check' : 'works'
  return {
    answer, expectations: expectations.map(e => confirmedLoss.has(e.id) ? { ...e, basis: 'loss' } : e),
    cases, oldBugs, questions, warnings, errors, decisions, exclusions, progress,
    omissions: [...omissions.add('how it looks')],
    gaps: gaps.toSorted((a, b) => order(a.expectation, b.expectation) || order(a.reason, b.reason) || order(a.details, b.details)),
  }
}
