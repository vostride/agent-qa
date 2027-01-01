import type { Look, PageNode } from '@vostride/engine/context'
import { outline } from '@vostride/engine/scope'
import type { AppRead, Step } from '@vostride/protocol/cases'
import { expect, test } from 'vitest'
import { cellFor, columns, created, linkFor, rowsBefore, select } from '../readings.ts'

const as = 'Fern'
const heading = 'Print jobs'
const path = '/studio/5/jobs'
const click = {
  as, do: 'click', role: 'button', name: 'Print', in: { heading },
  makes: { name: 'batch', key: 'Ticket', where: { Artist: as } },
} satisfies Step
const file = { as: 'Kit', file: 'T8', link: 'Proof', column: ['Ink', 'Copies'] } satisfies AppRead
const value = (data: unknown) => ({ state: 'read', value: JSON.stringify(data) })
const more = { state: 'more than one' }
const incomplete = { state: 'not read' }

function node(role: string, text: string, children: PageNode[] = []): PageNode {
  return { role, name: text, text, children, headings: ['Studio', heading] }
}

const labels = ['Artist', 'Ticket', 'Status', 'Proof', 'Bill']

function job(key: string, artist = as, status = 'sent', linkCount = 1) {
  const record = [artist, key, status, 'Download', 'Download'].join(' ')
  const links = Array.from({ length: linkCount }, () => ({
    ...node('link', 'Download'), record, url: 'http://localhost/prints/' + key,
  }))
  return node('row', record, [
    node('cell', artist), node('rowheader', key), node('cell', status),
    { ...node('cell', links.map(link => link.name).join(' '), links), record },
    node('cell', 'Download', [node('link', 'Download')]),
  ])
}

function page(rows: PageNode[], headers = labels): Look {
  const head = node('row', headers.join(' '), headers.map(name => node('columnheader', name)))
  return {
    path, lines: [], text: '', status: 200, empty: false, notLoaded: [], scriptErrors: [],
    tree: [node('banner', '', [{ ...node('heading', 'Studio'), level: 1, headings: [] }, { ...node('heading', heading), headings: ['Studio'] }]),
      node('table', '', [node('rowgroup', '', [head]), node('rowgroup', '', rows)])],
  }
}

test('page columns keep their order and duplicates, with exact cells for a single record', () => {
  const view = page([job('T7'), job('T8', 'Kit'), job('T9')])
  const list = { as, in: { heading }, column: 'Artist' }
  expect(select(list, view)).toEqual(value([as, 'Kit', as]))
  expect(select({ ...list, column: ['Ticket', 'Artist'] }, view)).toEqual(value([['T7', as], ['T8', 'Kit'], ['T9', as]]))
  const row = { ...list, in: { heading, record: 'T8' } }
  expect(select(row, view)).toEqual(value('Kit'))
  expect(select({ ...row, column: ['Status', 'Artist'] }, view)).toEqual(value(['sent', 'Kit']))
  expect(select({ ...list, in: { record: 'Kit' } }, view)).toEqual(value('Kit'))
  expect(select({ ...list, in: { heading, record: as } }, view)).toEqual({ ...more, reason: 'More than one row matches “Fern”.' })
  expect(select({ ...list, in: { heading, record: 'T' } }, view)).toEqual({ state: 'not there', anchor: heading })
  expect(select(list, page([]))).toEqual(value([]))
  expect(select(row, page([]))).toEqual({ state: 'not there', anchor: heading })
  const single = page([node('row', 'Artist', [node('cell', 'Artist')])], ['Artist'])
  expect(select({ ...list, in: { record: 'Artist' } }, single)).toEqual(value('Artist'))
  expect(select(list, { ...view, tree: [...view.tree, ...view.tree] })).toEqual(more)
  expect(select(list, page([], ['Artist', 'Artist']))).toMatchObject(incomplete)
  expect(select(list, page([], ['Ticket']))).toEqual({
    ...incomplete, reason: 'The column “Artist” is missing.', notFound: 'place',
  })
  expect(select(list, page([node('row', '', [node('cell', 'Kit')])]))).toMatchObject(incomplete)
})

test('an unrelated table cannot make an ambiguous or unreadable column count as missing', () => {
  const other = page([], ['Ticket'])
  const repeated = page([], ['Artist', 'Artist']).tree[1]!
  const unlabelled = node('table', '', [job('T1')])
  for (const table of [repeated, unlabelled]) {
    const tables = [table, other.tree[1]!]
    for (const tree of [tables, tables.toReversed()]) {
      const result = select({ as, column: 'Artist' }, { ...other, tree })
      expect(result).toMatchObject(incomplete)
      expect(result).not.toHaveProperty('notFound')
    }
  }
})

test('a cell selects a whole row before matching links, terms or a missing control', () => {
  const first = job('T1', 'Sky', 'Sky', 0)
  first.children[2]!.children = [node('term', 'Hue'), node('definition', 'Blue')]
  const view = page([first, job('T10', 'Oak', 'sent', 0)])
  const link = { as, role: 'link', in: { heading, record: 'T1' } }
  expect(select(link, view)).toEqual(value('Download'))
  expect(select({ ...link, all: true }, view)).toEqual(value(['Download']))
  expect(select({ as, term: 'Hue', in: { record: 'Sky' } }, view)).toEqual(value('Blue'))
  expect(select({ ...link, role: 'row' }, view)).toEqual(value(first.text))
  expect(select({ ...link, role: 'button' }, view)).toEqual({ state: 'not there', anchor: 'T1' })
  expect(select({ ...link, in: { record: 'T' } }, view)).toEqual({
    ...incomplete, reason: 'No row matches “T”.', notFound: 'place',
  })
  for (const reading of [link, { ...link, all: true }, { as, term: 'Hue' }] as const) {
    expect(select({ ...reading, in: { record: 'Download' } }, view)).toEqual({
      ...more, reason: 'More than one row matches “Download”.',
    })
  }
})

test('a new key belongs to one matching row, even when an old row changes to match the filter', () => {
  const before = page([job('T7', 'Kit')])
  const next = page([job('T9', 'Kit'), job('T8', as, 'queued', 0), job('T7')])
  const made = created(before, next, click)
  expect(made).toMatchObject({ name: 'batch', value: 'T8', key: 'Ticket' })
  if ('state' in made) throw new Error('No creation')
  expect(cellFor(next, made, 'Status')).toEqual(value('queued'))
  expect(linkFor(next, made, file)).toMatchObject({ state: 'not there' })
  const notLoaded: Look['notLoaded'] = [{ kind: 'response', status: 502, path: '/ink' }]
  expect(cellFor({ ...next, notLoaded }, made, 'Status')).toEqual(value('queued'))
  expect(cellFor({ ...before, notLoaded }, made, 'Status')).toMatchObject(incomplete)
  expect(linkFor({ ...next, notLoaded }, made, file)).toMatchObject(incomplete)
  expect(rowsBefore({ ...before, notLoaded }, click)).toEqual([job('T7', 'Kit')])
  expect(created({ ...before, notLoaded }, { ...next, notLoaded }, click)).toMatchObject({ value: 'T8' })
  expect(created({ ...before, notLoaded }, next, click)).toMatchObject(incomplete)
  expect(created(before, { ...next, notLoaded }, click)).toMatchObject(incomplete)

  const middle = job('T8')
  const ready = page([job('T9', 'T8'), middle, job('T7')])
  const link = linkFor(ready, made, file)
  expect(link).toBe(middle.children[3]!.children[0])
  expect(link).toMatchObject({ name: 'Download', url: 'http://localhost/prints/T8', record: middle.text, headings: ['Studio', heading] })
  expect(cellFor(ready, made, 'Status')).toEqual(value('sent'))
  expect(linkFor(page([job('T8', as, 'sent', 2)]), made, file)).toEqual(more)
  expect(linkFor(page([job('T9', 'T8')]), made, file)).toMatchObject({ state: 'not there' })
  expect(linkFor(ready, made, { ...file, file: 'T7' })).toMatchObject(incomplete)
  expect(linkFor({ ...ready, path: '/studio/2/jobs' }, made, file)).toMatchObject(incomplete)
  expect(linkFor(ready, made, { ...file, link: 'Other' })).toMatchObject(incomplete)
})

test('failed resources leave existing rows and links usable without proving which keys are missing', () => {
  const notLoaded: Look['notLoaded'] = [{ kind: 'blocked', origin: 'https://images.example' }]
  const empty = page([])
  const jobRow = job('T8')
  const ready = page([jobRow])
  const made = created(empty, ready, click)
  if ('state' in made) throw new Error('No creation')
  const partial = { ...ready, notLoaded }
  const missing = { ...page([job('T7')]), notLoaded }
  const list = { as, column: 'Artist' }
  expect(select(list, partial)).toEqual(value([as]))
  const item = { ...incomplete, notFound: 'item' }
  expect(select(list, { ...empty, notLoaded })).toMatchObject({ ...incomplete, notFound: 'entries' })
  expect(select({ ...list, in: { record: 'T8' } }, missing)).toMatchObject(item)
  expect(select({ as, column: 'Shelf' }, missing)).toMatchObject({ ...incomplete, notFound: 'place' })
  expect(cellFor(partial, made, 'Status')).toEqual(value('sent'))
  expect(cellFor(missing, made, 'Status')).toMatchObject(item)
  expect(linkFor(partial, made, file)).toBe(jobRow.children[3]!.children[0])
  expect(linkFor({ ...page([job('T8', as, 'queued', 0)]), notLoaded }, made, file)).toMatchObject(item)
  expect(created(missing, ready, click)).toMatchObject(incomplete)
  expect(created(empty, partial, click)).toMatchObject(incomplete)
  expect(rowsBefore(missing, click)).toEqual([job('T7')])
  expect(created(missing, missing, click)).toMatchObject(incomplete)
})

test('a click can identify one extra row only with the same failed requests and scripts', () => {
  const logo = { kind: 'blocked', origin: 'https://art.example' } as const
  const denied = { kind: 'response', path: '/me?at=1780000000000', status: 401 } as const
  const before = { ...page([]), notLoaded: [logo, denied], scriptErrors: ['TypeError'] }
  const after = { ...page([job('T8')]), scriptErrors: ['TypeError'], notLoaded: [
    { ...denied, path: '/me?at=1780000000123' }, logo, { kind: 'refused' as const, path: '/save', status: 409 },
  ] }
  expect(rowsBefore(before, click)).toEqual([])
  expect(created(before, after, click)).toMatchObject({ value: 'T8' })
  for (const notLoaded of [
    [logo], [logo, { ...denied, status: 403 }], [logo, { ...denied, path: '/plan' }],
    [logo, denied, { kind: 'request' as const, path: '/jobs' }],
  ]) expect(created(before, { ...after, notLoaded }, click)).toMatchObject(incomplete)
  expect(created(before, { ...after, scriptErrors: ['ReferenceError'] }, click)).toMatchObject(incomplete)
  expect(rowsBefore({ ...before, tree: page([], ['Artist']).tree }, click)).toMatchObject(incomplete)
  expect(created(before, { ...after, tree: page([job('T8'), job('T9')]).tree }, click)).toEqual(more)
})

test('a held reply needs comparable tables on both sides of the intervening action', () => {
  const notLoaded: Look['notLoaded'] = [{ kind: 'request', path: '/preview' }]
  const before = { ...page([]), notLoaded }
  const other = { ...page([job('T7')]), notLoaded }
  const after = { ...page([job('T7'), job('T8')]), notLoaded }
  expect(created(before, after, click, { start: before, end: other })).toMatchObject({ value: 'T8' })
  expect(created(before, after, click, { start: page([]), end: other })).toMatchObject(incomplete)
  expect(created(before, after, click, { start: before, end: page([]) })).toMatchObject(incomplete)
})

test('a click in a row compares all the keys of its table', () => {
  const other = page([job('T2')])
  function both(rows: PageNode[]) {
    return { ...other, tree: [...other.tree, ...page(rows).tree] }
  }
  const before = both([job('T7')])
  const after = both([job('T7'), job('T8')])
  const copy = { ...click, in: { heading, record: 'T7' } }
  expect(rowsBefore(before, copy)).toEqual([job('T7')])
  expect(rowsBefore(before, { ...click, in: { heading, record: 'T1' } })).toMatchObject({ reason: 'No row matches “T1”.' })
  expect(rowsBefore(before, { ...click, in: { heading, record: as } })).toEqual({
    ...more, reason: 'More than one row matches “Fern”.',
  })
  const made = created(before, after, copy)
  if ('state' in made) throw new Error(JSON.stringify(made))
  expect(made.value).toBe('T8')
  expect(cellFor(after, made, 'Status')).toEqual(value('sent'))
  expect(linkFor(after, made, file)).toMatchObject({ url: 'http://localhost/prints/T8' })
})

test('a copy can repeat the selected cell or change the original row', () => {
  const original = job('T7', as, 'queued')
  const before = page([original])
  const after = page([job('T7'), job('T8')])
  for (const record of [as, original.text]) {
    const made = created(before, after, { ...click, in: { record } })
    if ('state' in made) throw new Error(JSON.stringify(made))
    expect(made.value).toBe('T8')
    expect(cellFor(after, made, 'Status')).toEqual(value('sent'))
    expect(linkFor(after, made, file)).toMatchObject({ url: 'http://localhost/prints/T8' })
  }
})

test('a changing caption and an unrelated summary do not hide the table with the key', () => {
  const copy = { ...click, in: { record: 'T7' } }
  const before = page([job('T7')])
  const after = page([job('T7'), job('T8')])
  before.tree[1]!.name = 'Tickets (1)'
  after.tree[1]!.name = 'Tickets (2)'
  expect(created(before, after, copy)).toMatchObject({ value: 'T8' })
  before.tree[1]!.name = after.tree[1]!.name = ''
  after.tree.push(page([], ['Total']).tree[1]!)
  expect(created(before, after, copy)).toMatchObject({ value: 'T8' })
})

test('moving the source to another table cannot redirect a new key, a wait or a download', () => {
  function both(active: PageNode[], archived: PageNode[]) {
    const view = page(active)
    view.tree[1]!.name = 'Active'
    view.tree.push({ ...page(archived).tree[1]!, name: 'Archive' })
    return view
  }
  const source = job('T7')
  const copy = { ...click, in: { record: 'T7' } }
  const before = both([source], [job('T4')])
  const ready = job('T8')
  const after = both([ready], [job('T4'), source])
  expect(created(before, after, copy)).toMatchObject({ value: 'T8' })
  const made = created(before, both([source, ready], [job('T4')]), copy)
  if ('state' in made) throw new Error(JSON.stringify(made))
  const later = both([ready], [source, job('T8', as, 'archived')])
  expect(cellFor(later, made, 'Status')).toEqual(value('sent'))
  expect(linkFor(later, made, file)).toBe(ready.children[3]!.children[0])
  for (const view of [before, after]) {
    for (const table of view.tree.slice(1)) table.name = ''
  }
  expect(created(before, after, copy)).toMatchObject(incomplete)
})

test('another table with the key or a changed count cannot hide a new key or its file', () => {
  function show(...tables: [caption: string, rows: PageNode[], headers?: string[]][]) {
    const view = page([])
    return { ...view, tree: [view.tree[0]!, ...tables.map(([name, ...table]) => ({ ...page(...table).tree[1]!, name }))] }
  }
  const [source, rest, ready, old] = ['T7', 'T5', 'T8', 'T4'].map(key => job(key)) as [PageNode, PageNode, PageNode, PageNode]
  const copy = { ...click, in: { record: 'T7' } }
  const note = node('row', 'T8 Fern', [node('cell', 'T8'), node('cell', as)])
  const bills = (count: number) => labels.with(-1, `Bill (${count})`)
  const one = show(['Active', [source, rest]])
  const moved = show(['Active', [rest, ready]], ['Archive', [source]])
  const plain = show(['', [source], bills(1)])
  const noted = show(['', [source, ready], bills(2)], ['', [note], ['Ticket', 'Artist']])
  const counted = show(['Active (1)', [source]], ['Archive (1)', [old]])
  for (const [before, after, action, later = after] of [
    [one, moved, copy], [one, show(['Active', [source, rest, ready]]), copy, moved],
    [plain, noted, copy], [plain, noted, click],
    [counted, show(['Active (2)', [source, ready]], ['Archive (1)', [old]]), copy],
    [show(['Jobs (1)', [source]], ['Jobs (2)', [old, rest]]), show(['Jobs (2)', [source, ready]], ['Jobs (1)', [old]]), copy],
    [show(['Active', [source], bills(1)], ['Archive', [old]]), show(['Active', [source, ready], bills(2)], ['Archive', [old]]), copy],
  ] as const) {
    const made = created(before, after, action)
    if ('state' in made) throw new Error(JSON.stringify(made))
    expect(made.value).toBe('T8')
    expect(cellFor(later, made, 'Status')).toEqual(value('sent'))
    expect(linkFor(later, made, file)).toBe(ready.children[3]!.children[0])
  }
  // Two captions can differ only by their number.
  const shelves = show(['Shelf 1', [source]], ['Shelf 2', [old]])
  const second = ['Shelf 2', [old, source]] as Parameters<typeof show>[0]
  expect(created(shelves, show(['Shelf 1', [ready]], second), copy)).toMatchObject({ value: 'T8' })
  expect(created(shelves, show(second), copy)).toMatchObject(incomplete)
  expect(created(shelves, show(second, ['Shelf 3', []]), copy)).toMatchObject(incomplete)
  // The counts can change places when the row moves and nothing is made. Only a row that stays tells the tables apart.
  expect(created(show(['', [source, rest], bills(2)], ['', [old], bills(1)]),
    show(['', [rest], bills(1)], ['', [old, source], bills(2)]), copy)).toMatchObject({ state: 'not there' })
  expect(created(show(['', [source], bills(1)], ['', [old], bills(0)]),
    show(['', [], bills(0)], ['', [old, source], bills(1)]), copy)).toMatchObject(incomplete)
})

test('a changed heading or a message above the table cannot hide a new key, a wait or its file', () => {
  // Such as '## Jobs', a heading of the second level, or the rows of a table
  function show(...parts: (string | PageNode[])[]): Look {
    const tree = parts.map(part => {
      if (typeof part !== 'string') return page(part).tree[1]!
      const level = part.indexOf(' ')
      return { ...node('heading', part.slice(level + 1)), level }
    })
    for (const [item, above] of outline(tree)) item.headings = above.map(({ name }) => name)
    return { ...page([]), tree }
  }
  const [source, rest, ready, old] = ['T7', 'T5', 'T8', 'T4'].map(key => job(key)) as [PageNode, PageNode, PageNode, PageNode]
  const copy = { ...click, in: { record: 'T7' } }
  const [one, two, three] = [[source], [source, rest], [source, rest, ready]]
  function rooms(east: PageNode[], west: PageNode[]) {
    const view = show('## Jobs (' + east.length + ')', east, '## Jobs (' + west.length + ')', west)
    view.tree[1]!.name = 'East'
    view.tree[3]!.name = 'West'
    return view
  }
  for (const [before, after, action = copy] of [
    [show('# Studio', '## Jobs (2)', two), show('# Studio', '## Jobs (3)', three)],
    [show('# Studio (2 jobs)', '## Open', two), show('# Studio (3 jobs)', '## Open', three)],
    [show('# 1 job', one), show('# 2 jobs', [source, ready])],
    [show('# Jobs, €980.00', two), show('# Jobs, €1,240.50', three)],
    // The message can stand on any level.
    [show('# Jobs', two), show('# Jobs', '## Job printed', three)],
    [show('# Studio', '## Jobs', two), show('# Studio', '## Jobs', '## Job printed', three)],
    [show('## Jobs', two), show('## Jobs', '# Job printed', three)],
    [show('# Studio', '### Jobs', two), show('# Studio', '## Job printed', '### Jobs', three)],
    [show('# Studio', '## Jobs', two), show('# Studio', '## Jobs', '### Job T8 printed', [ready, ...two])],
    [show('## Printing (1)', one, '## Printed (1)', [old]), show('## Printing (2)', '### Done', [source, ready], '## Printed (1)', [old])],
    [show('## Week 1 (2)', two, '## Week 2 (1)', [old]), show('## Week 1 (3)', three, '## Week 2 (1)', [old])],
    // A recent jobs list drops the oldest job when the new one appears. The other week now has the singular title.
    [show('## Week 1 (1 job)', one, '## Week 2 (2 jobs)', [old, rest]),
      show('## Week 1 (2 jobs)', [source, ready], '## Week 2 (1 job)', [old])],
    [show('## Jobs (1)', one, '## Jobs (2)', [old, rest]),
      show('## Jobs (2)', [source, ready], '## Jobs (1)', [old])],
    [rooms(one, [old, rest]), rooms([source, ready], [old])],
    [show('## My jobs (1)', [job('T7')], '## All jobs (2)', [old, job('T7')]),
      show('## My jobs (2)', [source, ready], '## All jobs (3)', [old, job('T7'), job('T8')]),
      { ...click, in: { heading: 'My jobs (1)', record: 'T7' } }],
  ] as const) {
    const made = created(before, after, action)
    if ('state' in made) throw new Error(JSON.stringify([made, after.tree.map(({ name }) => name)]))
    expect(made.value).toBe('T8')
    // Later the message goes and somebody else's job comes, or only the new one is left.
    const [title, rows] = [before.tree.filter(({ role }) => role === 'heading'), [job('T9', 'Kit'), ready]]
    const later = show(...title.map(({ name, level }) => '#'.repeat(level!) + ' ' + name.replace('2', '4')), rows)
    for (const view of before.tree.length > 3 ? [after] : [after, later]) {
      expect(cellFor(view, made, 'Status')).toEqual(value('sent'))
      expect(linkFor(view, made, file)).toBe(ready.children[3]!.children[0])
    }
  }
  // Moving the clicked job to the other list swaps the counts but creates nothing.
  expect(created(show('## Jobs (2)', two, '## Jobs (1)', [old]),
    show('## Jobs (1)', [rest], '## Jobs (2)', [source, old]), copy)).toMatchObject({ state: 'not there' })
  const counted = show('# Jobs (3)', '## Job printed', three)
  const made = created(show('# Jobs (2)', two), counted, copy)
  if ('state' in made) throw new Error(JSON.stringify(made))
  for (const heading of ['Jobs (2)', 'Jobs (3)', 'Job printed']) {
    expect(linkFor(counted, made, { ...file, in: { heading } })).toBe(ready.children[3]!.children[0])
  }
  expect(linkFor(counted, made, { ...file, in: { heading: 'Bills' } })).toEqual({ ...incomplete, reason: 'The file is under a different heading.' })
  // Another list can come up under a heading of its own, in the place of the old one or beside it.
  for (const [before, after] of [
    [show('# Jobs', two), show('# Jobs', '## Archive', [old])],
    [show('# Printing', two), show('# Printed', [...two, old])],
    [show('# 1 job', one), show('# 2 jobs', [old], [source, ready])],
    [show('## Week 1 (1)', one, '## Week 2 (1)', [old]), show('## Week 2 (2)', [old, source])],
    [show('## Week 1 (1 job)', one, '## Week 2 (2 jobs)', [old, rest]), show('## Week 2 (1 job)', [old])],
    [show('## Jobs (1)', one, '## Jobs (2)', [old, rest]), show('## Jobs (1)', [old])],
  ] as const) expect(created(before, after, copy)).toMatchObject(incomplete)
})

test('creation needs two complete tables, a stable scope and exactly one new matching row', () => {
  const empty = page([])
  const one = page([job('T8')])
  expect(created(empty, one, click)).toMatchObject({ value: 'T8' })
  expect(created(one, one, click)).toMatchObject({ state: 'not there' })
  expect(created(empty, page([job('T8', 'Kit')]), click)).toMatchObject({ state: 'not there' })
  expect(created(empty, page([job('T7'), job('T8')]), click)).toEqual(more)
  expect(created(empty, { ...one, path: '/studio/9/jobs' }, click)).toMatchObject(incomplete)
  const changed = page([job('T8')])
  changed.tree[0]!.children[0]!.name = 'Warehouse'
  changed.tree[1]!.headings = ['Warehouse', heading]
  expect(created(empty, changed, click)).toMatchObject(incomplete)
  for (const partial of [
    page([job('')]), page([], ['Ticket']), page([], ['Ticket', 'Artist', 'Ticket']),
    { ...empty, tree: [] }, { ...empty, scriptErrors: ['Error'] },
  ]) {
    expect(created(partial, one, click)).toMatchObject(incomplete)
    expect(created(empty, partial, click)).toMatchObject(incomplete)
  }
})

test('rows can share their key, such as a time, but a shared key never stands for one of them', () => {
  const [kit, sky, mine] = [job('10:02', 'Kit'), job('10:02', 'Sky'), job('10:02')]
  const later = job('10:03')
  const before = page([kit, sky])
  expect(rowsBefore(before, click)).toEqual([kit, sky])
  for (const [old, rows, key] of [
    [before, [later, kit, sky], '10:03'],
    [before, [mine, kit, sky], '10:02'],
    [page([mine]), [mine, mine], '10:02'],
    [page([]), [mine, kit], '10:02'],
  ] as const) {
    const after = page([...rows])
    const made = created(old, after, click)
    if ('state' in made) throw new Error(JSON.stringify(made))
    expect(made.value).toBe(key)
    expect(cellFor(after, made, 'Status')).toEqual(key === '10:03' ? value('sent') : more)
    if (key !== '10:03') expect(linkFor(after, made, { ...file, file: key })).toEqual(more)
  }
  // Somebody else's new row in the same second is not the one, and neither is an old row that changed.
  expect(created(page([mine]), page([kit, mine]), click)).toMatchObject({ state: 'not there' })
  expect(created(page([kit]), page([mine]), click)).toMatchObject({ state: 'not there' })
  expect(created(page([kit]), page([mine, mine, kit]), click)).toEqual(more)
})

test('tables with the same heading under different parents stay separate when waiting or getting the file', () => {
  const other = page([job('T8', 'Kit')])
  for (const node of other.tree) node.headings[0] = 'Warehouse'
  function both(rows: PageNode[]) {
    const view = page(rows)
    return { ...view, tree: [...other.tree, ...view.tree] }
  }
  const mine = job('T8')
  const ready = both([mine])
  const made = created(both([]), ready, { ...click, in: { heading, record: 'Studio' } })
  if ('state' in made) throw new Error('No creation')
  expect(cellFor(ready, made, 'Artist')).toEqual(value(as))
  expect(linkFor(ready, made, file)).toBe(mine.children[3]!.children[0])
})

test('CSV projections retain line breaks, quotes, blank cells, duplicate rows and separators in the data', () => {
  const bytes = Buffer.from('\uFEFFOrder,Copies,Ink,Note\r\n'
    + 'F1,7,"Black, ""blue""",plain\r\n'
    + 'F2,,"Two\nlines","a\rb"\r\n'
    + 'F3,4,A | B,plain\r\n'
    + 'F4,B | 4,A,plain\r\n'
    + 'F5,0,,plain\r\n'
    + 'F6,0,,plain\r\n'
    + 'F7,1,Yellow,plain\r\n'
    + 'F8,2,青,plain\r\n'
    + 'F9,2,Rose,plain')
  expect(columns(bytes, file)).toEqual(value([
    ['Black, "blue"', '7'], ['Two\nlines', ''], ['A | B', '4'], ['A', 'B | 4'], ['', '0'],
    ['', '0'], ['Yellow', '1'], ['青', '2'], ['Rose', '2'],
  ]))
  expect(columns(bytes, { ...file, column: 'Note', in: { record: 'F2' } })).toEqual(value('a\rb'))
  expect(columns(bytes, { ...file, in: { record: 'F2' } })).toEqual(value(['Two\nlines', '']))
  expect(columns(bytes, { ...file, in: { record: 'plain' } })).toEqual(more)
  expect(columns(bytes, { ...file, in: { record: 'F' } })).toMatchObject({ state: 'not there' })
  expect(columns(Buffer.from('Ink,Copies\n'), file)).toEqual(value([]))
  const { as, link } = file
  expect(columns(bytes, { as, file: file.file, link, header: true })).toEqual(value(['Order', 'Copies', 'Ink', 'Note']))
  expect(columns(Buffer.from('Ink,Ink,"Copies, sold"\n'), { as, file: file.file, link, header: true })).toEqual(value(['Ink', 'Ink', 'Copies, sold']))
  expect(columns(Buffer.from('Ink,Copies\nOchre,1\n'), { ...file, column: 'Ink' })).toEqual(value(['Ochre']))
})

test('a different line ending on the CSV header does not change cells or combine rows', () => {
  const bytes = Buffer.from('Ink,Copies\n"Red\rBlue",2\r\nGold,1\r\n')
  expect(columns(bytes, file)).toEqual(value([['Red\rBlue', '2'], ['Gold', '1']]))
  const inks = Buffer.from('Ink\r\nRed\nBlue\n')
  expect(columns(inks, { ...file, column: 'Ink' })).toEqual(value(['Red', 'Blue']))
})

test('a wrong, incomplete or unreadable download explains why it cannot supply values', () => {
  for (const [bytes, reason, mark] of [
    [Buffer.from('Ink,Copies\n"unfinished,1'), /quoted/],
    [Buffer.from('Ink,Copies\nYellow,1\nGreen'), /number of cells/],
    [Buffer.from('Ink,Copies\nGreen,1,no'), /number of cells/],
    [Buffer.from('Ink,Ink,Copies\nGreen,Yellow,4'), /twice/],
    [Buffer.from('<html>Sign in</html>'), /missing/, { notFound: 'place' }],
    [Buffer.of(0xff, 0xfe), /UTF-8/],
    [Buffer.alloc(0), /header/],
    [Buffer.from('Ink,Copies\nBlack,\0'), /CSV/],
  ] as const) {
    expect(columns(bytes, file)).toEqual({ state: 'not read', reason: expect.stringMatching(reason), ...mark })
  }
})
