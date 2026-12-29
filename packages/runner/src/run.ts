import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { explain } from '@vostride/protocol/base'
import { Asked, parseData } from '@vostride/protocol/cases'
import { CannotBegin } from './cannot-begin.ts'
import type { Clock } from './clock.ts'
import { literal } from './plain.ts'
import { progress } from './report.ts'
import { prepareBuilds } from './rooms/builds.ts'
import { checkDocker, findImage } from './rooms/docker.ts'
import { reap } from './rooms/owner.ts'
import { startRun, type Gap, type Run } from './store.ts'

const notYet = new Set(['accessibility', 'cases', 'decisions', 'earlier', 'request'])

async function readInput(file: string) {
  let text: string
  let value: unknown
  try {
    text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(await readFile(file))
    value = parseData(text)
  } catch (error) {
    throw new CannotBegin(`Cannot read ${file}.\n${(error as Error).message}`, { cause: error })
  }
  const early = Object.keys(Object(value)).filter((name) => notYet.has(name))
  if (early.length) {
    const names = new Intl.ListFormat('en').format(early.map((name) => `“${name}”`))
    throw new CannotBegin(`${file} has ${names}, and vostride cannot do that yet. Without it, vostride finds out whether both builds start.`)
  }
  const { data, error } = Asked.safeParse(value)
  if (!data) throw new CannotBegin(`${file} does not fit.\n${explain(error)}`)
  return { text, asked: data }
}

function whatIsLeft({ next, result }: Awaited<ReturnType<typeof prepareBuilds>>, signal: AbortSignal): Gap[] {
  if (next.length) {
    const late = signal.reason?.name === 'TimeoutError'
    return [
      {
        reason: late ? 'out of time' : 'stopped',
        details: late ? 'The ten minutes were over.' : 'It was stopped before that.',
        untried: ['whether both builds start'],
        remedy: 'run this again',
      },
    ]
  }
  if (result?.answer !== 'works') return []
  return [
    {
      reason: 'list not finished',
      details: 'So far vostride only finds out whether both builds start.',
      untried: ['whether the change does what it says, and breaks nothing else'],
      remedy: 'try the change by hand',
    },
  ]
}

export async function verify({ file, root, clock, say }: { file: string; root: string; clock: Clock; say: (line: string) => void }) {
  const { signal } = clock
  const { text, asked } = await readInput(file)
  await checkDocker(signal)
  await reap(signal)
  const image = await findImage(asked.recipe.image, signal, say)
  const beside = (folder: string) => resolve(dirname(file), folder)
  const run = await startRun(root, text, { before: beside(asked.before), after: beside(asked.after) }, signal)
  const title = asked.message.trim().split(/\r?\n/)[0] || 'A change without a message'
  say(literal(title))

  async function show(what: { kind: 'again' | 'ready' } | { kind: 'broken'; title: string }) {
    const update = { ...what, elapsedMs: clock.elapsedMs() }
    await run.add({ kind: 'progress', progress: update })
    say(progress(update))
  }

  const found = await prepareBuilds({ run, recipe: asked.recipe, image, signal, again: () => show({ kind: 'again' }) })
  const { result, probes, seed } = found
  const running = result?.answer === 'works'
  if (running) await show({ kind: 'ready' })
  if (result?.answer === 'broken') await show({ kind: 'broken', title: result.title })

  const saved: Run = {
    version: 1,
    id: run.id,
    input: 'asked.json',
    title,
    message: asked.message,
    builds: run.builds,
    image,
    seed,
    rules: 1,
    decisions: [],
    answer: result?.answer === 'broken' ? 'broken' : 'could not check',
    elapsedMs: clock.elapsedMs(),
    probes,
    startup: result,
    stop: signal.aborted ? (signal.reason?.name === 'TimeoutError' ? 'out of time' : 'stopped') : undefined,
    listFinished: false,
    lastLook: false,
    expectations: [],
    recordings: [],
    attempts: [],
    readings: [],
    files: [],
    cases: [],
    warnings: [],
    questions: [],
    oldBugs: [],
    gaps: whatIsLeft(found, signal),
    omissions: [...(running ? [] : ['everything else that the change does']), 'how it looks'],
  }
  for (const gap of saved.gaps) await run.add({ kind: 'gap', gap })
  const resultOnDisk = await run.finish(saved)
  // A killed runner's last docker create may have finished after our first check.
  await reap(signal)
  say(progress({ kind: 'done', elapsedMs: saved.elapsedMs }))
  return resultOnDisk
}
