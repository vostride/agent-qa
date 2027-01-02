import { isDeepStrictEqual, styleText } from 'node:util'
import type { Answer, Stop } from '@vostride/protocol/base'
import type { Case, Gap, Progress, Run } from '@vostride/protocol/facts'
import { literal, visibleSpaces } from './plain.ts'
import { evidence, type Detail } from './report/evidence.ts'
import { extensions } from './report/extensions.ts'

const colours = {
  broken: 'red', works: 'green', 'could not check': 'yellow', 'nothing to check': 'green',
  warning: 'yellow', 'nobody said': 'yellow', question: 'yellow', 'old bug': 'gray', intended: 'gray',
} as const
const codes = { works: 0, 'nothing to check': 0, broken: 1, 'could not check': 2 }

export const exitCode = (answer?: Answer) => answer === undefined ? 3 : codes[answer]

// An exception can quote private input or part of a damaged event.
function saveProblem(cause: unknown) {
  switch ((cause as NodeJS.ErrnoException | undefined)?.code) {
    case 'ENOSPC':
    case 'EDQUOT': return 'There is no space left for the result. Free disk space or increase the storage quota.'
    case 'EFBIG': return 'The result exceeds the file size limit. Increase the limit or use a different disk.'
    case 'EACCES':
    case 'EPERM':
    case 'EROFS': return 'The run folder is not writable. Check its permissions and the file system.'
    case 'EEXIST': return 'A file already exists where the result needs to be saved. Leave it in place.'
    default: return 'The result or its evidence could not be written or verified. Check disk space and permissions.'
  }
}

export function unsaved(cause: unknown) {
  return [
    coloured('could not check', 'COULD NOT CHECK') + '  The verification result was not saved',
    '',
    ...print(entry('could not check', 'Findings so far are provisional. Do not use this run as "earlier".', [
      ['Missing', saveProblem(cause)], ['You can', 'Run the verification again to get a saved result.'],
    ]), 8),
  ].join('\n')
}

const steps = {
  ready: 'Both builds are running',
  again: 'The new build did not start. Both are started once more',
  done: 'Done',
}

export function progress(event: Progress) {
  const seconds = Math.floor(event.elapsedMs / 1000)
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}  `
  switch (event.kind) {
    case 'promises': return time + `${event.count} ${event.count === 1 ? 'promise' : 'promises'} to check`
    case 'checking': return time + 'Being checked: ' + literal(event.title)
    case 'broken': return time + 'Broken so far: ' + literal(event.title)
    default: return time + steps[event.kind]
  }
}

function duration(elapsedMs: number) {
  const seconds = Math.ceil(elapsedMs / 1000)
  if (seconds < 60) return `${seconds} s`
  return `${Math.floor(seconds / 60)} min` + (seconds % 60 ? ` ${seconds % 60} s` : '')
}

const typed = (command: string[]) => command.map((word) => (/^[\w./:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`)).join(' ')

type Label = keyof typeof colours
const coloured = (answer: Label, text: string) => styleText(['bold', colours[answer]], text)

type Entry = { answer: Label, label: string, title: string, lines: Detail[] }

function entry(answer: Exclude<Label, 'nothing to check'>, title: string, lines: Detail[] = []): Entry[] {
  return [{ answer, label: answer === 'could not check' ? 'open' : answer, title, lines }]
}

// Several checks of a promise can have the same to say.
const unique = (lines: Detail[]) => lines.filter((line, i) => lines.findIndex(l => isDeepStrictEqual(l, line)) === i)

const split = (text: string) => text.split(/\r?\n/)

// Words and logs keep their lines. Indented, none of them can pass for a verdict.
function print(entries: Entry[], width: number) {
  return entries.flatMap(({ answer, label, title, lines }) => [
    coloured(answer, label) + ' '.repeat(width - label.length) + literal(title),
    ...lines.flatMap(([name, text, kind]) => [text].flat().flatMap(split).map((line, i) =>
      ' '.repeat(width) + (name ? (i ? '' : name).padEnd(11) : '') + literal(kind === 'value' ? visibleSpaces(line) : line))),
  ])
}

function printed(stops: Stop[], label = 'Last lines') {
  // What goes to stdout and to stderr can change places
  const different = Map.groupBy(stops, ({ lastLines }) => lastLines.toSorted().join('\n'))
  return different
    .values()
    .map(([stop], index): Detail => [index ? '2nd time' : label, stop!.lastLines.length ? stop!.lastLines : 'It printed nothing.'])
    .toArray()
}

function whatStarted({ startup, probes = [], id, seed, seeds }: Run) {
  if (!startup) return []
  if (startup.answer === 'works') return entry('works', probes.some(({ data }) => data) ? 'Both builds start empty and with the old data' : 'Both builds start')
  const stops = probes.flatMap(({ stop }) => (stop && startup.restsOn.includes(stop.id) ? stop : []))
  if (startup.answer === 'could not check' && stops.some(s => s.cause === 'extension')) {
    return entry(startup.answer, startup.title, [['Found', startup.details], ['You can', startup.remedy]])
  }
  const { before, after } = Object.groupBy(stops, ({ build }) => build)
  const first = before?.[0] ?? stops[0]!
  const seeded = probes.some(({ stop, data }) => stop?.id === first.id && data === 'seed')
  const actions = [`Start runs/${id}/builds/${first.build} with: ${typed(first.command)}`]
  if (seeded) {
    if (seeds && Object.keys(seeds).length) actions.unshift(`Restore the archives in runs/${id}/seeds into /service in the corresponding service containers.`)
    if (seed) actions.unshift(`Restore runs/${id}/seed.tar into /var/tmp in the container.`)
  }
  if (!seeded && first.stage === 'data') actions.push('Stop the app and save /var/tmp/data if present, along with each service’s /service folder.')
  if (first.stage === 'page') actions.push('Open http://127.0.0.1:8080/')
  const step: Detail = ['Steps', actions.map((text, index) => `${index + 1}. ${text}`)]
  if (startup.answer === 'could not check') {
    const lines = before && after ? [...printed(before, 'Old build'), ...printed(after, 'New build')] : printed(stops)
    return entry(startup.answer, startup.title, [['Found', startup.details], ...lines, step, ['You can', startup.remedy]])
  }
  return entry(startup.answer, startup.title, [
    ['Expected', 'It starts, as the old build does'],
    ['Found', startup.details],
    ...printed(stops),
    step,
    ['Seen', `${startup.failed} of ${startup.tried} times. The old build starts.`],
  ])
}

function gapTitle(gap: Gap) {
  const title = gap.untried.join(', ') || gap.reason
  return title.charAt(0).toUpperCase() + title.slice(1)
}

function outstanding(title: string, pending: Extract<Case, { answer: 'could not check' }>[], gaps: Gap[], shown: Detail[]) {
  const lines: Detail[] = []
  // An extension's own error can explain both what happened and why the check is open.
  const found = new Set(shown.flatMap(([label, text]) => label === 'Found' ? text : []))
  const reasons = new Set([...pending, ...gaps].map(item => item.details)).difference(found)
  const remedies = new Set([...pending, ...gaps].flatMap(item => item.remedy ?? []))
  const untried = new Set(gaps.flatMap(item => item.untried))
  untried.delete(title)
  if (untried.size) lines.push(['Untried', [...untried]])
  if (reasons.size) lines.push(['Missing', [...reasons]])
  lines.push(['You can', remedies.size ? [...remedies] : 'Try this check by hand.'])
  return lines
}

export function render(run: Run) {
  const { warnings: findings, errors, details, proofs, passingTiming, passingInput, question, oldBug } = evidence(run)
  const promises = new Map(run.expectations.map(e => [e.id, e]))
  const broken: Entry[] = []
  const background = new Map<string, Detail[]>()
  function addBug(title: string) {
    const lines: Detail[] = []
    broken.push(...entry('broken', title, lines))
    return lines
  }
  const open: Entry[] = []
  const successes = new Map<string, Case[]>()
  if (run.startup?.answer === 'broken') broken.push(...whatStarted(run))
  const cases = Map.groupBy(run.cases, item => item.expectation)
  // A sentence that fails for one input holds only for the others, also if the old build fails in the same way.
  const failed = new Set([...run.cases.filter(item => item.answer === 'broken'), ...run.oldBugs, ...run.questions]
    .map(item => promises.get(item.expectation)!.says))
  const gaps = Map.groupBy(run.gaps, gap => gap.expectation)
  for (const gap of gaps.get(undefined) ?? []) {
    open.push(...entry('could not check', gapTitle(gap), [['Missing', gap.details], ['You can', gap.remedy]]))
  }
  for (const promise of run.expectations) {
    const results = cases.get(promise.id) ?? []
    const missing = gaps.get(promise.id) ?? []
    const bugs = results.filter(item => item.answer === 'broken')
    const pending = results.filter(item => item.answer === 'could not check')
    const passing = results.filter(item => item.answer === 'works')
    for (const bug of bugs) {
      const failure = proofs.get(bug.restsOn[0]!)?.failure
      const lines = bug.old && failure?.kind === 'response' && failure.background
        ? background.getOrInsertComputed(bug.title, addBug) : addBug(bug.title)
      lines.push(...details(bug, promise))
    }
    if (missing.length || pending.length) {
      // When one extension stops the attempt, every unfinished check points to the same error.
      // Checks that never began can have the same to say.
      const groups = Map.groupBy(pending, item => !item.restsOn.length ? JSON.stringify(details(item, promise)) : item.restsOn.find(id => {
        const proof = proofs.get(id)
        return proof?.failure?.kind === 'extension' || proof?.trace.stop?.cause === 'extension'
      }) ?? item)
      const lines = groups.values().flatMap(([item]) => details(item!, promise)).toArray()
      // What passes here matters only for a repair, because the promise itself is still open.
      const comparisons = unique(passing.filter(item => item.previous).flatMap(item => details(item, promise)))
      const timing = passingTiming(passing)
      if (timing) comparisons.push(['Passed', timing])
      open.push(...entry('could not check', promise.says, [...lines, ...outstanding(promise.says, pending, missing, lines), ...comparisons]))
    } else if (passing.length && !bugs.length) {
      // The same words can hold for several people and places.
      for (const item of passing) {
        const title = failed.has(promise.says) ? passingInput(item) : promise.says
        successes.getOrInsert(title, []).push(item)
      }
    }
  }
  const works = successes.entries().flatMap(([title, items]) => {
    const comparisons = unique(items.flatMap(item => details(item, promises.get(item.expectation)!)))
    const unproved = items.filter(item => (item.control ?? item.previous?.control) === 'on an empty reading')
    if (unproved.length) {
      const which = unproved.length === items.length ? 'this check' : `${unproved.length} of these ${items.length} checks`
      const when = unproved.some(item => item.failing || item.previous?.failed) ? ' in this run' : ''
      comparisons.push(['', `This works, and nobody has seen ${which} fail${when}.`])
    }
    const timing = passingTiming(items)
    if (timing) {
      const last = comparisons.at(-1)
      if (last && !last[0] && typeof last[1] === 'string') last[1] += (/[.!?]$/.test(last[1]) ? ' ' : '. ') + timing
      else title += (/[.!?]$/.test(title) ? ' ' : '. ') + timing
    }
    return entry('works', title, comparisons)
  }).toArray()
  for (const { title, lines } of errors) broken.push(...entry('broken', title, lines))
  const warnings = findings.flatMap(({ title, lines }) => entry('warning', title, lines))
  const questions = run.questions.flatMap(item => {
    const promise = promises.get(item.expectation)!
    const { title, lines } = question(item, promise)
    return entry(promise.basis === 'skill' || promise.basis === 'rule' ? 'question' : 'nobody said', title, lines)
  })
  if (run.stop && !run.gaps.some(gap => gap.reason === run.stop) &&
    !run.cases.some(item => item.answer === 'could not check' && item.reason === run.stop)) {
    open.push(...entry('could not check', run.stop === 'stopped' ? 'Verification stopped' : 'Time ran out', [['You can', 'Run the verification again.']]))
  }
  if (run.startup?.answer === 'could not check') open.push(...whatStarted(run))
  if (run.startup?.answer === 'works') works.push(...whatStarted(run))

  const old = run.oldBugs.flatMap(item => entry('old bug', item.title ?? promises.get(item.expectation)!.says, oldBug(item)))
  const decisions = run.decisions.flatMap(item => entry('intended', item.title, [['', `“${item.words}”`]]))
  const omissions = new Set(run.omissions)
  for (const { says, reason } of run.exclusions ?? []) {
    omissions.delete(says)
    omissions.add(`${says} (${reason})`)
  }
  omissions.add('how it looks')
  const checked = [...broken, ...warnings, ...questions, ...open, ...works]
  const width = Math.max(8, ...[...checked, ...old, ...decisions].map(({ label }) => label.length + 1))
  const body = print(checked, width)
  if (run.answer === 'nothing to check' && run.coverage?.because) body.push(literal(run.coverage.because))
  const request = run.request?.trim() && `“${split(run.request.trim()).map(literal).join('\n' + ' '.repeat(8))}”`
  if (body.length) body.push('')
  if (request && !body.some(line => line.includes(request))) body.push(`Request ${request}`)
  return [
    `${coloured(run.answer, run.answer.toUpperCase())}  ${literal(run.title)}`,
    ...new Set(run.notices).values().map(text => '  ' + literal(text)),
    '',
    ...body,
    ...print([...old, ...decisions], width),
    ...extensions(run),
    `Not checked: ${[...omissions].map(literal).join('\n' + ' '.repeat(13))}`,
    `Everything it did: runs/${run.id} · ${duration(run.elapsedMs)}`,
  ].join('\n')
}
