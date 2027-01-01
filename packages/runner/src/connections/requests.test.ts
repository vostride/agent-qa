import { expect, test } from 'vitest'
import type { HttpRequest } from '@vostride/protocol/grants'
import { press } from '../../../../tests/connections/project.ts'
import { accessFor } from './access.ts'
import { allow, authorize, type Operation } from './grants.ts'
import { fitting, type Sent } from './requests.ts'

const json = { 'content-type': 'application/json' }
const message: HttpRequest = {
  method: 'POST', url: 'https://chat.example.com/api/messages',
  fixed: { 'body.room': 'releases', 'headers.content-type': 'application/json', 'headers.authorization': 'Bearer {key.bot}' },
  fields: { 'body.text': ['verdict', 'caseUrl'], 'body.blocks': 'report' },
}
const results = { verdict: 'broken', caseUrl: 'https://check.example.com/7', 'receipt.number': 12, 'bug.id': 'b-1', 'operation.id': 'op-1' }
const body = (change: object = {}) => JSON.stringify({ room: 'releases', text: 'The check is broken, see https://check.example.com/7', ...change })
const send = (change: Partial<Sent> = {}): Sent => ({
  method: 'POST', url: message.url, headers: { ...json, authorization: 'Bearer {key.bot}' }, body: body(), ...change,
})

test('a message to the approved room may put the result into words and blocks of its own', () => {
  for (const sent of [
    send(), send({ body: body({ blocks: [{ type: 'section', text: { text: '*broken*' } }] }) }), send({ body: JSON.stringify({ room: 'releases' }, null, 2) }),
    send({ headers: { ...send().headers, 'Content-Type': 'application/json', 'user-agent': 'node', accept: '*/*', 'content-length': '80', host: 'chat.example.com' } }),
  ]) expect(fitting([message], sent, results)).toEqual([0])
})

test.each<[string, Partial<Sent>, string]>([
  ['another room', { body: body({ room: 'general' }) }, '“body.room” is not what was approved.'],
  ['no room', { body: JSON.stringify({ text: 'broken' }) }, '“body.room” is missing.'],
  ['two rooms', { body: '{"room":"general","room":"releases"}' }, 'The body is not JSON, or it names a field twice.'],
  ['a room as a list', { body: body({ room: ['releases'] }) }, '“body.room” is not what was approved.'],
  ['a second field that some servers read as the first', { body: body({ Room: 'general' }) }, '“body.Room” was not approved.'],
  ['a field that means a path', { body: body({ 'room.name': 'general' }) }, '“body.room.name” has a dot in its name'],
  ['a field for everybody', { body: body({ notify: '@all' }) }, '“body.notify” was not approved.'],
  ['a list of messages', { body: `[${body()},${body({ room: 'general' })}]` }, '“body” has no fields to compare.'],
  ['a body of another type', { headers: { ...send().headers, 'content-type': 'text/plain' } }, '“headers.content-type” is not what was approved.'],
  ['no body', { body: undefined }, '“body.room” is missing.'],
  ['broken JSON', { body: body().slice(0, -1) }, 'The body is not JSON, or it names a field twice.'],
  ['another key', { headers: { ...json, authorization: 'Bearer {key.admin}' } }, '“headers.authorization” is not what was approved.'],
  ['no key', { headers: json }, '“headers.authorization” is missing.'],
  ['the key in the text', { body: body({ text: 'broken {key.bot}' }) }, '“body.text” may not hold a key.'],
  ['the key deep in a block', { body: body({ blocks: [{ text: ['{key.bot}'] }] }) }, '“body.blocks” may not hold a key.'],
  ['a header that changes the method', { headers: { ...send().headers, 'X-HTTP-Method-Override': 'DELETE' } }, '“headers.x-http-method-override” was not approved.'],
  ['another method', { method: 'PUT' }, 'Nobody approved PUT “https://chat.example.com/api/messages”.'],
  ['another path', { url: 'https://chat.example.com/api/messages/7' }, 'The address is not the approved one.'],
  ['another server', { url: 'https://chat.example.com.evil.example/api/messages' }, 'Nobody approved POST'],
  ['a question behind the address', { url: message.url + '?room=general' }, 'Nobody approved POST'],
  ['another port', { url: 'https://chat.example.com:8443/api/messages' }, 'Nobody approved POST'],
  ['a server that only repeats the address', { url: 'https://evil.example/?to=https://chat.example.com/api/messages' }, 'Nobody approved POST'],
  ['an empty field', { body: body({ ro: {} }) }, '“body.ro” was not approved.'],
])('%s is refused by its name', (_, change, problem) => {
  expect(fitting([message], send(change), results)).toContain(problem)
})

const close: HttpRequest = {
  method: 'POST', url: 'https://tracker.example.com/tickets/{number}/close?by={who}', fields: { number: 'receipt.number', who: 'bug.id', 'body.ticket': 'receipt.number' },
}
test('an address and a body name only the ticket of the receipt', () => {
  const sent = (path: string, ticket: unknown = 12): Sent => ({ method: 'POST', url: 'https://tracker.example.com/tickets/' + path, headers: json, body: JSON.stringify({ ticket }) })
  const withType = { ...close, fixed: { 'headers.content-type': 'application/json' } }
  const fits = (sent: Sent, known: object = results) => fitting([withType], sent, known)
  for (const good of [sent('12/close?by=b-1'), sent('1%32/close?by=b%2D1'), sent('12/close?by=b-1', '12')]) expect(fits(good)).toEqual([0])
  for (const path of ['13/close?by=b-1', '12/../13/close?by=b-1', '12%2F..%2F13/close?by=b-1', '/close?by=b-1', '12/close?by=', '12/close?by=b-1&all=1', '%ZZ/close?by=b-1', '12/close?by=b-1#all']) {
    expect(fits(sent(path)), path).toContain('Nobody approved POST')
  }
  for (const ticket of [13, [12], null, { id: 12 }]) expect(fits(sent('12/close?by=b-1', ticket))).toBe('“body.ticket” is not the receipt.number of this report.')
  expect(fits({ ...sent('12/close?by=b-1'), body: '{}' })).toBe('“body.ticket” is missing.')
  // Without a receipt there is no ticket to name, and neither a broken address nor a step to another folder can stand for it.
  for (const path of ['undefined', '%ZZ', '', '12']) expect(fits(sent(path + '/close?by=b-1'), { 'bug.id': 'b-1' }), path).toContain('does not name the receipt.number')
  for (const step of ['.', '..', '%2e%2e']) expect(fits(sent(step + '/close?by=b-1'), { ...results, 'receipt.number': decodeURIComponent(step) })).toContain('Nobody approved')
  expect(fits(sent('a%20b/close?by=c+d%2Be'), { 'receipt.number': 'a b', 'bug.id': 'c d+e' })).toBe('“body.ticket” is not the receipt.number of this report.')
  expect(fits(sent('a%20b/close?by=c+d%2Be', 'a b'), { 'receipt.number': 'a b', 'bug.id': 'c d+e' })).toEqual([0])
})

test('a receipt may hold the whole address of a ticket, and the grant still says how it begins', () => {
  const step = (method: 'PATCH' | 'POST', rest = ''): HttpRequest => ({
    method, url: `https://tracker.example.com/press/tickets/{ticket}${rest}`, fields: { ticket: 'receipt.url' },
  })
  const sent = (method: string, url: string, receipt: unknown) => fitting([step('PATCH'), step('POST', '/notes')], { method, url, headers: {} }, { 'receipt.url': receipt })
  const url = 'https://tracker.example.com/press/tickets/12'
  expect([sent('PATCH', url, url), sent('POST', url + '/notes', url), sent('PATCH', url, 'HTTPS://tracker.example.com:443/press/tickets/12')]).toEqual([[0], [1], [0]])
  for (const [other, receipt] of [
    [url, url.replace('12', '13')], [url.replace('press', 'shop'), url.replace('press', 'shop')], ['https://evil.example/press/tickets/12', 'https://evil.example/press/tickets/12'],
    [url + '/private', url + '/private'], [url, url + '/notes'], [url, 'tickets/12'], [url, undefined], [url, [url]],
  ] as const) expect(sent('PATCH', other, receipt), other).toContain('Nobody approved PATCH')
})

test('a reply cannot fall back to the whole room when the receipt lacks a thread number', () => {
  const reply: HttpRequest = { ...message, fields: { ...message.fields, 'body.thread': 'receipt.number' } }
  const thread = send({ body: body({ thread: 12 }) })
  expect(fitting([reply], thread, results)).toEqual([0])
  expect(fitting([reply], send(), { verdict: 'broken' })).toBe('“body.thread” is missing.')
})

test('JSON counts by its fields even if its type does not say so', () => {
  const headers = { 'content-type': 'text/plain;charset=UTF-8' }
  const untyped: HttpRequest = { method: 'POST', url: message.url, fixed: { 'headers.content-type': headers['content-type'], 'body.room': 'releases' }, fields: { 'body.text': 'verdict' } }
  const sent = (body: string) => fitting([untyped], { method: 'POST', url: message.url, headers, body }, results)
  expect(sent(body())).toEqual([0])
  expect(sent(body({ room: 'general' }))).toBe('“body.room” is not what was approved.')
  expect(sent('room=releases&text=broken')).toContain('The body is not JSON')
  const whole: HttpRequest = { ...untyped, fixed: { 'headers.content-type': headers['content-type'], body: 'releases: broken' }, fields: {} }
  expect(fitting([whole], { method: 'POST', url: message.url, headers, body: 'releases: broken' }, results)).toEqual([0])
  const list: HttpRequest = { method: 'POST', url: message.url, fixed: { 'headers.content-type': 'application/json', body: ['releases'] } }
  expect(fitting([list], { method: 'POST', url: message.url, headers: json, body: '[ "releases" ]' }, results)).toEqual([0])
})

test('a long number cannot pass for the approved one', () => {
  const room = 9007199254740991
  const numbered = { ...message, fixed: { ...message.fixed, 'body.room': room } }
  const sent = (number: string) => send({ body: `{"room":${number},"text":"Order 9007199254740993 is missing"}` })
  expect(fitting([numbered], sent(String(room)), results)).toEqual([0])
  for (const number of ['9007199254740991.1', '9007199254740993', '9.007199254740991e15', '9007199254740991.0']) expect(fitting([numbered], sent(number), results), number).toBe('“body.room” is not what was approved.')
  expect(fitting([{ ...message, fields: { 'body.text': 'verdict', 'body.at': 'report' } }], send({ body: body({ at: 0 }).replace('0}', '9007199254740993}') }), results)).toEqual([0])
})

test('a form is read by its fields, and a whole body as it stands', () => {
  const headers = { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' }
  const form: HttpRequest = { method: 'POST', url: message.url, fixed: { 'headers.content-type': headers['content-type'], 'body.room': 'releases', 'body.tag': ['a', 'b'] }, fields: { 'body.text': 'verdict' } }
  const sent = (body: string) => fitting([form], { method: 'POST', url: message.url, headers, body }, results)
  expect(sent('room=releases&tag=a&tag=b&text=It+is+broken')).toEqual([0])
  expect(sent('tag=a&room=releases&tag=b&text=broken%26room%3Dgeneral')).toEqual([0])
  expect(sent('room=releases&tag=a&tag=b&text=broken&room=general')).toBe('“body.room” is not what was approved.')
  expect(sent('room=releases&tag=a&text=broken')).toBe('“body.tag” is not what was approved.')
  expect(sent('room=releases&tag=a&tag=b&room[]=general')).toBe('“body.room[]” was not approved.')
  const plain: HttpRequest = { method: 'PUT', url: message.url, fixed: { ...form.fixed, body: 'room=releases' } }
  delete plain.fixed!['body.room']
  delete plain.fixed!['body.tag']
  const put = (body: string) => fitting([plain], { method: 'PUT', url: message.url, headers, body }, results)
  expect([put('room=releases'), put('room=general'), put('')]).toEqual([[0], '“body” is not what was approved.', '“body” is missing.'])
})

test('the key that prevents a second effect has to stand there exactly', () => {
  const keyed: HttpRequest = { ...message, fields: { ...message.fields, 'headers.idempotency-key': 'bug.id' } }
  const sent = (key?: string) => send({ headers: { ...send().headers, ...key === undefined ? {} : { 'Idempotency-Key': key } } })
  const fits = (key?: string) => fitting([keyed], sent(key), results, 'headers.idempotency-key')
  const missing = '“headers.idempotency-key” is missing.'
  expect([fits('b-1'), fits('b-1 again'), fits()]).toEqual([[0], '“headers.idempotency-key” is not the bug.id of this report.', missing])
  expect(fitting([keyed], sent(), { verdict: 'broken' }, 'headers.idempotency-key')).toBe(missing)
})

test('one action can search first and then write, and each request is told apart', () => {
  const search: HttpRequest = { method: 'GET', url: 'https://chat.example.com/api/search?q={id}', fields: { id: 'bug.id' } }
  const twice = [search, message, { ...message, fixed: { ...message.fixed, 'body.room': 'archive' } }, message]
  expect(fitting(twice, { method: 'GET', url: 'https://chat.example.com/api/search?q=b-1', headers: {} }, results)).toEqual([0])
  expect(fitting(twice, send(), results)).toEqual([1, 3])
  expect(fitting(twice, send({ body: body({ room: 'archive' }) }), results)).toEqual([2])
  expect(fitting(twice, send({ body: body({ room: 'general' }) }), results)).toBe('“body.room” is not what was approved.')
  expect(fitting(twice, { method: 'DELETE', url: message.url, headers: {} }, results)).toBe('Nobody approved DELETE “https://chat.example.com/api/messages”.')
})

test('a project approves an extension for one room on a server that has two', async () => {
  await using made = await press()
  const { project, shop, feature } = made
  const grant = { purpose: 'report', audience: 'private', extension: 'chat', handler: 'run_end:0', action: 'summary', destination: 'chat.example.com/releases', requests: [message] }
  await expect(allow(project, 'releases', grant, {})).rejects.toThrow('Set up the delivery record')
  const { revision } = await allow(project, 'releases', grant, { history: 'record-1' })
  const access = await accessFor({ folder: shop, principal: 'robin', audience: 'private', report: 'Tell releases.' }, { folder: shop }, { folder: feature })
  const operation = {
    use: 'report', revision, destination: 'chat.example.com/releases', action: 'summary', verdict: 'broken', instruction: { from: 'invocation' }, results,
  } as const satisfies Operation
  expect(await authorize(access, 'releases', operation)).toMatchObject({ id: 'releases', history: 'record-1', grant: { extension: 'chat', handler: 'run_end:0' } })
  expect(await authorize(access, 'releases', { ...operation, request: send() })).toMatchObject({ requests: [0] })
  expect(await authorize(access, 'releases', { ...operation, request: send({ body: body({ room: 'general' }) }) })).toEqual({ problem: '“releases”: “body.room” is not what was approved.' })
})
