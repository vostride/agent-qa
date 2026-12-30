import type { Expectation, Recording } from '@vostride/protocol/cases'
import { failingBuild, knownFailure, type Case, type Reading, type Run, type SavedSource } from '@vostride/protocol/facts'
import { pageText } from '../sources.ts'

type Previous = NonNullable<Case['previous']>

export function messages(earlier: Run | undefined, id: string, words: string): NonNullable<Run['messages']> {
  if (!earlier) return [{ run: id, from: 'message', words }]
  const prior = earlier.messages ?? [
    { run: earlier.earlier?.slice('runs/'.length) ?? earlier.id, from: 'message' as const, words: earlier.message },
    ...earlier.fix === undefined ? [] : [{ run: earlier.id, from: 'fix' as const, words: earlier.fix }],
  ]
  return [...prior, { run: id, from: 'fix', words }]
}

export function origins(earlier: Run, original: string) {
  function quote(source: SavedSource) {
    const first = source.from === 'before' || source.from === 'message' || source.from === 'request'
    return { ...source, run: source.run ?? (first ? original : earlier.id) }
  }
  return {
    expectations: earlier.expectations.map(e => ({ ...e, sources: e.sources.map(quote) })),
    exclusions: (earlier.exclusions ?? []).map(e => ({ ...e, sources: e.sources.map(quote) })),
    missed: earlier.coverage?.gaps.map(quote) ?? [],
  }
}

export function citedPages(earlier: Run, entries: Expectation[]) {
  const cited = new Set(entries.flatMap(e => e.sources.flatMap(s => s.from === 'page' ? [s.observation] : [])))
  if (!cited.size) return
  const run = earlier.id
  const pages = new Map<string, { run: string, build: 'before' | 'after', as: string, text: string }>()
  for (const { build, looks } of earlier.attempts) {
    if (build === 'failing') continue
    for (const { id, as, result } of looks ?? []) {
      if (cited.has(id)) pages.set(id, { run, build, as, text: pageText(result.text) })
    }
  }
  for (const r of earlier.readings) {
    if (!cited.has(r.id) || r.build === 'failing' || r.state !== 'read') continue
    // A download can share a page's path and column names. A visit has no recording.
    const recording = earlier.recordings.find(entry => entry.checks.some(c => c.id === r.check))
    const check = recording?.checks.find(c => c.id === r.check)
    const read = check && recording?.readings[check.reading]
    if (read ? 'file' in read || 'result' in read :
      !r.place.startsWith('/') || r.kept?.some(name => !/\.(?:png|jpe?g|webp)$/i.test(name))) continue
    const value: unknown = JSON.parse(r.value)
    const lines = Array.isArray(value) ? value : [value]
    if (lines.every(line => typeof line === 'string')) {
      pages.set(r.id, { run, build: r.build, as: r.person, text: lines.join('\n') })
    }
  }
  return pages
}

// A visit supporting the earlier reader stays with that reader. Adding its readings
// to the new run's trials could confirm a different failure or count towards coverage.
function history(run: Run, readings: Map<string, Reading>, item: Case, check: string): Previous {
  const { answer, previous } = item
  const build = failingBuild(run, item)
  const prior: Previous = { run: run.id, answer, failing: build?.hash }
  if (previous && build?.folder !== run.builds.after.folder && (build || !item.failed)) {
    return { ...previous, ...prior }
  }
  if (!item.failed) return prior
  prior.failed = item.failed
  prior.tried = item.tried
  // An incomplete retry can add a reading after the counted failures.
  const reading = item.restsOn.values().take(item.failed).map(id => readings.get(id)).find(r => r?.check === check &&
    (r.attempt.purpose === 'first' || r.attempt.purpose === 'again'))
  if (reading?.state === 'read') prior.actual = JSON.parse(reading.value)
  // A counted failure without a reading is a crash, even when it happened only once.
  if (!reading && item.restsOn.length) prior.crash = true
  if (answer !== 'broken') {
    if (previous && previous.crash === prior.crash && knownFailure(previous)) {
      return { ...prior, established: true, confirmation: previous.confirmation }
    }
    return prior
  }
  if (prior.crash) return prior
  const proof = run.validations?.find(v => v.word === 'real' && v.build === 'after' &&
    v.expectation === item.expectation && v.check === check)
  if (proof?.word === 'real') {
    prior.confirmation = { ...proof, run: run.id, readings: proof.proof.readings!.map(id => readings.get(id)!) }
  } else if (previous?.confirmation) prior.confirmation = previous.confirmation
  return prior
}

export function previousChecks(earlier?: Run) {
  const previous = new Map<string, Map<string, Previous>>()
  if (!earlier) return previous
  const readings = new Map(earlier.readings.map(r => [r.id, r]))
  for (const item of earlier.cases) {
    let check = item.check
    if (!check) {
      // A crash can end a recording before any of its checks has a value.
      const trace = earlier.attempts.find(a => a.failures?.some(f => item.restsOn.includes(f.id)) ||
        (a.stop && item.restsOn.includes(a.stop.id)))
      const recordings = earlier.recordings.filter(r => r.expectation === item.expectation &&
        (!trace?.check || r.checks.some(c => c.id === trace.check)))
      if (recordings.length === 1) check = recordings[0]!.checks.find(c => !c.given)?.id
      if (earlier.cases.some(c => c.check === check)) continue
    }
    if (check) previous.getOrInsertComputed(item.expectation, () => new Map()).set(check, history(earlier, readings, item, check))
  }
  return previous
}

export function previousFor(recording: Recording, all: ReturnType<typeof previousChecks>, recordings: Recording[]) {
  const previous = new Map<string, Previous>()
  const history = all.get(recording.expectation)
  if (!history) return previous
  const replaced = new Map(recordings.flatMap(r => r.checks).map(c => [c.id, c.replaces]))
  for (const { id, given, replaces } of recording.checks) {
    if (given) continue
    const same = history.get(id)
    if (same) previous.set(id, same)
    else if (replaces) {
      // One correction can follow another. All of them go on with the check of the earlier run.
      let origin: string | undefined = replaces
      while (origin && !history.has(origin)) origin = replaced.get(origin)
      const prior = origin && history.get(origin)
      if (!prior) continue
      // A revised check must prove itself again, on the same saved build.
      const { confirmation, established, ...comparison } = prior
      previous.set(id, comparison)
    }
  }
  return previous
}
