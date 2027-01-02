import { createHash, hash } from 'node:crypto'
import { access, chmod, constants, lstat, mkdir, open, readdir, readlink, realpath, rm, stat, symlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { failingBuild, type Run, type Snapshot } from '@vostride/protocol/facts'
import { CannotBegin } from '../cannot-begin.ts'

export async function directory(path: string) {
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error('Expected a folder without links at ' + path)
  return path
}

function folderError(folder: string, cause: unknown) {
  const { code, message } = cause as NodeJS.ErrnoException
  if (code === 'ENOENT' || code === 'ENOTDIR') return new CannotBegin('There is no folder ' + folder, { cause })
  const reason = code === 'EACCES' || code === 'EPERM'
    ? 'Give the user running vostride permission to read this folder and enter it and its parent folders.'
    : message
  return new CannotBegin(`Cannot read folder ${folder}.\n${reason}`, { cause })
}

export async function find(folder: string) {
  try {
    return await directory(await realpath(folder))
  } catch (error) {
    throw folderError(folder, error)
  }
}

async function entries(folder: string) {
  try {
    await directory(folder)
    // A folder can list its entries even when the user cannot open any of them.
    await access(folder, constants.X_OK)
    return await readdir(folder, { withFileTypes: true })
  } catch (error) {
    throw folderError(folder, error)
  }
}

export async function regular(path: string) {
  await directory(dirname(path))
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  if ((await file.stat()).isFile()) return file
  await file.close()
  throw new Error('Expected a regular file at ' + path)
}

// Hash the bytes we actually copy. Neither a large seed nor a download has to fit in memory.
export async function digest(path: string, signal?: AbortSignal, copyTo?: string) {
  await using source = await regular(path)
  await using target = copyTo ? await open(copyTo, 'wx') : undefined
  try {
    const sha = createHash('sha256')
    for await (const chunk of source.createReadStream({ autoClose: false, signal })) {
      sha.update(chunk)
      if (target) await target.writeFile(chunk)
    }
    if (target) await target.chmod((await source.stat()).mode & 0o111 ? 0o755 : 0o644)
    return sha.digest('hex')
  } catch (error) {
    if (copyTo) await rm(copyTo)
    signal?.throwIfAborted()
    throw error
  }
}

const metadata = new Set(['.git', '.hg', '.svn'])

function inside(folder: string, path: string, runs?: string) {
  const parts = relative(folder, path).split(sep)
  return parts[0] !== '..' && !parts.some(part => metadata.has(part)) &&
    !(runs?.startsWith(folder + sep) && (path === runs || path.startsWith(runs + sep)))
}

const out = 'leads out of the build'
const nothing = 'leads to nothing'

// What keeps a link from leading to the same place in a copy of the build. realpath stops at the first missing
// component and hides a way out of the build and back. Expand links before each ".." because a link to a parent
// can make an apparently local path leave the build.
export async function linkProblem(folder: string, path: string, runs?: string) {
  const parts = [basename(path)]
  let parent = dirname(path)
  let links = 0
  while (parts.length) {
    const next = join(parent, parts.pop()!)
    if (!inside(folder, next, runs)) return out
    try {
      const link = await readlink(next)
      if (isAbsolute(link)) return inside(folder, link, runs) ? 'needs a relative path' : out
      // A missing component can hide a cycle from realpath.
      if (++links > 40) return 'cannot be followed'
      parts.push(...link.split(sep).toReversed())
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      // readlink returns EINVAL for an ordinary file or directory.
      if (code !== 'ENOENT' && code !== 'EINVAL') return 'cannot be followed'
      parent = next
    }
  }
  try {
    // On macOS realpath also passes through a file as if it were a folder.
    await stat(path)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? nothing : 'cannot be followed'
  }
}

async function linkTarget(folder: string, path: string, runs?: string) {
  const target = await readlink(path)
  if (!isAbsolute(target) && inside(folder, resolve(dirname(path), target), runs)) {
    try {
      if (inside(folder, await realpath(path), runs)) return target
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && await linkProblem(folder, path, runs) === nothing) return target
    }
  }
  throw new CannotBegin('This link leads out of its build or cannot be followed safely: ' + path)
}

// The folders of extensions and skills. They say how an app is tested, and nobody who uses it needs them.
export const testing = /^.*?(?:^|\/)\.(?:vostride|(?:agents|claude|github)\/skills)(?=\/|$)/

export async function list(folder: string, runs?: string, signal?: AbortSignal) {
  const folders = ['']
  const files: string[] = []
  const linkPaths: string[] = []
  // The list grows while it is read. With recursive, readdir can follow links in circles.
  for (const inside of folders) {
    signal?.throwIfAborted()
    for (const entry of await entries(join(folder, inside))) {
      const path = join(inside, entry.name)
      const whole = join(folder, path)
      // Finder leaves this in the folders that somebody opens, also in a kept build.
      if (entry.name === '.DS_Store' || (runs && (metadata.has(entry.name) || whole === runs))) continue
      if (entry.isDirectory()) folders.push(path)
      else if (entry.isFile()) files.push(path)
      else if (entry.isSymbolicLink()) linkPaths.push(path)
      else throw new CannotBegin('Expected a file, folder or link at ' + whole)
    }
  }
  // An unreadable folder would otherwise make a link into it look unsafe.
  const links = new Map<string, string>()
  const notes: { file: string; problem: string }[] = []
  for (const path of linkPaths.toSorted()) {
    signal?.throwIfAborted()
    const whole = join(folder, path)
    const problem = testing.test(path) && await linkProblem(folder, whole, runs)
    // Without a skill that only its author can open, everything else can still be checked.
    if (problem) notes.push({ file: path, problem })
    else links.set(path, await linkTarget(folder, whole, runs))
  }
  return { folders, files, links, notes }
}

// Use the same list and ordering when copying a build and when checking a retained one.
export async function snapshot(from: string, tree: Awaited<ReturnType<typeof list>>, signal?: AbortSignal, to?: string) {
  const { folders, links, files } = tree
  if (to) {
    for (const path of folders) {
      signal?.throwIfAborted()
      await mkdir(join(to, path))
      // Docker reads the build as a different user, whatever the umask is here.
      await chmod(join(to, path), 0o755)
    }
    for (const [path, target] of links) await symlink(target, join(to, path))
  }
  const hashes: [string, string][] = []
  // Apps with dependencies can have tens of thousands of files.
  const rest = files.values()
  const copies = await Promise.allSettled(
    Array.from({ length: 8 }, async () => {
      for (const path of rest) {
        signal?.throwIfAborted()
        const content = await digest(join(from, path), signal, to && join(to, path))
        // Making a script executable can be the whole fix.
        const { mode } = await lstat(join(to ?? from, path))
        hashes.push([path, mode & 0o111 ? content + ' executable' : content])
      }
    }),
  )
  const problem = copies.find(one => one.status === 'rejected')
  if (problem) throw problem.reason
  for (const [path, target] of links) {
    if (to) await linkTarget(to, join(to, path))
    hashes.push([path, hash('sha256', target)])
  }
  const entries = hashes.toSorted(([a], [b]) => a < b ? -1 : 1)
  return { hash: hash('sha256', JSON.stringify(entries)), entries, links }
}

// A frozen install can rewrite these records. They still count in the saved build's hash.
const installRecords = new Set(['node_modules/.modules.yaml', 'node_modules/.pnpm-workspace-state-v1.json'])
type Contents = Awaited<ReturnType<typeof snapshot>>

export function differentFile(saved: Contents, supplied: Contents) {
  const remaining = new Map(saved.entries)
  for (const [path, digest] of supplied.entries) {
    const previous = remaining.get(path)
    if (!previous || saved.links.get(path) !== supplied.links.get(path)) return path
    if (digest !== previous && !installRecords.has(path)) return path
    remaining.delete(path)
  }
  return remaining.keys().next().value
}

export function failingBuilds(run: Run) {
  const snapshots = new Map<string, Snapshot>()
  for (const item of Iterator.concat(run.cases, run.oldBugs)) {
    const failing = failingBuild(run, item)
    const { previous } = item
    if (failing) snapshots.set(failing.folder, failing)
    if (previous?.failing) {
      const folder = 'builds/failing/' + previous.failing
      snapshots.set(folder, { folder, hash: previous.failing })
    }
  }
  for (const { failing } of run.attempts) {
    if (failing) snapshots.set('builds/failing/' + failing, { folder: 'builds/failing/' + failing, hash: failing })
  }
  return snapshots
}

export async function checkBuild(folder: string, build: Snapshot, signal?: AbortSignal, to?: string) {
  const from = join(folder, build.folder)
  const tree = await list(from, undefined, signal)
  const actual = await snapshot(from, tree, signal, to)
  // A saved build never had a link that is left out, and its hash doesn't cover one.
  if (tree.notes.length || actual.hash !== build.hash) throw new Error('The saved build has changed: ' + build.folder)
  return actual
}
