import { mkdir, mkdtempDisposable, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { docker, findImage } from '../rooms/docker.ts'
import { ownership } from '../rooms/owner.ts'
import { loadExtension } from './load.ts'

// The folder of an app, and what each extension in it offers.
async function library(files: Record<string, string>) {
  const root = await mkdtempDisposable(join(await realpath(tmpdir()), 'library-'))
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root.path, path)), { recursive: true })
    await writeFile(join(root.path, path), text)
  }
  async function load(name: string, signal = AbortSignal.timeout(60_000)) {
    const image = await findImage('node:26-slim', signal, () => {})
    const options = ['--label', `vostride.run=${root.path}`, '--label', 'vostride.attempt=load', ...await ownership(signal), '--user', 'node']
    return await loadExtension({ folder: join(root.path, '.vostride'), name, options, image, signal })
  }
  const containers = () => docker(['ps', '--all', '--quiet', '--filter', `label=vostride.run=${root.path}`])
  return { path: root.path, load, containers, [Symbol.asyncDispose]: () => root[Symbol.asyncDispose]() }
}

test('an extension lists all that it offers with descriptions, and nothing of it runs', async () => {
  await using desk = await library({
    '.vostride/settings.json': JSON.stringify({ extensions: { loans: { desk: 'http://desk.internal:8080/api', note: '' }, other: { limit: 5 } } }),
    '.vostride/lib/index.ts': "export enum Unit { Day = 'day' }",
    '.vostride/lib/words.json': '{ "overdue": "Every loan that is late, the oldest first." }',
    '.vostride/extensions/loans.test.ts': "throw new Error('This is no extension')",
    '.vostride/extensions/loans.ts': `
      import { ExtensionAPI } from '@vostride/sdk'
      import { Unit } from '../lib'
      import words from '../lib/words.json'

      const never = () => { throw new Error('Nobody has called this') }
      export default async function (vostride: ExtensionAPI) {
        await Promise.resolve()
        const desk = vostride.registerSetting('desk', 'The address of the desk')
        vostride.registerSetting('note', 'A line below each reminder')
        vostride.registerSetting('main room', 'The room that hears of it, such as hall')
        const token = vostride.registerKey('token', desk, 'A token of the desk')
        vostride.registerKey('badge', vostride.registerSetting('badges', 'The address that prints badges'), 'A key for badges')
        vostride.on('test_start', never)
        vostride.registerReading('overdue', { description: words.overdue, parameters: { reader: 'The name of the reader' }, execute: never })
        vostride.registerStep('remind', { description: 'Waits a ' + Unit.Day + ' and writes to ' + desk, execute: never })
        vostride.registerSearch('two readers', { description: 'Two readers want one book. ' + token, execute: never })
        vostride.registerTracker({ open: never, close: never })
        vostride.on('run_end', never)
        vostride.on('run_end', never)
      }`,
  })
  expect(await desk.load('loans')).toEqual({
    code: expect.stringContaining('main room'), hash: expect.stringMatching(/^[\da-f]{64}$/),
    settings: { desk: 'http://desk.internal:8080/api', note: '' },
    offers: {
      readings: { overdue: { description: 'Every loan that is late, the oldest first.', parameters: { reader: 'The name of the reader' } } },
      steps: { remind: { description: 'Waits a day and writes to http://desk.internal:8080/api', parameters: {} } },
      searches: { 'two readers': { description: expect.stringMatching(/^Two readers want one book\. vostride-[\da-f-]{36}-token$/) } },
      events: ['test_start', 'run_end'], endCount: 2, tracker: true,
      settings: {
        desk: { description: 'The address of the desk', place: 'loans.ts:9' },
        note: { description: 'A line below each reminder', place: 'loans.ts:10' },
        'main room': { description: 'The room that hears of it, such as hall', place: 'loans.ts:11' },
        badges: { description: 'The address that prints badges', place: 'loans.ts:13' },
      },
      keys: {
        token: { address: 'http://desk.internal:8080', description: 'A token of the desk' },
        badge: { address: '', description: 'A key for badges' },
      },
    },
    missing: [
      'Give “main room” a value in .vostride/settings.json, such as { "extensions": { "loans": { "main room": "…" } } }. The room that hears of it, such as hall (loans.ts:11)',
      'Give “badges” a value in .vostride/settings.json, such as { "extensions": { "loans": { "badges": "…" } } }. The address that prints badges (loans.ts:13)',
    ],
  })
  expect(await desk.containers()).toBe('')
})

const part = "{ description: 'Every loan', execute: () => [] }"
const begin = 'export default function (vostride) {\n'
const mistakes: Record<string, [code: string, problem: RegExp]> = {
  arrow: ["// Loans\nconst setup = desk => desk.registerReading('late', " + part + ')', /export default function .* \(arrow\.ts:2\)$/],
  blank: [`${begin}vostride.registerReading('late', { ...${part}, parameters: { ' ': 'Who' } }) }`, /each input of “late”.* \(blank\.ts:2\)$/],
  capital: [`${begin}vostride.registerReading('overdueLoans', ${part}) }`, /^“overdueLoans” is no name for a reading\. .* \(capital\.ts:2\)$/],
  early: [`${begin}const { DATABASE_URL } = process.env }`, /^process\.env\.DATABASE_URL is only there in a handler.* \(early\.ts:2\)$/],
  event: [`${begin}vostride.on('test_begin', () => {}) }`, /^There is no event “test_begin”, only test_start and run_end \(event\.ts:2\)$/],
  exits: [`${begin}process.exit(4) }`, /exit code 4\. \(exits\.ts:2\)$/],
  field: [`${begin}vostride.registerStep('lend', { ...${part}, params: { reader: 'Who' } }) }`, /has “params”.*description, parameters, execute \(field\.ts:2\)$/],
  forgotten: ["// Loans\nfunction register(api) { api.registerReading('late', " + part + ') }', /export default function .* \(forgotten\.ts:2\)$/],
  functions: [`import { createServer } from 'node:net'
import type { ExtensionAPI } from '@vostride/sdk'
function listen(port: number) { createServer(socket => socket.on('end', () => {})).listen(port) }

function setup(desk: ExtensionAPI) {
  desk.on('test_start', ({ port }) => listen(port))
}`, /export default function .* \(functions\.ts:5\)$/],
  helper: ["import { rows } from '../lib/rows'\nexport default () => rows()", /^No loans today: The list is empty \(lib\/rows\.ts:2\)$/],
  host: [`${begin}vostride.registerKey('token', 'A token of the desk', 'A token') }`, /^Give a host such as api\.example\.com .* \(host\.ts:2\)$/],
  input: [`${begin}vostride.registerStep('lend', { ...${part}, parameters: { reader: { type: 'string' } } }) }`, /each input of “lend”.* \(input\.ts:2\)$/],
  link: ["import { loans } from '../lib/app'\nexport default () => loans", /inside \.vostride\/ \(link\.ts:1\)$/],
  module: ["import { DatabaseSync } from 'node:sqlit'\nexport default () => DatabaseSync", /^Node has no module “node:sqlit” \(module\.ts:1\)$/],
  name: ["import { join } from 'node:path'\nimport { readFil } from 'node:fs'\nexport default () => [join, readFil]", /'readFil' \(name\.ts:2\)$/],
  none: ["const loans = { reading: 'overdue' }\n\nexport default loans", /^It exports no function\. Write: export default function .* \(none\.ts:3\)$/],
  nothing: ['', /export default function .* \(nothing\.ts:1\)$/],
  outside: ["import { loans } from '../../src/loans'\nexport default () => loans", /inside \.vostride\/ \(outside\.ts:1\)$/],
  package: ["import '../lib/rows'\nimport { z } from 'zod'\nexport default () => z", /^“zod” is neither a module of Node nor a file inside \.vostride\/ \(package\.ts:2\)$/],
  parameters: [`${begin}vostride.registerStep('lend', { ...${part}, parameters: null }) }`, /each input of “lend”.* \(parameters\.ts:2\)$/],
  twice: [`${begin}vostride.registerReading('overdue', ${part})\nvostride.registerReading('overdue', ${part}) }`, /^There is already a reading “overdue” \(twice\.ts:3\)$/],
  typo: ["import { row } from '../lib/rows'\nexport default () => row", /import "row"\. Did you mean to import "rows" instead\? \(typo\.ts:1\)$/],
  unknown: [`${begin}vostride.registerCheck('loans', ${part}) }`, /does not support “registerCheck” \(unknown\.ts:2\)$/],
}

test('each mistake is told with its file and line, and the extensions beside it load', async () => {
  await using desk = await library({
    'src/loans.ts': "throw new Error('This belongs to the app')",
    '.vostride/lib/rows.ts': "export function rows() {\n  throw new Error('No loans today', { cause: new Error('The list is empty') })\n}",
    ...Object.fromEntries(Object.entries(mistakes).map(([name, [code]]) => [`.vostride/extensions/${name}.ts`, code])),
    '.vostride/extensions/loans/index.ts': `${begin}vostride.registerReading('overdue', ${part}) }`,
    '.vostride/extensions/both.ts': '', '.vostride/extensions/both/index.ts': '',
  })
  await symlink('../../src/loans.ts', join(desk.path, '.vostride/lib/app.ts'))
  const names = [...Object.keys(mistakes), 'loans', 'both', 'loan'].values()
  const found: Record<string, unknown> = {}
  // Four at once, because other tests start containers at the same time.
  await Promise.all([1, 2, 3, 4].map(async () => {
    for (const name of names) found[name] = await desk.load(name)
  }))
  expect(found).toMatchObject({
    ...Object.fromEntries(Object.entries(mistakes).map(([name, [, problem]]) => [name, { problem: expect.stringMatching(problem) }])),
    loans: { offers: { readings: { overdue: { description: 'Every loan' } } }, missing: [] },
    both: { problem: 'Keep either both.ts or both/index.ts in extensions/.' },
    loan: { problem: expect.stringContaining('Put loan.ts in .vostride/extensions/') },
  })
  expect(await desk.containers()).toBe('')
})

test('an extension that loads reaches no network, no file of the app and nothing of its own program', async () => {
  await using desk = await library({
    'server.mjs': '', '.vostride/extensions/loans.ts': `
      import { existsSync, writeFileSync } from 'node:fs'
      const tried = f => { try { return f() } catch (error) { return error.code } }
      export default async vostride => {
        const network = await fetch('http://192.0.2.1').catch(error => error.cause.code)
        const changed = tried(() => writeFileSync(import.meta.filename, ''))
        vostride.registerReading('seen', { description: [network, existsSync('/app'), changed, process.env.TZ].join(), execute: () => null })
      }`,
  })
  expect(await desk.load('loans')).toMatchObject({ offers: { readings: { seen: { description: 'ENETUNREACH,false,EACCES,UTC' } } } })
})

test('stopping while an extension loads removes its container', async () => {
  await using desk = await library({ '.vostride/extensions/loans.ts': 'export default () => new Promise(() => {})' })
  const stop = new AbortController()
  const loading = desk.load('loans', stop.signal)
  while (!await desk.containers()) await Promise.race([loading, new Promise(setImmediate)])
  stop.abort(new Error('Stopped'))
  await expect(loading).rejects.toThrow('Stopped')
  expect(await desk.containers()).toBe('')
})

test('a value that nobody has filled in is named beside the mistake that comes from it', async () => {
  await using desk = await library({
    '.vostride/extensions/loans.ts': `${begin}const currency = vostride.registerSetting('currency', 'The currency of a fine')
      new Intl.NumberFormat('en', { style: 'currency', currency }) }`,
  })
  expect(await desk.load('loans')).toEqual({
    problem: expect.stringMatching(/currency code.* \(loans\.ts:3\)\. And “currency” has no value in \.vostride\/settings\.json yet \(loans\.ts:2\)$/),
  })
})
