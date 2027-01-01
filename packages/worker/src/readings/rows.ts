import type { Look, PageNode } from '@vostride/engine/context'
import { inScope, nodes, noRow, outline, scope } from '@vostride/engine/scope'
import type { AppRead, AppStep } from '@vostride/protocol/cases'
import { failedOn, hasFailedResource } from '@vostride/protocol/worker'
import { CsvError, parse } from 'csv-parse/sync'
import { emptyList, incomplete, many, missing, notFound, pageProblem, placeMissing, read, unread, type Problem, type Selection } from './common.ts'

type Columns = Extract<AppRead, { column: unknown }>
type FileRead = Extract<AppRead, { file: string }>
type Click = Extract<AppStep, { do: 'click' }>
type Table = { node: PageNode; headers: string[]; rows: PageNode[]; selected?: PageNode }
// The clicked table, the page before the click, the key of the clicked row and those of the other rows.
type Source = { table: PageNode; before: Look; originalKey?: string; others: Set<string> }

function names({ column }: Columns) {
  return typeof column === 'string' ? [column] : column
}

function headerProblem(headers: string[], wanted: string[]) {
  for (const name of wanted) {
    if (!headers.includes(name)) return notFound('The column “' + name + '” is missing.')
    if (headers.indexOf(name) !== headers.lastIndexOf(name)) return unread('The header “' + name + '” appears twice.')
  }
}

function project(headers: string[], rows: string[][], reading: Columns): Selection {
  const fields = names(reading).map(name => headers.indexOf(name))
  const record = reading.in?.record
  const found = 'file' in reading && record !== undefined ? rows.filter(row => row.includes(record)) : rows
  if (record !== undefined) {
    if (!found.length) return missing(reading.in?.heading ?? names(reading).join(', '))
    if (found.length > 1) return many
  }
  const values = found.map(row => fields.length === 1 ? row[fields[0]!] : fields.map(i => row[i]))
  return read(record === undefined ? values : values[0])
}

export function columns(bytes: Uint8Array, reading: FileRead): Selection {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return unread('The downloaded file is not UTF-8.')
  }
  if (!text || text.includes('\0')) return unread('Expected a CSV file with a header row.')
  let records: string[][]
  try {
    records = parse(text, { record_delimiter: ['\r\n', '\n', '\r'] })
  } catch (error) {
    if (error instanceof CsvError) {
      if (error.code === 'CSV_QUOTE_NOT_CLOSED') return unread('The CSV file ends inside a quoted field.')
      if (error.code === 'CSV_RECORD_INCONSISTENT_FIELDS_LENGTH') return unread('A CSV row has a different number of cells from its headers.')
    }
    return unread('The downloaded file is not valid CSV.')
  }
  const [headers, ...rows] = records
  if (!headers) return unread('The CSV file has no header row.')
  if ('header' in reading) return read(headers)
  return headerProblem(headers, names(reading)) ?? project(headers, rows, reading)
}

function tableRows(node: PageNode) {
  const parts = node.children.filter(child => child.role !== 'caption')
  const records = parts.flatMap(child => child.role === 'rowgroup' ? child.children : [child])
  const first = records[0]
  const headers = first?.role === 'row' && first.children.length && first.children.every(cell => cell.role === 'columnheader')
    ? first.children.map(cell => cell.name || cell.text) : undefined
  const rows = headers ? records.slice(1) : records
  let problem: Problem | undefined
  // A presentational row can leave only its text in the browser's row group.
  if (!first?.children.length || parts.some(part => part.role === 'rowgroup' && !part.children.length && part.text)
    || records.some(row => row.role !== 'row')) {
    problem = unread('Some table contents could not be read as rows.')
  } else {
    const roles = [node.role === 'table' ? 'cell' : 'gridcell', 'rowheader']
    if (!headers) roles.push('columnheader')
    if (rows.some(({ children }) => children.length !== first.children.length || children.some(cell => !roles.includes(cell.role)))) {
      problem = unread(headers ? 'A table row does not match its headers.' : 'Some table cells could not be read.')
    }
  }
  return { headers, rows, problem }
}

const noTable = (page: Look) => placeMissing(page, 'No table was found in this part of the page.')

// A role search may span several tables and does not require a particular set of columns.
export function rowProblem(page: Look, scope: Columns['in'], hasMatch: boolean) {
  const { heading, record } = scope ?? {}
  const parent = record && nodes(page.tree).some(node =>
    node.role === 'heading' && (!heading || node.name === heading) && node.headings.includes(record))
  let found = false
  for (const node of nodes(page.tree)) {
    if (!['table', 'grid', 'treegrid'].includes(node.role) || !inScope(node, heading, parent ? record : undefined, true)) continue
    const { problem } = tableRows(node)
    if (problem) return problem
    // A subsection can supply a match, but can't prove the requested table has loaded.
    if (hasMatch || !heading || node.headings.at(-1) === heading) found = true
  }
  if (!found) return noTable(page)
}

function sameTitles(left: string[], right: string[]) {
  return left.length === right.length && left.every((title, i) => title === right[i])
}

function tablesWithKey(page: Look, headings: string[], key: string) {
  return nodes(page.tree).filter(node => node.role === 'table' && sameTitles(node.headings, headings) &&
    tableRows(node).headers?.includes(key)).toArray()
}

function keysOf(node: PageNode, key: string) {
  const { headers, rows } = tableRows(node)
  const index = headers!.indexOf(key)
  return new Set(rows.map(row => row.children[index]?.text))
}

// Another row changes the numbers in a title and can change the words beside them, such as from “1 order” to “2 orders”.
const withoutNumbers = (text: string) => text.replaceAll(/\d+/g, '')
const withoutEndings = (text: string) => /\d/.test(text) ? text.replaceAll(/\d[\d.,]*|(?<=\p{L}{3})\p{L}+/gu, '') : text

// A heading that came with the click can belong to a message, so it doesn't count. It can also belong to another list,
// and a number can tell two tables apart. So only a single match counts, and it still has to show one of the other rows.
function similarTables({ tree }: Look, key: string, { table, before, others }: Source, plain: typeof withoutNumbers) {
  const known = new Set(nodes(before.tree).filter(node => node.role === 'heading').map(node => plain(node.name)))
  const columns = (node: PageNode) => new Set(tableRows(node).headers?.map(plain))
  const required = columns(table)
  const titles = [...table.headings, table.name].map(plain)
  return outline(tree, heading => known.has(plain(heading.name))).filter(([node, above]) =>
    node.role === 'table' && tableRows(node).headers?.includes(key) && required.isSubsetOf(columns(node)) &&
    sameTitles([...above, node].map(({ name }) => plain(name)), titles) &&
    (!others.size || !others.isDisjointFrom(keysOf(node, key)))).map(([node]) => node).toArray()
}

function sourceTable(page: Look, key: string, source: Source) {
  const { table, before, others, originalKey } = source
  const exact = sameHeadings(page, key, source)
  if (exact) {
    if (![...exact.headings, exact.name].some(title => /\d/.test(title))) return exact
    // Two counts can trade places, and the clicked row can move. Check which table had these rows before.
    const keys = keysOf(exact, key)
    if (others.size ? !others.isDisjointFrom(keys) : keys.has(originalKey)) return exact
    const peers = similarTables(before, key, { table: exact, before, others: new Set() }, withoutEndings)
    if (peers.every(node => node === table || keys.isDisjointFrom(keysOf(node, key)))) return exact
  }
  // When the clicked row stood alone, another list can take its singular title. Its old rows still identify it.
  const similar = similarTables(before, key, source, withoutEndings)
  const elsewhere = new Set(others.size ? [] : similar.values().filter(node => node !== table).flatMap(node => keysOf(node, key)))
  for (const plain of [withoutNumbers, withoutEndings]) {
    const current = similarTables(page, key, source, plain)
    const [found, more] = current.filter(node => !elsewhere.size || elsewhere.isDisjointFrom(keysOf(node, key)))
    if (!found || more) continue
    const previous = plain === withoutEndings ? similar : similarTables(before, key, source, plain)
    if (previous.every(node => node === table)) return found
    // Only distinguish several such lists if the clicked row stayed and the others kept their own rows.
    if (current.length > 1 && previous.length === current.length && originalKey !== undefined && keysOf(found, key).has(originalKey)) return found
  }
}

// The click can also add another table with the key column, change a count or put a message above the table.
function sameHeadings(page: Look, key: string, source: Source) {
  const { table, before, originalKey } = source
  const tables = tablesWithKey(before, table.headings, key)
  const current = tablesWithKey(page, table.headings, key)
  if (tables.length === 1 && current.length === 1) return current[0]
  const named = ({ name }: PageNode) => name === table.name
  const old = tables.filter(named)
  const now = current.filter(named)
  if (now.length === old.length) {
    const found = now[old.indexOf(table)]!
    // For indistinguishable tables, position alone cannot prove the source stayed put.
    if (old.length === 1 || keysOf(found, key).has(originalKey)) return found
  }
}

function table(page: Look, wanted: string[], mode: 'keys' | 'columns', place?: Columns['in'] | Source, path?: string): Table | Problem {
  const problem = pageProblem(page, path)
  if (problem) return problem
  // Only the first lookup uses the clicked row. It can move, change or be duplicated by the click.
  let tables: Iterable<PageNode> = nodes(page.tree)
  if (place && 'table' in place) {
    const found = sourceTable(page, wanted[0]!, place)
    if (!found) return unread('The original table could not be identified.')
    tables = [found]
    place = undefined
  }
  const { row, because, matches: inPlace } = scope(page.tree, place)
  if (because !== undefined) return { ...many, reason: because }
  // A click can name a parent heading or a row of the table. Creation compares every key in that table.
  const parent = mode === 'keys' && !row ? place?.record : undefined
  if (parent && !nodes(page.tree).some(inPlace)) return placeMissing(page, noRow(parent))
  const single = mode === 'columns' && place?.record
  const matches: Table[] = []
  let reason: Problem | undefined
  for (const node of tables) {
    if (node.role !== 'table' || !inScope(node, place?.heading, parent)) continue
    const { headers, rows, problem: rowIssue } = tableRows(node)
    if (row && !rows.includes(row)) continue
    if (!headers) {
      reason = unread('The table has no complete header row.')
      continue
    }
    const invalid = headerProblem(headers, wanted)
    if (invalid) {
      // A missing column elsewhere cannot rule out a table we could not read.
      if (!reason || 'notFound' in reason) reason = invalid
      continue
    }
    if (rowIssue) return rowIssue
    matches.push({ node, headers, rows: single ? rows.filter(item => item === row) : rows, selected: row })
  }
  if (matches.length > 1) return single ? unread(noRow(single)) : many
  return matches[0] ?? reason ?? noTable(page)
}

export function tableColumns(page: Look, reading: Columns): Selection {
  const found = table(page, names(reading), 'columns', reading.in, reading.path)
  if ('state' in found) return found
  if (!found.rows.length && hasFailedResource(page)) return reading.in?.record === undefined ? emptyList : incomplete
  return project(found.headers, found.rows.map(row => row.children.map(cell => cell.text)), reading)
}

export type Creation = { name: string; key: string; value: string; path: string; source: Source }

function keyed(page: Look, key: string, fields: string[], scope?: Columns['in'] | Source, path?: string) {
  const found = table(page, [key, ...fields], 'keys', scope, path)
  if ('state' in found) return found
  const index = found.headers.indexOf(key)
  // Rows can share a key, such as the second they were added in.
  const rows = Map.groupBy(found.rows.map(row => row.children), row => row[index]!.text)
  if (rows.keys().some(value => !value.trim())) return unread('A row has no key in “' + key + '”.')
  return { headers: found.headers, rows, records: found.rows, node: found.node, selected: found.selected?.children[index]!.text }
}

type Keyed = Exclude<ReturnType<typeof keyed>, Problem>

function count({ headers, rows }: Keyed, key: string, where: Record<string, string>) {
  const filters = Object.entries(where).map(([field, value]) => ({ index: headers.indexOf(field), value }))
  return rows.get(key)?.filter(row => filters.every(({ index, value }) => row[index]!.text === value)).length ?? 0
}

// A new row can only be told from the rows that were there before the click.
export function rowsBefore(before: Look, { makes, in: scope }: Click) {
  if (!makes) return
  const found = keyed(before, makes.key, Object.keys(makes.where), scope)
  return 'state' in found ? found : found.records
}

export function created(before: Look, after: Look, click: Click, during?: { start: Look, end: Look }): Creation | Problem {
  if (!click.makes) return unread('The click did not specify a key.')
  // A recovered request can reveal an old row. A new failure can hide a second addition.
  const failures = failedOn(before)
  const views = during ? [during.start, during.end, after] : [after]
  if (views.some(view => view.recoveries !== before.recoveries || failedOn(view).symmetricDifference(failures).size)) return incomplete
  const { name, key, where } = click.makes
  const fields = Object.keys(where)
  const old = keyed(before, key, fields, click.in)
  if ('state' in old) return old
  const others = new Set(old.rows.keys())
  if (old.selected !== undefined) others.delete(old.selected)
  const source = { table: old.node, before, originalKey: old.selected, others }
  const current = keyed(after, key, fields, source, before.path)
  if ('state' in current) return current

  // A click can add a row immediately or on delivery, but never claim a row added by a later action in between.
  const start = during && keyed(during.start, key, fields, source, before.path)
  const end = during && keyed(during.end, key, fields, source, before.path)
  if (start && 'state' in start) return start
  if (end && 'state' in end) return end
  // Compare all rows of a key first. An old row can change to match the filter during the click.
  const more = (id: string, filter: typeof where) => {
    const other = start && end ? Math.max(0, count(end, id, filter) - count(start, id, filter)) : 0
    return count(current, id, filter) - count(old, id, filter) - other
  }
  const added = current.rows.keys().flatMap(id => {
    const rows = Math.min(more(id, {}), more(id, where))
    return Array.from({ length: Math.max(rows, 0) }, () => id)
  }).toArray()
  if (added.length > 1) return many
  if (!added.length) return hasFailedResource(after) ? incomplete : missing(key)
  const value = added[0]!
  return { name, key, value, path: after.path, source: { ...source, others: others.union(new Set([value])) } }
}

function cell(page: Look, { key, value, path, source }: Creation, column: string, heading?: string): PageNode | Problem {
  const found = keyed(page, key, [column], source, path)
  if ('state' in found) return found
  // The click can change the heading, so the one before it and those of now both fit.
  if (heading && heading !== source.table.headings.at(-1) && !inScope(found.node, heading, undefined, true)) return unread('The file is under a different heading.')
  const [row, ...others] = found.rows.get(value) ?? []
  if (others.length) return many
  return row?.[found.headers.indexOf(column)] ?? (hasFailedResource(page) ? incomplete : missing(key))
}

export function cellFor(page: Look, creation: Creation, column: string): Selection {
  const found = cell(page, creation, column)
  return 'state' in found ? found : read(found.text)
}

export function linkFor(page: Look, creation: Creation, reading: FileRead): PageNode | Problem {
  if (creation.value !== reading.file) return unread('The file key does not match the created row.')
  const problem = pageProblem(page, reading.path)
  if (problem) return problem
  const found = cell(page, creation, reading.link, reading.in?.heading)
  if ('state' in found) return found
  const links = nodes(found.children).filter(node => node.role === 'link').toArray()
  if (links.length > 1) return many
  return links[0] ?? (hasFailedResource(page) ? incomplete : missing(found.record ?? creation.value))
}
