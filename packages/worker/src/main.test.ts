import { mkdir, mkdtempDisposable, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppRead, AppStep } from '@vostride/protocol/cases'
import { codes } from '@vostride/protocol/talk'
import { begin, end, look, read, step, type Begin } from '@vostride/protocol/worker'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { library, start } from '../../../tests/worker-app.ts'

let app: Awaited<ReturnType<typeof library>>
beforeAll(async () => { app = await library() }, 60_000)
afterAll(async () => { await app?.close() })

const as = 'visitor'
const open = (path: string): AppStep => ({ do: 'open', as, path })
const click = (name: string) => ({ do: 'click', as, role: 'button', name } as const)
const print = (name: string) => ({ ...click(name), makes: { name, key: 'Job', where: {} } })
const receipt = (file: string) => ({ as, file, link: 'Copy', column: ['Job', 'Title'] })
const temp = () => mkdtempDisposable(join(tmpdir(), 'evidence-'))

async function beginVisit(worker: ReturnType<typeof start>, root: string, attempt = 'visit') {
  const folder = join(root, attempt)
  await mkdir(folder)
  const input: Begin = { attempt: { id: attempt, purpose: 'look' }, build: 'after', address: app.address, people: app.people, folder }
  await worker.call(begin, input)
  const act = (action: AppStep, signal?: AbortSignal) => worker.call(step, { attempt, step: action }, signal)
  const measure = (reading: AppRead, signal?: AbortSignal) => worker.call(read, { attempt, reading, id: crypto.randomUUID() }, signal)
  return {
    act, measure, input, folder,
    look: (who = as, tab?: string) => worker.call(look, { attempt, as: who, tab, picture: true }),
    async visits() {
      const result = crypto.randomUUID()
      const reply = await act({ as, do: 'request', method: 'GET', path: '/visits', result })
      return JSON.parse(await readFile(join(folder, reply.kept![0]!), 'utf8')) as string[]
    },
    end: () => worker.call(end, { attempt }),
  }
}

async function png(path: string) {
  const bytes = await readFile(path)
  expect(bytes.subarray(1, 4).toString()).toBe('PNG')
  expect(bytes.subarray(-8, -4).toString()).toBe('IEND')
}

test('a keyed wait and a delayed download stay on the middle row, with evidence after the worker exits', async () => {
  await using root = await temp()
  await using worker = start()
  const { folder, act, measure, visits, end } = await beginVisit(worker, root.path)
  const [opened, second, third, waited] = await Promise.all([
    act(open('/print-list')), act({ ...print('Order'), deciding: true }), act(print('Another')),
    act({ as, do: 'wait', row: '2', column: 'Stage', is: 'Ready', fail: 'Stopped' }),
  ])
  expect(opened).toMatchObject({ outcome: 'done', changed: true, after: { path: '/print-list' } })
  expect(second).toMatchObject({ outcome: 'done', made: { Order: '2' } })
  expect(third).toMatchObject({ outcome: 'done', made: { Another: '3' } })
  expect(waited).toMatchObject({ outcome: 'done', observed: 'Ready', after: { path: '/print-list' } })
  const item = await measure(receipt('2'))
  expect(item).toMatchObject({
    attempt: { id: 'visit', purpose: 'look' }, build: 'after', person: as, place: '/print-list',
    record: 'Order 2', field: ['Job', 'Title'], state: 'read', value: JSON.stringify([['2', 'Rocks\nby the sea']]),
  })
  expect((await visits()).filter(path => path.startsWith('/print/'))).toEqual(['/print/2'])
  await end()
  await worker.close()
  const [file, shot] = item.kept!
  expect(file).toMatch(/^download-\d+\.csv$/)
  expect(await readFile(join(folder, file!), 'utf8')).toBe('Job,Title\r\n2,"Rocks\nby the sea"\r\n')
  await png(join(folder, shot!))
  await png(join(folder, second.kept![0]!))
  expect(shot).not.toBe(second.kept![0])
})

test('ambiguous creations, missing rows and incomplete files never give an invented value', async () => {
  await using root = await temp()
  await using worker = start()
  const { act, measure, folder } = await beginVisit(worker, root.path)
  await act(open('/print-list'))
  // Without the column there is no way to tell which row is new, so the click would be wasted.
  const lost = await act({ ...click('Order'), makes: { name: 'lost', key: 'Number', where: {} } })
  expect(lost).toMatchObject({ outcome: 'not sent', changed: false, after: { path: '/print-list' }, because: expect.stringMatching(/Number/) })
  await act(print('Order'))
  await act(click('Remove'))
  expect(await measure(receipt('2'))).toMatchObject({ state: 'not there', anchor: 'Job' })
  expect(await measure(receipt('8'))).toMatchObject({ state: 'not read' })
  await act(print('Malformed'))
  const bad = await measure(receipt('7'))
  expect(bad).toMatchObject({ state: 'not read', reason: expect.stringMatching(/quoted/) })
  expect(await readFile(join(folder, bad.kept![0]!), 'utf8')).toBe('Job,Title\r\n7,"')
  const ambiguous = await act(print('Two'))
  expect(ambiguous).toMatchObject({ outcome: 'unknown', mismatch: true, because: expect.stringMatching(/more than one/) })
  expect(ambiguous).toHaveProperty('originalRecords', ['1', 'Ready', 'Save', '7'])
  expect(ambiguous).not.toHaveProperty('made')
  await png(join(folder, ambiguous.kept![0]!))
})

test('a wait can name an existing row, and two new rows with the same key cannot identify a file', async () => {
  await using root = await temp()
  await using worker = start()
  const { act, measure } = await beginVisit(worker, root.path)
  await act(open('/print-list'))
  expect(await act({ as, do: 'wait', row: '1', column: 'Stage', is: 'Ready' })).toMatchObject({ outcome: 'done', observed: 'Ready' })
  await act(print('Order'))
  const link = { as, in: { record: '2' }, role: 'link', name: 'Save' }
  expect(await measure({ ...link, field: 'clickable' })).toMatchObject({ state: 'read', value: 'true' })
  expect(await act({ as, do: 'wait', reading: link, is: 'Save' })).toMatchObject({ outcome: 'done' })
  expect(await measure({ ...link, in: { record: 'Save' } })).toMatchObject({
    state: 'more than one', reason: 'More than one row matches “Save”.',
  })
  expect(await act({ as, do: 'wait', row: 'Save', column: 'Stage', is: 'Ready' })).toMatchObject({
    outcome: 'not sent', because: 'More than one row matches “Save”.',
  })
  const tab = 'second'
  await act({ do: 'open', as, tab, path: '/print-list' })
  await act({ ...print('Order'), tab, makes: { name: 'repeat', key: 'Job', where: {} } })
  expect(await measure(receipt('2'))).toMatchObject({ state: 'more than one' })
})

test('a form refusal, dialog, scroll and transient message stay attached to the right tab', async () => {
  await using root = await temp()
  await using worker = start()
  const { act, measure, look } = await beginVisit(worker, root.path)
  const desk = { as: 'Lou', tab: 'desk' }
  const status = { ...desk, role: 'status' }
  const opening = await measure({ ...desk, path: '/desk', role: 'heading' })
  expect(opening).toMatchObject({ value: '"Lou"', after: { path: '/desk', status: 200 } })
  expect(opening.scan).toMatchObject({ state: 'complete', as: 'Lou', path: '/desk' })
  const result = await act({ ...click('Reserve'), ...desk, dialog: 'accept', result: 'request' })
  expect(result).toMatchObject({
    outcome: 'done', changed: true, loaded: false, form: { outcome: 'refused', button: 'Reserve', path: '/desk' },
    dialog: { text: 'Continue?', answer: 'accept' }, after: { notLoaded: [{ kind: 'refused', path: '/reserve', status: 409 }] },
  })
  expect(await act({ ...desk, do: 'wait', reading: status, is: 'Saved', fail: 'All taken' }))
    .toMatchObject({ outcome: 'not sent', observed: 'All taken' })
  expect(await measure(status)).toMatchObject({ value: '"All taken"' })
  expect(await look('Lou')).toMatchObject({ path: '/enter/Lou', scan: { state: 'complete', as: 'Lou', path: '/enter/Lou' } })
  expect((await look('Lou', 'desk')).text).toContain('All taken')
  await act({ do: 'reload', ...desk })
  expect(await measure(status)).toMatchObject({ value: '""' })
  for (const field of ['dialog', 'loaded', 'scrollBefore', 'scrollAfter'] as const) {
    expect(await measure({ ...desk, field, result: 'request' })).toMatchObject({ value: JSON.stringify(result[field]), kept: result.kept })
  }
  expect(await act({ ...click('Join'), ...desk })).toMatchObject({ form: { outcome: 'refused' } })
  expect(await act({ ...desk, do: 'wait', reading: status, is: 'The list is full' }))
    .toMatchObject({ outcome: 'done', after: { status: 409 } })
})

test('a slash too many at the start of an address stops neither a click nor what follows', async () => {
  await using root = await temp()
  await using worker = start()
  const { act, measure, look } = await beginVisit(worker, root.path)
  await act(open('/shelves'))
  expect(await act(click('Count'))).toMatchObject({
    outcome: 'done', after: { path: '/shelves', notLoaded: [{ kind: 'response', path: '//count', status: 404 }] },
  })
  expect(await measure({ as, role: 'status' })).toMatchObject({ state: 'read', value: '"Could not count"' })
  const there = { outcome: 'done', after: { path: '//shelves', status: 200 }, scan: { path: '//shelves' } }
  expect(await act({ as, do: 'click', role: 'link', name: 'Shelves' })).toMatchObject(there)
  expect(await act({ as, do: 'reload' })).toMatchObject(there)
  expect(await measure({ as, role: 'status' })).toMatchObject({ state: 'read', value: '"Not counted"', place: '//shelves' })
  expect(await look()).toMatchObject({ path: '//shelves' })
  expect(await act(click('Save'))).toMatchObject({ ...there, form: { path: '//shelves', button: 'Save', outcome: 'accepted' } })
  expect(await act({ as, do: 'back' })).toMatchObject(there)
})

test('the pages of a control are read without checking their accessibility', async () => {
  await using root = await temp()
  await using worker = start()
  const { input } = await beginVisit(worker, root.path)
  const attempt = 'control'
  await worker.call(begin, { ...input, attempt: { id: attempt, purpose: 'control', control: 'without the deciding step' } })
  const opened = await worker.call(step, { attempt, step: open('/desk') })
  expect(opened).toMatchObject({ outcome: 'done', after: { path: '/desk' } })
  const page = await worker.call(read, { attempt, id: 'desk', expectation: 'print', check: 'shown', reading: { as, lines: true } })
  expect(page).toMatchObject({ state: 'read', kept: [expect.stringMatching(/^reading-/)] })
  for (const { scan } of [opened, page]) expect(scan).toBeUndefined()
})

test('people share changes through the app but never cookies, named results or tabs', async () => {
  await using root = await temp()
  await using worker = start()
  const { act, measure, input, folder, look: inspect } = await beginVisit(worker, root.path)
  await expect(worker.call(begin, input)).rejects.toMatchObject({ code: codes.failed })
  await expect(worker.call(begin, { ...input, attempt: { id: 'trial', purpose: 'before' } }))
    .rejects.toMatchObject({ code: codes.wrongParams })
  await expect(worker.call(look, { attempt: 'missing', as })).rejects.toMatchObject({ code: codes.failed })
  await expect(inspect('missing')).rejects.toMatchObject({ code: codes.failed })
  await expect(inspect('Jae', 'unopened')).rejects.toMatchObject({ code: codes.failed })
  const edit = { as: 'Lou', do: 'request', method: 'PATCH', path: '/books', result: 'change', body: { title: 'Waves' } } as const
  const result = await act(edit)
  expect(result).toMatchObject({ outcome: 'done', status: 200, changed: false })
  expect(result.scan).toBeUndefined()
  expect(await readFile(join(folder, result.kept![0]!), 'utf8')).toBe('{"id":99999999999999999,"title":"Waves","reader":"Lou"}')
  await expect(act(edit)).rejects.toMatchObject({ code: codes.failed })
  const status = { as: 'Lou', result: 'change', field: 'status' } as const
  await expect(measure({ ...status, as: 'Jae' })).rejects.toMatchObject({ code: codes.failed })
  await expect(measure({ ...status, tab: 'other' })).rejects.toMatchObject({ code: codes.failed })
  expect(await measure(status)).toMatchObject({ place: 'PATCH /books', record: 'result change', value: '200', kept: result.kept })
  await act({ as: 'Jae', do: 'request', path: '/books', method: 'GET', result: 'shelf' })
  const body = { as: 'Jae', result: 'shelf', field: 'body' } as const
  for (const [pointer, value] of Object.entries({ '/id': '99999999999999999', '/title': '"Waves"', '/reader': '"Jae"' })) {
    expect(await measure({ ...body, pointer })).toMatchObject({ state: 'read', value })
  }
  expect(await measure({ as: 'Jae', path: '/', role: 'status' })).toMatchObject({ value: '"Queued"' })
  expect(await measure({ as, path: '/', role: 'heading' })).toMatchObject({ value: '"Guest"' })
  expect(await act({ as, do: 'request', method: 'POST', path: '/lost' })).toMatchObject({ outcome: 'unknown' })
})

test('a blocked control is observed without input and script failures preserve what is still usable', async () => {
  await using root = await temp()
  await using worker = start()
  const { act, measure, folder, look } = await beginVisit(worker, root.path)
  const opened = await act(open('/cover'))
  expect(opened.scan).toMatchObject({
    state: 'complete', as, path: '/cover', violations: expect.arrayContaining([expect.objectContaining({ rule: 'document-title' })]),
  })
  await png(join(folder, opened.scan!.kept![0]!))
  const button = { as, role: 'button', field: 'clickable' } as const
  const reading = await measure(button)
  expect(reading).toMatchObject({ state: 'read', value: 'false', blockedBy: expect.any(String) })
  expect(await measure({ ...button, all: true })).toMatchObject({ value: '[false]' })
  const refused = await act(click('Return'))
  expect(refused).toMatchObject({ outcome: 'not sent', blockedBy: reading.blockedBy })
  await png(join(folder, refused.kept![0]!))
  const usable = await act(open('/noise'))
  expect(usable).toMatchObject({ outcome: 'done', after: { empty: false, scriptErrors: ['TypeError'] } })
  expect((await look()).text).toContain('Desk')
  await png(join(folder, usable.kept![0]!))
  expect(await measure({ as, path: '/blank', lines: true })).toMatchObject({
    state: 'not read', after: { empty: true, path: '/blank', scriptErrors: ['Error'] },
  })
  expect(await measure({ as, path: '/broken', lines: true })).toMatchObject({
    state: 'not read', after: { path: '/broken', status: 503 }, scan: { state: 'failed', path: '/broken' },
  })
})

test('cancelling a wait stops its queue, leaving four other attempts live and the next one clean', async () => {
  await using root = await temp()
  await using worker = start()
  const [first, ...others] = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(id => beginVisit(worker, root.path, id)))
  const waiting = first!
  const cancel = new AbortController()
  const result = waiting.act({ as, do: 'wait', reading: { as, path: '/busy', role: 'status' }, is: 'Ready' }, cancel.signal)
  const queued = waiting.act({ as, do: 'request', method: 'POST', path: '/never' })
  const rejected = expect(queued).rejects.toMatchObject({ code: codes.failed })
  await Promise.all(others.map(async visit => {
    expect(await visit.measure({ as, path: '/', role: 'heading' })).toMatchObject({ value: '"Guest"' })
  }))
  await expect.poll(() => others[0]!.visits(), { timeout: 5000 }).toContain('/busy')
  cancel.abort()
  await expect(result).rejects.toMatchObject({ code: codes.cancelled })
  await rejected
  await waiting.end()
  expect(await readdir(waiting.folder)).toEqual([])
  await expect(waiting.look()).rejects.toMatchObject({ code: codes.failed })
  const fresh = await beginVisit(worker, root.path, 'fresh')
  expect(await fresh.measure({ as, path: '/', role: 'heading' })).toMatchObject({ value: '"Guest"' })
  expect(await fresh.act({ as, do: 'wait', reading: { as, path: '/later', in: { heading: 'Orders' }, role: 'status' }, is: 'Ready' }))
    .toMatchObject({
      outcome: 'done', observed: 'Ready', changed: true, scan: { state: 'complete', as, path: '/later' },
      after: { notLoaded: [{ kind: 'blocked', origin: 'https://images.example' }] },
    })
  const paths = await others[0]!.visits()
  expect(paths).not.toContain('/never')
  expect(paths.filter(path => path === '/later')).toHaveLength(1)
  for (const visit of others) expect((await visit.look()).path).toBe('/')
})

test.concurrent.each([
  ['/summary', '/summary'], ['/unfinished', '/unfinished'], ['/font', '/font'],
  ['/redirect', '/unfinished'], ['/redirect-font', '/font'],
] as const)('a wait on %s keeps the visible status at the page deadline', async (path, destination) => {
  await using root = await temp()
  await using worker = start()
  const { act, folder } = await beginVisit(worker, root.path)
  const redirect = path !== destination
  if (redirect) await act(open(path))
  const reading = { as, path: redirect ? undefined : path, role: 'status' }
  const result = await act({ as, do: 'wait', reading, is: 'Ready' })
  expect(result).toMatchObject({
    outcome: 'unknown', mismatch: true, because: expect.stringMatching(/Timed out after 15 seconds/),
    after: { path: destination }, observed: 'Loading',
  })
  await png(join(folder, result.kept![0]!))
})

test.concurrent('the wait deadline interrupts a streaming file and keeps the page without a partial download', async () => {
  await using root = await temp()
  await using worker = start()
  const { act, folder } = await beginVisit(worker, root.path)
  await act(open('/print-list'))
  await act(print('Slow'))
  const pictures = await readdir(folder)
  expect(pictures.every(name => name.endsWith('.png'))).toBe(true)
  const reading = { ...receipt('6'), in: { record: '6' }, column: 'Title' }
  const result = await act({ as, do: 'wait', reading, is: 'Rocks\nby the sea' }, AbortSignal.timeout(25_000))
  expect(result).toMatchObject({
    outcome: 'unknown', because: expect.stringMatching(/Timed out after 15 seconds/), after: { path: '/print-list' },
  })
  expect(new Set(await readdir(folder))).toEqual(new Set(Iterator.concat(pictures, result.kept!)))
  expect(result.kept).toHaveLength(1)
  await png(join(folder, result.kept![0]!))
})

test.each(['cancel', 'end', 'EOF'])('%s interrupts a streaming download without keeping it', async how => {
  await using root = await temp()
  await using worker = start()
  const slow = await beginVisit(worker, root.path)
  const other = await beginVisit(worker, root.path, 'other')
  const before = (await other.visits()).filter(path => path === '/print/6').length
  await slow.act(open('/print-list'))
  expect(await slow.act(print('Slow'))).toMatchObject({ made: { Slow: '6' } })
  const pictures = await readdir(slow.folder)
  expect(pictures.every(name => name.endsWith('.png'))).toBe(true)
  const cancel = new AbortController()
  const reading = slow.measure(receipt('6'), cancel.signal)
  const stopped = expect(reading).rejects.toMatchObject({
    code: how === 'end' ? codes.failed : how === 'cancel' ? codes.cancelled : codes.closed,
  })
  await expect.poll(async () => (await other.visits()).filter(path => path === '/print/6').length,
    { timeout: 5000 }).toBe(before + 1)
  if (how === 'cancel') cancel.abort()
  if (how === 'EOF') await worker.close()
  else {
    await slow.end()
    expect(await other.act(open('/'))).toMatchObject({ outcome: 'done' })
  }
  await stopped
  expect(new Set(await readdir(slow.folder))).toEqual(new Set(pictures))
})
