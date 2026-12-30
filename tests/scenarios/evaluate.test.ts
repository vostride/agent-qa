import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { Asked } from '../../packages/protocol/src/cases.ts'
import type { Run } from '../../packages/protocol/src/facts.ts'
import { exitCode, render } from '../../packages/runner/src/report.ts'
import { consecutive, evaluate } from './evaluate.ts'

const recipe: Asked['recipe'] = { image: 'node:24', start: ['node', 'menu.mjs'], ready: 'Ready', environment: {}, people: {}, startData: {} }
const change = (from: string, to: string) => `--- a/lunch
+++ b/lunch
@@ -1 +1 @@
-${from}
+${to}
`
async function samples(path: string) {
  const base = join(path, 'menu')
  await mkdir(base)
  await writeFile(join(base, 'lunch'), 'Soup\n')
  const [one, two] = [join(path, 'one'), join(path, 'two')]
  const [first, second] = [join(path, 'first'), join(path, 'second')]
  await writeFile(one, change('Soup', 'Cake'))
  await writeFile(two, change('Soup', 'Salad'))
  await writeFile(first, change('Cake', 'Rice'))
  await writeFile(second, change('Cake', 'Pasta'))
  return { base, recipe, changes: new Map([[one, [first, second]], [two, []]]) }
}

function result(id: number, fields: Partial<Run> = {}) {
  const run: Run = {
    id: String(id), version: 1, rules: 1, input: 'asked.json', title: 'Lunch', message: '', decisions: [],
    builds: { before: { folder: 'builds/before', hash: 'a'.repeat(64) }, after: { folder: 'builds/after', hash: 'b'.repeat(64) } },
    image: 'sha256:' + 'c'.repeat(64), answer: 'could not check', elapsedMs: 900, listFinished: true, lastLook: true,
    expectations: [], recordings: [], attempts: [], readings: [], files: [], cases: [], warnings: [], questions: [],
    oldBugs: [], omissions: [], gaps: [{ reason: 'cannot measure', details: 'No timer', remedy: 'Time it', untried: ['load time'] }],
    ...fields,
  }
  return { run, output: render(run) + '\n', code: exitCode(run.answer), progress: '' }
}

test('each round checks all changes before fixing fresh copies of its own originals', async () => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'menu-'))
  const suite = await samples(folder.path)
  const inputs: string[] = []
  const meals: string[] = []
  async function command(file: string) {
    const path = dirname(file)
    inputs.push(path)
    const { earlier, ...input } = JSON.parse(await readFile(file, 'utf8'))
    expect(input).toEqual({ version: 1, before: 'before', after: 'after', message: '', recipe })
    expect(await readFile(join(path, 'before/lunch'), 'utf8')).toBe('Soup\n')
    meals.push((await readFile(join(path, 'after/lunch'), 'utf8')).trim())
    return result(inputs.length, { earlier: earlier && relative(process.cwd(), resolve(path, earlier)) })
  }
  for (const original of [1, 5]) {
    const results = await Array.fromAsync(evaluate(suite, command))
    expect(results.map(r => basename(r.patch))).toEqual(['one', 'two', 'first', 'second'])
    expect(results.map(r => r.run.earlier)).toEqual([undefined, undefined, 'runs/' + original, 'runs/' + original])
  }
  const order = ['Cake', 'Salad', 'Rice', 'Pasta']
  expect(meals).toEqual([...order, ...order])
  expect(new Set(inputs).size).toBe(8)
  expect(inputs.some(existsSync)).toBe(false)
})

test('a command without a saved result stops the round without calling the real model', async () => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'menu-'))
  const suite = await samples(folder.path)
  await writeFile(join(folder.path, 'pnpm'), '#!/bin/sh\necho "COULD NOT CHECK"\nexit 2\n', { mode: 0o700 })
  vi.stubEnv('PATH', folder.path + ':' + process.env.PATH)
  try {
    await expect(Array.fromAsync(evaluate(suite))).rejects.toThrow(/No saved result.*exit 2/)
  } finally {
    vi.unstubAllEnvs()
  }
})

test('a fix cannot silently use the preceding round or another change', async () => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'menu-'))
  const suite = await samples(folder.path)
  let id = 0
  const run = evaluate(suite, async () => result(++id, { earlier: id > 2 ? 'runs/2' : undefined }))
  await expect(Array.fromAsync(run)).rejects.toThrow(/runs\/1/)
})

const key = new Map([
  ['menu', { answer: 'could not check' as const, evidence: (run: Run) => run.gaps.some(g => g.reason === 'cannot measure' && g.untried.includes('load time')) }],
  ['hours', { answer: 'works' as const, evidence: (run: Run) => run.lastLook }],
])
function round(start: number, revision = 'a') {
  const menu = { patch: 'menu', ...result(start) }
  const hours = { patch: 'hours', ...result(start + 1, { answer: 'works', gaps: [] }) }
  return { revision, results: [menu, hours] }
}

test('only fresh, consecutive rounds at one revision count', () => {
  const first = round(1)
  const second = round(3)
  expect(consecutive([first, second, round(5)], key)).toBe(3)
  expect(consecutive([first, second, round(5, 'b')], key)).toBe(1)
  expect(consecutive([round(1, '')], key)).toBe(0)
  expect(consecutive([first, second, first], key)).toBe(0)
  expect(consecutive([first, second, { revision: 'a', results: [] }], key)).toBe(0)
  expect(consecutive([{ revision: 'a', results: [] }], new Map())).toBe(0)
})

const menu = (fields: Partial<Run> = {}) => ({ patch: 'menu', ...result(5, fields) })
const hours = { patch: 'hours', ...result(6, { answer: 'works', gaps: [] }) }
const unrelated: Run['gaps'][number] = { reason: 'cannot measure', details: 'No meter', remedy: 'Test separately', untried: ['memory use'] }
const offline: Run['gaps'][number] = { reason: 'no model', details: 'Offline', remedy: 'Retry', untried: ['search'] }

test.each([
  ['missing patch', [menu()]],
  ['duplicate patch', [menu(), { ...hours, patch: 'menu' }]],
  ['wrong verdict', [menu({ answer: 'broken' }), hours]],
  ['unrelated gap', [menu({ gaps: [unrelated] }), hours]],
  ['interruption', [menu({ stop: 'stopped' }), hours]],
  ['lost model despite the expected gap', [menu({ gaps: [...menu().run.gaps, offline] }), hours]],
  ['wrong exit', [{ ...menu(), code: 1 }, hours]],
  ['wrong report', [{ ...menu(), output: 'WORKS\n' }, hours]],
  ['reused run', [menu({ id: '1' }), hours]],
])('%s resets the count even between good rounds', (_problem, results) => {
  const rounds = [round(1), round(3), { revision: 'a', results }]
  expect(consecutive(rounds, key)).toBe(0)
  expect(consecutive([...rounds, round(7)], key)).toBe(1)
})
