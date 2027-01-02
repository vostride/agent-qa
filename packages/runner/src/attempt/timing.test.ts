import type { StepReply } from '@vostride/protocol/worker'
import { expect, test } from 'vitest'
import { met } from './timing.ts'

type Sent = NonNullable<StepReply['sent']>
const click = { do: 'click', role: 'button', name: 'Borrow' } as const
const people = [{ as: 'Ida', ...click }, { as: 'Per', ...click }] as const
const borrow = { method: 'POST', path: '//api/loans?desk=a|b', kind: 'write' } as const
const report = { ...borrow, path: '/seen' } as const
const update = { ...borrow, path: '/profile' } as const
const receipt = { ...borrow, path: '/receipt' } as const
const lookup = { method: 'GET', path: '/free', kind: 'request' } as const
const page = { method: 'POST', path: '/loans', kind: 'document' } as const

const order = (cart: number) => ({ ...borrow, path: `/carts/${cart}/order` })
const address = (cart: number) => ({ ...borrow, path: `/carts/${cart}/address` })
const change = (name: string) => ({ ...borrow, path: '/carts/7', name })

const replies = (ida: Sent, per: Sent, live?: true): StepReply[] => [ida, per].map(sent => ({ outcome: 'done', sent, live }))
// Each pair as the app got it, here with Per first
function released(...pairs: [per: Sent[number], ida: Sent[number]][]) {
  const requests = pairs.flatMap(pair => pair.map(({ method, path, name, kind }, i) => ({
    as: i ? 'Ida' : 'Per', method, path, name, status: 200, destination: kind === 'document' ? 'document' : 'empty',
  })))
  return { timing: 'reverse', requests } as const
}

test.for<[what: string, result: ReturnType<typeof released>, replies: StepReply[], missed?: string]>([
  ['two saves', released([borrow, borrow]), replies([borrow], [borrow, lookup])],
  ['two saves, and both pages load the list again', released([borrow, borrow]), replies([borrow, lookup], [borrow, lookup])],
  ['two saves, and both go to the next page', released([borrow, borrow]), replies([borrow, { ...lookup, kind: 'document' }], [borrow, { ...lookup, kind: 'document' }])],
  ['different writes', released([borrow, update]), replies([update], [borrow])],
  ['different operations at one address', released([change('order'), change('reserve')]), replies([change('reserve')], [change('order')])],
  ['orders from two carts', released([order(8), order(7)]), replies([address(7), order(7)], [order(8)])],
  ['several orders, one of them for the same cart', released([order(9), order(9)]), replies([order(7), order(9)], [order(9), order(8)])],
  ['different writes and a shared receipt', released([borrow, update], [receipt, receipt]), replies([update, receipt], [borrow, receipt])],
  ['a receipt for one person', released([borrow, borrow]), replies([borrow, receipt], [borrow])],
  ['a retry after a refusal', released([borrow, borrow]), replies([borrow], [borrow, borrow])],
  ['a retry beside a receipt, then reports of both', released([borrow, borrow], [borrow, receipt], [report, report]), replies([borrow, receipt, report], [borrow, borrow, report])],
  ['a lookup before a save', released([borrow, borrow]), replies([lookup, borrow], [borrow])],
  ['two forms', released([page, page]), replies([page], [page])],
  ['reports from the pages behind two forms', released([page, page]), replies([page, report], [page, report])],
  ['a popup after a lookup at the same address', released([borrow, { ...lookup, kind: 'document' }]), replies([lookup], [borrow]), 'Ida’s click sent no matching HTTP request.'],
  ['a click and a request step', released([borrow, borrow]), replies([borrow], [{ ...borrow, kind: 'request' }])],
  ['the reports of other tabs, then both saves', released([report, report], [borrow, borrow]), replies([borrow], [borrow])],
  ['both saves, then a report of a single page', released([borrow, borrow], [report, report]), replies([borrow, report], [borrow])],
  ['both saves, then the same address once more', released([borrow, borrow], [borrow, borrow]), replies([borrow], [borrow])],
  ['two saves beside a live connection', released([borrow, borrow]), replies([borrow], [borrow], true)],
  ['a save beside another tab', released([report, borrow], [borrow, report]), replies([borrow], [borrow]), 'Per’s click sent no matching HTTP request.'],
  ['a click without a save beside another tab that saves there', released([borrow, borrow]), replies([], [borrow]), 'Ida’s click sent no matching HTTP request.'],
  ['another tab that changes the same thing in another way', released([borrow, { ...borrow, method: 'PUT' }]), replies([borrow], [borrow]), 'Ida’s click sent no matching HTTP request.'],
  ['another tab that sends a different operation', released([change('order'), change('saveAddress')]), replies([change('reserve')], [change('order')]), 'Ida’s click sent no matching HTTP request.'],
  ['nothing but other tabs', released([report, report]), replies([borrow], [borrow]), 'Ida’s click sent no matching HTTP request.'],
  ['a live move beside another tab', released([report, report]), replies([], [], true), 'A way to let both arrive together. The page sends this over a live connection, and vostride can only do it with requests.'],
  ['a live move beside a poll', released([report, report]), replies([lookup], [lookup], true), 'A way to let both arrive together. The page sends this over a live connection, and vostride can only do it with requests.'],
])('%s', ([, result, sent, missed]) => {
  expect(met(result, people, sent)).toEqual(missed ? { missed: { details: missed, remedy: expect.any(String) } } : { timing: 'reverse' })
})

const issue = { missed: {
  details: 'An extra write kept the two matching requests from arriving together.',
  remedy: 'Use a request step for each person to send just the write that matters.',
} }
const crowded = { details: 'Ida’s click sent several requests at once.', remedy: 'Use a request step.' }

test('a write that meets the other person’s earlier update cannot prove that both reservations met', () => {
  expect(met(released([borrow, update]), people, replies([update, borrow], [borrow]))).toEqual(issue)
  expect(met(released([update, borrow]), people, replies([borrow], [update, borrow]))).toEqual(issue)
  // A request step of the other person is as good as a click.
  expect(met(released([borrow, update]), people, replies([update, borrow], [{ ...borrow, kind: 'request' }]))).toEqual(issue)
  const forms = replies([report, update, page], [report, page])
  expect(met(released([report, report], [page, update]), people, forms)).toEqual(issue)
  expect(met(released([report, report], [page, page]), people, forms)).toEqual({ timing: 'reverse' })
  // A background tab, rather than the selected tab, can also send the update.
  expect(met(released([report, report], [borrow, update]), people, replies([report, borrow], [report, borrow]))).toEqual(issue)
  // A refetch at the same address is too late to prove that the first two met.
  expect(met(released([borrow, update], [borrow, borrow]), people, replies([update, borrow], [borrow, borrow]))).toEqual(issue)
  // A previous try lined up the reports. The two reservations left separately, on opposite sides of them.
  expect(met(released([report, report]), people, replies([report, borrow], [borrow, report]), new Set(['POST /seen']))).toEqual(issue)
  const targets = new Set<string>()
  const sent = replies([report, update, borrow, receipt], [report, borrow, receipt])
  expect(met(released([report, report], [borrow, update], [receipt, borrow]), people, sent, targets)).toEqual(issue)
  expect(targets).toEqual(new Set(['POST ' + borrow.path, 'POST /receipt']))
  expect(met(released([report, report], [borrow, borrow], [receipt, receipt]), people, sent, targets)).toEqual({ timing: 'reverse' })
  // Only the earlier try had a receipt for both.
  expect(met(released([borrow, borrow]), people, replies([borrow, receipt], [borrow]), targets)).toEqual({ timing: 'reverse' })
})

test('an order that meets the address for the other person’s cart cannot prove that both orders met', () => {
  const targets = new Set<string>()
  expect(met(released([order(8), address(7)]), people, replies([address(7), order(7)], [order(8)]), targets)).toEqual(issue)
  expect(targets).toEqual(new Set(['POST /carts/*/order']))
  // One click orders from several carts, and the other person from one of these. The next try can have other IDs.
  const several = new Set<string>()
  expect(met(released([order(9), order(7)]), people, replies([order(7), order(9)], [order(9)]), several)).toEqual(issue)
  expect(several).toEqual(new Set(['POST /carts/9/order', 'POST /carts/*/order']))
  // An app can send both to one address.
  const named = replies([change('saveAddress'), change('order')], [change('order')])
  expect(met(released([change('order'), change('saveAddress')]), people, named)).toEqual(issue)
  expect(met(released([change('order'), change('order')]), people, named)).toEqual({ timing: 'reverse' })
  // Two pages can name the same mutation differently or not at all, and one page can use a mutation for two things.
  for (const quick of [change('QuickOrder/order'), change('/order')]) {
    const pages = replies([change('SaveAddress/saveAddress'), change('CartOrder/order')], [quick])
    expect(met(released([quick, change('SaveAddress/saveAddress')]), people, pages)).toEqual(issue)
    expect(met(released([quick, change('CartOrder/order')]), people, pages)).toEqual({ timing: 'reverse' })
  }
  const twice = replies([change('SaveAddress/updateCart'), change('Order/updateCart')], [change('Order/updateCart')])
  expect(met(released([change('Order/updateCart'), change('SaveAddress/updateCart')]), people, twice)).toEqual(issue)
  // Only the ID may differ, not what stands right behind it.
  const at = (path: string) => ({ ...borrow, path })
  expect(met(released([at('/desks/5:take'), at('/desks/4:hold')]), people, replies([at('/desks/4:hold'), at('/desks/4:take')], [at('/desks/5:take')]))).toEqual(issue)
})

test('a persisted operation and its full mutation have to meet after a save', () => {
  const save = change('SaveAddress/updateCart')
  const full = change('Order/updateCart')
  const persisted = change('Order')
  for (const [first, second] of [[full, persisted], [persisted, full]] as const) {
    const targets = new Set<string>()
    const sent = replies([save, first], [second])
    expect(met(released([second, save]), people, sent, targets)).toEqual(issue)
    expect(targets).toContain('POST /carts/7#Order')
    expect(met(released([second, first]), people, sent, targets)).toEqual({ timing: 'reverse' })
  }
})

test('if the server does not know a persisted operation, the full mutation that follows has to meet the other one', () => {
  const save = change('SaveAddress/saveAddress')
  // Many operations are named like their field.
  for (const name of ['Order', 'order']) {
    const persisted = change(name)
    const full = change(name + '/order')
    // The other page can send the full text at once, under the same name, another one or none.
    for (const other of [full, change('QuickOrder/order'), change('/order')]) {
      const targets = new Set<string>()
      const sent = replies([save, persisted, full], [other])
      for (const early of [save, persisted]) expect(met(released([other, early]), people, sent, targets)).toEqual(issue)
      expect(targets).not.toContain('POST /carts/7#' + name)
      expect(met(released([other, full]), people, sent, targets)).toEqual({ timing: 'reverse' })
    }
    const both = replies([persisted, full], [persisted, report, full])
    expect(met(released([persisted, persisted], [report, full]), people, both)).toEqual(issue)
    expect(met(released([persisted, persisted], [full, full]), people, both)).toEqual({ timing: 'reverse' })
    // The server can already know one page's version of the same operation.
    const one = replies([persisted, full], [persisted])
    expect(met(released([persisted, persisted]), people, one)).toEqual(issue)
    expect(met(released([persisted, full]), people, one)).toEqual({ timing: 'reverse' })
    const other = replies([save, persisted], [persisted, full])
    expect(met(released([persisted, save], [full, persisted]), people, other)).toEqual({ timing: 'reverse' })
    // The full text could have taught the server the hash before the other page got past its save, also if a report ended the try.
    for (const result of [released([persisted, save]), crowded]) {
      const targets = new Set<string>()
      expect(met(result, people, other, targets)).toHaveProperty('missed')
      expect(targets).toEqual(new Set(['POST /carts/7#' + name, 'POST /carts/*#' + name]))
    }
  }
})

test('the proxy’s own reason counts unless the action sent nothing or went over a live connection', () => {
  const late = { details: 'Ida’s page asked for its data only after it had opened.', remedy: 'Try a request for that data instead of opening the page.' }
  expect(met(late, people, replies([page], [borrow]))).toEqual({ missed: late })
  expect(met(late, people, replies([borrow], [])).missed?.details).toBe('Per’s click sent no matching HTTP request.')
  expect(met(late, people, replies([], [borrow], true)).missed?.remedy).toBe('Click at once with a colleague.')
})

test('every try that misses tells the next one which writes belong together', () => {
  // A report beside the extra save ended the first one. In the others only other tabs met, or one of them came first.
  for (const result of [crowded, released([report, report]), released([report, borrow])]) {
    const targets = new Set<string>()
    expect(met(result, people, replies([update, borrow], [borrow]), targets)).toHaveProperty('missed')
    expect(targets).toEqual(new Set(['POST ' + borrow.path]))
  }
})
