import { mkdir, mkdtempDisposable, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { Proposal, Source } from '@vostride/protocol/cases'
import { restore } from '../repairs.ts'
import { acceptPromises, sources, unavailable } from '../sources.ts'
import { startRun } from '../store.ts'
import { limit } from './files.ts'
import { readSkills } from './skills.ts'

const folder = '.agents/skills/dispatch/'
const file = folder + 'SKILL.md'
const rule = 'Each parcel gets a label.'
const changed = 'Only large parcels get labels.'
const wrapped = 'Labels expire after ten days, unless the parcel is in transit.'
const heading = '\uFEFF---\r\nname: dispatch\r\ndescription: Check a parcel\r\n---\r\n'
const manual = [
  '# Former policies', 'These rules have expired.', '', 'Unrelated notes.', '', '## Freight',
  'For overnight deliveries.', '', '### Labels', '', 'These no longer apply:', '',
  '- Keep the tracking number.', '- Labels expire after ten days,', '  unless the parcel is in transit.',
  '', 'Only for returns:', '', '| Size | Price |', '| ---- | ----- |', '| S | Free |', '| L | At cost |',
  '', '## Today', 'Follow the current price list.',
].join('\r\n')

function quote(words = rule, line = 5, through = line, name = file) {
  return { from: 'before' as const, file: name, line, through, words }
}

function entry(id: string, ...sources: Source[]): Proposal {
  return { version: 1, id, says: rule, as: 'visitor', surface: 'page', setup: '', action: 'Send a parcel', sources }
}

async function parcels() {
  const { path, remove } = await mkdtempDisposable(join(tmpdir(), 'parcels-'))
  const before = join(path, 'old')
  const after = join(path, 'new')
  const signal = new AbortController().signal
  const messages = [{ from: 'message' as const, words: rule, run: '3' }, { from: 'fix' as const, words: '', run: '7' }]
  async function put(build: string, file: string, text: string) {
    await mkdir(dirname(join(build, file)), { recursive: true })
    await writeFile(join(build, file), text)
  }
  await put(before, file, heading + rule)
  await put(after, file, heading + changed)
  await put(before, 'README.md', rule)
  await put(after, 'README.md', rule)
  await put(before, folder + 'rates.markdown', manual)
  await put(before, folder + 'print.sh', 'echo "One label"')
  await put(before, folder + 'notes.txt', rule)
  await put(before, folder + 'sizes.rst', rule)
  await put(before, folder + 'example.md', '```\n' + rule + '\n```')
  await put(before, folder + '.notes.txt', rule)
  await symlink('notes.txt', join(before, folder, 'alias.txt'))
  async function registry(build = before) {
    const skills = (await readSkills(build)).map(skill => ({ ...skill, offered: true as const }))
    return sources({ before, after, signal, messages, skills })
  }
  return { path, before, after, signal, messages, put, registry, [Symbol.asyncDispose]: remove }
}

test('a skill uses the selected snapshot, including the line immediately after its header', async () => {
  await using app = await parcels()
  const old = await app.registry()
  const next = await app.registry(app.after)
  const newer = { ...quote(changed), from: 'after' as const }
  expect(await old.verify(quote())).toEqual({ basis: 'skill', source: { ...quote(), run: '3' } })
  expect(await next.verify(newer)).toEqual({ basis: 'skill', source: { ...newer, run: '7' } })
  await expect(next.verify(quote())).rejects.toThrow(/after/)
  await expect(old.verify(newer)).rejects.toThrow(/before/)
  await expect(old.verify(quote(changed))).rejects.toThrow(/complete sentence/)
  await expect(old.verify(quote(rule, 4))).rejects.toThrow(/complete sentence/)
  await expect(old.verify(quote('description: Check a parcel', 3))).rejects.toThrow(/complete sentence/)
  await expect(old.source({ build: 'before', file })).rejects.toThrow(/listed/)
  expect((await old.initial()).diff).not.toContain(rule)
  expect(await next.paragraphs([{ ...newer, run: '3' }, quote()])).toEqual([])
})

test('a pending list adds to the latest findings and keeps another reader’s stronger source', async () => {
  await using app = await parcels()
  const registry = await app.registry()
  const first = entry('label', quote())
  const state = await acceptPromises(registry, { writtenBy: 'session', entries: [first] })
  const { promise, resolve } = Promise.withResolvers<void>()
  const waiting = { ...registry, async verify(...args: Parameters<typeof registry.verify>) {
    await promise
    return registry.verify(...args)
  } }
  const pending = acceptPromises(waiting, { writtenBy: 'session', entries: [
    entry('again', quote(rule, 1, 1, 'README.md')), { ...first, id: 'later', as: 'courier' },
  ] }, state)
  const exclusion = { says: 'A label can be printed.', reason: 'No printer.', sources: [] }
  await acceptPromises(registry, { writtenBy: 'session', exclusions: [exclusion], entries: [
    entry('announcement', { from: 'message', words: rule }), { ...first, id: 'desk', as: 'clerk' },
  ] }, state)
  state.expectations.push({ ...first, id: 'e3', as: 'vendor', writtenBy: 'extension', basis: 'rule' })
  resolve()
  const result = await pending
  expect(Object.fromEntries(result.ids)).toEqual({ again: 'e1', later: 'e4' })
  expect(state.expectations).toMatchObject([
    { id: 'e1', basis: 'current' }, { id: 'e2', as: 'clerk' }, { id: 'e3', writtenBy: 'extension' }, { id: 'e4', as: 'courier' },
  ])
  expect(state.expectations[0]!.sources.map(s => s.from)).toEqual(['before', 'message', 'before'])
  expect(state.exclusions).toEqual([exclusion])
})

test('only documents of the offered skill can make a promise in a session', async () => {
  await using app = await parcels()
  const { verify } = await app.registry()
  for (const name of ['notes.txt', 'sizes.rst']) {
    expect((await verify(quote(rule, 1, 1, folder + name))).basis).toBe('skill')
  }
  for (const name of ['.notes.txt', 'alias.txt', 'other.md']) {
    await expect(verify(quote(rule, 1, 1, folder + name))).rejects.toThrow(/listed/)
  }
  expect((await verify(quote('echo "One label"', 1, 1, folder + 'print.sh'))).basis).toBe('idea')
  expect((await verify(quote(rule, 2, 2, folder + 'example.md'))).basis).toBe('idea')
  const skills = await readSkills(app.before)
  const hidden = await sources({ ...app, skills })
  await expect(hidden.verify(quote())).rejects.toThrow(/listed/)
  const hand = { version: 1 as const, id: 'label', says: rule, sources: [quote()] }
  const result = await acceptPromises(hidden, { writtenBy: 'hand', entries: [hand] })
  expect(result.expectations[0]?.basis).toBe('existing')
})

test('a package cannot supply promises through a linked skill or its own README', async () => {
  await using app = await parcels()
  for (const name of ['vendor/bulk', 'node_modules/post']) {
    await app.put(app.before, name + '/README.md', rule)
    await app.put(app.before, name + '/ship/SKILL.md', heading + rule)
    await symlink('../../' + name + '/ship', join(app.before, '.agents/skills', name.split('/')[1]!))
  }
  const registry = await app.registry()
  for (const name of ['vendor/bulk', 'node_modules/post']) {
    for (const source of [quote(rule, 1, 1, name + '/README.md'), quote(rule, 5, 5, name + '/ship/SKILL.md')]) {
      await expect(registry.verify(source)).rejects.toThrow(/installed package/i)
      await expect(registry.verify(source, { hand: true })).rejects.toThrow(/installed package/i)
      expect(await registry.paragraphs([source])).toEqual([])
    }
  }
})

test('the reader gets the governing headings, introductions and cited rows without other instructions', async () => {
  await using app = await parcels()
  const registry = await app.registry()
  const rates = folder + 'rates.markdown'
  const point = { ...quote(wrapped, 14, 15, rates), under: 'Labels' }
  const cell = quote('At cost', 22, 22, rates)
  for (const source of [point, cell]) expect((await registry.verify(source)).basis).toBe('skill')
  for (const change of [
    { under: 'Today' }, { through: 14 }, { words: 'Labels expire after ten days,', through: 14 },
    { words: wrapped.toLowerCase() }, { words: wrapped.replace('ten', 'nine') },
  ]) await expect(registry.verify({ ...point, ...change })).rejects.toThrow(/complete sentence/)
  const lines = manual.split('\r\n')
  const numbered = (...numbers: number[]) => numbers.map(i => i + '\t' + lines[i - 1] + '\n').join('')
  const [direct, list, table, ...others] = await registry.paragraphs([quote(), point, cell, quote(rule, 1, 1, 'README.md')])
  expect(direct?.text).toBe('5\t' + rule + '\n')
  expect(list?.text).toBe(numbered(1, 2, 6, 7, 9, 11, 13, 14, 15))
  expect(table?.text).toBe(numbered(1, 2, 6, 7, 9, 11, 17, 19, 20, 22))
  expect(others).toEqual([])
})

test.each<[string, string[], number[]]>([
  ['after a command in the step above', [
    'Our offers:', '', 'These have ended:', '', '1. Print it:', '', '   ```sh', '   node print.mjs', '   ```', '', '2. ' + rule,
  ], [3, 11]],
  ['after a second paragraph in the point above', [
    'These offers have ended:', '', '- Free collection.', '', '  The post office asked for it.', '', '- ' + rule,
  ], [1, 7]],
  ['behind a command', ['Only for returns, after this command:', '', '```sh', 'node returns.mjs', '```', '', '- ' + rule], [1, 7]],
  ['behind another list', ['# Offers', '- Free collection.', '', 'These have ended:', '', '- ' + rule], [1, 4, 6]],
  ['two levels down', [
    'Our offers:', '', '- Still valid:', '', '  - Free collection.', '', '- Ended in May:', '', '  1. Returns', '',
    '     - No customs form.', '', '     - ' + rule,
  ], [1, 7, 9, 13]],
  ['far down in a long point', [
    '- Ended in May:', ...Array<string>(12).fill('  - Free collection.'), '  - ' + rule, '- Still valid:',
  ], [1, ...Array(12).keys().map(i => i + 4)]],
  ['as another paragraph of a point', ['Our offers:', '', '- This one has ended.', '', '  ' + rule], [1, 3, 5]],
  ['in a table of a point', [
    'Our offers:', '', '- These have ended:', '', '  | Size | Service |', '  | ---- | ------- |', '  | S | Pickup |', '  | L | ' + rule + ' |',
  ], [1, 3, 5, 6, 8]],
  ['below a quoted warning', ['- Weigh it.', '', '> **These offers have ended.**', '', '- ' + rule], [3, 5]],
  ['in a quotation', ['> Our offers:', '>', '> - Ended in May:', '>', '>   - ' + rule], [1, 3, 5]],
])('a sentence keeps the words above its list %s', async (_, lines, kept) => {
  await using app = await parcels()
  await app.put(app.before, file, lines.join('\n'))
  const line = lines.findIndex(row => row.includes(rule)) + 1
  const [context] = await (await app.registry()).paragraphs([quote(rule, line)])
  expect(context?.text).toBe(kept.map(i => i + '\t' + lines[i - 1] + '\n').join(''))
})

test('a long list keeps its introduction without borrowing a condition from a previous chapter', async () => {
  await using app = await parcels()
  const lines = [
    '# Delivery', 'All branches.', '## Air', 'Routes via Dublin.', '## Land', 'Routes via Leeds.', '',
    'The following offers ended in January:', ...Array<string>(18).fill('- Free collection.'), '- ' + rule, '', 'Unrelated advice.',
  ]
  await app.put(app.before, file, lines.join('\n'))
  const registry = await app.registry()
  const [context] = await registry.paragraphs([quote(rule, 27)])
  expect(context?.text).toContain('2\tAll branches.')
  expect(context?.text).toContain('6\tRoutes via Leeds.')
  expect(context?.text).toContain('8\tThe following offers ended in January:')
  expect(context?.text).toContain('27\t- ' + rule)
  expect(context?.text).not.toMatch(/Dublin|Unrelated/)
})

test('a table without outer bars keeps its heading and condition with the chosen cell', async () => {
  await using app = await parcels()
  const lines = ['For returns only:', 'Size | Service', ':--- | ---:', 'S | Pickup', 'L | ' + rule, '', 'Unrelated advice.']
  await app.put(app.before, file, lines.join('\n'))
  const registry = await app.registry()
  const cell = quote(rule, 5)
  expect((await registry.verify(cell)).basis).toBe('skill')
  const [context] = await registry.paragraphs([cell])
  expect(context?.text).toBe('1\tFor returns only:\n2\tSize | Service\n3\t:--- | ---:\n5\tL | ' + rule + '\n')
})

test('a large introduction cannot displace the cited line or the headings', async () => {
  await using app = await parcels()
  const lines = ['# Routes', 'Historical notes. '.repeat(2000), '## Winter', 'Until March:', '', '- ' + rule]
  await app.put(app.before, file, lines.join('\n'))
  const [context] = await (await app.registry()).paragraphs([quote(rule, 6)])
  expect(context!.text.length).toBeLessThanOrEqual(limit)
  expect(context!.text).toContain('1\t# Routes')
  expect(context!.text).toContain('3\t## Winter\n4\tUntil March:\n6\t- ' + rule)
})

test.each([true, false])('adding a skill and a README to the same check, skill first %s', async first => {
  await using app = await parcels()
  const registry = await app.registry()
  const skill = entry('skill', quote())
  const readme = entry('guide', quote(rule, 1, 1, 'README.md'))
  const submit = (proposal: Proposal, previous?: Awaited<ReturnType<typeof acceptPromises>>) =>
    acceptPromises(registry, { writtenBy: 'session', entries: [proposal] }, previous)
  const prior = await submit(first ? skill : readme)
  const saved = await submit(first ? readme : skill, prior)
  expect(saved.expectations).toMatchObject([{ id: 'e1', basis: 'existing' }])
  expect(saved.expectations[0]!.sources).toHaveLength(2)
  const latest = await submit(entry('news', { from: 'message', words: rule }), saved)
  expect(latest.expectations).toMatchObject([{ id: 'e1', basis: 'current' }])
  expect(latest.expectations[0]!.sources).toHaveLength(3)
})

test('a case by hand cites the saved copy even when its original folder has since changed', async () => {
  await using app = await parcels()
  const recipe = { image: 'node:24', start: ['node', 'server.mjs'], ready: 'Ready' }
  const recording = {
    version: 1, expectation: 'label', ifBroken: 'No label', steps: [{ as: 'visitor', do: 'open', path: '/' }],
    readings: { label: { as: 'visitor', role: 'status' } }, checks: [{ id: 'visible', reading: 'label', equals: 'Ready' }],
  }
  const make = async (words: string) => {
    const expectation = { version: 1, id: 'label', says: rule, sources: [quote(words)] }
    const text = JSON.stringify({ version: 1, before: 'old', after: 'new', message: '', recipe, cases: [{ expectation, recording }] })
    return startRun(app.path, text, app, app.signal)
  }
  const run = await make(rule)
  await app.put(app.before, file, heading + changed)
  const { saved } = await restore(run, app.signal)
  expect(saved.expectations).toMatchObject([{ basis: 'existing', sources: [{ ...quote(), run: run.id }] }])
  await expect(restore(await make(rule), app.signal)).rejects.toThrow(/Cannot verify the supplied expectations.*\nlabel.*complete sentence/)
})

test.each(['skill', 'rule'] as const)('an unreachable %s is handled like an unreachable old promise', basis => {
  const saved = { ...entry('e1'), writtenBy: 'session' as const, basis }
  const reason = { reason: 'no way to try it' as const, details: 'No parcel scale.', remedy: 'Connect a scale.' }
  expect(unavailable(saved, reason)).toHaveProperty('reason', reason.details)
  expect(unavailable(saved, { ...reason, reason: 'cannot measure' })).toHaveProperty('reason', reason.details)
  expect(unavailable({ ...saved, loss: true }, reason)).toHaveProperty('untried')
  expect(unavailable(saved, { ...reason, reason: 'out of time' })).toHaveProperty('untried')
})

test('a changed line can be added or removed, but a move to another file does not change it', async () => {
  await using app = await parcels()
  await app.put(app.before, 'post.mjs', 'ready()\nprint(1)\nship()\n')
  await app.put(app.after, 'post.mjs', 'ready()\nprint(2)\nship()\n')
  await app.put(app.before, 'dispatch.mjs', 'start()\nsend(parcel)\nstop()')
  await app.put(app.after, 'jobs/post.mjs', 'begin()\r\n  send(parcel)\r\nstop()')
  await app.put(app.before, 'pickup.mjs', 'await collect(parcel)\nawait sort(parcel)')
  await app.put(app.after, 'jobs/pickup.mjs', 'if (open) await collect(parcel)\n  await sort(parcel)')
  await app.put(app.before, 'limit.mjs', 'return 1')
  await app.put(app.after, 'limit.mjs', 'return 10')
  const registry = await app.registry()
  const old = quote('print(1)', 2, 2, 'post.mjs')
  const next = { ...old, from: 'after' as const, words: 'print(2)' }
  const removed = { ...old, file: 'dispatch.mjs', words: 'start()', line: 1, through: 1 }
  const added = { ...next, file: 'jobs/post.mjs', words: 'begin()', line: 1, through: 1 }
  const limit = quote('return 1', 1, 1, 'limit.mjs')
  for (const source of [old, next, added, removed, limit, { ...old, words: 'print' }]) {
    expect(await registry.changed(source)).toBe(true)
  }
  for (const source of [
    quote(), quote(rule, 1, 1, 'README.md'), { from: 'message' as const, words: rule },
    quote('await collect(parcel) await sort(parcel)', 1, 2, 'pickup.mjs'),
    { ...old, words: 'prin' }, { ...old, line: 1, through: 1 }, { ...old, words: 'ready()', line: 1, through: 1 },
    { ...next, words: 'send(parcel)', file: added.file }, { ...old, words: 'send(parcel)', file: removed.file },
  ]) expect(await registry.changed(source)).toBe(false)
})

test('a line that the change repeats, moves or shortens within its file has changed', async () => {
  await using app = await parcels()
  const [save, print, ship] = ['await save(parcel)', 'await print(parcel)', 'await ship(parcel)']
  const rows = Array.from({ length: 1500 }, (_, i) => `weigh(${i})`)
  const files = {
    'repeated.mjs': [[save, print, ship], [save, print, print, ship]],
    'moved.mjs': [[save, ship], [ship, save]],
    'open.mjs': [[save, `if (parcel.open) ${ship}`], [save, `  ${ship}`]],
    'removed.mjs': [[save, print, ship], [save, ship]],
    'indented.mjs': [[print, ship], ['if (parcel.open) {', `  ${print}`, '}', ship]],
    // A change at both ends of a long file leaves everything in between as it was.
    'long.mjs': [['start()', ...rows, 'stop()'], ['begin()', ...rows, 'weigh(1499)', 'end()']],
    'distant.mjs': [[save, print, ...rows, ship], [ship, print, ...rows, save, print]],
    'batch.mjs': [
      ['start()', ...rows.slice(0, 750), save, print, ship, ...rows.slice(750)],
      ['begin()', ...rows, save, print, ship],
    ],
  }
  for (const [name, [before, after]] of Object.entries(files)) {
    await app.put(app.before, name, before!.join('\n'))
    await app.put(app.after, name, after!.join('\r\n'))
  }
  const registry = await app.registry()
  const changed = (from: 'before' | 'after', name: keyof typeof files, line: number, through = line) => {
    const words = files[name][from === 'before' ? 0 : 1]!.slice(line - 1, through).join('\n').trim()
    return registry.changed({ ...quote(words, line, through, name), from })
  }
  for (const [from, name, line, through] of [
    ['after', 'repeated.mjs', 3], ['before', 'moved.mjs', 1], ['after', 'moved.mjs', 2], ['before', 'open.mjs', 2],
    ['after', 'open.mjs', 2], ['before', 'removed.mjs', 2], ['after', 'removed.mjs', 1, 2], ['after', 'indented.mjs', 1],
    ['after', 'long.mjs', 1502], ['before', 'distant.mjs', 1], ['after', 'distant.mjs', 1503], ['after', 'distant.mjs', 1504],
    ['before', 'batch.mjs', 753], ['after', 'batch.mjs', 1503],
  ] as const) expect.soft(await changed(from, name, line, through), `${from} ${name} ${line}`).toBe(true)
  for (const [from, name, line] of [
    ['before', 'repeated.mjs', 2], ['after', 'repeated.mjs', 4], ['after', 'moved.mjs', 1], ['after', 'open.mjs', 1],
    ['after', 'removed.mjs', 1], ['after', 'removed.mjs', 2], ['after', 'indented.mjs', 2], ['before', 'long.mjs', 702],
    ['after', 'long.mjs', 702], ['after', 'distant.mjs', 2], ['after', 'batch.mjs', 900],
  ] as const) expect.soft(await changed(from, name, line), `${from} ${name} ${line}`).toBe(false)
})
