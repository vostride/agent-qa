import type { Run, SavedSkill } from '@vostride/protocol/facts'
import { literal } from '../plain.ts'

export const range = ({ line, through }: { line: number, through: number }) => line === through ? String(line) : `${line}-${through}`
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`

function skills(items: SavedSkill[]) {
  const lines: string[] = []
  let others = 0
  for (const [file, versions] of Map.groupBy(items, item => item.file)) {
    const opened = versions.some(item => item.opened || item.uses?.length)
    if (!opened) others++
    if (!opened && !versions.some(item => item.manual || item.change || item.problem)) continue
    const labels = new Set<string>()
    const uses = new Set<string>()
    for (const item of versions) {
      if (item.opened || item.uses?.length) labels.add(`opened the version from ${item.side} the change`)
      if (item.manual) labels.add('for people only')
      if (item.change) labels.add(item.change)
      if (item.problem) labels.add(item.problem)
      for (const use of item.uses ?? []) {
        const label = use.line === use.through ? 'Line' : 'Lines'
        uses.add(`${label} ${range(use)}  ${use.action}${use.reason ? ' — ' + use.reason : ''}`)
      }
    }
    lines.push(`  ${file} (${[...labels].join(', ')})`, ...uses.values().map(use => '    ' + use))
  }
  if (others) lines.push(`  ${count(others, 'other skill')} not opened.`)
  return lines
}

export function extensions(run: Run) {
  const lines: string[] = []
  if (run.skills?.length) lines.push('Skills', ...skills(run.skills))
  if (run.extensions?.length) lines.push('Extensions')
  for (const item of run.extensions ?? []) {
    const labels: string[] = []
    if (item.change) labels.push(item.change)
    if (item.hash) labels.push(`version from ${item.side} the change`)
    else if (item.side === 'after' && !item.problem) labels.push('preview only')
    if (item.side === 'after' && !item.problem) labels.push('loads')
    const problem = item.problem
    if (problem) labels.push(run.notices?.some(n => n.includes(problem)) ? 'unavailable' : problem)
    const note = labels.length ? ` (${labels.join(', ')})` : ''
    const origin = item.origin === 'built-in' ? 'built-in' : 'from ' + item.origin
    lines.push(`  ${item.name} ${origin}${note}`)
    if (item.offers?.length) lines.push('    Offers ' + item.offers.join(', '))
    if (item.addresses?.length) lines.push('    Asks to contact ' + item.addresses.join(', '))
  }
  if (run.searches?.length) lines.push('Searches')
  for (const search of run.searches ?? []) {
    lines.push(`  ${search.search} by ${search.extension} — ${count(search.starts, 'start')}, ${count(search.requests, 'request')}`)
    if (search.tried) lines.push('    Tried ' + search.tried)
    lines.push(`    Found ${search.found}, replayed ${search.played}, left to try ${search.unplayed}.`)
    for (const reason of search.refused ?? []) lines.push('    Could not replay — ' + reason)
    for (const title of search.unseen ?? []) lines.push('    Not reproduced — ' + title)
    if (search.problem) lines.push('    Search failed — ' + search.problem)
  }
  return lines.map(literal)
}
