import { hash } from 'node:crypto'
import { chmod, constants, copyFile, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, sep } from 'node:path'
import type { Startup } from '@vostride/answers/startup'
import type { Answer, Probe } from '@vostride/protocol/base'
import { CannotBegin } from './cannot-begin.ts'

export type Gap = { reason: string; details: string; untried: string[]; remedy: string }
type Snapshot = { folder: string; hash: string }

export type Run = {
  version: 1
  id: string
  input: string
  title: string
  message: string
  builds: { before: Snapshot; after: Snapshot }
  image: string
  answer: Answer
  elapsedMs: number
  probes: Probe[]
  startup?: Startup
  gaps: Gap[]
  omissions: string[]
}

type Tree = { folders: string[]; files: string[]; links: string[] }

async function staysInside(folder: string, link: string) {
  if (isAbsolute(await readlink(link))) return false
  try {
    return `${await realpath(link)}${sep}`.startsWith(`${folder}${sep}`)
  } catch {
    return false
  }
}

async function list(folder: string, runs: string) {
  const tree: Tree = { folders: [''], files: [], links: [] }
  // The list grows while it is read. With `recursive`, readdir follows links, also in circles
  for (const inside of tree.folders) {
    for (const entry of await readdir(join(folder, inside), { withFileTypes: true })) {
      const path = join(inside, entry.name)
      const whole = join(folder, path)
      if (entry.name === '.git' || whole === runs) continue
      if (entry.isDirectory()) tree.folders.push(path)
      else if (entry.isFile()) tree.files.push(path)
      else if (!entry.isSymbolicLink()) throw new CannotBegin(`vostride copies only files, folders and links, and this is something else: ${whole}`)
      else if (await staysInside(folder, whole)) tree.links.push(path)
      else throw new CannotBegin(`This link leads out of its build or to nothing, so it cannot be copied: ${whole}`)
    }
  }
  return tree
}

async function copy(from: string, to: string, { folders, files, links }: Tree, signal: AbortSignal) {
  // In the container somebody else than the owner reads the files, whatever the umask is here
  for (const path of folders) {
    await mkdir(join(to, path), { recursive: true })
    await chmod(join(to, path), 0o755)
  }
  const hashes: [string, string][] = []
  for (const path of links) {
    const target = await readlink(join(from, path))
    await symlink(target, join(to, path))
    hashes.push([path, hash('sha256', target)])
  }
  // The packages of an app can be tens of thousands of files, so several go at once
  const rest = files.values()
  const copies = await Promise.allSettled(
    Array.from({ length: 8 }, async () => {
      for (const path of rest) {
        signal.throwIfAborted()
        const target = join(to, path)
        await copyFile(join(from, path), target, constants.COPYFILE_FICLONE)
        await chmod(target, (await stat(target)).mode & 0o111 ? 0o755 : 0o644)
        hashes.push([path, hash('sha256', await readFile(target))])
      }
    }),
  )
  const problem = copies.find((one) => one.status === 'rejected')
  if (problem) throw problem.reason
  return hash('sha256', JSON.stringify(hashes.toSorted(([a], [b]) => (a < b ? -1 : 1))))
}

async function reserve(runs: string) {
  await mkdir(runs, { recursive: true })
  const taken = (await readdir(runs)).filter((name) => /^[1-9]\d*$/.test(name)).map(Number)
  for (let number = Math.max(0, ...taken) + 1; ; number++) {
    const folder = join(runs, String(number))
    try {
      await mkdir(folder)
      return folder
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

async function find(folder: string) {
  try {
    const path = await realpath(folder)
    await readdir(path)
    return path
  } catch (error) {
    throw new CannotBegin(`There is no folder ${folder}`, { cause: error })
  }
}

export async function startRun(root: string, input: string, builds: { before: string; after: string }, signal: AbortSignal) {
  const runs = join(await realpath(root), 'runs')
  const [before, after] = [await find(builds.before), await find(builds.after)]
  const trees = { before: await list(before, runs), after: await list(after, runs) }

  const folder = await reserve(runs)
  const snapshot = async (from: string, name: 'before' | 'after') => ({
    folder: `builds/${name}`,
    hash: await copy(from, join(folder, 'builds', name), trees[name], signal),
  })
  try {
    await writeFile(join(folder, 'asked.json'), input)
    return {
      id: basename(folder),
      folder,
      builds: { before: await snapshot(before, 'before'), after: await snapshot(after, 'after') },
      async finish(run: Run) {
        const part = join(folder, 'run.json.part')
        await writeFile(part, `${JSON.stringify(run, null, 2)}\n`)
        await rename(part, join(folder, 'run.json'))
      },
    }
  } catch (error) {
    await rm(folder, { recursive: true })
    signal.throwIfAborted()
    throw new CannotBegin(`Cannot copy the builds into ${folder}.\n${(error as Error).message}`, { cause: error })
  }
}
