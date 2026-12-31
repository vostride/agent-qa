import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Recipe } from '@vostride/protocol/base'
import { Asked, Example, Recording } from '@vostride/protocol/cases'
import { usedBy } from '../attempt/extensions.ts'
import { fill, named } from '../fill.ts'
import { publicRecording } from '../inputs.ts'
import { replayInputs, restoreInputs } from '../store/replay.ts'
import { surface } from '../tools/evidence.ts'
import { offers } from './host/offers.ts'
import { openShelf } from './shelf.ts'

test('only an address used by the recipe, a step, a control or a reading names an extension', () => {
  const recipe = Recipe.parse({
    image: 'node:24', start: ['server', '{hooks.host}'], environment: { DIRECTORY: '{lookup.port}' },
    ready: 'Listening on {ready.port}', startData: { name: '{other.host}' }, people: { lee: '/{other.port}' },
  })
  expect(named(recipe)).toEqual(new Set(['hooks', 'lookup', 'ready']))
  expect(named({ ...recipe, start: ['{orderMail.host}'] })).toContain('orderMail')
  expect(fill('http://{hooks.host}:{hooks.port}', new Map([['hooks', { host: '127.0.0.2', port: 20001 }]]))).toBe('http://127.0.0.2:20001')
  const sample = Example.parse({
    steps: [{ as: 'visitor', do: 'clocks set' }, { as: 'visitor', do: 'open', path: '/' }],
    control: { number: 1, step: { as: 'visitor', do: 'alarms send' } },
    readings: { notes: { as: 'visitor', read: 'notices sent' }, time: { as: 'visitor', read: 'clocks time' } },
    checks: [{ id: 'count', reading: 'notes', equals: '1' }],
  })
  expect(usedBy(sample)).toEqual(['clocks', 'alarms', 'notices'])
  expect(surface(sample.readings.notes!)).toBe('extension')
})

test('public steps and readings hide private extension inputs and keep other values literal', () => {
  const input = { password: 'example', item: '{label}' }
  const recording = Recording.parse({
    version: 1, expectation: 'orders', ifBroken: 'An order is missing',
    steps: [{ as: 'visitor', do: 'orders add', with: input }],
    readings: { items: { as: 'visitor', read: 'orders items', with: input } },
    checks: [{ id: 'once', reading: 'items', equals: '1' }],
  })
  const shown = publicRecording(recording, [], {})
  const masked = { with: { password: '[private]', item: '{label}' } }
  expect(shown.steps[0]).toMatchObject(masked)
  expect(shown.readings.items).toMatchObject(masked)
  expect(recording.readings.items).toMatchObject({ with: input })
  const message = 'Remember orders'
  const asked = Asked.parse({
    version: 1, before: 'old', after: 'new', message, recipe: { image: 'node:24', start: ['server'], ready: 'Open' },
    cases: [{ expectation: { version: 1, id: 'orders', says: message, sources: [{ from: 'message', words: message }] }, recording }],
  })
  const replay = replayInputs([recording], [shown], asked)
  expect(replay).toBe('[0]')
  expect(restoreInputs({ recordings: [shown], attempts: [] }, asked, replay!)).toEqual([recording])
})

async function before() {
  await using opened = new AsyncDisposableStack()
  const { path } = opened.use(await mkdtempDisposable(join(await realpath(tmpdir()), 'counter-')))
  const extensions = join(path, '.vostride/extensions')
  await mkdir(extensions, { recursive: true })
  const { signal } = new AbortController()
  const resources = opened.move()
  return {
    folder: join(path, '.vostride'), extensions, shelf: openShelf({ before: path, run: path, signal }),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  }
}

test('the old extension, its helpers and settings are read once for the whole run', async () => {
  await using old = await before()
  const { shelf, folder } = old
  const entry = join(old.extensions, 'count')
  await mkdir(entry)
  await writeFile(join(folder, 'settings.json'), JSON.stringify({ extensions: { count: { unit: 'litre' } } }))
  await writeFile(join(entry, 'values.json'), '{"price": 17}')
  await writeFile(join(entry, 'units.ts'), 'export enum Unit { Cup = "cup" }')
  await writeFile(join(entry, 'index.ts'), `
    import { Unit } from './units'
    import values from './values.json'
    export default api => api.registerReading('unit', { description: Unit.Cup, execute: () => values.price })
  `)
  expect(shelf.offers('count')).toBeUndefined()
  const code = await shelf.program('count')
  expect(code).toContain('17')
  expect(shelf.settings('count')).toEqual({ unit: 'litre' })
  expect(shelf.offers('count')?.readings).toEqual({ unit: { description: 'cup', parameters: {} } })
  expect(shelf.problem('count')).toBeUndefined()
  await writeFile(join(entry, 'index.ts'), 'bad syntax')
  expect(await shelf.program('count')).toBe(code)
})

test('every mistake in what the app needs is told at once, before anything begins', async () => {
  await using old = await before()
  const { shelf } = old
  await writeFile(join(old.extensions, 'clock.ts'), "export default api => api.on('test_begin', () => {})")
  await writeFile(join(old.extensions, 'count.ts'), "export default api => api.registerSetting('unit', 'The unit of a price')")
  await writeFile(join(old.extensions, 'scale.ts'), "export default api => api.registerReading('weight', { description: 'The weight', execute: () => 2 })")
  await shelf.prepare(new Set(['scale']))
  await expect(shelf.prepare(new Set(['clock', 'count', 'scale']))).rejects.toThrow(new RegExp([
    '^Cannot load the extension “clock” of the old build. There is no event “test_begin”, only test_start and run_end \\(clock.ts:1\\)',
    'Cannot load the extension “count” of the old build. Give “unit” a value in .vostride/settings.json, .* \\(count.ts:1\\)$',
  ].join('\n')))
  expect(shelf.problem('clock')).toContain('test_begin')
})

test('an extension with a part that no check runs yet is refused by the name of that part', async () => {
  await using old = await before()
  const parts = {
    run_end: "on('run_end', () => {})",
    registerSearch: "registerSearch('pairs', { description: 'Tries every pair', execute() {} })",
    registerTracker: 'registerTracker({ open() {}, close() {} })',
  }
  for (const [i, code] of Object.values(parts).entries()) await writeFile(join(old.extensions, `later-${i}.ts`), `export default api => api.${code}`)
  await Promise.all(Object.keys(parts).map((name, i) => expect(old.shelf.program(`later-${i}`)).rejects.toThrow(`does not support “${name}”`)))
})

test('an extension and each part that a case names take small letters and digits with single hyphens between them', async () => {
  await using old = await before()
  const part = { description: 'Sends a message', execute: () => null }
  const register = (name: string, kind: string) => offers().load((api: any) => kind === 'Key' ? api.registerKey(name, 'chat.example.com', 'A key')
    : api[`register${kind}`](name, part), { settings: {}, standIn: '' })
  for (const name of ['chat-', '-chat', 'team--chat', 'teamChat']) {
    await writeFile(join(old.extensions, name + '.ts'), 'export default () => {}')
    await expect(old.shelf.program(name), name).rejects.toThrow('single hyphens')
    for (const kind of ['Step', 'Reading', 'Key']) await expect(register(name, kind), name).rejects.toThrow('single hyphens')
  }
  for (const kind of ['Step', 'Reading', 'Key', 'Search']) await expect(register('team-chat-2', kind)).resolves.toBeDefined()
  await expect(register('Every pair', 'Search')).resolves.toMatchObject({ searches: { 'Every pair': { description: 'Sends a message' } } })
})
