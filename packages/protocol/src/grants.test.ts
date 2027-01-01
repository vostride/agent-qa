import { expect, test } from 'vitest'
import { explain } from './base.ts'
import { Connections, grantForm, serverForm } from './grants.ts'

const review = 'a1'.repeat(32)
const read = { purpose: 'read', audience: 'private', connection: 'work', tool: 'lookup', review }
const reply = {
  purpose: 'report', audience: 'private', connection: 'work', tool: 'comment', review, destination: 'work.example.com/Press/OPS-8', action: 'reply',
  fixed: { item: 'OPS-8' }, fields: { text: ['difference', 'caseUrl'], requestId: 'operation.id' }, receipt: 'ref',
}
const create = {
  method: 'POST', url: 'https://tracker.example.com/tickets',
  fixed: { 'body.project': 'PRESS', 'headers.content-type': 'application/json', 'headers.authorization': 'Bearer {key.token}' },
  fields: { 'body.title': 'bug.title', 'body.text': ['bug.text', 'caseUrl'], 'headers.idempotency-key': 'bug.id' },
}
const search = { method: 'GET', url: 'https://tracker.example.com/tickets?text={bug}', fields: { bug: 'bug.id' } }
const open = {
  purpose: 'report', audience: 'private', extension: 'tracker', handler: 'open', action: 'open', destination: 'tracker.example.com/PRESS',
  when: { branch: 'main', verdict: 'broken' }, instruction: { file: '.agents/skills/publish/SKILL.md', words: 'File a ticket for each bug.' },
  sameKey: { field: 'headers.idempotency-key', days: 30 }, requests: [create],
}
const close = {
  ...open, handler: 'close', action: 'close', sameKey: undefined,
  requests: [{ method: 'POST', url: 'https://tracker.example.com/tickets/{number}/close', fields: { number: 'receipt.number' } }],
}
const summary = {
  ...open, handler: 'run_end:0', action: 'summary', sameKey: undefined,
  requests: [{ method: 'POST', url: 'https://chat.example.com/api/messages', fixed: { 'body.room': 'releases' }, fields: { 'body.text': 'verdict' } }],
}

const problem = (grant: object) => {
  const { error } = grantForm(grant).safeParse(grant)
  return error ? explain(error) : undefined
}

test('each kind of grant says exactly what it allows', () => {
  for (const grant of [
    { ...read, fixed: { item: 'OPS-8' } },
    { ...read, fixed: { team: 7 }, choices: { state: ['open', 'closed'] }, pattern: { item: 'OPS-[0-9]{1,6}' } },
    { ...read, scope: { base: 'b'.repeat(40), head: 'c'.repeat(64) } },
    { purpose: 'read', audience: 'public', connection: 'book', uri: 'manual://shop/shipping' },
    { ...read, use: 'reconcile', tool: 'receipt', destination: 'work.example.com/Press/OPS-8', fields: { operation: 'operation.id' }, receipt: 'ref' },
    reply, { ...reply, sameKey: { field: 'requestId', days: 1 } }, open, close, summary, { ...open, requests: [search, create] },
    { ...close, requests: [...close.requests, { method: 'POST', url: 'https://tracker.example.com/tickets/{related}/close', fields: { related: 'receipt.related' } }] },
    { ...close, requests: ['GET', 'PATCH'].map(method => ({ method, url: 'https://tracker.example.com/tickets/{number}', fields: { number: 'receipt.number' } })) },
    { ...open, requests: [create, { ...create, fixed: { ...create.fixed, 'body.project': 'BOOK' } }, { ...create, url: create.url + '/log' }] },
  ]) expect(problem(grant)).toBeUndefined()
})

const request = (change: object) => ({ ...open, requests: [{ ...create, ...change }] })
test.each<[string, object, string]>([
  ['another purpose', { ...read, purpose: 'write' }, 'Write read or report\n  → at purpose'],
  ['a name that nobody knows', { ...read, arguments: {} }, 'Unrecognized key: "arguments"'],
  ['no fingerprint', { ...read, review: 'latest' }, 'Copy the whole fingerprint'],
  ['an argument with two values', { ...read, fixed: { item: 'OPS-8' }, pattern: { item: 'OPS-[0-9]+' } }, '“item” already has a value in another list\n  → at pattern.item'],
  ['a broken pattern', { ...read, pattern: { item: '(OPS' } }, 'regular expression for the whole value, such as OPS-[0-9]{1,6}\n  → at pattern.item'],
  ['a pattern that breaks out', { ...read, pattern: { item: 'OPS)|(?:.*' } }, 'regular expression for the whole value'],
  ['a number that JSON has rounded', { ...read, fixed: { room: { id: 2 ** 53 } } }, 'too long to be compared exactly'],
  ['half a commit', { ...read, scope: { base: 'b'.repeat(40), head: 'c0ffee1' } }, 'Give a whole commit or the hash of a copied build\n  → at scope.head'],
  ['a group of resources', { purpose: 'read', audience: 'private', connection: 'book', uri: 'manual://shop/{page}' }, 'the exact URI of one resource'],
  ['a resource and a tool', { ...read, uri: 'manual://shop/shipping' }, 'Unrecognized keys: "tool", "review"'],
  ['a result that does not exist', { ...reply, fields: { text: 'password' } }, 'Name a result: verdict'],
  ['a summary about one bug', { ...summary, requests: [{ ...summary.requests[0], fields: { 'body.text': 'bug.title' } }] }, 'not about one bug'],
  ['a receipt before the report', request({ fields: { 'body.title': 'receipt.number' } }), 'No receipt exists yet'],
  ['the handler of another action', { ...open, handler: 'close' }, 'needs the handler open\n  → at handler'],
  ['a handler without its number', { ...summary, handler: 'run_end' }, 'Name open, close or run_end:0'],
  ['a repeated reply that the service would drop', { ...reply, fields: { text: 'difference', requestId: 'bug.id' }, sameKey: { field: 'requestId', days: 1 } }, 'holds just operation.id'],
  ['a write without the key that prevents a second one', { ...open, requests: [create, { ...create, url: create.url + '/log', fields: {} }] }, 'in every request that writes\n  → at sameKey.field'],
  ['a key that no request carries', { ...open, requests: [search] }, 'in every request that writes\n  → at sameKey.field'],
  ['two results in one place of an address', request({ url: 'https://tracker.example.com/{id}', fields: { ...create.fields, id: ['bug.id', 'verdict'] } }), 'Only one result fits'],
  ['a place of an address that looks like a field', request({ url: 'https://tracker.example.com/{body}', fields: { body: 'bug.id' } }), 'a name of letters and digits, such as {number}'],
  ['a header that is no text', request({ fixed: { 'headers.x-room': 7 } }), 'Write a header as text'],
  ['an instruction outside the app', { ...open, instruction: { file: '../other/SKILL.md' } }, 'a SKILL.md inside the app'],
  ['two requests that nobody can tell apart', { ...open, requests: [
    create, { ...create, fixed: Object.fromEntries(Object.entries(create.fixed).toReversed()), fields: { ...create.fields, 'body.text': 'bug.text' } },
  ] }, 'It looks like an earlier one. Give them different fixed values to tell them apart\n  → at requests[1]'],
  ['the same destination with its fields in another order', { ...summary, requests: [
    { ...create, fixed: { 'body.room': { team: 'arts', id: 41 } }, fields: {} },
    { ...create, fixed: { 'body.room': { id: 41, team: 'arts' } }, fields: {} },
  ] }, 'It looks like an earlier one'],
  ['the same ticket under another name', { ...close, requests: [
    ...close.requests, { method: 'POST', url: 'https://tracker.example.com/tickets/{id}/close', fields: { id: 'receipt.number' } },
  ] }, 'It looks like an earlier one'],
  ['the same space in a query', { ...open, requests: ['+', '%20'].map(space => ({ ...create, url: create.url + '?team=press' + space + 'office' })) }, 'It looks like an earlier one'],
  ['no request at all', { ...open, requests: [] }, 'requests'],
  ['any address of a server', request({ url: 'https://tracker.example.com/{path}' }), 'Say which result stands at {path} in the address'],
  ['any server', request({ url: 'https://{host}/tickets', fields: { ...create.fields, host: 'branch' } }), 'Write the whole address as it is sent'],
  ['an address that changes on the way', request({ url: 'https://tracker.example.com/a/../tickets' }), 'Write the whole address as it is sent'],
  ['a login in the address', request({ url: 'https://robin:{key.token}@tracker.example.com/tickets' }), 'Write the whole address as it is sent'],
  ['the key itself', request({ fixed: { 'headers.authorization': 'Bearer 1a2b3c' } }), 'never write the key itself\n  → at requests[0].fixed["headers.authorization"]'],
  ['a field outside the body', request({ fixed: { project: 'PRESS' } }), 'Write body, body.<field> or headers.<name in lowercase>'],
  ['a field inside a free one', request({ fields: { ...create.fields, body: 'report' } }), '“body” already covers it'],
])('%s is refused with its place', (_, grant, message) => {
  const shown = problem(grant)
  expect(shown).toContain(message)
  expect(shown).not.toContain('1a2b3c')
})

const pinned = 'manual@sha256:' + 'd'.repeat(64)
test('a server is one HTTPS address or one pinned image, and no message repeats what somebody typed', () => {
  const fits = (server: object) => serverForm(server).safeParse(server).success
  const work = { name: 'work', endpoint: 'https://work.example.com/Press/mcp?version=2', key: 'k-5' }
  const manual = { name: 'book', image: pinned, args: ['--shelf', '$HOME; rm'], environment: { BOOK_TOKEN: 'k-6' } }
  expect([work, { ...work, key: undefined }, manual, { ...manual, image: pinned.slice('manual@'.length) }].every(fits)).toBe(true)
  for (const server of [
    ...['http://work.example.com/mcp', 'https://work.example.com', 'https://k-5@work.example.com/mcp', 'https://work.example.com/mcp?api_key=k-5',
      'https://work.example.com/mcp#k-5', 'work.example.com/mcp', 'file:///k-5'].map(endpoint => ({ ...work, endpoint })),
    ...['manual:latest', 'manual', pinned.slice(0, -1), '--privileged@sha256:' + 'd'.repeat(64)].map(image => ({ ...manual, image })),
    { ...work, key: 'k-5\nk-7' }, { ...work, name: 'Work' }, { ...work, headers: { 'x-key': 'k-5' } }, { ...manual, env_file: 'k-6' },
    { ...manual, args: '--shelf' }, { ...manual, environment: { 'BOOK TOKEN': 'k-6' } }, { ...manual, environment: { BOOK_TOKEN: 'k-6\0' } },
  ]) {
    const { error } = serverForm(server).safeParse(server)
    expect(error && explain(error), JSON.stringify(server)).toMatch(/\S/)
    expect(explain(error!)).not.toMatch(/k-\d/)
  }
})

test('a saved file with two rows for one name fits nobody', () => {
  const [id, revision] = [crypto.randomUUID(), crypto.randomUUID()]
  const connection = { id, name: 'work', endpoint: 'https://work.example.com/mcp' }
  const grant = { id: 'issue', revision, grant: { ...read, fixed: { item: 'OPS-8' } } }
  const row = { project: '/shop/.git', connections: [connection], grants: [grant] }
  expect(Connections.safeParse([row, { ...row, project: '/shop' }]).success).toBe(true)
  for (const rows of [[row, row], [{ ...row, connections: [connection, { ...connection, id: revision }] }], [{ ...row, grants: [grant, { ...grant, revision: id }] }], {}, [[]]]) {
    expect(Connections.safeParse(rows).success).toBe(false)
  }
})
