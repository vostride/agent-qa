import { readFile, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { introduced } from '@vostride/answers/accessibility'
import { decide } from '@vostride/answers/verdict'
import { explain } from '@vostride/protocol/base'
import { Asked, parseData } from '@vostride/protocol/cases'
import type { Progress, Reading, Trace } from '@vostride/protocol/facts'
import { CannotBegin } from './cannot-begin.ts'
import { interruption, type Clock } from './clock.ts'
import { literal } from './plain.ts'
import { replaySaved, restore } from './repairs.ts'
import { replay } from './replay.ts'
import { progress } from './report.ts'
import { prepareBuilds } from './rooms/builds.ts'
import { checkDocker, findImage } from './rooms/docker.ts'
import { reap } from './rooms/owner.ts'
import { startRun, type Run } from './store.ts'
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
  if (!data) throw new CannotBegin(`${file} does not fit.\n${explain(error)}`)
  return { text, asked: data }
}

export async function verify({ file, root, clock, say }: { file: string; root: string; clock: Clock; say: (line: string) => void }) {
  const { signal } = clock
  const { text, asked } = await readInput(file)
  await checkDocker(signal)
  await reap(signal)
  const image = await findImage(asked.recipe.image, signal, say)
  const beside = (folder: string) => resolve(dirname(file), folder)
  const run = await startRun(root, text, {
    before: beside(asked.before), after: beside(asked.after), earlier: asked.earlier && beside(asked.earlier),
  }, signal)
  // A quotation can only be checked against the snapshots. No app has run yet.
  let restored
  try {
    restored = await restore(run, signal)
  } catch (error) {
    await rm(run.folder, { recursive: true })
    throw error
  }
  const { saved } = restored
  say(literal(saved.title))
  const reported: Progress[] = []
  async function show(what: { kind: 'again' | 'ready' } | ReturnType<typeof decide>['progress'][number]) {
    const update = { ...what, elapsedMs: clock.elapsedMs() }
    await run.add({ kind: 'progress', progress: update })
    reported.push(update)
    say(progress(update))
  }
  for (const expectation of saved.expectations) await run.add({ kind: 'expectation', expectation })
  for (const recording of saved.recordings) await run.add({ kind: 'recording', recording })
  const { result: startup, probes, seed, next } = await prepareBuilds({
    run, recipe: asked.recipe, image, signal, again: () => show({ kind: 'again' }),
  })
  const running = startup?.answer === 'works'
  const attempts: Trace[] = []
  const readings: Reading[] = []
  const evidence = { attempts, readings }
  function outcome() {
    const scans = introduced({ ...evidence, recordings: saved.recordings })
    const stop = interruption(signal)
    const gaps = [...saved.gaps, ...scans.gaps]
    if (next.length && stop) {
      gaps.push({
        reason: stop, details: stop === 'out of time' ? 'The ten minutes were over.' : 'Verification was stopped.',
        untried: ['whether both builds start'], remedy: 'Run the verification again.',
      })
    }
    return decide({
      ...saved, ...evidence, startup, stop, gaps, reported,
      introduced: scans.introduced, accessibility: asked.accessibility,
      omissions: running ? [] : ['everything else that the change does'],
    })
  }
  async function announce() {
    for (const change of outcome().progress) await show(change)
  }

  if (running) await show({ kind: 'ready' })
  await announce()
  if (running && restored.pending.length && !signal.aborted) {
    await using worker = startWorker(signal)
    const setup = { run, image, seed, worker }
    await replaySaved(restored, input => {
      if (!worker.available) throw new Error('The browser worker closed before this case could run.')
      return replay(setup, evidence, input)
    }, announce)
  }

  const { progress: changes, ...verdict } = outcome()
  for (const change of changes) await show(change)
  for (const item of Iterator.concat(verdict.cases, verdict.oldBugs)) await run.add({ kind: 'case', case: item })
  for (const gap of verdict.gaps) await run.add({ kind: 'gap', gap })
  const result: Run = {
    version: 1, id: run.id, input: 'asked.json', rules: 1, builds: run.builds, image, seed, probes, startup,
    ...saved, ...evidence, ...verdict, files: [], stop: interruption(signal), elapsedMs: clock.elapsedMs(),
  }
  const resultOnDisk = await run.finish(result)
  // A killed runner's last docker create may have finished after our first check.
  await reap(signal)
  say(progress({ kind: 'done', elapsedMs: result.elapsedMs }))
  return resultOnDisk
}
