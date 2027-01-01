import { readingKey } from './cases.ts'
import type { Run, Scan, Trace } from './facts.ts'

export type ScannedPage = {
  scan: Scan
  trace: Trace
  kept?: string[]
  point: string
  path: string[]
  bindings: (string | undefined)[]
}

// Only a value actually created at this point or earlier can explain different addresses.
// Keep the step and binding name separate from literal path segments.
function bindings(path: string[], trace: Trace, step: number) {
  const made = new Map<string, string>()
  for (const { number, result } of trace.steps) {
    if (number > step) break
    if (result.outcome !== 'done' || !result.made) continue
    for (const [key, value] of Object.entries(result.made)) made.set(encodeURIComponent(value.toWellFormed()), number + '/' + key)
  }
  return path.map((part, i) => path[i - 1] === '/' || path[i - 1] === '=' ? made.get(part) : undefined)
}

export function samePage(a: ScannedPage, b: ScannedPage) {
  // A refusal can have its own violations, but a 404 cannot stand in for the requested page.
  if (a.scan.state === 'complete' && b.scan.state === 'complete' &&
    Math.max(a.scan.status ?? 0, b.scan.status ?? 0) >= 400 && a.scan.status !== b.scan.status) return false
  return a.point === b.point && a.path.length === b.path.length &&
    a.path.every((part, i) => part === b.path[i] || (a.bindings[i] && a.bindings[i] === b.bindings[i]))
}

// Both the comparison and the saved references must identify the same journey, including
// navigations triggered by a reading and visits that have no recording yet.
export function* scans({ attempts, readings, recordings }: Pick<Run, 'attempts' | 'readings' | 'recordings'>) {
  const byId = new Map(readings.map(r => [r.id, r]))
  const byExpectation = Map.groupBy(recordings, r => r.expectation)
  for (const trace of attempts) {
    if (trace.purpose === 'control' || trace.build === 'failing') continue
    const visit = trace.purpose === 'look'
    const recording = visit ? undefined : byExpectation.get(trace.expectation!)?.find(r =>
      !trace.check || r.checks.some(c => c.id === trace.check))
    const update = visit ? trace.steps.find(s => s.step?.do === 'update')?.number ?? 0
      : (recording?.steps.findIndex(s => s.do === 'update') ?? -1) + 1

    function* at(item: { scan?: Scan, kept?: string[] }, number?: number, tab = 'main', sequence?: string[]): Generator<ScannedPage> {
      const { scan } = item
      if (!scan) return
      const step = scan.step ?? number ?? 0
      if (step < update) return // Both attempts are still using the original build.
      // A blocked action can leave a perfectly readable but unrelated page behind.
      const result = trace.steps[step - 1]?.result
      if (result?.outcome === 'unknown') return
      if (result?.outcome === 'not sent' && scan.state !== 'absent' && !(trace.build === 'before' && result.absentUnder)) return
      const journey = visit ? trace.steps.slice(0, step).map(s => s.step) : recording?.checks[0]?.id ?? trace.check
      const point = JSON.stringify([trace.expectation, journey, step, scan.as, tab, sequence, scan.afterDownload])
      const path = scan.path.split(/([/?#&=])/)
      yield { scan, trace, kept: scan.kept ?? item.kept, point, path, bindings: bindings(path, trace, step) }
    }

    for (const { number, step, result } of trace.steps) {
      const action = step ?? recording?.steps[number - 1]
      yield* at(result, number, action && 'tab' in action ? action.tab : undefined)
    }
    for (const look of trace.looks ?? []) yield* at(look.result, look.step, look.tab)
    // A full replay can reopen the page in a step between two file readings.
    const downloads = new Map<string, string[]>()
    for (const id of trace.readings) {
      const r = byId.get(id)
      if (!r?.scan) continue
      const check = recording?.checks.find(c => c.id === r.check)
      const name = (check && recording && readingKey(recording, check, r.person)) ?? r.check ?? ''
      const selector = recording?.readings[name]
      const tab = selector?.tab ?? 'main'
      const atStep = r.scan.step ?? r.step ?? 0
      const load = trace.steps.findLast(({ number, step, result }) => {
        if (number > atStep || !result.loaded) return false
        const action = step ?? recording?.steps[number - 1]
        return action && 'as' in action && action.as === r.person && (action.tab ?? 'main') === tab
      })
      const page = JSON.stringify([r.person, tab, load?.number])
      if (!r.scan.afterDownload || (selector && 'path' in selector && selector.path)) downloads.delete(page)
      const prior = downloads.getOrInsertComputed(page, () => [])
      yield* at(r, r.step, tab, [...prior, name])
      if (r.scan.afterDownload) prior.push(name)
    }
  }
}
