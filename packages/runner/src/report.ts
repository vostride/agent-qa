import { styleText } from 'node:util'
import type { Answer, Stop } from '@vostride/protocol/base'
import { plain } from './plain.ts'
import type { Run } from './store.ts'

const colours = { broken: 'red', works: 'green', 'could not check': 'yellow', 'nothing to check': 'green' } as const
const codes = { works: 0, 'nothing to check': 0, broken: 1, 'could not check': 2 }

export const exitCode = (answer: Answer) => codes[answer]

const steps = {
  ready: 'Both builds are running',
  again: 'The new build did not start. Both are started once more',
  done: 'Done',
}

export function progress({ kind, elapsedMs }: { kind: keyof typeof steps; elapsedMs: number }) {
  const seconds = Math.floor(elapsedMs / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}  ${steps[kind]}`
}

function duration(elapsedMs: number) {
  const seconds = Math.ceil(elapsedMs / 1000)
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`
}

const typed = (command: string[]) => command.map((word) => (/^[\w./:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`)).join(' ')

const coloured = (answer: Answer, text: string) => styleText(['bold', colours[answer]], text)

function entry(answer: Answer, title: string, lines: [string, string][]) {
  const label = answer === 'could not check' ? 'open' : answer
  return [
    `${coloured(answer, label)}${' '.repeat(8 - label.length)}${plain(title)}`,
    ...lines.map(([name, text]) => `        ${name.padEnd(11)}${plain(text).replaceAll(/\n(?=.)/g, `\n${' '.repeat(19)}`)}`),
  ]
}

function printed(stops: Stop[], label = 'Last lines') {
  // What goes to stdout and to stderr can change places
  const different = Map.groupBy(stops, ({ lastLines }) => lastLines.toSorted().join('\n'))
  return different
    .values()
    .map(([stop], index): [string, string] => [index ? '2nd time' : label, stop!.lastLines.join('\n') || 'It printed nothing.'])
    .toArray()
}

function whatStarted({ startup, probes = [], id }: Run) {
  if (!startup) return []
  if (startup.answer === 'works') return entry('works', 'Both builds start', [])
  const stops = probes.flatMap(({ stop }) => (stop && startup.restsOn.includes(stop.id) ? stop : []))
  const { before, after } = Object.groupBy(stops, ({ build }) => build)
  const first = before?.[0] ?? stops[0]!
  const open = first.stage === 'page' ? '\n2. Open http://127.0.0.1:8080/' : ''
  const step: [string, string] = ['Steps', `1. Start runs/${id}/builds/${first.build} with: ${typed(first.command)}${open}`]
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

export function render(run: Run) {
  const gaps = run.gaps.flatMap(({ untried, details, remedy }) => {
    const title = untried.join(', ')
    return entry('could not check', title.charAt(0).toUpperCase() + title.slice(1), [['Missing', details], ['You can', remedy]])
  })
  return [
    `${coloured(run.answer, run.answer.toUpperCase())}  ${plain(run.title)}`,
    '',
    ...gaps,
    ...whatStarted(run),
    '',
    `Not checked: ${run.omissions.join(', ')}`,
    `Everything it did: runs/${run.id} · ${duration(run.elapsedMs)}`,
  ].join('\n')
}
