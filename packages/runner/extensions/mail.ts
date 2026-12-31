import { createServer, type Socket } from 'node:net'
import type { ExtensionAPI } from '@vostride/sdk'

type Link = { words: string, address: string }
type Mail = { to: string[], from: string, subject: string, text: string, lines: string, links: Link[] }

const clean = (text: string) => text.replaceAll(/\s+/g, ' ').trim()
const email = /^[^\s<>@]+@[^\s<>@]+$/

// Keep a byte per character until the headers tell us the encoding of each part.
function decode(bytes: string, charset = 'utf-8') {
  const buffer = Buffer.from(bytes, 'latin1')
  try {
    return new TextDecoder(charset).decode(buffer)
  } catch {
    return buffer.toString()
  }
}

// eslint-disable-next-line unicorn/prefer-uint8array-base64 -- An extension can run on Node 22.
const fromBase64 = (text: string) => Buffer.from(text, 'base64').toString('latin1')
const fromQuoted = (text: string) => text.replaceAll(/[ \t]+\r\n/g, '\r\n').replaceAll('=\r\n', '')
  .replaceAll(/=([\da-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))

function header(value = '') {
  const words = decode(value).replaceAll(/\?=\s+(?==\?)/g, '?=')
  return clean(words.replaceAll(/=\?([^?*]+)(?:\*[^?]*)?\?([bq])\?([^?]*)\?=/gi, (_, charset, way, text) =>
    decode(/^b$/i.test(way) ? fromBase64(text) : fromQuoted(text.replaceAll('_', ' ')), charset)))
}

function split(part: string) {
  const headers = new Map<string, string>()
  if (part.startsWith('\r\n')) return { headers, body: part.slice(2) }
  const end = part.indexOf('\r\n\r\n')
  if (end < 0) return { headers, body: part }
  for (const line of part.slice(0, end).replaceAll(/\r\n(?=[ \t])/g, '').split('\r\n')) {
    const colon = line.indexOf(':')
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim())
  }
  return { headers, body: part.slice(end + 4) }
}

function texts({ headers, body }: ReturnType<typeof split>): { html: boolean, text: string }[] {
  if (/^attachment/i.test(headers.get('content-disposition') ?? '')) return []
  const type = headers.get('content-type') ?? 'text/plain'
  const parameter = (name: string) => new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^\\s;]+))`, 'i').exec(type)?.slice(1).find(Boolean)
  if (/^multipart\//i.test(type)) {
    const boundary = parameter('boundary')
    if (!boundary) return []
    // Node 22 has no RegExp.escape. A boundary may itself contain punctuation.
    const delimiter = new RegExp(`\\r\\n--${boundary.replaceAll(/\W/g, '\\$&')}(?=--|[ \\t]*\\r\\n)`)
    const parts = `\r\n${body}`.split(delimiter).slice(1).filter(part => !part.startsWith('--'))
      .flatMap(part => texts(split(part.replace(/^[ \t]*\r\n/, ''))))
    // The text and HTML alternatives describe the same mail. Count its links only once.
    if (/^multipart\/alternative/i.test(type) && parts.some(one => one.html)) return parts.filter(one => one.html)
    return parts
  }
  if (!/^text\/(?:plain|html)\b/i.test(type)) return []
  const encoding = headers.get('content-transfer-encoding')?.toLowerCase()
  const bytes = encoding === 'base64' ? fromBase64(body) : encoding === 'quoted-printable' ? fromQuoted(body) : body
  return [{ html: /^text\/html/i.test(type), text: decode(bytes, parameter('charset')) }]
}

const address = /https?:\/\/[^\s"<>]*[^\s"<>.,;:!?)\]]/gi
const withoutAddresses = (text: string) => clean(text.replaceAll(address, '(link)'))

// The named Latin-1 entities in character order, starting with the non-breaking space.
const names = `nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo
  frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc
  Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute
  icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml`.split(/\s+/)
const signs: Record<string, string> = {
  ...Object.fromEntries(names.map((name, i) => [name, String.fromCharCode(160 + i)])), shy: '', zwj: '', zwnj: '',
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '–', mdash: '—', hellip: '…', bull: '•', trade: '™', euro: '€', larr: '←', rarr: '→',
  lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', odblac: 'ő', Lstrok: 'Ł', le: '≤', hearts: '♥',
}
function spelled(text: string) {
  return text.replaceAll(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, number, hex, name) => {
    if (name) return Object.hasOwn(signs, name) ? signs[name]! : all
    const point = Number.parseInt(number ?? hex, number ? 10 : 16)
    return point <= 0x10ffff ? String.fromCodePoint(point) : '�'
  })
}

const pieces = /<!--[^]*?-->|<(head|style|script|title)\b[^]*?<\/\1\s*>|<(\/?)([a-z][\w:-]*)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^"'>])*)>|<[!?][^>]*>|([^<]+|<)/gi
const alone = /^(?:area|base|br|col|hr|img|input|link|meta|wbr)$/
const inline = /^(?:a|b|code|em|font|i|img|mark|s|small|span|strong|sub|sup|u|wbr)$/

// Skip hidden preview text. Keep line breaks between blocks so the number on the next line
// (often the minutes remaining) doesn't become another digit of a sign-in code.
function visible(html: string, links: Link[]) {
  let text = ''
  const hidden: string[] = []
  let link: { address: string, from: number } | undefined
  for (const [, , closes, tag, attributes = '', words] of html.matchAll(pieces)) {
    if (words && !hidden.length) text += spelled(words).replaceAll(/\s+/g, ' ')
    if (!tag) continue
    const name = tag.toLowerCase()
    if (hidden.length || /\sstyle\s*=\s*(?:"[^"]*|'[^']*)display\s*:\s*none|\shidden(?=[\s=/]|$)/i.test(attributes)) {
      if (closes) {
        const at = hidden.lastIndexOf(name)
        if (at >= 0) hidden.length = at
      } else if (!alone.test(name) && !attributes.endsWith('/')) hidden.push(name)
      continue
    }
    if (!inline.test(name)) text += /^t[dh]$/.test(name) ? ' ' : '\n'
    if (name !== 'a') continue
    if (link) links.push({ words: withoutAddresses(text.slice(link.from)), address: link.address })
    const to = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes)?.slice(1).find(Boolean)
    link = to ? { address: spelled(to).trim(), from: text.length } : undefined
  }
  return text
}

function message(raw: string, to: string[]): Mail {
  const part = split(raw)
  const links: Link[] = []
  const body = texts(part).map(({ html, text }) => {
    if (html) return visible(text, links)
    for (const [url] of text.matchAll(address)) links.push({ words: '(link)', address: url })
    return text
  }).join('\n')
  return {
    to, from: header(part.headers.get('from')), subject: header(part.headers.get('subject')),
    text: withoutAddresses(body), lines: body.split('\n').map(clean).filter(Boolean).join('\n'), links,
  }
}

// A code can occupy a single word, groups of digits or one table cell per digit.
const code = String.raw`(?:[\dA-Z]{3,5}(?:-[\dA-Z]{3,5}){1,3}|\d{3} \d{3}|\d{4} \d{4}|\d{2}(?:[ -]\d{2}){2,3}|\d(?: \d){3,7}|[\dA-Z]{4,10})`
const codeAfter = new RegExp(String.raw`^[^\p{L}\d]*(${code})(?![\p{L}\d])`, 'u')
const codeBefore = new RegExp(String.raw`(?<![\p{L}\d])(${code})[^\p{L}\d]*$`, 'u')

function codesBeside(text: string, words: string) {
  const flat = text.replaceAll('\n', ' ')
  const found: string[] = []
  for (let at = flat.indexOf(words); at >= 0; at = flat.indexOf(words, at + 1)) {
    const one = codeAfter.exec(text.slice(at + words.length)) ?? codeBefore.exec(text.slice(0, at))
    if (one) found.push(one[1]!.replaceAll(' ', ''))
  }
  return found
}

function placeOf(address: string, app: string) {
  const url = URL.parse(address)
  if (!url) return `no host: ${address}`
  const own = new URL(app)
  if (url.protocol !== own.protocol || url.port !== own.port || ![own.hostname, 'localhost'].includes(url.hostname)) return address
  return url.pathname + url.search + url.hash
}

// A fresh token in each attempt shouldn't make the same invitation look different.
function shown(address: string, app: string) {
  const [, host, path] = /^([a-z]+:\/\/[^/?#]*|)(.*)$/is.exec(placeOf(address, app))!
  return host + path!.replaceAll(/[^/?&=#]+/g, part => {
    const token = /\d/.test(part) ? part.length > 5 : part.length > 15 && /[a-z]/.test(part) && /[A-Z]/.test(part)
    return token ? '…' : part
  })
}

// SMTP keeps the envelope separate from the message. Only RCPT knows who got a hidden copy.
function receive(socket: Socket, deliver: (mail: Mail) => void, encrypted: () => void) {
  let to: string[] = []
  let body: string[] | undefined
  let prompts: string[] | undefined
  let rest = ''
  const say = (line: string) => socket.write(`${line}\r\n`)

  // Accept any credentials without decoding or retaining them.
  function challenge() {
    const prompt = prompts!.shift()
    if (prompt !== undefined) return say(`334 ${prompt}`)
    prompts = undefined
    return say('235 Signed in')
  }

  function answer(line: string) {
    if (body) {
      if (line !== '.') return body.push(line.startsWith('.') ? line.slice(1) : line)
      deliver(message(body.join('\r\n') + '\r\n', to))
      body = undefined
      to = []
      return say('250 Accepted')
    }
    if (prompts) return challenge()
    const [command = '', method = '', initial] = line.split(/\s+/, 3)
    switch (command.toUpperCase()) {
      case 'EHLO': return say('250-mailbox\r\n250-8BITMIME\r\n250-PIPELINING\r\n250-SMTPUTF8\r\n250 AUTH PLAIN LOGIN')
      case 'AUTH':
        prompts = /^login$/i.test(method) ? ['VXNlcm5hbWU6', 'UGFzc3dvcmQ6'] : ['']
        if (initial) prompts.shift()
        return challenge()
      case 'MAIL': case 'RSET':
        to = []
        return say('250 OK')
      case 'RCPT': {
        const person = /^RCPT\s+TO:\s*<([^<>]+)>/i.exec(decode(line))?.[1]
        if (!person || !email.test(person)) return say('501 Invalid recipient')
        to.push(person.toLowerCase())
        return say('250 OK')
      }
      case 'DATA':
        if (!to.length) return say('503 Give a recipient first')
        body = []
        return say('354 End the message with a dot on its own line')
      case 'STARTTLS':
        encrypted()
        return say('502 This mailbox does not support TLS')
      case 'QUIT': return socket.end('221 Goodbye\r\n')
      case 'HELO': case 'NOOP': return say('250 OK')
      default: return say('502 Unknown command')
    }
  }

  // A client may disconnect halfway through DATA. Only the final dot commits a message.
  socket.on('error', () => {})
  socket.setEncoding('latin1').on('data', (chunk: string) => {
    if (!body && !rest && chunk.startsWith('\x16')) {
      encrypted()
      return socket.destroy()
    }
    const lines = (rest + chunk).split('\n')
    rest = lines.pop()!
    for (const line of lines) {
      answer(line.endsWith('\r') ? line.slice(0, -1) : line)
      if (socket.writableEnded) break
    }
  })
  say('220 mailbox ESMTP')
}

export default function (vostride: ExtensionAPI) {
  const arrived: Mail[] = []
  let needsTLS = false

  function deliver(mail: Mail) {
    arrived.push(mail)
    needsTLS = false
  }

  vostride.on('test_start', ({ port }) =>
    createServer(socket => receive(socket, deliver, () => { needsTLS = true })).listen(port))

  function all() {
    if (needsTLS) throw new Error('The app insists on an encrypted connection to its mail server. This mailbox cannot encrypt mail. Switch it off in the settings of the check, for example with "SMTP_SECURE": "false".')
    return arrived
  }

  function mailsTo(person: string) {
    if (!email.test(person)) throw new Error(`“${person}” is not a mail address. Use just the address, such as robin@example.org.`)
    const recipient = person.toLowerCase()
    return all().filter(({ to }) => to.includes(recipient))
  }

  function mailTo(person: string, number: string) {
    if (!/^[1-9]\d*$/.test(number)) throw new Error(`Use a mail number starting at 1 instead of “${number}”.`)
    return mailsTo(person)[Number(number) - 1]
  }

  const to = 'The recipient address, such as robin@example.org'
  const one = { to, mail: 'Which mail to this address, starting at 1 for the oldest' }

  vostride.registerReading('sent', {
    description: 'Every recipient and subject, including hidden copies, one row per recipient in delivery order. Compare the whole list to catch extra recipients.',
    execute: () => all().flatMap(({ to, subject }) => to.map(person => ({ To: person, Subject: subject }))),
  })

  vostride.registerReading('mails', {
    description: 'Sender, subject and visible text of every mail to one address, oldest first. Web addresses appear as (link). Attachments are omitted.',
    parameters: { to },
    execute: ({ to }) => mailsTo(to).map(({ from, subject, text }) => ({ From: from, Subject: subject, Text: text })),
  })

  vostride.registerReading('links', {
    description: 'Links in mail to one address, oldest mail first, in order on the page. Shows the subject, link text and address. App links appear as paths and … stands for likely tokens.',
    parameters: { to },
    execute: ({ to }, { app }) => mailsTo(to).flatMap(({ subject, links }) => links.map(({ words, address }) =>
      ({ Subject: subject, Link: words, Address: shown(address, app.url) }))),
  })

  vostride.registerReading('link', {
    description: 'The full address of one link to open. Returns null until the mail arrives. Use “links” to see the choices.',
    parameters: { ...one, link: 'The exact words on the link or the start of its address, such as /accept' },
    execute({ to, mail, link }, { app }) {
      if (!link.trim()) throw new Error('Give the link text or the beginning of its address.')
      const chosen = mailTo(to, mail)
      if (!chosen) return null
      const found = new Set(chosen.links.filter(({ words, address }) =>
        words === link || address.startsWith(link) || placeOf(address, app.url).startsWith(link)).map(({ address }) => address))
      if (found.size !== 1) {
        const others = chosen.links.map(({ words }) => `“${words}”`).join(', ') || 'none'
        throw new Error(`The mail “${chosen.subject}” has ${found.size ? `${found.size} different links` : 'no link'} matching “${link}”. Its links are ${others}. Give the exact words or the start of just one address.`)
      }
      const [address] = found
      return URL.canParse(address!) ? address! : placeOf(address!, app.url)
    },
  })

  vostride.registerReading('code', {
    description: 'One sign-in code from the subject or visible text, without spaces. Returns null until the mail arrives.',
    parameters: { ...one, beside: 'Words immediately before or after the code, such as Enter this code' },
    execute({ to, mail, beside }) {
      const words = clean(beside)
      if (!words) throw new Error('Name the words beside the code.')
      const chosen = mailTo(to, mail)
      if (!chosen) return null
      const found = new Set([chosen.subject, chosen.lines].flatMap(text => codesBeside(text, words)))
      if (found.size !== 1) {
        throw new Error(`The mail “${chosen.subject}” has ${found.size ? `${found.size} different codes` : 'no code'} beside “${words}”. Give the words immediately beside just one code.`)
      }
      return [...found][0]!
    },
  })
}
