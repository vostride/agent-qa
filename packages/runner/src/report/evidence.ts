import { isDeepStrictEqual } from 'node:util'
import { compare, compareCheck, filledIn, parse } from '@vostride/answers/compare'
import { violationTitle } from '@vostride/answers/verdict'
import { checksIn, ofExtension, onPage, readingKey, readingKeys, when, type Check, type Recording } from '@vostride/protocol/cases'
import {
  citedFailure, type Accessibility, type Case, type Command, type Failure, type Observation, type Reading, type Run,
  type SavedExpectation, type SavedSource, type Scan, type Trace,
} from '@vostride/protocol/facts'
import { originalsFor, readingsFor } from '@vostride/protocol/measurements'
import { releaseOrder, sameTab } from '@vostride/protocol/timing'
import { isFormRefusal } from '@vostride/protocol/worker'
import { localPaths } from '../plain.ts'
import { range } from './extensions.ts'
import { steps, taken, timings } from './steps.ts'

export type Detail = [string, string | string[], 'value'?]
export type Proof = { trace: Trace, reading?: Reading, pair?: Map<string, Reading>, failure?: Failure, look?: Observation, command?: Command }

function source(item: SavedSource, run: Run) {
  // Every repair keeps a copy of the original build, and the run before can be gone.
  const owner = item.from === 'before' ? run.id : item.run ?? run.id
  const revision = owner === run.id ? '' : `run ${owner}, `
  let where: string = item.from
  if ('file' in item) {
    where = `runs/${owner}/builds/${item.from}/${item.file}:${range(item)}`
  } else if (item.from === 'extension') {
    where = `search ${item.search} of the extension ${item.extension}`
  } else if (item.from === 'page') {
    where = item.build + ' page'
    if (!revision) {
      where += ' ' + (run.readings.find(r => r.id === item.observation)?.place ??
        run.attempts.values().flatMap(t => t.looks ?? []).find(o => o.id === item.observation)?.result.path)
    }
  }
  return `“${item.words}” (${revision}${where})`
}

const rows = (length: number) => `${length} ${length === 1 ? 'row' : 'rows'}`

function expected(check: Check, countRows: boolean, reading: Reading, original?: Reading) {
  if ('gone' in check) return 'Not there'
  if ('says' in check) return `Text containing ${JSON.stringify(check.says)}`
  if (countRows && Array.isArray(check.equals)) return rows(check.equals.length)
  if (check.kind && check.kind !== 'text' && typeof check.equals === 'string') return `${check.kind} ${check.equals}`
  return compare(check, reading, original).expected
}

// A mark can interrupt a word or take the place of a space.
const hidden = /[\p{Bidi_Control}\u200b\ufeff]/gu
const asSeen = (text: string, mark = '') => text.replaceAll(hidden, mark).replaceAll(/\s/g, ' ')

// An exact comparison needs the whole value. Anything else can be the text of a whole page.
function shown(value: string, check?: Check) {
  const length = 300
  if (value.length <= length || (check && 'equals' in check)) return value
  const words = check && 'says' in check ? JSON.stringify(check.says).slice(1, -1) : ''
  let at = value.indexOf(words)
  if (at < 0) {
    at = asSeen(value).indexOf(asSeen(words))
    if (at < 0) at = asSeen(value, ' ').indexOf(asSeen(words, ' '))
    else {
      // Count the marks removed before the match to recover its position in the original.
      for (const { index } of value.matchAll(hidden)) {
        if (index > at) break
        at++
      }
    }
  }
  let from = Math.max(0, at - 100)
  let to = from + length
  // Markdown can only recognize and hide a path if the excerpt keeps it whole. A line break ends a path, and JSON writes it as two characters.
  const lines = value.replaceAll(/\\[nrt]/g, '  ')
  for (const pattern of localPaths) {
    for (const { index, 0: path } of lines.matchAll(pattern)) {
      if (index >= to) break
      const end = index + path.length
      if (index < from && from < end) from = index
      if (to < end) to = end
    }
  }
  return (from ? '…' : '') + value.slice(from, to) + (to < value.length ? '…' : '')
}

function actual(reading: Reading, check: Check | undefined, countRows: boolean) {
  if ('reason' in reading && reading.reason) return reading.reason
  if (reading.state !== 'read') return reading.state
  if (countRows) {
    const value: unknown = JSON.parse(reading.value)
    if (Array.isArray(value)) return rows(value.length)
  }
  // An API can spread its reply over many lines.
  return shown(JSON.stringify(parse(reading.value)), check)
}

function problem(failure: Failure) {
  switch (failure.kind) {
    case 'response': return `HTTP ${failure.status} at ${failure.place}. ${failure.details}`
    case 'exit': return failure.exitCode === undefined ? failure.details : `Exit code ${failure.exitCode}. ${failure.details}`
    default: return failure.place ? `${failure.place} — ${failure.details}` : failure.details
  }
}

function commandResult({ command, exitCode, timedOut, leftovers }: Command) {
  const result = timedOut ? 'Timed out after 30 seconds' : exitCode === null ? 'Stopped' : 'Exit code ' + exitCode
  return `${result} from “${command}”.` + (leftovers ? ' It left a process running.' : '')
}

function observed({ reading, pair, failure, look, trace, command }: Proof, check: Check | undefined, countRows: boolean): string[] {
  if (command) return [commandResult(command)]
  if (reading?.state === 'not there' && reading.empty) {
    const result = trace.steps.find(step => step.number === reading.step)?.result
    if (result?.outcome === 'not sent') return [result.because]
  }
  if (pair) return pair.values().map(r => r.person + ': ' + actual(r, check, false)).toArray()
  if (reading) return [actual(reading, check, countRows)]
  if (failure) return [problem(failure)]
  if (look) return [look.result.path]
  return trace.stop?.lastLines.length ? trace.stop.lastLines : ['The build did not start.']
}

function refusedWith({ steps }: Trace, number: number) {
  const result = steps.find(s => s.number === number)?.result
  if (result?.outcome !== 'done') return
  const status = result.status ?? result.after?.status
  if (status && status >= 400 && status < 500) return status
  if (result.form?.outcome !== 'refused' && !isFormRefusal(result.after)) return
  // A form sent with fetch leaves the page open, with earlier refusals still in the list.
  return result.after?.notLoaded?.flatMap(f => f.kind === 'refused' ? f.status : []).at(-1) ?? true
}

// After a refused action the value can still be the one from before the action.
// A check of the refusal itself, such as a 409 for the second reservation, can still hold.
// If the new build refuses the step in the same way, what each of them shows after it can be compared.
function refused({ reading, pair, trace }: Proof, trial?: Trace, recording?: Recording, check?: Check) {
  if (!reading || !recording || !check) return
  const reads = pair ?? new Map([[check.reading, reading]])
  for (const { number } of trace.steps) {
    const status = refusedWith(trace, number)
    if (!status || (trial && refusedWith(trial, number) === status)) continue
    if (reads.entries().every(([key, value]) => (recording.readAfter?.[key] ?? value.step ?? Infinity) < number)) continue
    const checked = reads.entries().some(([key, value]) => {
      const read = recording.readings[key]!
      const action = recording.steps[number - 1]!
      const reply = 'result' in read ? 'result' in action && action.result === read.result :
        onPage(read) && !read.path && number === 1 + recording.steps.slice(0, recording.readAfter?.[key]).findLastIndex(step =>
          'as' in step && sameTab(step, read) && step.do !== 'wait' && step.do !== 'request')
      return reply && compare(check, value).result === 'pass'
    })
    if (!checked) return `Refused step ${number}` + (status === true ? '.' : ` (HTTP ${status}).`)
  }
}

function appLog({ reading, pair }: Proof) {
  const logs = new Set<string>()
  for (const item of pair?.values() ?? [reading]) {
    if (!item?.log?.length) continue
    if (item.state === 'not there' || item.state === 'read' && (item.value === '[]' || item.value === '""')) {
      logs.add(item.log.slice(-10).join('\n'))
    }
  }
  return [...logs]
}

function attribution(promise: SavedExpectation, recording?: Recording, check?: Check, trial?: Proof): Detail[] {
  const lines: Detail[] = []
  if (promise.foundBy) lines.push(['', `Found by the search ${promise.foundBy.search} of the extension ${promise.foundBy.extension}.`])
  if (!recording) return lines
  const used = new Set<string>()
  const seen = new Set<string>()
  for (const step of recording.steps) {
    const name = ofExtension(step) ? step.do : taken(step, recording)?.read
    if (name) used.add(name.split(' ')[0]!)
  }
  for (const key of check ? readingKeys(check) : Object.keys(recording.readings)) {
    const read = recording.readings[key]!
    if (!('read' in read)) continue
    const reading = trial?.pair?.get(key) ?? trial?.reading
    const observed = reading?.state === 'read' || reading?.state === 'not there' && !reading.empty
    const names = observed ? seen : used
    names.add(read.read.split(' ')[0]!)
  }
  for (const name of seen) lines.push(['', `Seen by the extension ${name}.`])
  for (const name of used.difference(seen)) lines.push(['', `Uses the extension ${name}.`])
  return lines
}

function repair(item: Case, trial: Proof | undefined, check: Check | undefined, people: string[] | undefined, list: boolean, original?: Reading): Detail[] {
  const prior = item.previous
  if (prior?.answer !== 'broken' && prior?.answer !== 'could not check') return []
  const fixed = prior.answer === 'broken' && item.answer === 'works'
  if (prior.actual === undefined) return fixed ? [['', `In run ${prior.run} it was broken, now it works`]] : []
  const text = (value: unknown) => shown(JSON.stringify(value), check)
  let then = people && Array.isArray(prior.actual) ? prior.actual.map((value, i) => people[i] + ': ' + text(value)).join(' ') : text(prior.actual)
  let now = trial ? observed(trial, check, false).join(' ') : 'not read'
  const reading = trial?.reading
  if (list && check && 'equals' in check && Array.isArray(check.equals) && Array.isArray(prior.actual) && reading?.state === 'read') {
    const current: unknown = JSON.parse(reading.value)
    if (Array.isArray(current)) {
      const all = check.equals.length
      const [before, after] = [then, reading.value].map(value => all - compare(check, { ...reading, value }, original).missing.length)
      const sameLength = prior.actual.length === current.length
      if (before !== after || (sameLength && after! < all)) {
        then = `${before} of ${all}`
        now = `${after} of ${all}`
      } else if (!sameLength || current.length > all) {
        then = rows(prior.actual.length)
        now = rows(current.length)
      }
    }
  }
  // An unfinished check can carry its value from a run before the last one.
  const earlier = prior.answer === 'could not check' && prior.failing ? 'In an earlier run it was' : `In run ${prior.run} it was`
  return [['', `${fixed ? 'With the bug' : earlier} ${then}, now ${now}`, 'value']]
}

// References, rather than array positions, tie the report to the attempt that produced each file.
export function evidence(run: Run) {
  const checks = new Map(run.recordings.flatMap(recording => recording.checks.map(check => [check.id, { recording, check }] as const)))
  const readings = new Map(run.readings.map(r => [r.id, r]))
  const proofs = new Map<string, Proof>()
  const scans = new Map<string, Scan>()
  function keep(scan?: Scan) {
    if (scan?.id) scans.set(scan.id, scan)
  }
  for (const trace of run.attempts) {
    for (const { result } of trace.steps) keep(result.scan)
    for (const look of trace.looks ?? []) {
      keep(look.result.scan)
      proofs.set(look.id, { trace, look })
    }
    for (const id of trace.readings) {
      const reading = readings.get(id)
      const entry = reading?.check && checks.get(reading.check)
      const pair = entry && entry.check.or ? readingsFor(entry.recording, entry.check, trace, readings) : undefined
      proofs.set(id, { trace, reading, pair })
    }
    for (const failure of trace.failures ?? []) proofs.set(failure.id, { trace, failure })
    for (const command of trace.commands ?? []) proofs.set(command.id, { trace, command })
    if (trace.stop) proofs.set(trace.stop.id, { trace })
  }
  for (const reading of run.readings) keep(reading.scan)

  function finding(item: Accessibility) {
    const scan = scans.get(item.scan)!
    if (scan.state !== 'complete') throw new Error('Expected a completed scan')
    return { scan, node: scan.violations[item.violation]!, picture: item.picture }
  }

  function accessibility(group: ReturnType<typeof finding>[]) {
    const { scan, node } = group[0]!
    const people = new Set(group.map(item => item.scan.as))
    const contrast = node.rule === 'color-contrast' || node.rule === 'contrast'
    const title = violationTitle(node)
    const lines: Detail[] = []
    if (node.actual !== undefined && node.required !== undefined) {
      lines.push([contrast ? 'Contrast' : 'Found', `${node.actual}, it should be ${node.required}`])
    }
    if (node.reason) lines.push(['Reason', node.reason])
    lines.push(['Page', `${scan.path}, as ${[...people].join(', ')}`])
    if (node.record) lines.push(['Record', node.record])
    const pictures = group.flatMap(({ scan, picture }) =>
      picture ? [`runs/${run.id}/${picture}` + (people.size > 1 ? ` (${scan.as})` : '')] : [])
    if (pictures.length) lines.push(['Picture', pictures])
    return { title, lines }
  }

  // The same text can have another place on the page of somebody who sees more there.
  // What one person sees twice stays two warnings.
  const occurrences = new Map<string, number>()
  const groups = Map.groupBy(run.warnings.map(finding), ({ scan, node }) => {
    const { target, ancestry, ...shown } = node
    const key = JSON.stringify([scan.path, scan.status, node.text ? shown : node])
    const here = scan.as + key
    const count = occurrences.get(here) ?? 0
    occurrences.set(here, count + 1)
    return key + count
  })
  const warnings = groups.values().map(accessibility).toArray()
  const errors = (run.errors ?? []).map(item => accessibility([finding(item)]))

  function recordingOf(item: Case, trial?: Proof) {
    // A crash reported separately from a wrong value keeps its check in the history.
    const id = item.check ?? item.previous?.check ?? trial?.reading?.check ?? trial?.trace.check
    return id ? checks.get(id)?.recording : run.recordings.find(r => r.expectation === item.expectation)
  }

  const versions = new Map(run.extensions?.filter(item => item.hash).map(item => [item.name, item.hash]))
  const sentences = new Map(run.sentences?.map(item => [item.check, item]))
  const populated = new Set(run.readings.filter(r => r.state === 'read' && r.value !== '[]').map(r => r.place))
  function sentence(id?: string): Detail[] {
    const item = id && sentences.get(id)
    if (!item) return []
    const conclusion = {
      'was true': 'The rule held on the old build.',
      'was not true': 'The rule failed on the old build.',
      'cannot tell': 'The old build could not settle this.',
      'does not promise this': 'The text does not promise this.',
    }
    const lines: Detail[] = [['Rule', conclusion[item.word] + ' ' + item.because]]
    if ('shown' in item) {
      const observed = Object.values(item.shown).map(key => {
        const reading = readings.get(key)!
        return `${reading.person} at ${reading.place} — ${actual(reading, undefined, false)}`
      })
      lines.push(['Example', observed, 'value'])
    }
    if (item.sources?.length) lines.push(['Source', item.sources.map(s => source(s, run))])
    return lines
  }

  function question({ expectation, restsOn, question }: Run['questions'][number], promise: SavedExpectation) {
    const trial = proofs.get(restsOn[0]!)!
    const id = trial.reading?.check ?? trial.trace.check
    const recording = id ? checks.get(id)?.recording : run.recordings.find(r => r.expectation === expectation)
    const check = id ? checks.get(id)?.check : recording?.checks.find(c => !c.given)
    const lines: Detail[] = [['', question], ...attribution(promise, recording, check, trial)]
    if (promise.sources.length) lines.push(['Promised', promise.sources.map(s => source(s, run))])
    const rule = sentence(check?.id)
    if (rule.length) lines.push(...rule)
    else if (check && (promise.basis === 'skill' || promise.basis === 'rule')) {
      const results = new Set(run.readings.filter(r => r.check === check.id && r.attempt.purpose === 'before').flatMap(r => {
        const proof = proofs.get(r.id)!
        return refused(proof, trial.trace, recording, check) ?? observed(proof, check, false)
      }))
      if (results.size) lines.push(['Old build', [...results], 'value'])
    }
    return { title: recording?.ifBroken ?? promise.says, lines }
  }

  function passingInput(item: Case) {
    const trial = item.restsOn.map(id => proofs.get(id)!).find(p => p.trace.purpose === 'first' || p.trace.purpose === 'again')!
    const recording = recordingOf(item, trial)!
    const check = recording.checks.find(c => c.id === item.check)
    return steps(recording, trial.trace, check ? readingKeys(check) : []).map(line => line.replace(/^\d+\. /, '')).join(' · ')
  }

  function passingTiming(items: Case[]) {
    const notes = new Set<string>()
    let five = false
    for (const item of items) {
      const recording = recordingOf(item, proofs.get(item.restsOn[0]!))
      if (!recording || !recording.steps.some(when)) continue
      if (item.tried === 5 && recording.steps.some(s => when(s) === 'at the same moment')) five = true
      for (const id of item.restsOn) {
        const trace = proofs.get(id)!.trace
        if (trace.purpose !== 'first' && trace.purpose !== 'again') continue
        const note = timings(recording, trace, true)
        if (note) notes.add(note)
      }
    }
    const lines = [...notes].map((note, i) => notes.size === 1 ? note :
      (i ? 'In another, ' : 'In one try, ') + note[0]!.toLowerCase() + note.slice(1))
    if (five) lines.push('Tried five times.')
    return lines.join(' ')
  }

  function pagesRead(recording: Recording, trace: Trace) {
    // An app can stop on the first read before the worker returns anything.
    if (!trace.steps.length && !trace.readings.length) return checksIn(recording, trace.control).flatMap(readingKeys).slice(0, 1)
    return trace.readings.flatMap(id => {
      const reading = readings.get(id)!
      const check = reading.check && checks.get(reading.check)?.check
      const key = check && readingKey(recording, check, reading.person, trace.control)
      const read = key && recording.readings[key]
      return key && read && onPage(read) && read.path ? key : []
    })
  }

  function details(item: Case, promise: SavedExpectation): Detail[] {
    const cited = item.restsOn.map(id => proofs.get(id)!)
    const citedTrial = citedFailure(run, item)
    // An error that came in a control has to be seen in the steps of that control.
    const control = citedTrial?.trace.control
    const candidates = cited.filter(({ trace }) => trace.build === 'after' && trace.purpose !== 'look' && trace.control === control)
    const baseline = [...(item.before ?? []).map(id => proofs.get(id)!), ...cited.filter(p => p.trace.purpose === 'before')]
    // The first old value for this check supplies any types the check left out.
    const original = (id?: string) => baseline.find(p => p.reading?.state === 'read' && p.reading.check === id)?.reading
    const pictured = item.picture?.split('/')[1]
    function failed({ reading, pair, failure, look, trace, command }: Proof) {
      if (!reading) return !!failure || !!command || (!look && !!trace.stop)
      const entry = reading.check && checks.get(reading.check)
      if (!entry) return false
      const { recording, check } = entry
      if (!pair) return compare(check, reading, original(check.id)).result === 'fail'
      const before = originalsFor(recording, check, baseline.flatMap(p => p.pair ? p.pair.values().toArray() : []))
      return compareCheck(check, pair, before).result === 'fail'
    }
    const recording = recordingOf(item, candidates[0])
    const timed = recording?.steps.some(when)
    // A missed release or a check that depends on the winner has no comparable result to show.
    if (timed && item.answer === 'could not check' && !item.failed &&
      (item.reason === 'no way to try it' || item.reason === 'does not fit' && item.tried === undefined)) return []
    const order = item.answer === 'works' && item.previous?.order
    const trial = (timed && citedTrial && proofs.get(citedTrial.id)) ||
      (order && candidates.find(p => releaseOrder(p.trace) === order)) ||
      candidates.find(({ trace }) => trace.id === pictured) || candidates.find(failed) || candidates[0]
    const { trace, failure, reading, command } = trial ?? {}
    const id = item.check ?? reading?.check ?? trace?.check
    const before = original(id)
    const asked = id ? checks.get(id)?.check : undefined
    const check = asked && filledIn(asked, reading?.expected)
    const read = recording && check && recording.readings[check.reading]
    const body = read && 'result' in read && read.field === 'body'
    const page = read && onPage(read) ? read : undefined
    const list = !check?.or && (!!body || (!!read && 'read' in read) || (!!page && 'column' in page && !page.in?.record))
    const people = recording && check?.or ? readingKeys(check).map(key => recording.readings[key]!.as) : undefined
    const comparison = repair(item, trial, check, people, list, before)
    const notes = attribution(promise, recording, check, trial)
    if (read && 'read' in read && reading?.state === 'read' && reading.value === '[]' && !populated.has(reading.place)) {
      notes.push(['', `“${read.read}” returned no rows in this run.`])
    }
    for (const [name, hash] of Object.entries(item.previous?.extensions ?? {})) {
      const now = versions.get(name)
      if (now !== hash) notes.push(['', now ? `The saved case used another version of the extension ${name}.` :
        `The saved case used the extension ${name}, which is unavailable now.`])
    }
    if (item.answer === 'works') {
      const log = trial && appLog(trial)
      if (log?.length) notes.push(['App log', log])
      return [...notes, ...comparison]
    }

    const lines: Detail[] = []
    // A difference in order alone needs both lists, even when their lengths agree.
    const countRows = list && !!(item.missing?.length || item.tooMuch?.length)
    const namedRow = page && (('column' in page && !('file' in page)) || ('role' in page && page.role === 'row' && !page.name))
      && page.in?.record
    function result(proof: Proof) {
      const value = proof.reading
      if (!proof.pair && namedRow && value?.state === 'not there' && !value.reason) {
        return [`No row matches “${value.record}”.`]
      }
      return observed(proof, check, countRows)
    }
    if (trial) {
      const stopped = trace?.stop?.cause === 'extension' || trace?.failures?.some(item => item.kind === 'extension')
      const who = people ? ' for one of ' + people.join(' and ') : ''
      // The promise can be about the very step that a control leaves out.
      if (!stopped) lines.push(['Expected', check && reading ? expected(check, countRows, reading, before) + who : control ? 'No error' : promise.says, 'value'])
      lines.push(['Found', result(trial), 'value'])
      if (command?.lastLines) lines.push(['Last lines', command.lastLines])
      for (const other of trace?.commands ?? []) {
        if (other === command) continue
        lines.push(['Command', commandResult(other)])
        if (other.lastLines) lines.push(['Last lines', other.lastLines])
      }
      const log = appLog(trial)
      if (log.length) lines.push(['App log', log])
      if (failure?.kind === 'exit' && failure.lastLines.length) lines.push(['Last lines', failure.lastLines])
      if (failure?.kind === 'empty page') lines.push(['Errors', failure.scriptErrors])
      for (const r of trial.pair?.values() ?? [reading]) if (r?.blockedBy) lines.push(['Blocked by', r.blockedBy])
    }
    const compared = body && countRows && check && reading ? compare(check, reading, before) : undefined
    const { missing, tooMuch } = compared?.rows && isDeepStrictEqual(compared.missing, item.missing ?? []) &&
      isDeepStrictEqual(compared.tooMuch, item.tooMuch ?? []) ? compared.rows : item
    if (missing?.length) lines.push(['Missing', missing.map(value => JSON.stringify(value)), 'value'])
    if (tooMuch?.length) lines.push(['Extra', tooMuch.map(value => JSON.stringify(value)), 'value'])
    lines.push(...notes)
    if (promise.sources.length) lines.push(['Promised', promise.sources.map(value => source(value, run))])
    if (trace && recording) {
      // Other pages are only opened after the last step, which an error in the background does not prevent.
      const keys = trial?.pair ? trial.pair.keys().toArray() : check && reading && reading.state !== 'not read' ? [check.reading] :
        failure && failure.step === trace.steps.at(-1)?.number ? pagesRead(recording, trace) : []
      lines.push(['Steps', steps(recording, trace, keys, command?.step ?? failure?.step)])
    }
    if (item.tried) lines.push(['Seen', `${item.seen ?? item.failed} of ${item.tried} times` + (control ? ' ' + control : '')])
    const old = new Set(baseline.flatMap(proof => {
      const timing = recording && timings(recording, proof.trace)
      const refusal = refused(proof, trace, recording, check)
      const values = refusal ? [refusal] : result(proof)
      const shown = timing ? [timing + ' ' + values.join(' ')] : values
      if (refusal) return shown
      for (const cmd of proof.trace.commands ?? []) {
        if (cmd !== proof.command) shown.push(commandResult(cmd))
        if (cmd.lastLines) shown.push(cmd.lastLines)
      }
      for (const log of appLog(proof)) shown.push('App log — ' + log)
      return shown
    }))
    if (!old.size) {
      // The old build lacks what the change adds, so its attempt ended without a reading.
      const attempts = run.attempts.filter(t => t.build === 'before' && t.purpose !== 'look' && t.control === control && t.expectation === item.expectation &&
        (!t.check || recording?.checks.some(c => c.id === t.check)))
      for (const { result } of attempts.flatMap(t => t.steps)) if (result.outcome === 'not sent') old.add(result.because)
    }
    if (old.size) lines.push(['Old build', [...old], 'value'])
    lines.push(...sentence(id))
    if (item.picture) lines.push(['Picture', `runs/${run.id}/${item.picture}`])
    for (const r of trial?.pair?.values() ?? [reading]) {
      for (const name of r?.kept ?? []) {
        if (!/\.(?:png|jpe?g|webp)$/i.test(name)) lines.push(['File', `runs/${run.id}/files/${r!.attempt.id}/${name}`])
      }
    }
    if (item.limitation) lines.push(['Comparison', item.limitation])
    return [...lines, ...comparison]
  }

  function oldBug(item: Case) {
    const trial = proofs.get(item.restsOn[0]!)
    const promise = run.expectations.find(p => p.id === item.expectation)!
    return attribution(promise, recordingOf(item, trial), item.check ? checks.get(item.check)?.check : undefined, trial)
  }

  return { warnings, errors, details, proofs, passingTiming, passingInput, question, oldBug }
}
