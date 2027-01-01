import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Event, type Run } from '@vostride/protocol/facts'
import { savedRun } from '../../../../tests/saved-run.ts'
import { loadRun, startRun } from '../store.ts'
import type { Fact } from './events.ts'

const never = new AbortController().signal
const secret = 'only-for-this-test'
const input = {
  version: 1, before: 'old', after: 'new', message: 'Clear a shelf at once',
  recipe: { image: 'node:24', start: ['node', 'server.mjs'], ready: 'Ready', environment: { SESSION_SECRET: secret } },
}

async function start() {
  const { path, remove } = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  const sources = { before: join(path, 'old'), after: join(path, 'new') }
  for (const [name, folder] of Object.entries(sources)) {
    await mkdir(folder)
    await writeFile(join(folder, 'server.mjs'), '// ' + name)
  }
  const store = await startRun(path, JSON.stringify(input), sources, never)
  const run = savedRun(store)
  // The store adds each picture that it has kept.
  run.files = []
  for (const attempt of ['shelf1', 'shelf2']) {
    await writeFile(join(await store.attemptFolder(attempt), 'shelf.png'), attempt)
    await store.keep(attempt, 'shelf.png')
  }
  return { store, run, path, sources, [Symbol.asyncDispose]: remove }
}

// Without the two pictures at its beginning and the word that it is done at its end
async function journal(folder: string) {
  const text = await readFile(join(folder, 'events.jsonl'), 'utf8')
  return text.trimEnd().split('\n').map(line => Event.parse(JSON.parse(line))).slice(2, -1).map(({ version, sequence, ...fact }) => fact)
}

function facts(run: Run): Exclude<Fact, { kind: 'file' }>[] {
  return [
    ...run.notices!.map(notice => ({ kind: 'notice' as const, notice })),
    ...run.extensions!.map(extension => ({ kind: 'extension' as const, extension })),
    ...run.skills!.map(skill => ({ kind: 'skill' as const, skill })),
    ...run.probes!.map(probe => ({ kind: 'probe' as const, probe })),
    ...run.attempts.flatMap(({ id: attempt, commands = [], lookups = [] }) => [
      ...commands.map(command => ({ kind: 'command' as const, attempt, command })),
      ...run.readings.filter(r => r.attempt.id === attempt).map(reading => ({ kind: 'reading' as const, reading })),
      ...lookups.map(lookup => ({ kind: 'lookup' as const, attempt, lookup })),
    ]),
    ...run.searches!.map(search => ({ kind: 'search' as const, search })),
    ...run.sentences!.map(sentence => ({ kind: 'sentence' as const, sentence })),
  ]
}

test('a run opens with all that extensions and skills left behind, and its journal has the same', async () => {
  await using started = await start()
  const { store, run } = started
  for (const fact of facts(run)) await store.add(fact)
  const published = await store.finish(run)
  expect(published).toMatchObject({ ...run, files: [{ path: 'files/shelf1/shelf.png' }, { path: 'files/shelf2/shelf.png' }] })
  expect(await loadRun(store.folder)).toStrictEqual(published)
  expect(await journal(store.folder)).toEqual(facts(run))
})

test('a journal can interleave attempts and update a skill, an extension and a search', async () => {
  await using started = await start()
  const { store, run } = started
  await store.add({ kind: 'skill', skill: { ...run.skills![0]!, opened: undefined, uses: [] } })
  await store.add({ kind: 'extension', extension: { ...run.extensions![0]!, offers: [] } })
  await store.add({ kind: 'search', search: { ...run.searches![0]!, played: 0, unplayed: 1, unseen: [] } })
  const events = facts(run)
  for (const fact of events.filter(e => e.kind === 'command').toReversed()) await store.add(fact)
  for (const fact of events) if (fact.kind !== 'command') await store.add(fact)
  const saved = await store.finish(run)
  expect(await loadRun(store.folder)).toStrictEqual(saved)
})

test('a journal that disagrees with the saved evidence names the line', async () => {
  await using started = await start()
  const { store, run } = started
  for (const fact of facts(run)) await store.add(fact)
  await store.finish(run)
  const path = join(store.folder, 'events.jsonl')
  const lines = (await readFile(path, 'utf8')).trimEnd().split('\n')
  for (const line of lines) {
    const event = Event.parse(JSON.parse(line))
    if (event.kind === 'command' || event.kind === 'lookup') event.attempt = 'shelf1'
    else if (event.kind === 'sentence') event.sentence.check = 'missing'
    else if (event.kind === 'notice') event.notice = 'The extension is missing.'
    else if (event.kind === 'skill') event.skill.problem = 'Cannot open the file'
    else if (event.kind === 'extension') event.extension.problem = 'Failed to load'
    else if (event.kind === 'search') event.search.search = 'missing'
    else continue
    await writeFile(path, lines.with(event.sequence - 1, JSON.stringify(event)).join('\n') + '\n')
    await expect(loadRun(store.folder)).rejects.toThrow('line ' + event.sequence)
  }
})

test('a missing command event prevents publication', async () => {
  await using started = await start()
  const { store, run } = started
  for (const fact of facts(run)) if (fact.kind !== 'command') await store.add(fact)
  const log = join(store.folder, 'events.jsonl')
  const before = await readFile(log, 'utf8')
  await expect(store.finish(run)).rejects.toThrow(/Missing command/)
  expect(await readFile(log, 'utf8')).toBe(before)
})

test('a private command stays masked in the recording, a visit and a sentence, and a repair can replay it', async () => {
  await using started = await start()
  const { store, run, path, sources } = started
  const step = { do: 'run', command: 'node jobs/remind.mjs --key ' + secret } as const
  const recording = run.recordings[0]!
  recording.steps = [step]
  const visit = run.attempts[8]!
  const played = visit.steps[1]!
  played.step = step
  const sentence = run.sentences![1]!
  if (sentence.word !== 'was true') throw new Error('Expected the sentence that was true')
  sentence.example.steps[1] = step
  sentence.example.control = { number: 2, step: { ...step, command: step.command + ' --dry' } }
  await store.add({ kind: 'recording', recording })
  await store.add({ kind: 'step', attempt: visit.id, step: played })
  for (const fact of facts(run)) await store.add(fact)
  await store.finish(run)
  const saved = await loadRun(store.folder)
  for (const data of [saved, await journal(store.folder)]) {
    expect(JSON.stringify(data).includes(secret)).toBe(false)
    expect(JSON.stringify(data)).toContain('node jobs/remind.mjs --key [SESSION_SECRET] --dry')
  }
  const fix = JSON.stringify({ ...input, earlier: 'runs/1' })
  const repair = await startRun(path, fix, { ...sources, earlier: store.folder }, never)
  expect(repair.earlier?.recordings[0]!.steps).toEqual([step])
})

test('what a command, an extension or a search prints is masked before it is written', async () => {
  await using started = await start()
  const { store, run } = started
  const spoken = 'Could not read ' + secret
  const printed = [spoken, 'Authorization: Bearer mock-token', '{"password":"mock-password","error":"No paper"}']
  const { commands, lookups } = run.attempts[1]!
  Object.assign(commands![0]!, { command: 'node jobs/remind.mjs --key ' + secret, lastLines: '\u001B[31m' + printed.join('\n') })
  lookups![0]!.name = secret + '.example'
  run.probes![1]!.lookups![0]!.name = secret + '.example'
  run.readings[0]!.log = printed
  run.notices = [spoken]
  run.extensions![3]!.problem = spoken
  run.skills![1]!.problem = spoken
  run.skills![0]!.uses![2]!.reason = spoken
  Object.assign(run.searches![0]!, { tried: spoken, refused: [spoken], unseen: [spoken], problem: spoken })
  const sentence = run.sentences![1]!
  if (sentence.word !== 'was true') throw new Error('Expected the sentence that was true')
  const type = (text: string) => ({ as: 'Kim', do: 'type', role: 'textbox', name: 'Reason', text } as const)
  sentence.example.steps.splice(1, 0, type('mock-reason'))
  sentence.example.control = { number: 2, step: type('mock-other-reason') }

  for (const fact of facts(run)) await store.add(fact)
  await store.finish(run)
  const saved = await loadRun(store.folder)
  expect(JSON.stringify(saved)).not.toMatch(/only-for-this-test|mock-|\\u001b/i)
  expect(await journal(store.folder)).toEqual(facts(saved))

  const masked = 'Could not read [SESSION_SECRET]'
  const lines = [masked, 'Authorization: [redacted]', '{"password":"[redacted]","error":"No paper"}']
  const name = '[SESSION_SECRET].example'
  const hidden = { text: '[private]' }
  expect(saved.attempts[1]).toMatchObject({
    commands: [{ command: 'node jobs/remind.mjs --key [SESSION_SECRET]', lastLines: lines.join('\n') }], lookups: [{ name }],
  })
  expect(saved.readings[0]!.log).toEqual(lines)
  expect(saved).toMatchObject({
    notices: [masked], extensions: [{}, {}, {}, { problem: masked }], probes: [{}, { lookups: [{ name }] }],
    skills: [{ uses: [{}, {}, { reason: masked }] }, { problem: masked }],
    searches: [{ tried: masked, refused: [masked], unseen: [masked], problem: masked }],
    sentences: [{}, { example: { steps: [{ path: '/books/7' }, hidden, { name: 'Remove' }], control: { number: 2, step: hidden } } }],
  })
})
