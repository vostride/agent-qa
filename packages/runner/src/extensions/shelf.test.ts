import { mkdir, mkdtempDisposable, realpath, symlink, writeFile } from 'node:fs/promises'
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

test('the old extension, its helpers and settings are read once for the whole run', async () => {
  await using before = await mkdtempDisposable(join(await realpath(tmpdir()), 'counter-'))
  const folder = join(before.path, '.vostride')
  const entry = join(folder, 'extensions/count')
  await mkdir(entry, { recursive: true })
  await writeFile(join(folder, 'settings.json'), JSON.stringify({ extensions: { count: { unit: 'litre' } } }))
  await writeFile(join(entry, 'values.json'), '{"price": 17}')
  await writeFile(join(entry, 'units.ts'), 'export enum Unit { Cup = "cup" }')
  await writeFile(join(entry, 'index.ts'), `
    import { Unit } from './units'
    import values from './values.json'
    export default api => api.registerReading('unit', { description: Unit.Cup, execute: () => values.price })
  `)
  const shelf = openShelf(before.path)
  const code = await shelf.program('count')
  expect(code).toContain('cup')
  expect(code).toContain('17')
  expect(shelf.settings('count')).toEqual({ unit: 'litre' })
  expect(shelf.problem('count')).toBeUndefined()
  await writeFile(join(entry, 'index.ts'), 'bad syntax')
  expect(await shelf.program('count')).toBe(code)
})

test('a helper outside .vostride is refused even through a link', async () => {
  await using before = await mkdtempDisposable(join(await realpath(tmpdir()), 'imports-'))
  const extensions = join(before.path, '.vostride/extensions')
  await mkdir(extensions, { recursive: true })
  await writeFile(join(before.path, 'app.ts'), 'throw new Error("This belongs to the app")')
  await symlink('../../app.ts', join(extensions, 'alias.ts'))
  await writeFile(join(extensions, 'direct.ts'), "import '../../app'")
  await writeFile(join(extensions, 'linked.ts'), "import './alias'")
  const shelf = openShelf(before.path)
  for (const name of ['direct', 'linked']) {
    await expect(shelf.program(name)).rejects.toThrow('inside .vostride/')
    expect(shelf.problem(name)).toContain(name)
  }
})

test('an extension, a step and a reading take small letters and digits with single hyphens between them', async () => {
  await using before = await mkdtempDisposable(join(await realpath(tmpdir()), 'names-'))
  const extensions = join(before.path, '.vostride/extensions')
  await mkdir(extensions, { recursive: true })
  const shelf = openShelf(before.path)
  const { vostride } = offers()
  const part = { description: 'Sends a message', execute: () => null }
  for (const name of ['chat-', '-chat', 'team--chat', 'teamChat']) {
    await writeFile(join(extensions, name + '.ts'), 'export default () => {}')
    await expect(shelf.program(name), name).rejects.toThrow('single hyphens')
    expect(() => vostride.registerStep(name, part), name).toThrow('single hyphens')
    expect(() => vostride.registerReading(name, part), name).toThrow('single hyphens')
  }
  await writeFile(join(extensions, 'team-chat-2.ts'), 'export default () => {}')
  await expect(shelf.program('team-chat-2')).resolves.toContain('export')
  expect(() => vostride.registerStep('team-chat-2', part)).not.toThrow()
})

test('an unsupported registration is refused by name', () => {
  const { vostride } = offers()
  for (const name of ['registerKey', 'registerSearch', 'registerSetting', 'registerTracker'] as const) {
    expect(() => vostride[name]).toThrow(name)
  }
  expect(() => vostride.on('run_end', () => {})).toThrow('run_end')
})
