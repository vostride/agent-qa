import type { Accessibility, Gap, Run, Scan, Violation } from '@vostride/protocol/facts'
import { samePage, scans } from '@vostride/protocol/scans'

function anchor({ rule, target, ancestry }: Violation) {
  return JSON.stringify([rule, target, ancestry])
}

function element(node: Violation, shared: Set<string>) {
  const { rule, target, text, record, ancestry } = node
  const selector = target.at(-1)!
  const direct = anchor(node)
  // A named control can move inside its entry. Numbered IDs can follow the
  // row position instead of the entry when a list is sorted.
  if (/^#[^ >]+$/.test(selector)) {
    if (!ancestry) return direct
    if (!/\d/.test(selector)) return JSON.stringify([rule, target, record])
  }
  if (!record && !selector.includes(':nth-') && shared.has(direct)) return direct
  // Without a label, the position can be all that distinguishes two buttons.
  let shape = ancestry ?? selector
  if (!ancestry || (!record && text)) shape = shape.replaceAll(/:nth-(child|of-type)\(\d+\)/g, '')
  return JSON.stringify([rule, target.slice(0, -1), shape, record, text])
}

// Two identical labels on the same page still represent two elements. Count them
// within one scan, never across repeated visits to it.
function elements(scan: Scan, shared: Set<string>) {
  if (scan.state !== 'complete') return []
  const counts = new Map<string, number>()
  return scan.violations.map(node => {
    const key = element(node, shared)
    const count = counts.get(key) ?? 0
    counts.set(key, count + 1)
    return key + count
  })
}

type Facts = Pick<Run, 'attempts' | 'readings' | 'recordings'>

function compare(facts: Facts) {
  const pages = scans(facts).toArray().toSorted((a, b) => {
    const left = a.scan.id ?? ''
    const right = b.scan.id ?? ''
    return left === right ? 0 : left < right ? -1 : 1
  })
  const before = Map.groupBy(pages.filter(p => p.trace.build === 'before'), p => p.point)
  const found = new Map<string, Accessibility>()
  const gaps = new Map<string, Gap>()
  const open = new Set<string>()

  for (const page of pages) {
    const { trace, scan } = page
    if (trace.build !== 'after') continue
    const path = page.path.map((part, i) => page.bindings[i] ? [page.bindings[i]] : part)
    function gap(details: string) {
      gaps.set(JSON.stringify([scan.as, path, details]), {
        reason: 'cannot be read', details, untried: [`Accessibility on ${scan.path} as ${scan.as}`],
        remedy: 'Repeat the same steps on both builds and check the page again.',
      })
    }
    if (scan.state !== 'complete') {
      if (scan.state === 'failed') gap(scan.reason)
      continue
    }
    if (!scan.violations.length) continue
    const matches = before.get(page.point)?.filter(old => samePage(old, page)) ?? []
    const baseline = matches.find(p => p.scan.id && p.scan.state === 'complete') ??
      matches.find(p => p.scan.id && p.scan.state === 'absent')
    if (!scan.id || !baseline) {
      open.add(trace.id)
      const failed = matches.find(p => p.scan.state === 'failed')?.scan
      gap(failed?.state === 'failed' ? 'The old page could not be checked. ' + failed.reason : 'No matching scan was saved.')
      continue
    }
    const prior = matches.map(p => p.scan).filter(s => s.state === 'complete')
    const selectors = new Set(prior.values().flatMap(s => s.violations.map(anchor)))
    const shared = selectors.intersection(new Set(scan.violations.map(anchor)))
    const old = new Set(prior.values().flatMap(s => elements(s, shared)))
    const name = page.kept?.find(file => /\.(?:png|jpe?g|webp)$/i.test(file))
    const picture = name && 'files/' + trace.id + '/' + name
    for (const [violation, key] of elements(scan, shared).entries()) {
      if (old.has(key)) continue
      const issue = JSON.stringify([scan.as, path, key])
      if (found.has(issue) && (!picture || found.get(issue)?.picture)) continue
      found.set(issue, { scan: scan.id, violation, before: baseline.scan.id!, ...(picture && { picture }) })
    }
  }
  return { found, gaps, open }
}

export function introduced(facts: Facts) {
  const { found, gaps } = compare(facts)
  return { introduced: found.values().toArray(), gaps: gaps.values().toArray() }
}

// Replay a visit on the old build only if a violation still needs a baseline.
export const uncompared = (facts: Facts) => compare(facts).open
