import type { z } from 'zod'
import type { Attempt, Build, Stop } from './base.ts'
import {
  checksIn, effectId, ofExtension, onPage, readingKey, readingKeys, readingStep, Recording, stepsIn, type Check, type Step, when,
} from './cases.ts'
import { crashCheck, crashControl, crashed, matchesCrash, titleOf } from './crashes.ts'
import type { Case, Reading, Run, SavedSource, Scan, Trace } from './facts.ts'
import { readingsFor, witnessedPairs } from './measurements.ts'
import { intermittentCrash } from './occasional.ts'
import { samePage, scans } from './scans.ts'
import {
  bothOrders, controlCount, missedTiming, needsOrder, omittedStep, releaseOrder, simultaneous, timingProblem, traceProblem, twoPeopleIn, updateIn,
} from './timing.ts'

type Path = (string | number)[]
type Evidence = {
  trace: Trace
  // Only a crash of the app itself or a command that failed in it can stand in for a reading.
  kind: 'reading' | 'look' | 'crash' | 'command' | 'trouble'
  reading?: Reading
  kept?: string[]
}
const image = /\.(?:png|jpe?g|webp)$/i

function sameAttempt(a: Attempt, b: Attempt) {
  return a.id === b.id && a.purpose === b.purpose && a.control === b.control
}

// A step in which a command can run. All others belong to the browser, a request or the runner itself.
const runsCommands = (step?: Step) => !!step && (ofExtension(step) || step.do === 'run')

// Where an attempt had no link to open or no code to type, and so nothing can be there after it.
const emptyAt = ({ steps }: Trace) => steps.find(({ result }) => result.outcome === 'not sent' && result.empty)?.number
const isEmpty = (reading?: Reading) => reading?.state === 'not there' && !!reading.empty

const searchName = ({ extension, search }: { extension: string, search: string }) => extension + ' ' + search

function observedOn(run: Run, id: string) {
  const reading = run.readings.find(r => r.id === id)
  return (reading ?? run.attempts.find(t => t.looks?.some(l => l.id === id)))?.build
}

type Accepted = NonNullable<Run['accepted']>[number]

// The same check can show a wrong value and several different crashes. One that came only sometimes
// and now comes every time needs another decision, and so does one that only a control had shown.
const finding = ({ check, title, crash, control }: Accepted) => JSON.stringify([check, crash && [crash, title, control]])

// A second reader can recognise an accepted bug in another case, but a crash alone cannot explain a wrong value.
export function valueDecision({ decisions, accepted }: Pick<Run, 'decisions' | 'accepted'>, title?: string) {
  if (!decisions.some(d => d.title === title)) return false
  const links = accepted?.filter(a => a.title === title)
  return !links?.length || links.some(a => !a.crash)
}

// The title names the bug, so a decision covers every check that failed under it, also in several cases.
export function decisionChecks(run: Run, title: string) {
  const accepted = new Set(run.accepted?.map(finding))
  const found: Accepted[] = []
  for (const item of run.cases) {
    if (item.answer !== 'broken' || item.title !== title) continue
    const crash = crashed(run, item)
    const check = crash ? crashCheck(run, item) : item.check
    if (!check) return []
    const entry: Accepted = { expectation: item.expectation, check, title }
    if (crash) {
      entry.crash = item.failed < item.tried ? 'sometimes' : 'always'
      entry.control = crashControl(run, item)
    }
    if (accepted.has(finding(entry))) return []
    found.push(entry)
  }
  return found
}

function* sourceLists(run: Run): Generator<[SavedSource[], Path]> {
  for (const [i, e] of run.expectations.entries()) yield [e.sources, ['expectations', i, 'sources']]
  for (const [i, e] of (run.exclusions ?? []).entries()) yield [e.sources, ['exclusions', i, 'sources']]
  if (run.coverage) yield [run.coverage.gaps, ['coverage', 'gaps']]
  for (const [i, v] of (run.validations ?? []).entries()) {
    if (v.proof?.sources) yield [v.proof.sources, ['validations', i, 'proof', 'sources']]
  }
  for (const [i, s] of (run.sentences ?? []).entries()) if (s.sources) yield [s.sources, ['sentences', i, 'sources']]
}

export function checkReferences(run: Run, ctx: z.RefinementCtx, earlier?: Run) {
  if (ctx.issues.length) return
  const fail = (path: Path, message: string) => ctx.addIssue({ code: 'custom', path, message })
  function unique(set: Set<string>, key: string, path: Path) {
    if (set.has(key)) fail(path, 'Duplicate “' + key + '”')
    set.add(key)
  }

  const expectations = new Map(run.expectations.map(e => [e.id, e]))
  const checks = new Map<string, { check: Check, recording: Recording }>()
  const recordings = Map.groupBy(run.recordings, r => r.expectation)
  const attempts = new Map(run.attempts.map(a => [a.id, a]))
  const files = new Set<string>()
  const observations = new Set<string>()
  const evidence = new Map<string, Evidence>()
  const starts = new Map<string, Build>()
  const probes = new Set<string>()
  const startupStops = new Map<string, Stop>()

  function expectation(id: string, path: Path) {
    if (!expectations.has(id)) fail([...path, 'expectation'], 'Unknown expectation “' + id + '”')
  }
  function subject(item: { expectation: string, check?: string }, path: Path) {
    expectation(item.expectation, path)
    if (item.check && checks.get(item.check)?.recording.expectation !== item.expectation) {
      fail([...path, 'check'], 'No such check for this expectation')
    }
  }

  const versions = new Set<string>()
  for (const [i, { side, name, origin }] of (run.extensions ?? []).entries()) {
    unique(versions, [side, name, origin].join(' '), ['extensions', i, 'name'])
  }
  for (const [i, { side, file }] of (run.skills ?? []).entries()) unique(versions, side + ' ' + file, ['skills', i, 'file'])
  const searches = new Set<string>()
  for (const [i, search] of (run.searches ?? []).entries()) unique(searches, searchName(search), ['searches', i, 'search'])
  for (const [name, { path }] of Object.entries(run.seeds ?? {})) {
    if (path !== 'seeds/' + name + '.tar') fail(['seeds', name, 'path'], 'Expected “seeds/' + name + '.tar”')
  }

  const saved = new Set<string>()
  for (const [i, e] of run.expectations.entries()) {
    unique(saved, e.id, ['expectations', i, 'id'])
    if (!e.foundBy && e.writtenBy !== 'extension') continue
    if (e.foundBy) {
      if (searches.has(searchName(e.foundBy))) continue
      // A repair keeps earlier finds, even if the search no longer runs. Check their origin when copying them.
      if (run.earlier && !earlier) continue
      const prior = earlier?.expectations.find(p => p.id === e.id)?.foundBy
      if (prior && searchName(prior) === searchName(e.foundBy)) continue
    }
    fail(['expectations', i, 'foundBy'], 'Expected a search of this run or the one that found this expectation')
  }
  for (const [i, recording] of run.recordings.entries()) {
    expectation(recording.expectation, ['recordings', i])
    for (const [j, check] of recording.checks.entries()) {
      const at = ['recordings', i, 'checks', j]
      if (checks.has(check.id)) fail([...at, 'id'], 'Duplicate check')
      if (check.replaces && checks.get(effectId(check.replaces))?.recording.expectation !== recording.expectation) {
        fail([...at, 'replaces'], 'Expected an earlier check of this expectation')
      }
      checks.set(check.id, { check, recording })
    }
  }

  function recordingOf(trace: Trace) {
    if (trace.purpose === 'look') return
    return trace.check ? checks.get(trace.check)?.recording : recordings.get(trace.expectation ?? '')?.[0]
  }

  function stopOf(stop: Stop, attempt: Attempt, builds: Build[], at: Path) {
    unique(observations, stop.id, [...at, 'id'])
    if (!sameAttempt(stop.attempt, attempt)) fail([...at, 'attempt'], 'The stop belongs to another attempt')
    if (!builds.includes(stop.build)) fail([...at, 'build'], 'The stop belongs to another build')
  }
  for (const [i, { attempt, build, stop, lookups }] of (run.probes ?? []).entries()) {
    const path = ['probes', i]
    unique(probes, attempt.id, [...path, 'attempt', 'id'])
    for (const [j, { step }] of (lookups ?? []).entries()) if (step) fail([...path, 'lookups', j, 'step'], 'A start has no steps')
    if (attempt.purpose !== 'start' || attempt.control || build === 'failing') fail(path, 'Expected a startup probe')
    if (stop) {
      stopOf(stop, attempt, [build], [...path, 'stop'])
      startupStops.set(stop.id, stop)
    } else starts.set(attempt.id, build)
  }
  const startup = run.startup
  if (startup && startup.answer !== 'works') {
    for (const [i, id] of startup.restsOn.entries()) {
      const stop = startupStops.get(id)
      if (!stop || (startup.answer === 'broken' && stop.build !== 'after')) fail(['startup', 'restsOn', i], 'Expected a matching startup failure')
    }
    if (startup.answer === 'broken') {
      for (const [i, id] of startup.before.entries()) {
        if (starts.get(id) !== 'before') fail(['startup', 'before', i], 'Expected a successful old build probe')
      }
      if (startup.failed !== startup.restsOn.length || startup.failed > startup.tried) fail(['startup', 'failed'], 'Wrong number of startup failures')
    }
  }

  for (const [i, { path }] of run.files.entries()) {
    const at = ['files', i, 'path']
    unique(files, path, at)
    if (!attempts.has(path.split('/')[1]!)) fail(at, 'No attempt owns this file')
  }
  function kept(attempt: string, names: string[] | undefined, at: Path) {
    for (const [i, name] of (names ?? []).entries()) {
      const path = 'files/' + attempt + '/' + name
      if (!files.has(path)) fail([...at, 'kept', i], 'Missing evidence “' + path + '”')
    }
  }

  function inspect(trace: Trace, item: { kept?: string[], scan?: Scan }, at: Path, as?: string, step?: number) {
    kept(trace.id, item.kept, at)
    const { scan } = item
    if (!scan) return
    const path = [...at, 'scan']
    kept(trace.id, scan.kept, path)
    if (as && scan.as !== as) fail([...path, 'as'], 'The scan belongs to another person')
    if (scan.step && (step ? scan.step !== step : !trace.steps.some(s => s.number === scan.step))) {
      fail([...path, 'step'], 'The scan belongs to another step')
    }
    if (scan.id) unique(observations, scan.id, [...path, 'id'])
  }

  const byId = new Map(run.readings.map(r => [r.id, r]))
  const owners = new Map<string, Trace>()
  const unfinished = new Set<string>()
  const missed = new Set<string>()
  const attemptIds = new Set(probes)
  for (const [i, trace] of run.attempts.entries()) {
    const path = ['attempts', i]
    unique(attemptIds, trace.id, [...path, 'id'])
    const visit = trace.purpose === 'look'
    if (trace.expectation) subject({ expectation: trace.expectation, check: trace.check }, path)
    else if (trace.check) fail([...path, 'check'], 'A check needs its expectation')
    const recording = recordingOf(trace)
    if (!visit && (!recording || (!trace.check && recordings.get(recording.expectation)!.length > 1))) {
      fail([...path, 'check'], 'Identify one recording for this attempt')
    }
    const control = recording?.control
    const omit = trace.control === 'without the deciding step'
    const actions = recording ? stepsIn(recording, trace.control) : trace.steps.flatMap(s => s.step ?? [])
    const omitted = omittedStep(actions, trace.control)
    if ((omit && !omitted) || (trace.control === 'as another person' && !(control && 'as' in control))
      || (trace.control === 'with another step' && !(control && 'step' in control))) {
      fail([...path, 'control'], 'This recording does not have that control')
    }
    const issue = visit && timingProblem(actions) || traceProblem(actions, trace, omitted)
    if (issue) fail([...path, 'steps', issue.index], issue.message)
    if (missedTiming(actions, trace)) missed.add(trace.id)
    // An attempt with an update begins on the old build.
    const update = recording ? updateIn(recording, trace.control) : 0
    if (trace.stop) {
      const { id, build, cause } = trace.stop
      const begins = update ? 'before' : trace.build
      stopOf(trace.stop, trace, [begins, trace.build], [...path, 'stop'])
      evidence.set(id, { trace, kind: cause === 'app' && build === trace.build ? 'crash' : 'trouble' })
    }
    let number = 0
    const running = new Set<number>()
    for (const [j, played] of trace.steps.entries()) {
      const at = [...path, 'steps', j]
      if (number + 1 === omitted) number++
      number++
      if (played.number !== number || (!visit && number > (recording?.steps.length ?? 0))) {
        fail([...at, 'number'], 'Expected the next step of this recording')
      }
      const action = visit ? played.step : actions[number - 1]
      if (visit !== !!played.step) fail([...at, 'step'], 'A visit stores its action. A replay uses the numbered action in the recording.')
      const alternate = control && 'number' in control && control.number === number ? control.step : undefined
      // With the app stopped, either of the two can have been played.
      if (runsCommands(action) || trace.control === 'with the app stopped' && runsCommands(alternate)) running.add(number)
      const as = action && 'as' in action ? action.as : undefined
      const result = played.result
      if (result.outcome === 'done') {
        const key = action?.do === 'click' && action.makes?.name
        if (key ? !result.made || !Object.hasOwn(result.made, key) : result.made) {
          fail([...at, 'result', 'made'], 'Expected only the key declared by this action')
        }
      }
      inspect(trace, result, [...at, 'result'], as, number)
    }
    const whole = trace.steps.length === (recording?.steps.length ?? 0) - Number(omit) && trace.steps.every(s => s.result.outcome === 'done')
    if (visit || trace.reason || trace.stop || !whole && !emptyAt(trace)) {
      unfinished.add(trace.id)
      if (trace.eligible) fail([...path, 'eligible'], 'A visit or unfinished replay cannot count as a completed comparison')
    }
    for (const [j, id] of trace.readings.entries()) {
      if (!byId.has(id) || owners.has(id)) fail([...path, 'readings', j], 'Expected a reading unique to this attempt')
      owners.set(id, trace)
    }
    for (const [j, { step }] of (trace.lookups ?? []).entries()) {
      if (step && !trace.steps.some(s => s.number === step)) fail([...path, 'lookups', j, 'step'], 'No such step in this attempt')
    }
    for (const [j, { id, step, exitCode, leftovers }] of (trace.commands ?? []).entries()) {
      const at = [...path, 'commands', j]
      unique(observations, id, [...at, 'id'])
      if (!running.has(step)) fail([...at, 'step'], 'No step of this attempt that runs a command')
      const failed = exitCode !== 0 || trace.purpose === 'before' && leftovers
      evidence.set(id, { trace, kind: failed && !missed.has(trace.id) ? 'command' : 'trouble' })
    }
    for (const kind of ['looks', 'failures'] as const) {
      for (const [j, item] of (trace[kind] ?? []).entries()) {
        const at = [...path, kind, j]
        unique(observations, item.id, [...at, 'id'])
        if (item.step && !trace.steps.some(s => s.number === item.step)) fail([...at, 'step'], 'No such step in this attempt')
        if ('result' in item) {
          if (item.step && item.step + 1 !== omitted && when(actions[item.step])) fail([...at, 'step'], 'A look cannot split timed actions')
          inspect(trace, item.result, [...at, 'result'], item.as, item.step)
          evidence.set(item.id, { trace, kind: 'look', kept: item.result.kept })
        } else {
          kept(trace.id, item.kept, at)
          const beforeUpdate = trace.build !== 'before' && (item.step ?? number) < update
          const trouble = beforeUpdate || ['host', 'network', 'worker', 'extension'].includes(item.kind)
          evidence.set(item.id, { trace, kind: trouble ? 'trouble' : 'crash', kept: item.kept })
        }
      }
    }
  }

  for (const [i, r] of run.readings.entries()) {
    const path = ['readings', i]
    unique(observations, r.id, [...path, 'id'])
    const trace = owners.get(r.id)
    if (!trace || !sameAttempt(r.attempt, trace)) {
      fail([...path, 'attempt'], 'The reading must belong to exactly this attempt')
      continue
    }
    if (trace.build !== r.build) fail([...path, 'build'], 'The reading belongs to another build')
    if (r.step && !trace.steps.some(s => s.number === r.step)) fail([...path, 'step'], 'No such step in this attempt')
    if (trace.purpose === 'look' && r.step && when(trace.steps[r.step]?.step)) {
      // A result read later still points at the action that supplied it.
      const source = trace.steps[r.step - 1]?.step
      if (!source || !('result' in source && source.result && 'as' in source && source.as === r.person)) {
        fail([...path, 'step'], 'A reading cannot split timed actions')
      }
    }
    if (trace.expectation && r.expectation !== trace.expectation) fail([...path, 'expectation'], 'Wrong expectation for this attempt')
    if (r.expectation) subject({ expectation: r.expectation, check: r.check }, path)
    const entry = r.check && checks.get(r.check)
    if (entry && trace.purpose !== 'look') {
      const { check, recording } = entry
      if (trace.check && checks.get(trace.check)?.recording !== recording) fail([...path, 'check'], 'Wrong recording for this attempt')
      const key = readingKey(recording, check, r.person, trace.control)
      if (!key) fail([...path, 'person'], 'Wrong person for this reading')
      const selector = recording.readings[key ?? check.reading]!
      if ('column' in selector && selector.column) {
        const columns = [selector.column].flat()
        if (columns.length !== r.field.length || columns.some((name, j) => !name.includes('{') && name !== r.field[j])) {
          fail([...path, 'field'], 'Expected the recorded columns in order')
        }
      }
      if ('file' in selector && r.state === 'read' && !r.kept?.some(name => !image.test(name))) {
        fail([...path, 'kept'], 'Missing the downloaded file')
      }
      const step = readingStep(recording, key ?? check.reading, trace.control)
      const at = r.step ?? 0
      if (step !== undefined && (isEmpty(r) ? at > step : at !== step)) {
        fail([...path, 'step'], 'This reading belongs to a different step')
      }
      const actions = stepsIn(recording, trace.control)
      if ('result' in selector && !isEmpty(r)) {
        const number = actions.findIndex(s => 'result' in s && s.result === selector.result) + 1
        if ((r.step && r.step !== number) || !trace.steps.some(s => s.number === number)) {
          fail([...path, 'step'], 'The action that supplied this result was not played here')
        }
      } else if (r.step && when(actions[r.step]) && r.step + 1 !== omittedStep(actions, trace.control)) {
        fail([...path, 'step'], 'A reading cannot split timed actions')
      }
    }
    const nothing = (r.step ?? 0) >= (emptyAt(trace) ?? Infinity)
    // A visit goes on after such a step, and a replay ends with it.
    if (isEmpty(r) ? !nothing : nothing && trace.purpose !== 'look') {
      fail([...path, 'empty'], 'Only what follows a step without a link or code is empty')
    }
    inspect(trace, r, path, r.person, r.step)
    evidence.set(r.id, { trace, kind: 'reading', reading: r, kept: r.kept })
  }

  const compared = ({ trace, reading }: Evidence) => !!reading && !unfinished.has(trace.id) && !missed.has(trace.id) && trace.eligible !== false
  // A visit has no expectation of its own, but a reading in it can have one.
  const expectationOf = ({ trace, reading }: Evidence) => reading?.expectation ?? trace.expectation

  for (const [list, path] of sourceLists(run)) {
    for (const [i, source] of list.entries()) {
      const here = !source.run || source.run === run.id
      if (!here && !run.earlier) fail([...path, i, 'run'], 'Only a repair can quote another run')
      const from = here ? run : source.run === earlier?.id ? earlier : undefined
      if (source.from === 'extension') {
        const name = searchName(source)
        if (from && !from.searches?.some(s => searchName(s) === name)) {
          fail([...path, i, 'search'], 'Expected a search of the cited run')
        }
        if (!from && earlier && !sourceLists(earlier).some(([quotes]) => quotes.some(q => q.from === 'extension' &&
          q.run === source.run && searchName(q) === name))) {
          fail([...path, i, 'search'], 'Expected a search cited in the preceding run')
        }
      }
      if (source.from !== 'page') continue
      if (from && observedOn(from, source.observation) !== source.build) {
        fail([...path, i, 'observation'], 'Expected an observation on this build')
      }
      if (!from && earlier && !sourceLists(earlier).some(([quotes]) => quotes.some(q => q.from === 'page' &&
        q.run === source.run && q.build === source.build && q.observation === source.observation))) {
        fail([...path, i, 'observation'], 'Expected a page cited in the preceding run')
      }
    }
  }
  for (const [i, gap] of run.gaps.entries()) if (gap.expectation) expectation(gap.expectation, ['gaps', i])
  for (const [i, e] of (run.exclusions ?? []).entries()) if (e.expectation) expectation(e.expectation, ['exclusions', i])
  function proof(list: { expectation: string, restsOn: string[] }[], at: Path) {
    for (const [i, item] of list.entries()) {
      expectation(item.expectation, [...at, i])
      for (const [j, id] of item.restsOn.entries()) {
        const found = evidence.get(id)
        if (!found || (found.trace.expectation && found.trace.expectation !== item.expectation)) {
          fail([...at, i, 'restsOn', j], 'Expected evidence for this expectation')
        }
      }
    }
  }
  proof(run.questions, ['questions'])
  proof(run.coverage?.covered ?? [], ['coverage', 'covered'])

  for (const [i, validation] of (run.validations ?? []).entries()) {
    const path = ['validations', i]
    subject(validation, path)
    const shown = new Set(validation.shown)
    for (const [j, id] of validation.shown.entries()) {
      if (!evidence.has(id)) fail([...path, 'shown', j], 'Unknown observation')
    }
    const { readings = [], decision } = validation.proof ?? {}
    if (validation.word === 'real' && !readings.length) fail([...path, 'proof'], 'A confirmed failure needs a reading')
    const recording = checks.get(validation.check)?.recording
    if (recording && readings.length && validation.word !== 'unsure' &&
      !witnessedPairs(recording, validation.check, readings.flatMap(id => byId.get(id) ?? []), validation.old)) {
      fail([...path, 'proof', 'readings'], 'Expected both people in the same visit on each build checked')
    }
    if (decision && !valueDecision(run, decision)) fail([...path, 'proof', 'decision'], 'Nobody made this decision about a value')
    for (const [j, id] of readings.entries()) {
      const r = evidence.get(id)?.reading
      if (!shown.has(id) || !r || r.attempt.purpose !== 'look' ||
        (r.build !== validation.build && !(validation.old && r.build === 'before')) ||
        (r.expectation && (r.expectation !== validation.expectation || r.check !== validation.check))) {
        fail([...path, 'proof', 'readings', j], 'Expected a reading shown during independent validation of this check')
      }
    }
  }
  for (const [i, sentence] of (run.sentences ?? []).entries()) {
    const path = ['sentences', i]
    subject(sentence, path)
    if (!('example' in sentence)) continue
    const { expectation, because, example, shown } = sentence
    const { error } = Recording.safeParse({ version: 1, expectation, ifBroken: because, ...example })
    for (const issue of error?.issues ?? []) fail([...path, 'example', ...issue.path as Path], issue.message)
    for (const reading of example.checks.flatMap(readingKeys)) {
      if (!Object.hasOwn(shown, reading)) fail([...path, 'shown'], 'Missing the reading “' + reading + '”')
    }
    const plays = { shown, control: 'control' in sentence ? sentence.control : undefined }
    const shownIn = owners.get(shown[example.checks[0]!.reading]!)
    for (const [side, readings = {}] of Object.entries(plays)) {
      const visits = new Set<Trace | undefined>()
      for (const [name, id] of Object.entries(readings)) {
        const trace = owners.get(id)
        if (!Object.hasOwn(example.readings, name) || trace?.purpose !== 'look' || trace.build !== 'before' || visits.add(trace).size > 1) {
          fail([...path, side, name], 'Expected a reading of this example in one visit of the old build')
        } else if (side === 'control' && trace === shownIn) {
          fail([...path, side, name], 'The control must come from a separate visit')
        }
      }
    }
  }
  for (const [i, replacement] of (run.replacements ?? []).entries()) {
    subject(replacement, ['replacements', i])
    if (!checks.get(replacement.check)?.check.replaces) fail(['replacements', i, 'check'], 'This check replaces nothing')
  }

  function picture(path: string, trace: Trace, names?: string[]) {
    return files.has(path) && image.test(path) && names?.some(name => path === 'files/' + trace.id + '/' + name)
  }
  const pages = new Map(scans(run).map(page => [page.scan.id, page] as const))
  for (const key of ['warnings', 'errors'] as const) {
    for (const [i, item] of (run[key] ?? []).entries()) {
      const at = [key, i]
      const current = pages.get(item.scan)
      const old = pages.get(item.before)
      if (!current || current.trace.build !== 'after' || current.scan.state !== 'complete') {
        fail([...at, 'scan'], 'Expected a completed scan on the new build')
        continue
      }
      if (!current.scan.violations[item.violation]) fail([...at, 'violation'], 'No such node in this scan')
      if (!old || old.trace.build !== 'before' || old.scan.state === 'failed' || !samePage(old, current)) {
        fail([...at, 'before'], 'Expected the same page, person and step on the old build')
      }
      if (item.picture && !picture(item.picture, current.trace, current.kept)) {
        fail([...at, 'picture'], 'Expected a picture of this scan')
      }
    }
  }

  function result(item: Case, path: Path) {
    subject(item, path)
    const { previous, failing, answer } = item
    // A crash beside a wrong value keeps its own result and uses the same five candidate readings.
    const fixedCrash = answer === 'works' && item.control === 'on the failing build' && intermittentCrash(previous)
    const check = item.check ?? (fixedCrash ? previous?.check : undefined)
    const complete = answer !== 'could not check'
    const crash = answer === 'broken' && item.restsOn.every(id => evidence.get(id)?.kind === 'crash')
    if (complete && !check && !crash && expectations.get(item.expectation)?.basis !== 'crash') {
      fail([...path, 'check'], 'A completed case needs its check')
    }
    if (previous && run.earlier !== 'runs/' + previous.run) fail([...path, 'previous', 'run'], 'Expected the preceding run')
    const entry = check && checks.get(check)
    const confirmation = previous?.confirmation
    if (confirmation) {
      const proof = new Set(confirmation.proof.readings)
      if (confirmation.expectation !== item.expectation || confirmation.check !== check || !previous.failing ||
        confirmation.build !== 'after' || !proof.size || proof.size !== confirmation.readings.length ||
        (entry && !witnessedPairs(entry.recording, confirmation.check, confirmation.readings, confirmation.old)) ||
        confirmation.readings.some(r => !proof.delete(r.id) || !confirmation.shown.includes(r.id) ||
          r.attempt.purpose !== 'look' || (r.expectation && (r.expectation !== item.expectation || r.check !== check)) ||
          (r.build !== 'after' && !(confirmation.old && r.build === 'before')))) {
        fail([...path, 'previous', 'confirmation'], 'Expected independent evidence of this earlier failure')
      }
    }
    const first = evidence.get(item.restsOn[0] ?? '')
    const recording = entry ? entry.recording : first && recordingOf(first.trace)
    // An error in a control is judged by that control on both builds, never by the attempts that passed.
    const kind = item.failed && first?.kind === 'crash' ? first.trace.control : undefined
    const played = (build: Build) => (t: Trace) => t.build === build && t.purpose !== 'look' && t.control === kind && recordingOf(t) === recording
    const fresh = played('after')
    const original = played('before')
    const timed = recording?.steps.some(when)
    const prior = previous?.check ? checks.get(previous.check)?.recording : recording
    if (previous?.order && (!previous.failed || !previous.inherited && (!prior || !twoPeopleIn(prior, previous.crashedIn)))) {
      fail([...path, 'previous', 'order'], 'Only a failure involving two people can have a release order')
    }
    for (const [i, next] of (item.next ?? []).entries()) {
      if (!('order' in next) || !next.order) continue
      const control = 'control' in next ? next.control : undefined
      if (!recording || !twoPeopleIn(recording, control)) {
        fail([...path, 'next', i, 'order'], 'Only two people can have a release order')
      }
    }
    if (previous?.check || (previous?.crash && !recording)) {
      if (!previous.check || !prior || prior.expectation !== item.expectation || (recording && recording !== prior)) {
        fail([...path, 'previous', 'check'], 'Expected a check of the recording that crashed')
      }
    }
    if (answer === 'broken') {
      // The old build may lack the control that a new ability needs, and then its attempt ends without a reading.
      const absent = run.attempts.some(t => original(t) && t.steps.some(s => s.result.outcome === 'not sent'))
      if (!item.before?.length && !absent) fail([...path, 'before'], 'Missing the old build comparison')
      // Only what a page has shown can have a picture.
      const shown = item.restsOn.map(id => evidence.get(id)?.reading).some(r => r && !isEmpty(r))
      if (entry && shown && !item.picture && readingKeys(entry.check).some(key => onPage(entry.recording.readings[key]!))) {
        fail([...path, 'picture'], 'Missing the picture for this failure')
      }
      if (failing?.folder !== run.builds.after.folder || failing.hash !== run.builds.after.hash || failing.recipe !== run.builds.after.recipe) {
        fail([...path, 'failing'], 'The failure must point to the tested build')
      }
    } else if (failing || previous?.answer === 'broken' || previous?.failing) {
      if (!previous || !failing || failing.folder !== 'builds/failing/' + failing.hash ||
        (previous.failing && (previous.failing !== failing.hash || previous.recipe !== failing.recipe))) {
        fail([...path, 'failing'], 'Retain this case’s last failing build')
      }
    }
    // What ended an attempt can take the place of its reading. It is also the control of the case that ended in it, when
    // the saved failing build shows it again. And a new command has nothing to run on the old build.
    function ended({ kind, trace }: Evidence, id: string) {
      if (kind !== 'crash' && kind !== 'command') return false
      if (answer === 'broken') return trace.purpose !== 'look'
      if (kind === 'command') return trace.purpose === 'before' || trace.build === 'failing' && !previous?.crash
      return trace.build === 'failing' && previous?.crash && (!previous.crashTitle || previous.crashTitle === titleOf(run, id))
    }
    const comparable = item.before?.some(id => {
      const found = evidence.get(id)
      return found && (found.kind === 'crash' || compared(found) && found.reading!.state !== 'not read')
    })
    if (item.heldBefore !== undefined && !comparable) fail([...path, 'heldBefore'], 'The old build shows nothing to compare')

    const used = new Set<string>()
    let reproduced = 0
    // On the old build a page can be missing altogether, and in a control another check can show the difference.
    const replayed = ({ build, purpose }: Trace) => build === 'failing' || (purpose !== 'before' && purpose !== 'control')
    const unread = (reading?: Reading) => reading?.state === 'not read'
    const inconclusive = (reading?: Reading) => unread(reading) || reading?.state === 'more than one'
    function missingPair(trace: Trace, crashEffect?: string) {
      const effect = crashEffect ?? check
      if (!recording || !effect) return
      return checksIn(recording, trace.control).find(rule => {
        if (!rule.or || !rule.given && rule.id !== effect) return false
        const pair = readingsFor(recording, rule, trace, byId)
        return pair.size !== 2 || replayed(trace) && pair.values().some(rule.id === crashEffect ? unread : inconclusive)
      })
    }
    let trials = 0
    const counted = new Set<string>()
    const passes: Trace[] = []
    let foundPicture = false
    let foundControl = !item.control || entry && (item.control === 'on an empty reading'
      ? !entry.recording.steps.some(s => 'deciding' in s && s.deciding)
      // The result went with the step, so another check of this recording shows the difference. With the app stopped,
      // a step of an extension can fail already, and then there is nothing to read.
      : (item.control === 'with the app stopped' || !checksIn(entry.recording, item.control).some(c => c.id === check)) &&
        run.attempts.some(t => t.control === item.control && recordingOf(t) === entry.recording))
    for (const side of ['restsOn', 'before'] as const) {
      for (const [j, id] of (item[side] ?? []).entries()) {
        const at = [...path, side, j]
        const found = evidence.get(id)
        if (!found) {
          fail(at, 'Unknown evidence “' + id + '”')
          continue
        }
        const { trace, reading } = found
        const effective = reading && entry && checksIn(entry.recording, trace.control).find(c => c.id === check)
        const measured = effective && entry && entry.check.or ? readingsFor(entry.recording, effective, trace, byId) : undefined
        if (trace.control === item.control) foundControl = true
        const baseline = original(trace)
        // Without the step that the check reads, another check has to show that the old build got through its control.
        if ((expectationOf(found) ?? item.expectation) !== item.expectation ||
          (reading?.check && check && reading.check !== check && !(kind && baseline))) {
          fail(at, 'Evidence belongs to another case or check')
        }
        if (side === 'before' ? !baseline : baseline && complete) fail(at, 'Evidence is on the wrong side of the comparison')
        if (trace.build === 'failing' && trace.failing !== failing?.hash) fail(at, 'Wrong failing build for this case')
        const failure = timed && side === 'restsOn' && j < (item.failed ?? 0)
        if (failure) {
          if (!fresh(trace) || found.kind !== 'crash' && found.kind !== 'command' &&
            (!compared(found) || reading?.check !== check || inconclusive(reading) || missingPair(trace))) {
            fail(at, 'Expected a fresh failure of this timed check')
          }
          unique(counted, trace.id, at)
        }
        if ((complete || failure) && found.kind === 'reading' && entry && entry.check.or &&
          (!effective || measured?.get(effective.reading)?.id !== id)) {
          fail(at, 'Cite the first reading of this check once per attempt')
        }
        if (complete) {
          if (recordingOf(trace) !== recording) fail(at, 'Evidence belongs to another recording')
          if (trace.build === 'failing') {
            if (previous?.order && releaseOrder(trace) !== previous.order) fail(at, 'Expected the release order of the saved failure')
            reproduced++
          }
          if (fixedCrash && trace.build === 'failing') {
            if (found.kind !== 'crash' || missed.has(trace.id) || !matchesCrash(trace, id, fixedCrash)) fail(at, 'The control must show the same crash')
          } else if (!ended(found, id)) {
            if (!compared(found)) fail(at, 'Ineligible evidence for a completed case')
            const missing = missingPair(trace)
            if (missing) fail(at, 'Expected both readings for “' + missing.id + '” in this attempt')
          }
          if (replayed(trace) && inconclusive(reading)) fail(at, 'This reading was inconclusive')
          unique(used, trace.id, at)
        }
        if (fresh(trace)) {
          trials++
          if (timed && answer === 'works') passes.push(trace)
        } else if (complete) continue
        if (timed && item.failed && found !== first) continue
        const shown = item.picture
        if (shown && (picture(shown, trace, found.kept) ||
          measured?.values().some(r => picture(shown, trace, r.kept)) ||
          trace.steps.some(s => picture(shown, trace, s.result.kept)))) foundPicture = true
      }
    }
    if (complete && (!trials || trials < (item.failed ?? 0))) fail([...path, 'restsOn'], 'Missing fresh candidate evidence')
    if (complete && !foundControl) fail([...path, 'control'], 'Missing evidence of this control')
    if (answer === 'works' && item.control === 'on the failing build' && recording) {
      const required = controlCount(recording.steps, previous)
      if (required > 1 && reproduced !== required) {
        fail([...path, 'control'], required === 2 ? 'Expected two controls showing the saved failure' : 'Expected five controls showing the saved failure')
      }
    }
    if (timed && item.failed && (counted.size !== item.failed || complete && trials !== item.failed || answer === 'works' ||
      answer === 'broken' && item.failed < 2)) {
      fail([...path, 'failed'], 'The number of failures does not match the cited attempts')
    }
    const [title, ...titles] = crashed(run, item) ? item.restsOn.slice(0, item.failed).map(id => titleOf(run, id)) : []
    if (item.seen !== (titles.some(t => t !== title) ? titles.filter(t => t === title).length + 1 : undefined)) {
      fail([...path, 'seen'], 'The number of these errors does not match the cited attempts')
    }
    if (answer === 'works' && recording && simultaneous(recording.steps)) {
      if (trials !== 5 || item.tried !== 5) fail([...path, 'tried'], 'A simultaneous check needs five completed trials')
      if (needsOrder(recording.steps) && !bothOrders(passes)) fail([...path, 'restsOn'], 'Expected both release orders in five alternating trials')
    }
    if ((complete || timed) && item.tried !== undefined) {
      const byCrash = first?.kind === 'crash'
      const effect = check ?? (byCrash ? recording?.checks.find(c => !c.given)?.id : undefined)
      // A control only has to get past the step that failed, whatever it can still read after it.
      const tries = kind ? run.attempts.filter(fresh) : evidence.values().filter(e => {
        if (!fresh(e.trace)) return false
        if (e.kind === 'crash') return !timed || byCrash
        if (e.kind === 'command') return !timed || !byCrash
        if (!compared(e) || effect && e.reading?.check !== effect) return false
        // Ambiguous matches show the app answered only if every search finished.
        if (byCrash) return !unread(e.reading) && !missingPair(e.trace, effect)
        return !missingPair(e.trace) && (!timed || !inconclusive(e.reading))
      }).map(e => e.trace)
      if (complete && item.tried < trials || item.tried > new Set(tries.map(t => t.id)).size ||
        timed && (item.tried > 5 || answer === 'works' && item.tried !== trials)) {
        fail([...path, 'tried'], 'The number of trials does not match the recorded attempts')
      }
    }
    if (item.picture && !foundPicture) fail([...path, 'picture'], 'Expected a picture kept by a supporting candidate attempt')
  }
  for (const key of ['cases', 'oldBugs'] as const) {
    const reported = new Set<string>()
    for (const [i, item] of run[key].entries()) {
      if (item.check) unique(reported, item.check, [key, i, 'check'])
      result(item, [key, i])
    }
  }
  if (!run.earlier && run.decisions.length) fail(['decisions'], 'A decision refers to an earlier run')
  // On publication, only a new decision can accept a newly broken check.
  const expected = new Map(earlier?.accepted?.map(a => [finding(a), a]))
  if (earlier) {
    for (const { title } of run.decisions.slice(earlier.decisions.length)) {
      const found = decisionChecks(earlier, title)
      if (!found.length) fail(['decisions'], 'Expected a broken check for “' + title + '”')
      for (const item of found) expected.set(finding(item), item)
    }
  }
  const decisions = Map.groupBy(run.decisions, d => d.title)
  const accepted = new Set<string>()
  for (const [i, item] of (run.accepted ?? []).entries()) {
    const path = ['accepted', i]
    subject(item, path)
    unique(accepted, finding(item), [...path, 'check'])
    if (!decisions.has(item.title) || checks.get(item.check)?.check.given) fail(path, 'Expected a decision for this effect')
    if (item.crash && checks.get(item.check)?.recording.checks.find(c => !c.given)?.id !== item.check) {
      fail(path, 'A crash belongs to the first effect of its recording')
    }
    const source = expected.get(finding(item))
    if (earlier && (source?.expectation !== item.expectation || source.title !== item.title)) {
      fail(path, 'The decision belongs to a different finding')
    }
  }
  if (expected.size > accepted.size) fail(['accepted'], 'Missing checks for a decision')
  // A check that fails under the same title on a later repair needs a decision of its own. An unlinked decision
  // can still explain a finding recognised by an independent reader.
  const effects = Map.groupBy(run.accepted ?? [], a => a.title)
  for (const [title, entries] of decisions) {
    if (entries.length > (effects.get(title)?.length ?? 1)) {
      fail(['decisions'], 'Expected a distinct check for each decision about “' + title + '”')
    }
  }
  if (run.answer === 'broken' && startup?.answer !== 'broken' && !run.errors?.length && !run.cases.some(c => c.answer === 'broken')) {
    fail(['answer'], 'Missing evidence of a failure')
  }
}
