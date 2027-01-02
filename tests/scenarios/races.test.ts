import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, test, vi } from 'vitest'
import type { Check, Expectation, Proposal, Recording, Step } from '../../packages/protocol/src/cases.ts'
import { releaseOrder } from '../../packages/protocol/src/timing.ts'
import { startClock } from '../../packages/runner/src/clock.ts'
import { render } from '../../packages/runner/src/report.ts'
import { verify } from '../../packages/runner/src/run.ts'
import { type Call, check, list, pantry } from '../pantry.ts'

const run = promisify(execFile)
const when = 'at the same moment'
const nothingElse: Call[] = [['promises', { entries: [], irrelevant: true, exclusions: [
  { says: 'The timetable', reason: 'Only the bookings changed.', sources: [] },
] }]]

type Ferry = { discount?: 'looked up' | 'checked again', slow?: boolean, departures?: 'wait for the answer' }
// Two places. Per is a member, and the change looks up the discount of members between the check and the booking.
// The fix checks again after that.
const ferry = ({ discount, slow, departures }: Ferry) => `
import { createHash } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { setTimeout } from 'node:timers/promises'
const booked = []
let deck = 1
const app = createServer(async (request, reply) => {
  const { pathname, searchParams } = new URL(request.url, 'http://ferry')
  const who = /as=(\\w+)/.exec(request.headers.cookie ?? '')?.[1]
  const page = (html, status = 200) => reply.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
    .end('<!doctype html><html lang="en"><title>Ferry</title><main><h1>Ferry</h1>' + html + '</main></html>')
  const full = () => page('<p role="alert">The ferry is full.</p>', 409)
  let sent = ''
  for await (const part of request) sent += part
  if (pathname === '/as') return reply.writeHead(303, { 'Set-Cookie': 'as=' + searchParams.get('name') + '; Path=/', Location: '/' }).end()
  if (pathname === '/reserve') return reply.end(String(booked.push(JSON.parse(sent).name)))
  if (pathname === '/booked') return reply.end(String(booked.length))
  if (pathname === '/book') {
    if (booked.length > 1) return full()
    if (${!!slow}) await setTimeout(60_000, console.log(who + ' waits'))
    if (${!!discount} && who === 'per') await appendFile('/tmp/discounts', who)
    if (${discount === 'checked again'} && booked.length > 1) return full()
    booked.push(who)
    return page('<p>Booked</p>')
  }
  if (pathname === '/deck') {
    if (sent) deck = new URLSearchParams(sent).get('deck')
    return page('<p role="status">Deck ' + deck + '</p><form method="post"><label>Deck <input name="deck"></label><button>Save</button></form>')
  }
  if (pathname === '/signals') return page('<p role="status">Quiet</p><button>Wave</button><script>' +
    'const channel = new WebSocket("ws://" + location.host); const state = document.querySelector("p");' +
    'channel.onopen = () => state.textContent = "Open"; document.querySelector("button").onclick = () => channel.send("wave")</script>')
  if (pathname === '/next') return reply.end('Next from ' + searchParams.get('harbour'))
  if (pathname === '/departures') return page('<p role="status">' + (searchParams.has('harbour') ? 'Next from ' + searchParams.get('harbour') : '') + '</p>' +
    '<form><button name="harbour" value="Oban">Oban</button><button name="harbour" value="Mallaig">Mallaig</button></form>' +
    (${!!departures} ? '<script>document.onclick = async event => { event.preventDefault(); const buttons = document.querySelectorAll("button");' +
      'for (const b of buttons) b.disabled = true; const reply = await fetch("/next?harbour=" + event.target.value);' +
      'document.querySelector("p").textContent = await reply.text(); for (const b of buttons) b.disabled = false }</script>' : ''))
  page('<form method="post" action="/book"><button>Book</button></form>')
})
app.on('upgrade', (request, socket) => {
  const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n')
  socket.resume().on('end', () => socket.end())
})
app.listen(8080, '127.0.0.1', () => console.log('Pantry is open'))
`
const harbour = `import type { ExtensionAPI } from '@vostride/sdk'

export default function (vostride: ExtensionAPI) {
  vostride.registerStep('reserve', {
    description: 'Takes a place for somebody who has called the harbour.',
    parameters: { name: 'Who has called' },
    async execute({ name }, { app }) { await fetch(app.url + '/reserve', { method: 'POST', body: JSON.stringify({ name }) }) },
  })
  vostride.registerReading('places', {
    description: 'How many places are taken.',
    execute: async (_, { app }) => Number(await (await fetch(app.url + '/booked')).text()),
  })
}
`
const says = {
  last: 'Only one person gets the last place, and the other reads that the ferry is full.',
  deck: 'The ferry keeps the deck that somebody has saved.',
  signals: 'Everybody can wave to the captain.',
  departures: 'The departures are those of the harbour that was chosen last.',
}
const expectation = (id: keyof typeof says): Expectation => {
  const line = Object.keys(says).indexOf(id) * 2 + 1
  return { version: 1, id, says: says[id], sources: [{ from: 'before', file: 'README.md', line, through: line, words: says[id] }] }
}
async function ferries(old: Ferry, now: Ferry) {
  const app = await pantry({}, {})
  async function build(name: string, options: Ferry) {
    await mkdir(join(app.path, name, '.vostride/extensions'), { recursive: true })
    await writeFile(join(app.path, name, '.vostride/extensions/harbour.ts'), harbour)
    await writeFile(join(app.path, name, 'README.md'), Object.values(says).join('\n\n') + '\n')
    await writeFile(join(app.path, name, 'server.mjs'), ferry(options))
  }
  await build('old', old)
  await build('new', now)
  return { ...app, build }
}
const both = (path: string) => [{ as: 'Ida', do: 'open', path }, { as: 'Per', do: 'open', path, when }] as const
const click = (as: string, name: string) => ({ as, do: 'click', role: 'button', name }) as const
const booking = [...both('/'), click('Ida', 'Book'), { ...click('Per', 'Book'), when, deciding: true }] satisfies Step[]
const alerts = { first: { as: 'Ida', role: 'alert', all: true }, second: { as: 'Per', role: 'alert', all: true } } as const
const told: Check = { id: 'told', reading: 'first', or: 'second', says: 'The ferry is full.' }
const ifBroken = 'The last place is given away twice'
type Case = Omit<Recording, 'version' | 'expectation'>
const supplied = (id: keyof typeof says, recording: Case) =>
  ({ expectation: expectation(id), recording: { version: 1 as const, expectation: id, ...recording } })

describe.concurrent('pnpm verify with people who act at once', { timeout: 240_000 }, () => {
  test('a place given away twice if Per is first is found, confirmed and replayed on its fix before anybody asks Claude', async () => {
    await using app = await ferries({}, { discount: 'looked up' })
    const recording: Case = {
      ifBroken, steps: [{ as: 'Ida', do: 'request', method: 'POST', path: '/reserve', body: { name: 'Una' } }, ...booking],
      readings: alerts, checks: [told],
    }
    const entry: Proposal = { ...expectation('last'), as: 'Ida', surface: 'page', setup: 'One place is left.', action: 'Both book it' }
    const found = await app.verify({ search: [list(entry), check({ expectation: 'e1', ...recording })], hasty: true })
    expect(found.exitCode, found.output).toBe(1)
    expect(found.run.cases).toMatchObject([{ answer: 'broken', failed: 2, tried: 5 }])
    expect(found.output).toMatch(/5\. At the same moment Per clicks button “Book”\. Per’s request went first\./)
    // One after the other they get the right answers, which proves nothing. The next visit repeats the failure.
    const [hasty, timed] = found.run.attempts.filter(t => t.purpose === 'look')
    expect(found.run.readings.filter(r => hasty!.readings.includes(r.id))).toMatchObject([{ value: '[]' }, { value: '["The ferry is full."]' }])
    expect([hasty!, timed!].map(releaseOrder)).toEqual([undefined, 'reverse'])
    const { proof } = found.run.validations![0]!
    expect(timed!.readings).toEqual(expect.arrayContaining(proof!.readings!))

    await app.build('fixed', { discount: 'checked again' })
    const atSearch = join(app.path, 'runs/2/events.jsonl')
    const fixed = await app.verify({ search: nothingElse, atSearch }, { earlier: 'runs/1', after: 'fixed', message: 'Check again after the discount' })
    expect(fixed.exitCode, fixed.output).toBe(0)
    expect(fixed.output).toContain('Tried five times.')
    const tries = fixed.run.attempts.map(t => [t.control ?? t.purpose, releaseOrder(t)])
    expect(tries).toEqual([
      ['first', 'forward'], ['before', 'forward'], ['again', 'reverse'], ['again', 'forward'], ['again', 'reverse'], ['again', 'forward'],
      ['on the failing build', 'reverse'], ['on the failing build', 'reverse'],
    ])
    const before = await readFile(atSearch + '.before', 'utf8')
    expect(fixed.run.attempts.filter(t => !before.includes(t.id))).toEqual([])
    for (const { output, run } of [found, fixed]) expect(output).toBe(render(run) + '\n')
  })

  test('a pair that was interrupted leaves no request and no booking behind, and no extension step can be one of the two', async () => {
    await using app = await ferries({}, { slow: true })
    const reserve = { as: 'visitor', do: 'harbour reserve', with: { name: 'Una' } } as const
    const last = supplied('last', {
      ifBroken, steps: [reserve, ...booking], readings: { ...alerts, places: { as: 'visitor', read: 'harbour places' } },
      checks: [told, { id: 'taken', reading: 'places', equals: '2' }],
    })
    const logs = `docker ps --quiet --filter label=vostride.run=${app.path}/runs/1 | xargs -n 1 docker logs`
    const stopped = await app.verify({ search: nothingElse }, { cases: [last] }, async child => {
      await vi.waitFor(async () => expect((await run('sh', ['-c', logs])).stdout.match(/waits/g)).toHaveLength(2), { timeout: 120_000, interval: 200 })
      child.kill('SIGINT')
    })
    expect(stopped.exitCode, stopped.output).toBe(2)
    expect(stopped.run.attempts).toMatchObject([{ reason: 'stopped', steps: [{}, {}, {}, { number: 4, result: { outcome: 'unknown' } }] }])
    await app.build('new', { discount: 'checked again' })
    const later = await app.verify({ search: nothingElse }, { cases: [last] })
    expect(later.exitCode, later.output).toBe(0)
    expect(later.run.cases).toMatchObject([{ answer: 'works', tried: 5 }, { answer: 'works', tried: 5 }])
    for (const { output, run } of [stopped, later]) expect(output).toBe(render(run) + '\n')

    const file = join(app.path, 'check-3.json')
    const steps = [booking[0]!, booking[1]!, reserve, { ...click('Per', 'Book'), when }]
    const asked = JSON.parse(await readFile(join(app.path, 'check-2.json'), 'utf8'))
    asked.cases[0].recording.steps = steps
    await writeFile(file, JSON.stringify(asked))
    await expect(verify({ file, root: app.path, clock: startClock(new AbortController().signal), say() {} })).rejects.toThrow('Only a page action or a request can start a timed group')
    expect(await readdir(join(app.path, 'runs'))).toEqual(['1', '2'])
  })

  test('either deck can win, a signal cannot be held back, and a list that waits for its answer works', async () => {
    await using app = await ferries({}, { departures: 'wait for the answer' })
    const open = (as: string) => ({ as, do: 'wait', reading: { as, role: 'status' }, is: 'Open' }) as const
    const type = (as: string, text: string) => ({ as, do: 'type', role: 'textbox', name: 'Deck', text }) as const
    const { exitCode, output, run } = await app.verify({ search: nothingElse }, { cases: [
      supplied('deck', {
        ifBroken: 'Per’s deck is gone',
        steps: [...both('/deck'), type('Ida', '2'), type('Per', '3'), click('Ida', 'Save'), { ...click('Per', 'Save'), when, deciding: true }],
        readings: { deck: { as: 'Ida', path: '/deck', role: 'status' } }, checks: [{ id: 'theirs', reading: 'deck', equals: 'Deck 3' }],
      }),
      supplied('signals', {
        ifBroken: 'Nobody can wave',
        steps: [...both('/signals'), open('Ida'), open('Per'), click('Ida', 'Wave'), { ...click('Per', 'Wave'), when, deciding: true }],
        readings: { state: { as: 'Ida', role: 'status' } }, checks: [{ id: 'both', reading: 'state', equals: 'Open' }],
      }),
      supplied('departures', {
        ifBroken: 'The departures are those of another harbour',
        steps: [{ as: 'Ida', do: 'open', path: '/departures' }, click('Ida', 'Oban'), { ...click('Ida', 'Mallaig'), when: 'before the answer', deciding: true }],
        readings: { next: { as: 'Ida', role: 'status' } }, checks: [{ id: 'next', reading: 'next', equals: 'Next from Mallaig' }],
      }),
    ] })
    expect(exitCode, output).toBe(2)
    expect(run.cases).toMatchObject([{ answer: 'could not check' }, { answer: 'could not check' }, { answer: 'works' }])
    expect(output).toContain('On the old build this also depends on who is first.')
    expect(output).toContain('The page sends this over a live connection, and vostride can only do it with requests.')
    expect(output).toContain('No answer could come late. The page made Ida wait')
    expect(output).toBe(render(run) + '\n')
  })
})
