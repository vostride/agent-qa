import { readFile, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { introduced } from '@vostride/answers/accessibility'
import { decide } from '@vostride/answers/verdict'
import { Asked, explainInput, parseData } from '@vostride/protocol/cases'
import type { Case, Progress } from '@vostride/protocol/facts'
import { CannotBegin } from './cannot-begin.ts'
import { interruption, type Clock } from './clock.ts'
import { named } from './fill.ts'
import { literal } from './plain.ts'
import { keepHistory, replaySaved, restore } from './repairs.ts'
import { replay } from './replay.ts'
import { progress } from './report.ts'
import { prepareBuilds } from './rooms/builds.ts'
import { checkDocker, findImage } from './rooms/docker.ts'
import { reap } from './rooms/owner.ts'
import { search } from './search.ts'
import { saving, startRun, type Run } from './store.ts'
import { startWorker } from './worker.ts'

async function readInput(file: string) {
  let text: string
  let value: unknown
  try {
    text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(await readFile(file))
    value = parseData(text)
  } catch (error) {
    throw new CannotBegin(`Cannot read ${file}.\n${(error as Error).message}`, { cause: error })
  }
  const { data, error } = Asked.safeParse(value)
  if (!data) throw new CannotBegin(`${file} does not fit.\n${explainInput(text, error)}`)
  return { text, asked: data }
}

export async function verify({ file, root, clock, say }: { file: string; root: string; clock: Clock; say: (line: string) => void }) {
  const { signal } = clock
  const { text, asked } = await readInput(file)
  await using worker = startWorker(signal)
  await checkDocker(signal)
  if (!await worker.ready) {
    signal.throwIfAborted()
    throw new CannotBegin('The browser does not start. Run pnpm test, which installs it and shows what is missing.')
  }
  await reap(signal)
  const image = await findImage(asked.recipe.image, signal, say)
  const beside = (folder: string) => resolve(dirname(file), folder)
  const run = await startRun(root, text, {
    before: beside(asked.before), after: beside(asked.after), earlier: asked.earlier && beside(asked.earlier),
  }, signal, say)
  const sides = Map.groupBy(run.notes, ({ file, problem }) => file + ' ' + problem)
  const places = Map.groupBy(sides, ([, [first, second]]) => second ? 'both builds' : first!.side === 'before' ? 'the old build' : 'the new build')
  for (const [place, notes] of places) say(literal(`Left out of ${place}: ${notes.map(([note]) => note).join(', ')}`))
  // A quotation can only be checked against the snapshots. No app has run yet.
  let restored
  try {
    restored = await restore(run, signal)
    // A missing service in the recipe would invalidate every start, including the first one.
    await run.shelf.prepare(named(asked.recipe))
    await run.shelf.image(signal)
  } catch (error) {
    await rm(run.folder, { recursive: true })
    throw error
  }
  const { saved } = restored
  say(literal(saved.title))
  const reported: Progress[] = []
  async function show(what: { kind: 'again' | 'ready' } | ReturnType<typeof decide>['progress'][number]) {
    const update = { ...what, elapsedMs: clock.elapsedMs() }
    reported.push(update)
    await run.add({ kind: 'progress', progress: update })
    say(progress(update))
  }
  for (const expectation of saved.expectations) await run.add({ kind: 'expectation', expectation })
  for (const recording of saved.recordings) await run.add({ kind: 'recording', recording })
  const { result: startup, probes, seed, next } = await prepareBuilds({
    run, recipe: asked.recipe, image, signal, again: () => show({ kind: 'again' }),
  })
  const running = startup?.answer === 'works'
  function outcome(pending: Case[] = []) {
    const scans = introduced(saved)
    const stop = interruption(signal)
    const gaps = [...saved.gaps]
    const omissions = running ? [] : ['everything else that the change does']
    // A warning never changes the verdict, and neither does a page that could not be compared for one.
    if (asked.accessibility === 'error') gaps.push(...scans.gaps)
    else omissions.push(...scans.gaps.flatMap(g => g.untried))
    if (next.length && stop) {
      gaps.push({
        reason: stop, details: stop === 'out of time' ? 'The ten minutes were over.' : 'Verification was stopped.',
        untried: ['whether both builds start'], remedy: 'Run the verification again.',
      })
    }
    return decide({
      ...saved, builds: run.builds, cases: [...saved.cases, ...pending], startup, stop, gaps, reported,
      introduced: scans.introduced, accessibility: asked.accessibility,
      // A search ends without a single promise only if it found that the change reaches nobody.
      irrelevant: saved.listFinished && !saved.expectations.length,
      omissions,
    })
  }
  async function announce(pending?: Case[]) {
    const verdict = outcome(pending)
    for (const change of verdict.progress) await show(change)
    return verdict
  }

  if (running) await show({ kind: 'ready' })
  await announce()
  if (running && !signal.aborted) {
    const setup = { run, image, seed, worker }
    await replaySaved(restored, input => {
      if (!worker.available) throw new Error('The browser worker closed before this case could run.')
      return replay(setup, saved, input)
    }, announce)
    if (!signal.aborted) await search({ restored, setup, clock, announce })
  } else {
    const stop = interruption(signal)
    // Startup reports a failed service first, even if the old build also failed to save its data.
    const unsaved = !probes.some(p => p.stop?.cause === 'extension') && probes.some(p => p.stop?.stage === 'data' && !p.data)
    for (const item of saved.cases) {
      // A separate crash from an earlier run already says what would settle it.
      if (!item.check || item.answer !== 'could not check') continue
      if (stop) {
        item.details = stop === 'stopped' ? 'Verification was stopped before this case started.' : 'Time ran out before this case started.'
      } else if (startup && !running) {
        item.details = `This case did not run. ${startup.title}.`
        item.remedy = `Repeat the verification once ${unsaved ? 'the data can be saved' : 'both builds start'}.`
      }
    }
  }
  // It finishes its own attempts before the evidence is published.
  await worker[Symbol.asyncDispose]()

  const { progress: _, ...verdict } = await announce()
  keepHistory(restored, verdict.cases)
  for (const item of Iterator.concat(verdict.cases, verdict.oldBugs)) await run.add({ kind: 'case', case: item })
  for (const gap of verdict.gaps) await run.add({ kind: 'gap', gap })
  const result: Run = {
    version: 1, id: run.id, input: 'asked.json', rules: 1, builds: run.builds, image, seed, probes, startup,
    ...(run.shelf.seeds.size && { seeds: Object.fromEntries(run.shelf.seeds) }),
    ...saved, ...verdict, files: [], stop: interruption(signal), elapsedMs: clock.elapsedMs(),
  }
  const resultOnDisk = await saving(run.finish(result))
  // A killed runner's last docker create may have finished after our first check.
  await reap(signal)
  say(progress({ kind: 'done', elapsedMs: result.elapsedMs }))
  return resultOnDisk
}
