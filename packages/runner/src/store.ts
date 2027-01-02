import { hash } from 'node:crypto'
import { link, mkdir, open, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { Id } from '@vostride/protocol/base'
import { parseAsked, type Asked } from '@vostride/protocol/cases'
import { parseRun, type Artifact, type Run, type Snapshot } from '@vostride/protocol/facts'
import { decisionChecks } from '@vostride/protocol/references'
import { FileName } from '@vostride/protocol/worker'
import { CannotBegin } from './cannot-begin.ts'
import { openShelf } from './extensions/shelf.ts'
import { copyData } from './inputs.ts'
import { readSkills, type Skill } from './sources/skills.ts'
import { checkEvents, clean, journal, type Fact } from './store/events.ts'
import { checkBuild, differentFile, digest, directory, failingBuilds, find, list, regular, snapshot } from './store/files.ts'
import { replayInputs, restoreInputs } from './store/replay.ts'

export type { Gap, Run } from '@vostride/protocol/facts'

export class CannotSave extends Error {}

export async function saving<T>(write: Promise<T>) {
  try {
    return await write
  } catch (cause) {
    throw new CannotSave('The verification result was not saved.', { cause })
  }
}

// Acquire the name before arranging cleanup. A failed open can mean the file belongs to someone else.
async function writeNew(path: string, text: string, mode?: number) {
  const file = await open(path, 'wx', mode)
  try {
    await using target = file
    await target.writeFile(text)
  } catch (error) {
    await unlink(path)
    throw error
  }
}

// A fix can go on with a run that comes from another folder. Its number must not appear twice in one history.
async function reserve(runs: string, earlier = '0') {
  await mkdir(runs, { recursive: true })
  await directory(runs)
  let last = BigInt(earlier)
  for (const name of await readdir(runs)) {
    if (/^[1-9]\d*$/.test(name) && BigInt(name) > last) last = BigInt(name)
  }
  for (;;) {
    const folder = join(runs, String(++last))
    try {
      await mkdir(folder, { mode: 0o700 })
      return folder
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

async function read(path: string, signal?: AbortSignal) {
  await using file = await regular(path)
  return await file.readFile({ signal })
}

// Adding a person or a starting value leaves the app as it was.
function recipeHash({ image, start, environment, ready }: Asked['recipe']) {
  return hash('sha256', JSON.stringify([image, start, Object.entries(environment).toSorted(), ready]))
}

function checkInput(run: Run, asked: Asked) {
  if (!!asked.earlier !== !!run.earlier || (asked.earlier ? run.fix : run.message) !== asked.message ||
      run.builds.after.recipe !== recipeHash(asked.recipe) ||
      ((!asked.earlier || asked.request !== undefined) && run.request !== asked.request) ||
      asked.decisions.some(d => !run.decisions.some(s => d.title === s.title && d.words === s.words))) {
    throw new Error('asked.json does not match this result')
  }
}

// Resolve titles to the affected checks before reserving a folder.
function matchDecisions(asked: Asked, earlier: Run) {
  if (asked.request !== undefined && asked.request !== earlier.request) {
    throw new CannotBegin('Keep the original request unchanged or leave it out of the repair.')
  }
  const accepted = [...earlier.accepted ?? []]
  for (const { title } of asked.decisions) {
    const found = decisionChecks(earlier, title)
    if (!found.length) {
      throw new CannotBegin(`Run ${earlier.id} has no bug called “${title}” that can be accepted.\n` +
        'Copy the exact title from its report, and leave out what was accepted before.')
    }
    accepted.push(...found)
  }
  return accepted
}

async function checkFiles(folder: string, run: Run, signal?: AbortSignal) {
  const files = run.seed ? [run.seed, ...run.files] : run.files
  for (const file of files) {
    signal?.throwIfAborted()
    if (await digest(join(folder, file.path), signal) !== file.hash) throw new Error('The saved file has changed: ' + file.path)
  }
}

async function openRun(path: string, replay: boolean, signal?: AbortSignal): Promise<Run> {
  const folder = await find(path)
  let part = 'run.json'
  try {
    const run = parseRun((await read(join(folder, part), signal)).toString('utf8'))
    if (run.id !== basename(resolve(path))) throw new Error('The run number does not match its folder')
    part = run.input
    const input = await read(join(folder, part), signal)
    if (hash('sha256', input) !== run.inputHash) throw new Error('The saved input has changed')
    const asked = parseAsked(input.toString('utf8'))
    checkInput(run, asked)
    if (run.replayHash) {
      part = 'replay.json'
      const bytes = await read(join(folder, part), signal)
      if (hash('sha256', bytes) !== run.replayHash) throw new Error('The saved replay inputs have changed')
      const recordings = restoreInputs(run, asked, bytes.toString('utf8'))
      if (replay) run.recordings = recordings
    }
    part = 'events.jsonl'
    await checkEvents(folder, run, signal)
    part = 'builds'
    const builds = failingBuilds(run)
    for (const build of Object.values(run.builds)) builds.set(build.folder, build)
    for (const build of builds.values()) await checkBuild(folder, build, signal)
    part = 'evidence'
    await checkFiles(folder, run, signal)
    return run
  } catch (error) {
    signal?.throwIfAborted()
    throw new CannotBegin('Cannot reopen ' + folder + ' (' + part + ').\n' + (error as Error).message, { cause: error })
  }
}

export function loadRun(path: string, signal?: AbortSignal) {
  return openRun(path, false, signal)
}

type Sources = { before: string; after: string; earlier?: string }
// A skill or an extension that can't be used, and why. The words follow its path.
type Note = { side: 'before' | 'after'; file: string; problem: string }

export async function startRun(root: string, input: string, sources: Sources, signal: AbortSignal, say?: (line: string) => void) {
  let asked: Asked
  try {
    asked = parseAsked(input)
  } catch (error) {
    throw new CannotBegin('Invalid input.\n' + (error as Error).message, { cause: error })
  }
  if (!!asked.earlier !== !!sources.earlier) throw new CannotBegin('Supply the earlier run named in the input.')
  const earlier = sources.earlier ? await openRun(sources.earlier, true, signal) : undefined
  const accepted = earlier ? matchDecisions(asked, earlier) : []
  const prior = sources.earlier && await realpath(sources.earlier)
  const runs = join(await realpath(root), 'runs')
  const before = await find(sources.before)
  const after = await find(sources.after)
  if (before === runs || after === runs) throw new CannotBegin('The runs folder cannot be a build.')
  const trees = { before: await list(before, runs, signal), after: await list(after, runs, signal) }
  let folder: string
  try {
    folder = await reserve(runs, earlier?.id)
  } catch (error) {
    throw new CannotBegin('Cannot create a run in ' + runs + '.\n' + (error as Error).message, { cause: error })
  }
  const id = basename(folder)
  const failing = new Map<string, Snapshot>()
  let builds: Run['builds']
  let skills: Skill[]
  try {
    await writeFile(join(folder, 'asked.json'), input, { flag: 'wx', mode: 0o600 })
    await writeFile(join(folder, 'events.jsonl'), '', { flag: 'wx' })
    for (const name of ['builds', 'pending', 'files']) await mkdir(join(folder, name))
    const destination = join(folder, 'builds/before')
    const original = earlier && prior
      ? await checkBuild(prior, earlier.builds.before, signal, destination)
      : await snapshot(before, trees.before, signal, destination)
    if (prior && asked.earlier && before !== join(prior, 'builds/before')) {
      const supplied = await snapshot(before, trees.before, signal)
      const file = differentFile(original, supplied)
      if (file) {
        const copy = join(asked.earlier, 'builds/before')
        throw new CannotBegin(`The original build has changed. ${JSON.stringify(file)} differs.\n` +
          `To use the saved original, set "before": ${JSON.stringify(copy)}.`)
      }
    }
    const changed = await snapshot(after, trees.after, signal, join(folder, 'builds/after'))
    builds = {
      before: { folder: 'builds/before', hash: original.hash },
      after: { folder: 'builds/after', hash: changed.hash, recipe: recipeHash(asked.recipe) },
    }
    skills = await readSkills(destination)
    if (earlier && prior) {
      await mkdir(join(folder, 'builds/failing'))
      for (const build of failingBuilds(earlier).values()) {
        if (failing.has(build.hash)) continue
        const path = 'builds/failing/' + build.hash
        const saved = await checkBuild(prior, build, signal, join(folder, path))
        failing.set(build.hash, { folder: path, hash: build.hash })
        if (build.hash === changed.hash || differentFile(saved, changed)) continue
        // Installing the same packages again repairs nothing.
        const { folder: copy } = builds.after
        await rm(join(folder, copy), { recursive: true })
        await checkBuild(prior, build, signal, join(folder, copy))
        builds.after.hash = build.hash
      }
    }
    signal.throwIfAborted()
  } catch (error) {
    await rm(folder, { recursive: true })
    signal.throwIfAborted()
    if (error instanceof CannotBegin) throw error
    throw new CannotBegin('Cannot copy the builds into ' + folder + '.\n' + (error as Error).message, { cause: error })
  }

  const notes: Note[] = [
    ...trees.before.notes.map(note => ({ side: 'before' as const, ...note })),
    ...skills.flatMap(({ file, problem }) => problem ? { side: 'before' as const, file, problem } : []),
    ...trees.after.notes.map(note => ({ side: 'after' as const, ...note })),
  ]
  const files = new Map<string, Artifact>()
  const { append, complete } = journal(folder, asked.recipe.environment)
  let pending = Promise.resolve()
  let finished: Promise<Run> | undefined

  // Queue files and facts together. A rejected download must not prevent saving the reason it failed.
  async function order<T>(write: () => Promise<T>) {
    if (finished) throw new Error('This run is finished.')
    const previous = pending
    const { promise, resolve } = Promise.withResolvers<void>()
    pending = promise
    await previous
    try {
      return await write()
    } finally {
      resolve()
    }
  }

  async function publish(saved: Run) {
    const data = copyData(saved)
    data.inputHash = hash('sha256', input)
    await pending
    const included = new Set<string>()
    for (const file of data.files) {
      if (files.get(file.path)?.hash !== file.hash) throw new Error('This file was not kept: ' + file.path)
      included.add(file.path)
    }
    for (const file of files.values()) if (!included.has(file.path)) data.files.push(file)
    const originals = data.recordings
    clean(data, asked.recipe.environment)
    const replay = replayInputs(originals, data.recordings, asked)
    if (replay) {
      await writeNew(join(folder, 'replay.json'), replay, 0o600)
      data.replayHash = hash('sha256', replay)
    } else delete data.replayHash
    const run = parseRun(JSON.stringify(data), earlier)
    if (run.id !== id || run.builds.before.hash !== builds.before.hash || run.builds.after.hash !== builds.after.hash) {
      throw new Error('This result belongs to a different run or build')
    }
    for (const build of failingBuilds(run).values()) {
      if (build.folder !== builds.after.folder && !failing.has(build.hash)) throw new Error('Missing build: ' + build.folder)
    }
    checkInput(run, asked)
    if (await digest(join(folder, run.input)) !== run.inputHash) throw new Error('The saved input has changed: ' + run.input)
    await checkFiles(folder, run)
    await rm(join(folder, 'pending'), { recursive: true })
    if (run.stop) await append({ kind: 'interrupted', reason: run.stop })
    const part = join(folder, 'run.json.part')
    await writeNew(part, JSON.stringify(run, null, 2) + '\n')
    try {
      // A closed file appears in one operation, and even a second publisher cannot overwrite it.
      await complete(run, () => link(part, join(folder, 'run.json')))
    } finally {
      try {
        await unlink(part)
      } catch {
        // Removing the spare name cannot undo publication.
      }
    }
    return run
  }

  return {
    id, folder, builds: structuredClone(builds), earlier, failing, accepted, asked: copyData(asked),
    shelf: openShelf({ before: join(folder, builds.before.folder), run: folder, signal, say }),
    previous: prior && join(prior, 'builds/after'),
    // The skills of the old build count for both, so that a change can't bend its own check.
    skills: skills.filter(skill => !skill.problem), notes,
    add(fact: Exclude<Fact, { kind: 'file' }>) {
      const saved = copyData(fact)
      return order(() => saving(append(saved)))
    },
    attemptFolder(attempt: string) {
      return order(async () => {
        signal.throwIfAborted()
        Id.parse(attempt)
        const path = join(await directory(join(folder, 'pending')), attempt)
        await mkdir(path)
        await mkdir(join(await directory(join(folder, 'files')), attempt))
        return path
      })
    },
    keep(attempt: string, name: string) {
      return order(async () => {
        signal.throwIfAborted()
        Id.parse(attempt)
        FileName.parse(name)
        const from = join(folder, 'pending', attempt, name)
        const path = 'files/' + attempt + '/' + name
        const kept = files.get(path)
        if (kept) {
          if (await digest(from, signal) !== kept.hash) throw new Error('Another file already has this name: ' + path)
          return kept
        }
        const to = await directory(join(folder, 'files', attempt))
        const file = { path, hash: await digest(from, signal, join(to, name)) }
        await append({ kind: 'file', file })
        files.set(path, file)
        return file
      })
    },
    finish(saved: Run) {
      return finished ??= publish(saved)
    },
  }
}
