import type { StepReply } from '@vostride/protocol/worker'
import { expect, test } from 'vitest'
import { met } from './timing.ts'

type Sent = NonNullable<StepReply['sent']>
const click = { do: 'click', role: 'button', name: 'Borrow' } as const
const people = [{ as: 'Ida', ...click }, { as: 'Per', ...click }] as const
const borrow = { method: 'POST', path: '//api/loans?desk=a|b', kind: 'write' } as const
const report = { ...borrow, path: '/seen' } as const
const lookup = { method: 'GET', path: '/free', kind: 'request' } as const
const page = { method: 'POST', path: '/loans', kind: 'document' } as const

const replies = (ida: Sent, per: Sent, live?: true): StepReply[] => [ida, per].map(sent => ({ outcome: 'done', sent, live }))
// Each pair as the app got it, here with Per first
function released(...pairs: [per: Sent[number], ida: Sent[number]][]) {
  const requests = pairs.flatMap(pair => pair.map(({ method, path, kind }, i) => ({
    as: i ? 'Ida' : 'Per', method, path, status: 200, destination: kind === 'document' ? 'document' : 'empty',
  })))
  return { timing: 'reverse', requests } as const
}

test.for<[what: string, result: ReturnType<typeof released>, replies: StepReply[], missed?: string]>([
  ['two saves', released([borrow, borrow]), replies([borrow], [borrow, lookup])],
  ['two forms', released([page, page]), replies([page], [page])],
  ['a popup after a lookup at the same address', released([borrow, { ...lookup, kind: 'document' }]), replies([lookup], [borrow]), 'Ida’s click sent no matching HTTP request.'],
  ['a click and a request step', released([borrow, borrow]), replies([borrow], [{ ...borrow, kind: 'request' }])],
  ['the reports of other tabs, then both saves', released([report, report], [borrow, borrow]), replies([borrow], [borrow])],
  ['both saves, then a report of a single page', released([borrow, borrow], [report, report]), replies([borrow, report], [borrow])],
  ['both saves, then the same address once more', released([borrow, borrow], [borrow, borrow]), replies([borrow], [borrow])],
  ['two saves beside a live connection', released([borrow, borrow]), replies([borrow], [borrow], true)],
  ['a save beside another tab', released([report, borrow], [borrow, report]), replies([borrow], [borrow]), 'Per’s click sent no matching HTTP request.'],
  ['a click without a save beside another tab that saves there', released([borrow, borrow]), replies([], [borrow]), 'Ida’s click sent no matching HTTP request.'],
  ['another tab that changes the same thing in another way', released([borrow, { ...borrow, method: 'PUT' }]), replies([borrow], [borrow]), 'Ida’s click sent no matching HTTP request.'],
  ['nothing but other tabs', released([report, report]), replies([borrow], [borrow]), 'Ida’s click sent no matching HTTP request.'],
  ['a live move beside another tab', released([report, report]), replies([], [], true), 'A way to let both arrive together. The page sends this over a live connection, and vostride can only do it with requests.'],
  ['a live move beside a poll', released([report, report]), replies([lookup], [lookup], true), 'A way to let both arrive together. The page sends this over a live connection, and vostride can only do it with requests.'],
])('%s', ([, result, sent, missed]) => {
  expect(met(result, people, sent)).toEqual(missed ? { missed: { details: missed, remedy: expect.any(String) } } : { timing: 'reverse' })
})

test('the proxy’s own reason counts unless the action sent nothing or went over a live connection', () => {
  const late = { details: 'Ida’s page asked for its data only after it had opened.', remedy: 'Try a request for that data instead of opening the page.' }
  expect(met(late, people, replies([page], [borrow]))).toEqual({ missed: late })
  expect(met(late, people, replies([borrow], [])).missed?.details).toBe('Per’s click sent no matching HTTP request.')
  expect(met(late, people, replies([], [borrow], true)).missed?.remedy).toBe('Click at once with a colleague.')
})
