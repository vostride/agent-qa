import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { text } from 'node:stream/consumers'
import type { Asked, Proposal, Recording, Source, Step } from '../packages/protocol/src/cases.ts'
import { expect } from 'vitest'
import { fakeClaude } from './claude/fake.ts'
import { loadRun } from '../packages/runner/src/store.ts'

export const promises = [
  'The stock list shows every jar, also the opened ones.',
  'A jar that somebody else has changed in the meantime is not overwritten.',
  'The start page counts the jars that are still closed.',
]

type Pantry = {
  stock?: 'all' | 'closed', count?: string, opens?: boolean, again?: boolean, note?: string, pale?: string[], fadeCopy?: boolean
  copy?: 'asks' | 'missing' | 'ambiguous' | 'marks original', discard?: string, greeting?: string, reason?: boolean
}
const server = ({
  stock = 'all', count = '2 closed jars', opens = false, again = false, note = 'The jars', pale = [], fadeCopy, copy, discard = 'Discard jar?', greeting, reason,
}: Pantry) => `
// ${note}
import { createServer } from 'node:http'
const jars = [
  { id: 1, name: 'Plums', left: 3, opened: false, version: 1 },
  { id: 2, name: 'Beans', left: 9, opened: true, version: 1 },
  { id: 3, name: 'Pears', left: 4, opened: false, version: 1 },
]
const refused = new Set()
let count = ${JSON.stringify(count)}
createServer(async (request, reply) => {
  const { pathname, searchParams } = new URL(request.url, 'http://pantry')
  const page = (body, status = 200) => {
    if (${JSON.stringify(pale)}.includes(pathname)) body = body.replace('<h1>', '<h1 style="color: #ccc">')
    reply.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
    reply.end('<!doctype html><html lang="en"><title>Pantry</title><main>' + body + '</main></html>')
  }
  const row = cells => '<tr>' + cells.map(c => '<td>' + c + '</td>').join('') + '</tr>'
  if (pathname === '/as') return reply.writeHead(303, { 'Set-Cookie': 'as=' + searchParams.get('name'), Location: '/' }).end()
  if (pathname === '/latest') return reply.writeHead(303, { Location: '/shelf?at=' + crypto.randomUUID() }).end()
  let sent = ''
  for await (const part of request) sent += part
  const jar = jars.find(j => pathname.endsWith('/jars/' + j.id))
  if (pathname === '/copy.csv') {
    reply.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="copy.csv"' })
    return reply.end('Jar,Left\\r\\nPlums,3\\r\\n')
  }
  if (pathname === '/shelf' || pathname.startsWith('/shelf/')) {
    const shown = jars.filter(j => pathname === '/shelf' || pathname === '/shelf/' + j.id)
    const discard = '<button onclick="if (confirm(&quot;${discard}&quot;)) this.closest(&quot;tr&quot;).remove(); ' +
      'else this.textContent=&quot;Kept&quot;">Discard</button>'
    return page('<h1>Shelf</h1>${reason ? '<label>Reason <select><option></option><option>Empty</option></select></label>' : ''}' +
      '<button onclick="shelf.append(delivery.content)">Unpack</button>' +
      '<table><thead><tr><th>Jar</th><th>Action</th></tr></thead><tbody id="shelf">' +
      shown.map(j => row([j.name, discard])).join('') + '</tbody></table>' +
      '<template id="delivery">' + row(['Peaches', discard]) + row(['Corn', discard]) + '</template>')
  }
  if (pathname === '/copies') return page('<h1>Copies</h1>' +
    '${copy === 'ambiguous' ? '<button>Copy</button>' : ''}' +
    '${copy === 'missing' ? '' : `<button onclick="${copy ? 'if (confirm(&quot;Copy?&quot;)) ' : ''}${
      copy === 'marks original' ? 'copies.rows[0].cells[1].textContent=&quot;Copied&quot;' : 'copies.insertRow().innerHTML=entry.innerHTML'
    }">Copy</button>`}' +
    '<table><thead><tr><th>Number</th><th>File</th></tr></thead><tbody id="copies"><tr><td>1</td><td>Sent</td></tr></tbody></table>' +
    '<template id="entry"><td>2</td><td><a href="/copy.csv" onclick="this.style.color=\\'${fadeCopy ? '#bbb' : '#111'}\\'">Download</a></td></template>')
  if (pathname === '/stock') {
    const listed = jars.filter(j => ${stock === 'all'} || !j.opened)
    if (${opens}) count = '1 closed jar'
    return page('<h1>Stock list</h1><table><tr><th>Jar</th><th>Left</th></tr>' + listed.map(j => row([j.name, j.left])).join('') + '</table>')
  }
  if (jar && request.method === 'PUT') {
    jar.left = JSON.parse(sent).left
    return reply.end('{}')
  }
  if (jar && request.method === 'POST') {
    const form = new URLSearchParams(sent)
    const key = request.headers.cookie + sent
    if (Number(form.get('version')) !== jar.version && !(${again} && refused.has(key))) {
      refused.add(key)
      return page('<h1>Not saved</h1><p>Somebody else has changed this jar.</p>', 409)
    }
    jar.left = Number(form.get('left'))
    jar.version++
    return reply.writeHead(303, { Location: '/jars/' + jar.id }).end()
  }
  if (jar) return page('<h1>' + jar.name + '</h1><form method="post"><input type="hidden" name="version" value="' + jar.version + '">' +
    '<label>Left <input name="left" value="' + jar.left + '"></label> <button>Save</button></form>')
  page('<h1>Pantry</h1><p role="status">' + count + '</p><p><a href="/stock">Stock list</a></p>${greeting ? `<script>alert("${greeting}")</script>` : ''}')
}).listen(8080, '127.0.0.1', () => console.log('Pantry is open'))
`

const recipe = { image: 'node:24', start: ['node', 'server.mjs'], ready: 'Pantry is open', people: { Ida: '/as?name=ida', Per: '/as?name=per' } }

export type Call = [name: 'promises' | 'expect' | 'cannot' | 'begin' | 'act' | 'read' | 'look' | 'end', input: object, answer?: 'refused']
type Script = {
  search?: Call[]
  atSearch?: string
  rest?: Call[]
  dropped?: Call[0] // The answer to it never reaches Claude
  word?: object
  hasty?: boolean // The second reader first takes the steps one after the other
  hangs?: { when: 'before' | 'after' | 'review', file: string }
  missed?: { source: Source, after?: string, until?: string }[] // "after" is what has to be covered before the reader notices
  later?: Call[] // What is tried for something noticed like that
  silent?: boolean
  comparison?: object
}

// Each session starts anew and sees only its job. The first follows a lead with one more case, the second reader
// repeats the case that it gets, and the last one names what is missing or else what it saw for each promise.
const claude = (script: Script, problems: string) => fakeClaude(async ({ tools, request, init, call, finish }, { script, problems }) => {
  const { appendFile, copyFile } = await import('node:fs/promises')
  async function ask(name: string, input: object, answer?: 'refused'): Promise<any> {
    const lost = name === script.dropped && !request.includes('"remaining"')
    const { content, isError } = await call(name, input as Record<string, unknown>, undefined, lost ? { is_error: true } : {})
    if (!!isError !== (answer === 'refused')) throw new Error(name + ': ' + content[0]!.text)
    return content[0]!.text
  }
  async function pause(when: 'before' | 'after' | 'review') {
    if (script.hangs?.when !== when) return
    await appendFile(script.hangs.file, '')
    await new Promise(resolve => setTimeout(resolve, 60_000))
  }
  try {
    const sent = JSON.parse(request)
    const job = JSON.parse(sent.message?.content[0].text ?? request)
    init()
    if (tools.includes('promises')) {
      if (script.atSearch) await copyFile(script.atSearch, script.atSearch + '.before')
      const seen = { attempt: '', readings: {} }
      const late = script.missed?.some(m => m.after && job.remaining?.missed.some((s: Source) => s.words === m.source.words))
      for (const [name, input, refused] of (late ? script.later : job.remaining && !job.brief ? script.rest : script.search) ?? []) {
        const answer = await ask(name, name === 'end' ? { attempt: seen.attempt } : 'seen' in input ? { ...input, seen } : input, refused)
        if (name === 'begin') seen.attempt = answer
        if (name === 'read') seen.readings = Object.fromEntries(Object.entries<{ id: string }>(JSON.parse(answer)).map(([key, { id }]) => [key, id]))
        const [lead] = name === 'expect' ? JSON.parse(answer).leads : []
        if (!lead) continue
        const { recording } = input as { recording: Recording }
        await ask(name, { recording: { ...recording, steps: recording.steps.toSpliced(lead.afterStep, 0, ...lead.added) } })
      }
    } else if (tools.includes('validate')) {
      await pause('before')
      const { steps, readings, readAfter = {} } = job.recording
      async function visit(steps: Step[], answer?: 'refused') {
        const attempt = await ask('begin', { build: 'after' })
        // What a later step takes away has to be read before it.
        const stops = Map.groupBy(Object.keys(readings), key => Number(readAfter[key] ?? steps.length))
        const seen: { id: string }[] = []
        let sent = 0
        for (const stop of stops.keys().toArray().toSorted((a, b) => a - b)) {
          if (stop > sent) await ask('act', { steps: steps.slice(sent, stop) })
          sent = stop
          const answer = await ask('read', { readings: Object.fromEntries(stops.get(stop)!.map(key => [key, readings[key]])) })
          seen.push(...Object.values<{ id: string }>(JSON.parse(answer)))
        }
        if (answer) await ask('end', { attempt })
        await ask('validate', { old: false, proof: { readings: seen.map(r => r.id) }, word: 'real', because: 'It is not there.', ...script.word }, answer)
      }
      if (script.hasty) await visit(steps.map((step: Step) => ({ ...step, when: undefined })), 'refused')
      await visit(steps)
      await pause('after')
    } else if (tools.includes('review') && script.silent) return finish()
    else if (tools.includes('review')) {
      await ask('diff', {})
      if (job.messages.length > 1) await ask('diff', { since: 'previous' })
      const attempts: { expectation?: string, readings: { id: string }[] }[] = job.attempts
      const covered = Object.entries(Object.groupBy(attempts.filter(a => a.expectation), a => a.expectation!))
        .map(([expectation, tried]) => ({ expectation, restsOn: tried!.flatMap(a => a.readings.map(r => r.id)) }))
      const known = (id?: string) => covered.some(c => c.expectation === id)
      const gaps = (script.missed ?? []).filter(m => (!m.after || known(m.after)) && !known(m.until)).map(m => m.source)
      const irrelevant = !covered.length && !gaps.length
      const review = { diffRead: true, irrelevant, gaps, because: irrelevant ? 'Only a comment changed.' : 'It has to hold as well.' }
      const missing = gaps.length && await call('review', review)
      if (missing && missing.isError && !/covered/.test(missing.content[0]!.text!)) throw new Error('review: ' + missing.content[0]!.text)
      if (!missing || missing.isError) await ask('review', { ...review, covered })
      await pause('review')
    } else return finish(script.comparison)
    finish()
  } catch (error) {
    await appendFile(problems, (error as Error).stack + '\n')
    throw error
  }
}, { script, problems })

export async function fakeClaudeRunning(folder: string) {
  const ps = spawn('ps', ['-axo', 'command'], { stdio: ['ignore', 'pipe', 'ignore'] })
  using commands = createInterface({ input: ps.stdout })
  let found = false
  commands.on('line', command => { found ||= command.includes(folder) })
  const [[code, signal]] = await Promise.all([once(ps, 'close'), once(commands, 'close')])
  if (code !== 0) throw new Error(`ps failed (${signal ?? code})`)
  return found
}

export async function pantry(before: Pantry, after: Pantry) {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'pantry-'))
  async function build(name: string, options: Pantry) {
    await mkdir(join(path, name))
    await writeFile(join(path, name, 'README.md'), promises.join('\n\n') + '\n')
    await writeFile(join(path, name, 'server.mjs'), server(options))
  }
  await build('old', before)
  await build('new', after)
  let checks = 0
  async function verify(script: Script | 'signed out', options: Partial<Omit<Asked, 'recipe'>> = {}, during?: (child: ChildProcess) => Promise<void>) {
    const id = ++checks
    const problems = join(path, `problems-${id}`)
    await using fake = script === 'signed out' ? undefined : await claude(script, problems)
    const file = join(path, `check-${id}.json`)
    await writeFile(file, JSON.stringify({ version: 1, before: 'old', after: 'new', message: 'Tidy up the queries', recipe, ...options }))
    const child = spawn(process.execPath, [join(import.meta.dirname, '../packages/runner/src/main.ts'), file], {
      cwd: path, env: { ...process.env, ...fake && { PATH: fake.PATH } }, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const done = Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')])
    try {
      await during?.(child)
    } catch (error) {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGINT')
      await done
      throw error
    }
    const [output, progress, [exitCode]] = await done
    const folder = join(path, `runs/${id}`)
    expect(existsSync(problems) ? await readFile(problems, 'utf8') : '').toBe('')
    expect(execFileSync('docker', ['ps', '--all', '--quiet', '--filter', 'label=vostride.run=' + folder], { encoding: 'utf8' })).toBe('')
    if (fake) expect(await fakeClaudeRunning(fake.PATH.split(':')[0]!)).toBe(false)
    return { output, progress: progress.replaceAll(/^\d+:\d\d {2}/gm, '').trimEnd().split('\n'), exitCode, run: await loadRun(folder) }
  }
  return { build, verify, path, [Symbol.asyncDispose]: remove }
}

export function promise(id: string, says: string, more: Partial<Proposal> = {}): Proposal {
  const line = promises.indexOf(says) * 2 + 1
  return {
    version: 1, id, says, as: 'Ida', surface: 'page', setup: 'Three jars, one of them open.', action: 'Open the page',
    sources: [{ from: 'before', file: 'README.md', line, through: line, words: says }], ...more,
  }
}
export const list = (...entries: Proposal[]): Call => ['promises', { entries, exclusions: [] }]
export const check = (recording: Omit<Recording, 'version'>): Call => ['expect', { recording: { version: 1, ...recording } }]

export const stock = promise('stock', promises[0]!)
const stockIs = (jars: string[]) => ({
  readings: { jars: { as: 'Ida', path: '/stock', in: { heading: 'Stock list' }, column: 'Jar' } },
  checks: [{ id: 'all', reading: 'jars', equals: jars }] as Recording['checks'],
})
export const missing = 'Opened jars are missing from the stock list'
export const allJars = { ifBroken: missing, steps: [], ...stockIs(['Plums', 'Beans', 'Pears']) }
export const wholeStock = check({ expectation: 'e1', ...allJars })

export const count = promise('count', promises[2]!)
export const wrongCount = 'The start page counts the closed jars wrong'
export const closed = { closed: { as: 'Ida', path: '/', role: 'status' } }
export const counted = (expectation: string, comparison: object = { equals: '2 closed jars' }) => check({
  expectation, ifBroken: wrongCount, steps: [], readings: closed,
  checks: [{ id: 'closed', reading: 'closed', ...comparison }] as Recording['checks'],
})

export const kept = promise('kept', promises[1]!, { setup: 'Per has changed the jar.', action: 'Save an older page' })
