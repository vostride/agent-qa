import { once } from 'node:events'
import { connect, type AddressInfo, type Server, type Socket } from 'node:net'
import { text } from 'node:stream/consumers'
import type { ExtensionAPI, Reading, Test } from '@vostride/sdk'
import { expect, test } from 'vitest'
import mail from '../../packages/runner/extensions/mail.ts'

const app = { url: 'http://127.0.0.1:8080' }
const to = 'fern@example.org'
const first = { to, mail: '1' }
const from = 'Orchard <orchard@example.org>'
const subject = 'Harvest day'
const token = 'C38f6a1289bc'
const link = `${app.url}/accept/${token}`
const button = `<a href="${link}">Reserve a basket</a>`
const html = 'Content-Type: text/html; charset=utf-8'
const crlf = '\r\n'
const base64 = (text: string) => new TextEncoder().encode(text).toBase64()

function envelope(body: string, recipients = [to], headers = '', title = subject) {
  return [
    'MAIL FROM:<orchard@example.org>', ...recipients.map(address => `RCPT TO:<${address}>`), 'DATA',
    `From: ${from}`, `To: ${recipients[0]}`, ...(title ? [`Subject: ${title}`] : []), ...(headers ? [headers] : []),
    '', body.replaceAll(/\r?\n/g, crlf).replaceAll(/^\./gm, '..'), '.',
  ].join(crlf)
}

function exchange(socket: Socket, commands: string[]) {
  socket.write(['EHLO sender', ...commands, 'QUIT', ''].join(crlf))
  return text(socket)
}

function accepted(reply: string, count: number) {
  expect(reply).not.toMatch(/^[45]\d\d/m)
  expect(reply.match(/^354 /gm)).toHaveLength(count)
  expect(reply).toMatch(/250 [^\r]+\r\n221 /)
}

async function mailbox() {
  const readings = new Map<string, Reading<Record<string, string>>>()
  let server!: Server
  mail({
    on(event: 'test_start', start: (options: { port: number }) => Server) {
      expect(event).toBe('test_start')
      server = start({ port: 0 })
    },
    registerReading(name, part) { readings.set(name, part) },
  } as ExtensionAPI)
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const open = () => connect(port, '127.0.0.1')
  async function talk(...commands: string[]) {
    await using socket = open()
    return await exchange(socket, commands)
  }
  async function send(...messages: string[]) {
    accepted(await talk(...messages), messages.length)
  }
  const read = (name: string, input: Record<string, string> = {}) => readings.get(name)!.execute(input, { as: 'visitor', app } as Test)
  return { open, talk, send, read, [Symbol.asyncDispose]: () => server[Symbol.asyncDispose]() }
}

test('sent follows the envelope, including a hidden copy, and each test has its own mailbox', async () => {
  await using box = await mailbox()
  const copy = 'records@example.net'
  await box.send(envelope(button, [to.toUpperCase(), copy], html), envelope('See you there', [to], '', 'Reminder'))
  expect(box.read('sent')).toEqual([{ To: to, Subject: subject }, { To: copy, Subject: subject }, { To: to, Subject: 'Reminder' }])
  expect(box.read('mails', { to: copy.toUpperCase() })).toEqual([{ From: from, Subject: subject, Text: 'Reserve a basket' }])
  expect(box.read('link', { ...first, to: copy, link: '/accept' })).toBe(link)
  expect(box.read('mails', { to })).toMatchObject([{ Subject: subject }, { Subject: 'Reminder' }])
  await using next = await mailbox()
  expect(next.read('sent')).toEqual([])
  expect(next.read('links', { to })).toEqual([])
})

test('a disconnect in DATA and a reset before DATA leave no mail or recipient behind', async () => {
  await using box = await mailbox()
  const socket = box.open()
  await once(socket, 'data')
  socket.write('HELO store\r\nMAIL FROM:<>\r\nRCPT TO:<lost@example.org>\r\nDATA\r\nSubject: Unfinished')
  await once(socket, 'data')
  socket.resetAndDestroy()
  expect(await box.talk('MAIL FROM:<>', 'RCPT TO:<other@example.org>', 'RSET', 'DATA')).toContain('503 ')
  await box.send(envelope('Finished'))
  expect(box.read('sent')).toEqual([{ To: to, Subject: subject }])
})

test('a split end marker commits only once and the next envelope can follow immediately', async () => {
  await using box = await mailbox()
  await using socket = box.open()
  await once(socket, 'data')
  socket.write(envelope('.ripe\n..green\nfruit') + '\r')
  await once(socket, 'data')
  expect(box.read('sent')).toEqual([])
  socket.write('\n' + envelope('Ready', [to], '', '') + '\r\nQUIT\r\n')
  expect(await text(socket)).toContain('221 ')
  expect(box.read('mails', { to })).toMatchObject([{ Text: '.ripe ..green fruit' }, { Subject: '', Text: 'Ready' }])
})

test.each([
  ['PLAIN', [`AUTH PLAIN ${base64('\0fern\0fruit')}`], []],
  ['PLAIN with a challenge', ['AUTH PLAIN', base64('\0fern\0fruit')], ['334 ']],
  ['LOGIN', ['AUTH LOGIN', base64('fern'), base64('fruit')], ['334 VXNlcm5hbWU6', '334 UGFzc3dvcmQ6']],
  ['LOGIN with a name', [`AUTH LOGIN ${base64('fern')}`, base64('fruit')], ['334 UGFzc3dvcmQ6']],
] as const)('accepts %s with arbitrary credentials', async (_, commands, challenges) => {
  await using box = await mailbox()
  const reply = await box.talk(...commands, envelope('Ready'))
  expect(reply).toContain('250 AUTH PLAIN LOGIN')
  expect(reply.match(/^334 .*/gm) ?? []).toEqual(challenges)
  expect(reply).toContain('235 ')
  expect(box.read('sent')).toHaveLength(1)
})

test('a pool of five connections delivers 60 separate messages', async () => {
  await using box = await mailbox()
  await Promise.all(Array.from({ length: 5 }, (_, i) => box.send(
    ...Array.from({ length: 12 }, (_, j) => envelope('Apples', [`box${i}-${j}@example.org`])),
  )))
  expect(new Set((box.read('sent') as { To: string }[]).map(row => row.To)).size).toBe(60)
})

test('200 simultaneous deliveries keep subjects with the right recipients', async () => {
  await using box = await mailbox()
  const rows = Array.from({ length: 200 }, (_, i) => ({ To: `grower${i}@example.org`, Subject: `Lot ${i}` }))
  // A system can queue fewer than 200 pending connections. Start the deliveries together after the greetings.
  await using clients = new AsyncDisposableStack()
  const ready = []
  for (const { To, Subject } of rows) {
    const socket = clients.use(box.open())
    await once(socket, 'data')
    ready.push({ socket, message: envelope('Pears', [To], '', Subject) })
  }
  await Promise.all(ready.map(async ({ socket, message }) => accepted(await exchange(socket, [message]), 1)))
  const sent = box.read('sent')
  expect(sent).toHaveLength(rows.length)
  expect(sent).toEqual(expect.arrayContaining(rows))
})

function multipart(type: string, ...parts: string[]) {
  const boundary = 'orchard.+(4)=' + type
  return envelope(`--${boundary}\n${parts.join(`\n--${boundary}\n`)}\n--${boundary}--`,
    [to], `Content-Type: multipart/${type};\r\n boundary="${boundary}"`)
}

test('the HTML alternative gives the visible text and link without repeating the plain version', async () => {
  await using box = await mailbox()
  await box.send(multipart('alternative', `Content-Type: text/plain\n\nHello!\n${link}`, `${html}\n\n<p>Hello!</p>${button}`))
  expect(box.read('mails', { to })).toEqual([{ From: from, Subject: subject, Text: 'Hello! Reserve a basket' }])
  expect(box.read('links', { to })).toEqual([{ Subject: subject, Link: 'Reserve a basket', Address: '/accept/…' }])
  expect(box.read('link', { ...first, link: 'Reserve a basket' })).toBe(link)
})

test.each([link, link.replace('127.0.0.1', 'localhost')])('plain text links keep the full address %s for opening', async url => {
  await using box = await mailbox()
  await box.send(envelope(`Hello,\nopen ${url}.\nThank you.`))
  expect(box.read('mails', { to })).toMatchObject([{ Text: 'Hello, open (link). Thank you.' }])
  expect(box.read('links', { to })).toEqual([{ Subject: subject, Link: '(link)', Address: '/accept/…' }])
  expect(box.read('link', { ...first, link: '/accept' })).toBe(url)
})

test('HTML query separators and long addresses survive the link reading', async () => {
  await using box = await mailbox()
  const query = 'c=9&'.repeat(225)
  await box.send(envelope(`<a href="${app.url}/a?x=1&amp;y=2">A</a><a href='${app.url}/b?${query}'>B</a>`, [to], html))
  expect(box.read('links', { to })).toMatchObject([{ Address: '/a?x=1&y=2' }, { Address: `/b?${query}` }])
  expect(box.read('link', { ...first, link: 'A' })).toBe(app.url + '/a?x=1&y=2')
})

test('a folded encoded subject and body preserve accents and emoji', async () => {
  await using box = await mailbox()
  const start = 'À la ferme 🍒'
  const end = ' — récolte de mûres, départ en forêt samedi à midi !'
  const title = `=?UTF-8?Q?=C3=80_la_ferme_=F0=9F=8D=92?=\r\n =?utf-8?B?${base64(end)}?=`
  await box.send(
    envelope(`<p>${start + end}</p>`, [to], html, title),
    envelope(base64(start + end), [to], 'Content-Transfer-Encoding: base64', `=?UTF-8?B?${base64(start + end)}?=`),
  )
  const row = { From: from, Subject: start + end, Text: start + end }
  expect(box.read('mails', { to })).toEqual([row, row])
})

test('quoted printable decodes in the charset of each part and joins soft line breaks', async () => {
  await using box = await mailbox()
  await box.send(envelope('F=FCr=\n Ren=E9', [to],
    'Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable', '=?iso-8859-1?Q?F=FCr_Ren=E9?='))
  expect(box.read('mails', { to })).toMatchObject([{ Subject: 'Für René', Text: 'Für René' }])
})

test('an SMTP message with folded headers and a final CRLF as sent by Python', async () => {
  await using box = await mailbox()
  const reply = await box.talk(`AUTH PLAIN ${base64('\0grower\0pears')}`, 'mail FROM:<orchard@example.org> size=600',
    `rcpt TO:<${to}>`, 'data', `From: ${from}`, `To: ${to}`, 'Subject: Bienvenue =?utf-8?q?Cl=C3=A9o?=', 'MIME-Version: 1.0',
    'Content-Type: multipart/alternative;', ' boundary="===============987654321=="', '',
    '--===============987654321==', 'Content-Type: text/plain; charset="utf-8"', 'Content-Transfer-Encoding: 8bit', '', 'Bienvenue', '',
    '--===============987654321==', html, 'Content-Transfer-Encoding: base64', '', base64(button), '',
    '--===============987654321==--', '.')
  expect(reply).toContain('235 ')
  expect(box.read('mails', { to })).toMatchObject([{ Subject: 'Bienvenue Cléo', Text: 'Reserve a basket' }])
  expect(box.read('links', { to })).toMatchObject([{ Address: '/accept/…' }])
})

test('attachments cannot supply text, links or codes', async () => {
  await using box = await mailbox()
  await box.send(multipart('mixed', `${html}\n\n<p>Pay at the gate</p>`,
    'Content-Type: text/plain\nContent-Disposition: attachment; filename="price.txt"\n\nKey 663842',
    `${html}\nContent-Disposition: attachment; filename="flyer.html"\n\n${button}`))
  expect(box.read('mails', { to })).toMatchObject([{ Text: 'Pay at the gate' }])
  expect(box.read('links', { to })).toEqual([])
  expect(box.read('code', { ...first, beside: 'Key' })).toBeNull()
})

test('a large attachment and an inline picture leave the message readable', async () => {
  await using box = await mailbox()
  const attachment = 'Content-Type: application/octet-stream\nContent-Transfer-Encoding: base64\nContent-Disposition: attachment\n\n'
  await box.send(
    multipart('related', `${html}\n\n<p>Apricots <img src="cid:fruit"></p>`, 'Content-Type: image/png\nContent-ID: <fruit>\n\nAQI='),
    multipart('mixed', `${html}\n\n<p>Peaches</p>`, attachment + ('A'.repeat(76) + '\n').repeat(140_352)),
  )
  expect(box.read('mails', { to })).toMatchObject([{ Text: 'Apricots' }, { Text: 'Peaches' }])
})

const actions = `<p>Read <a href="https://guide.example.org/fruit?a=1&amp;b=2">the guide</a>.</p>`
const preview = '<div style="display:none;overflow:hidden">Preview <div>only</div></div>'
test.each([
  ['React', `<!--$-->${preview}<table><tbody><tr><td><h1>Welcome</h1>
    <a href="${link}"><span><!--[if mso]><i hidden>x</i><![endif]--></span><span>Reserve a basket</span></a>
    ${actions}</td></tr></tbody></table><!--/$-->`],
  ['MJML', `<head><style>td { color: green }</style></head><body>${preview}
    <!--[if mso]><table><tr><td><![endif]--><div><table role="presentation"><tr><td>Welcome</td></tr>
    <tr><td>${button}</td></tr><tr><td>${actions}</td></tr></table></div></body>`],
])('reads the visible words and links in a %s template', async (_, body) => {
  await using box = await mailbox()
  await box.send(envelope(body, [to], html))
  expect(box.read('mails', { to })).toMatchObject([{ Text: 'Welcome Reserve a basket Read the guide.' }])
  expect(box.read('links', { to })).toEqual([
    { Subject: subject, Link: 'Reserve a basket', Address: '/accept/…' },
    { Subject: subject, Link: 'the guide', Address: 'https://guide.example.org/fruit?a=1&b=2' },
  ])
})

test('handwritten HTML can have hidden sections, mixed case, unquoted attributes and entities', async () => {
  await using box = await mailbox()
  await box.send(envelope(`<!DOCTYPE html><HTML><HEAD><title>Private</title><style>a > b { color: blue }</style></HEAD>
    <BODY><P>Gr&uuml;n &amp; s&#252;&#xDF; &ldquo;&odblac; &Lstrok; &le; &hearts; &unknown;&rdquo;<BR>
    <!-- ${button} --><div hidden>${button}</div><A HREF=${app.url}/pick><B>Pick</B> <font size=2>one</font></A></P></BODY></HTML>`, [to], html))
  expect(box.read('mails', { to })).toMatchObject([{ Text: 'Grün & süß “ő Ł ≤ ♥ &unknown;” Pick one' }])
  expect(box.read('links', { to })).toMatchObject([{ Link: 'Pick one', Address: '/pick' }])
})

test('links to another host and links with no host stay distinguishable from app paths', async () => {
  await using box = await mailbox()
  const path = `/accept/${token}`
  const outside = 'https://groups.example.org' + path
  await box.send(envelope(`<a href="${outside}">Group</a><a href="${path}">Relative</a>`, [to], html))
  expect(box.read('links', { to })).toMatchObject([{ Address: 'https://groups.example.org/accept/…' }, { Address: 'no host: /accept/…' }])
  expect(box.read('link', { ...first, link: 'Group' })).toBe(outside)
  expect(box.read('link', { ...first, link: 'Relative' })).toBe('no host: ' + path)
})

test('a repeated link has one destination but two different links need a more precise selector', async () => {
  await using box = await mailbox()
  const pick = { ...first, link: 'Reserve a basket' }
  await box.send(envelope(button + button, [to], html), envelope(button + button.replace('/accept/', '/pickup/'), [to], html))
  expect(box.read('link', pick)).toBe(link)
  expect(() => box.read('link', { ...pick, mail: '2' })).toThrow(/2 different links.*start of just one address/)
  expect(box.read('link', { ...pick, mail: '2', link: '/pickup' })).toBe(link.replace('/accept/', '/pickup/'))
})

test('a mail that never comes or has lost its link or code gives nothing, while wrong inputs explain what to supply', async () => {
  await using box = await mailbox()
  await box.send(envelope('Pin 579134'), envelope(actions + 'Your pin is .', [to], html))
  expect(box.read('link', { to, mail: '3', link: 'Reserve a basket' })).toBeNull()
  expect(box.read('code', { to, mail: '3', beside: 'Pin' })).toBeNull()
  expect(box.read('link', { to, mail: '2', link: 'Reserve a basket' })).toBeNull()
  expect(box.read('link', { to, mail: '2', link: '/accept' })).toBeNull()
  expect(box.read('code', { to, mail: '2', beside: 'Your pin is' })).toBeNull()
  expect(() => box.read('mails', { to: `Fern <${to}>` })).toThrow(/just the address/)
  expect(() => box.read('code', { to, mail: '0', beside: 'Pin' })).toThrow(/starting at 1/)
  expect(() => box.read('link', { ...first, link: '' })).toThrow(/link text/)
  expect(() => box.read('code', { ...first, beside: ' ' })).toThrow(/beside/)
})

const digits = '579134'
const boxes = (tag: string) => [...digits].map(n => `<${tag}>${n}</${tag}>`).join('')
test.each([
  ['sentence', 'Enter this key', 'Hi!\nEnter this key: 579134. It expires in 20 minutes.', '', digits],
  ['two groups', 'Access key', '<p>Access key:</p><b>579 134</b><p>20 minutes left</p>', html, digits],
  ['three groups of three', 'Access key', '<p>Access key: 579 134 026</p><p>120 seconds left</p>', html, '579134026'],
  ['groups before the label', 'is your key', 'Order 4921\n0579 1340 2631 is your key.', '', '057913402631'],
  ['three groups', 'Access key', 'Access key: 57-91-34', '', '57-91-34'],
  ['letters and digits', 'Reference', '<p>Reference</p><div>H4K-6Q9</div>', html, 'H4K-6Q9'],
  ['a numeric first group', 'Reference', 'Reference 5137-RUID', '', '5137-RUID'],
  ['upper case', 'type', 'Please type BASILFARM A new message will follow.', '', 'BASILFARM'],
  ['small letters', 'Your key is', 'Your key is a3f9c1. It works once.', '', 'a3f9c1'],
  ['three words and numbers', 'Voucher', 'Voucher: HARVEST-2027-XK4', '', 'HARVEST-2027-XK4'],
  ['a UUID', 'is your key', '3f2b8c1e-9d4a-4b7c-8e21-5a6b7c8d9e0f is your key', '', '3f2b8c1e-9d4a-4b7c-8e21-5a6b7c8d9e0f'],
  ['table cells', 'Key', `<p>Key</p><table><tr>${boxes('td')}</tr></table><p>4 minutes left</p>`, html, digits],
  ['spans', 'Key', `<p>Key</p><p>${boxes('span')}</p>`, html, digits],
  ['wrapped words', 'for collecting fruit', 'Use 579134 for collecting\nfruit.', '', digits],
  ['preceding number', 'is your key', 'Basket 34\n579134 is your key', '', digits],
])('extracts a code from the message with %s', async (_, beside, body, headers, expected) => {
  await using box = await mailbox()
  await box.send(envelope(body, [to], headers))
  expect(box.read('code', { ...first, beside })).toBe(expected)
})

test('a subject can be the whole message, including a code', async () => {
  await using box = await mailbox()
  await box.send(`MAIL FROM:<>\r\nRCPT TO:<${to}>\r\nDATA\r\nSubject: Key 579134\r\n\r\n.`)
  expect(box.read('mails', { to })).toMatchObject([{ Subject: 'Key 579134', Text: '' }])
  expect(box.read('code', { ...first, beside: 'Key' })).toBe(digits)
})

test('a code in the subject may occur again in the body', async () => {
  await using box = await mailbox()
  await box.send(
    envelope('Pick up your order', [to], '', '579134 is your key'),
    envelope('<p>Key</p><b>579134</b>', [to], html, 'Key 579134'),
    envelope('Key 5 7 9 1 3 4 0 2 6', [to], '', 'Key 579134026'),
  )
  expect(box.read('code', { ...first, beside: 'is your key' })).toBe(digits)
  expect(box.read('code', { to, mail: '2', beside: 'Key' })).toBe(digits)
  expect(box.read('code', { to, mail: '3', beside: 'Key' })).toBe('579134026')
})

test('an ambiguous code explains which words to narrow down', async () => {
  await using box = await mailbox()
  await box.send(envelope('The key has expired.'), envelope('Old key 351125\nNew key 579134'))
  expect(box.read('code', { ...first, beside: 'key' })).toBeNull()
  expect(() => box.read('code', { to, mail: '2', beside: 'key' })).toThrow(/2 different codes.*just one code/)
  expect(box.read('code', { to, mail: '2', beside: 'New key' })).toBe(digits)
})
