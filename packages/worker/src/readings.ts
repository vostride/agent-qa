import type { Look, PageNode } from '@vostride/engine/context'
import { inScope, nodes, noRow, scope } from '@vostride/engine/scope'
import { parseData, type AppRead } from '@vostride/protocol/cases'
import { hasFailedResource, type StepResult } from '@vostride/protocol/worker'
import { emptyList, incomplete, many, missing, pageProblem, placeMissing, read, refused, unread, type Problem, type Selection } from './readings/common.ts'
import { rowProblem, tableColumns } from './readings/rows.ts'

export type { Selection } from './readings/common.ts'
export { cellFor, columns, created, linkFor, rowsBefore, type Creation } from './readings/rows.ts'

type Role = Extract<AppRead, { role: string }>
type Term = Extract<AppRead, { term: string }>
type Result = Extract<AppRead, { result: string }>
export type SavedResult = { as: string; tab?: string; result: StepResult; body?: Uint8Array; dialogForCheck?: StepResult['dialog'] }

// A longer page would fill the answers to every session that reads it.
const longest = 25_000

function isJSON(text: string) {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

function fromResult(reading: Result, saved?: SavedResult): Selection {
  if (!saved || reading.as !== saved.as || (reading.tab ?? 'main') !== (saved.tab ?? 'main')) {
    return unread('There is no such step result for this person and tab.')
  }
  const { result, body } = saved
  if (result.outcome !== 'done') return unread(result.because)
  if (reading.field !== 'body') {
    const value = reading.field === 'dialog' ? saved.dialogForCheck ?? result.dialog : result[reading.field]
    if (value !== undefined) return read(value)
    return reading.field === 'dialog' ? missing() : unread('The step did not record this field.')
  }
  if (!body) return unread('The reply body was not saved.')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch {
    return unread('The reply is not UTF-8.')
  }
  // Such as the page that refuses a form
  if (reading.pointer === undefined && !isJSON(text)) {
    return text.length > longest ? unread('The reply is no JSON and has more than 25,000 characters.') : read(text)
  }

  let value: unknown
  try {
    // Reject repeated keys before selecting one of them. Preserve the original numeric tokens.
    parseData(text)
    if (!reading.pointer) return { state: 'read', value: text }
    value = JSON.parse(text, (_, part, context) => typeof part === 'number' ? JSON.rawJSON(context.source!) : part)
  } catch {
    return unread('The reply is not unambiguous JSON.')
  }
  for (const part of reading.pointer.slice(1).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
    if (!value || typeof value !== 'object' || JSON.isRawJSON(value)
      || (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key)) || !Object.hasOwn(value, key)) {
      return result.status && result.status >= 400 ? refused('The error reply lacks this field.') : missing()
    }
    value = (value as Record<string, unknown>)[key]
  }
  return read(value)
}

const entries = new Set(['listitem', 'row', 'article', 'treeitem'])

function absent(page: Look, reading: Role | Term, row?: PageNode): Problem {
  const { heading, record } = reading.in ?? {}
  if (!reading.in) return missing()
  if (row) return missing(record)
  const all = nodes(page.tree).toArray()
  const entry = 'role' in reading && entries.has(reading.role)
  if (heading) {
    const anchors = all.filter(node => node.role === 'heading' && node.name === heading)
    if (!anchors.length) return placeMissing(page, 'The requested heading was not found.')
    if (record && anchors.some(node => node.headings.includes(record))) return missing(record)
    if (anchors.length > 1 && (!record || entry)) return many
  }
  // An entry is itself the target. A control inside an entry requires that entry to be present.
  if (entry) return missing(heading)
  if (record && !all.some(node => inScope(node, heading, record, true))) {
    return placeMissing(page, noRow(record))
  }
  return missing(record ?? heading)
}

// A paragraph or a message has no name of its own. look shows its text in the same place.
function named(node: PageNode, name: string) {
  return node.name === name || (!node.name && node.text === name)
}

// The worker can check clickability on these same nodes, including their row, URL and headings.
// One element goes by its nearest heading first. A list, or an absence, also covers the smaller headings below it.
export function targets(page: Look, reading: Role, below = !!reading.all): PageNode[] | Problem {
  const { heading, record } = reading.in ?? {}
  const place = scope(page.tree, reading.in, below)
  if (place.because !== undefined) return pageProblem(page, reading.path) ?? { ...many, reason: place.because }
  const found = nodes(page.tree).filter(node => {
    if (node.role !== reading.role || (reading.name !== undefined && !named(node, reading.name))) return false
    // A list entry can have a heading or timestamp beside the paragraph identifying the entry.
    if (!place.row && node.role === 'listitem' && record && node.children.some(child => child.text === record)) {
      return inScope(node, heading, undefined, below)
    }
    return place.matches(node)
  }).toArray()
  if (!found.length && !below) return targets(page, reading, true)
  const message = !reading.all && !reading.field && found.length === 1 && !!found[0]!.text
    && (reading.role === 'status' || reading.role === 'alert')
  const problem = pageProblem(page, reading.path, message)
  if (problem) return problem
  if ((!found.length || reading.all) && ['row', 'cell', 'rowheader', 'columnheader', 'gridcell'].includes(reading.role)) {
    const issue = rowProblem(page, reading.in, found.length > 0)
    if (issue) return issue
  }
  if (!found.length) {
    const result = absent(page, reading, place.row)
    if (result.state !== 'not there') return result
    if (hasFailedResource(page)) return reading.all ? emptyList : incomplete
    if (!reading.all) return result
  }
  if (!reading.all && found.length > 1) return many
  return found
}

function term(page: Look, reading: Term, below = false): Selection {
  const place = scope(page.tree, reading.in, below)
  if (place.because !== undefined) return { ...many, reason: place.because }
  const definitions: string[] = []
  for (const siblings of Iterator.concat([page.tree], nodes(page.tree).map(node => node.children))) {
    for (const [i, node] of siblings.entries()) {
      if (node.role !== 'term' || node.text !== reading.term || !place.matches(node)) continue
      const next = siblings[i + 1]
      if (next?.role !== 'definition') return unread('The term has no definition beside it.')
      if (siblings[i + 2]?.role === 'definition') return many
      definitions.push(next.text)
    }
  }
  if (!definitions.length) {
    if (!below) return term(page, reading, true)
    const result = absent(page, reading, place.row)
    return result.state === 'not there' && hasFailedResource(page) ? incomplete : result
  }
  return definitions.length === 1 ? read(definitions[0]) : many
}

function lines(page: Look, heading?: string): Selection {
  const visible = (values: string[]) => !values.length && hasFailedResource(page) ? emptyList : read(values)
  if (!heading) return visible(page.lines)
  const tree = nodes(page.tree).toArray()
  const anchors = tree.filter(node => node.role === 'heading' && node.name === heading)
  if (!anchors.length) return placeMissing(page, 'The requested heading was not found.')
  if (anchors.length > 1) return many
  const start = anchors[0]!
  const container = tree.findLast(node => node.lines && nodes(node.children).some(child => child === start))
  const rendered = container?.lines ?? page.lines
  const all = container ? nodes(container.children).toArray() : tree
  // Find the boundaries in rendered text, keeping line breaks, spaces and table cells as seen.
  const normalize = (line: string) => line.trim().replaceAll(/\s+/g, ' ')
  const normalized = rendered.map(normalize)
  const printed = (node: PageNode) => node.lines?.map(normalize) ?? [node.text || node.name]
  const end = all.slice(all.indexOf(start) + 1).find(node => !node.headings.includes(heading)
    && (node.role === 'heading' || (!node.children.length && printed(node).some(Boolean))))
  function position(target: PageNode) {
    const parts = printed(target)
    const text = parts[0]
    if (!text) return -1
    const [match, other] = normalized.keys().filter(i => parts.every((part, j) => normalized[i + j] === part)).take(2)
    if (match === undefined) return -1
    if (other === undefined) {
      if (target.role === 'heading' && target.lines) return match
      if (!all.some(node => node !== target && !node.children.length && printed(node).includes(text))) return match
    }
    if (parts.length > 1) return -1
    // Links can share a line. An editor can repeat the title on several lines.
    let count = 0
    let before = 0
    for (const node of all) {
      if (node === target) before = count
      if (node.children.length || node.role === 'img') continue
      for (const line of printed(node)) if (line.includes(text)) count++
    }
    const places = normalized.keys().filter(i => normalized[i]!.includes(text)).toArray()
    if (places.length !== count) return -1
    const i = places[before]
    return i !== undefined && normalized[i] === text ? i : -1
  }
  const first = position(start)
  const after = first + (start.lines?.length ?? 1)
  const last = end ? position(end) : rendered.length
  if (first < 0 || last < after) return unread('Could not locate the heading boundaries in the rendered text.')
  return visible(rendered.slice(after, last))
}

export function select(reading: AppRead, source: Look | ReadonlyMap<string, SavedResult>): Selection {
  if ('result' in reading) return fromResult(reading, 'get' in source ? source.get(reading.result) : undefined)
  if (!('tree' in source)) return unread('No page was supplied.')
  if ('file' in reading) return unread('Read the columns of the downloaded file.')
  if ('column' in reading) return tableColumns(source, reading)
  if ('role' in reading) {
    const found = targets(source, reading)
    if (!Array.isArray(found)) return found
    if (reading.field === 'clickable') return unread('Clickability must be checked in the live tab.')
    const values = found.map(node => node.value ?? node.checked ?? node.text)
    return read(reading.all ? values : values[0])
  }
  const problem = pageProblem(source, reading.path)
  if (problem) return problem
  return 'term' in reading ? term(source, reading) : lines(source, reading.in?.heading)
}
