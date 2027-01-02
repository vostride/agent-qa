import { createHash } from 'node:crypto'
import { constants, open, readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { isUtf8 } from 'node:buffer'
import { testing } from '../store/files.ts'
import { changes } from './diff.ts'

type Side = 'before' | 'after'
type Range = { line?: number; through?: number }
type FileQuery = { build: Side; file?: string; search?: string; offset?: number } & Range
type Comparison = { since?: 'before' | 'previous'; file?: string; offset?: number; named?: boolean }
type Folders = { before: string; after: string; previous?: string; signal: AbortSignal }

export const limit = 25_000
const maxBytes = 2 ** 21
const readme = /^readme(?:\.(?:md|markdown|txt|rst))?$/i
const installed = /(?:^|\/)(?:\.vostride|node_modules|vendor)\//i

export function packageReadme(file: string) {
  return installed.test(file) && readme.test(file.split('/').at(-1)!)
}

export function documentation(file: string) {
  return readme.test(file.split('/').at(-1)!) && !installed.test(file) && !/(?:^|\/)(?:tests?|__tests__)\//i.test(file)
}

// Packages come last, because the update of a single one can fill a whole answer.
function ordered(files: Iterable<string>) {
  const packages = Map.groupBy([...files].toSorted(), file => /(?:^|\/)node_modules\//.test(file))
  return [...packages.get(false) ?? [], ...packages.get(true) ?? []]
}

export async function entries(root: string, folder: string) {
  const all = await readdir(join(root, folder), { withFileTypes: true })
  // An earlier check that somebody kept inside the app is evidence and no part of it.
  if (folder && ['asked.json', 'builds'].every(name => all.some(entry => entry.name === name))) return []
  return all.filter(({ name }) => name !== '.git' && name !== '.DS_Store' && !/[\\\x00-\x1f\x7f]/.test(name))
}

export async function contents(root: string, file: string, signal?: AbortSignal) {
  try {
    const path = join(root, file)
    if (await realpath(path) !== path) throw new Error()
    await using handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile()) throw new Error()
    const mode = info.mode & 0o111 ? '100755' : '100644'
    if (info.size <= maxBytes) {
      const bytes = await handle.readFile({ signal })
      if (!bytes.includes(0) && isUtf8(bytes)) return { mode, text: bytes.toString() }
      return { mode, hash: createHash('sha256').update(bytes).digest('hex') }
    }
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ signal })) hash.update(chunk)
    return { mode, hash: hash.digest('hex') }
  } catch (cause) {
    signal?.throwIfAborted()
    throw new Error('Could not read this file from the saved build.', { cause })
  }
}

const hidden = /^.*?(?:^|\/)\.[^/]+/
// Sites publish documents here even though the folder name starts with a dot.
const published = /(?:^|\/)\.(?:well-known|mintlify\/skills)(?:\/|$)/

async function snapshot(folder: string, signal: AbortSignal, linked?: string[]) {
  signal.throwIfAborted()
  const root = await realpath(folder)
  const paths: string[] = []
  const others: { file: string; link: boolean }[] = []
  const folders = ['']
  for (const folder of folders) {
    signal.throwIfAborted()
    for (const entry of await entries(root, folder)) {
      const file = join(folder, entry.name)
      const link = entry.isSymbolicLink()
      if (entry.isDirectory()) folders.push(file)
      else if (!link && !entry.isFile()) continue
      else if (link || hidden.test(file)) others.push({ file, link })
      else paths.push(file)
    }
  }
  // A tool's own folder can be a link to skills in a hidden folder with any name. Only the links of the old build
  // count, or a change could pass off its hidden files as skills.
  if (!linked) {
    const links = others.filter(({ file, link }) => link && testing.test(file))
    const places = await Promise.all(links.map(async ({ file }) => relative(root, await realpath(join(root, file)))))
    linked = places.filter(place => hidden.test(place))
  }
  // A site can also publish a team's skill through an ordinary link. Compare the file
  // under that link's name without showing its contents or revealing the skill folder.
  const aliases = new Map<string, string>()
  if (linked.length || others.some(({ file }) => testing.test(file))) {
    for (const { file, link } of others) {
      if (!link || (hidden.test(file) && !published.test(file))) continue
      signal.throwIfAborted()
      try {
        const target = relative(root, await realpath(join(root, file)))
        aliases.set(target, hidden.exec(file)?.[0] ?? file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  function appName(file: string) {
    if (published.test(file)) return hidden.exec(file)?.[0]
    // Behind a link to a whole package, as in node_modules, its skills still lie in a hidden folder.
    for (let path = file; !hidden.test(relative(path, file)); path = dirname(path)) {
      const alias = aliases.get(path)
      if (alias) return alias
    }
  }
  const unseen = new Map<string, typeof others>()
  const tests = new Set<string>()
  for (const other of others) {
    const test = testing.exec(other.file)?.[0] ?? linked.find(place => other.file.startsWith(place + '/'))
    const app = test && appName(other.file)
    if (test && !app) tests.add(test)
    unseen.getOrInsertComputed(app ?? test ?? hidden.exec(other.file)?.[0] ?? other.file, () => []).push(other)
  }
  // Only a name from this snapshot can ever reach open. In particular, no aliases or links.
  const names = new Set(ordered(paths))
  const prints = new Map<string, Promise<string>>()
  // Hidden files can hold secrets, so nothing but this hash of them gets out.
  function fingerprint(name: string) {
    return prints.getOrInsertComputed(name, async () => {
      const hash = createHash('sha256')
      for (const { file, link } of unseen.get(name)?.toSorted((a, b) => a.file < b.file ? -1 : 1) ?? []) {
        signal.throwIfAborted()
        const path = join(root, file)
        const content = link ? await readlink(path) : await readFile(path)
        hash.update(JSON.stringify([file, link, content.length])).update(content)
      }
      return hash.digest('hex')
    })
  }
  async function read(file: string) {
    signal.throwIfAborted()
    if (!names.has(file)) throw new Error('Choose a file listed for this build.')
    return await contents(root, file, signal)
  }
  return { root, names, unseen, tests, linked, fingerprint, read }
}

export function bounded(max: number, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Give a nonnegative offset.')
  let skip = offset
  let text = ''
  return {
    add(part: string) {
      if (skip) {
        const count = Math.min(skip, part.length)
        skip -= count
        part = part.slice(count)
      }
      if (text.length + part.length <= max) {
        text += part
        return true
      }
      text = (text + part.slice(0, max)).slice(0, max - 64)
      if (!text.isWellFormed()) text = text.slice(0, -1)
      text += `\n… Result shortened. Continue with offset ${offset + text.length}.\n`
      return false
    },
    text: () => text,
  }
}

export function numbered(out: ReturnType<typeof bounded>, text: string, { line = 1, through = Infinity, search }: Range & { search?: string }, prefix = '') {
  const lines = text.split(/\r\n?|\n/)
  if (!lines.at(-1)) lines.pop()
  for (let i = line - 1; i < Math.min(through, lines.length); i++) {
    const row = lines[i]!
    if (search && !row.includes(search)) continue
    if (!out.add(`${prefix}${i + 1}\t${row}\n`)) return false
  }
  return true
}

export async function snapshots({ before, after, previous, signal }: Folders) {
  const old = await snapshot(before, signal)
  const [next, prior] = await Promise.all([
    snapshot(after, signal, old.linked), previous && snapshot(previous, signal, old.linked),
  ])
  function select(build: Side) {
    signal.throwIfAborted()
    if (build === 'before') return old
    if (build === 'after') return next
    throw new Error('Choose before or after.')
  }

  function files({ build, offset }: { build: Side; offset?: number }) {
    const out = bounded(limit, offset)
    for (const file of select(build).names) {
      if (!out.add(file + '\n')) break
    }
    return out.text()
  }

  async function source(query: FileQuery) {
    const { build, file, line = 1, through, search } = query
    const tree = select(build)
    if (!Number.isSafeInteger(line) || line < 1 || (through !== undefined && (!Number.isSafeInteger(through) || through < line))) {
      throw new Error('Choose a range of lines starting at 1 or later.')
    }
    if (file === undefined && !search) throw new Error('Give a file or text to search for.')
    const out = bounded(limit, query.offset)
    for (const name of file === undefined ? tree.names : [file]) {
      const { text } = await tree.read(name)
      if (text === undefined) {
        if (file !== undefined) throw new Error('Choose a UTF-8 text file of at most 2 MiB.')
        continue
      }
      if (!numbered(out, text, query, file === undefined ? name + ':' : '')) break
    }
    return out.text()
  }

  async function compare({ since = 'before', file, offset, named }: Comparison, max: number) {
    signal.throwIfAborted()
    const from = since === 'before' ? old : since === 'previous' && prior
    if (!from) throw new Error('Choose before, or previous for a fix.')
    const names = from.names.union(next.names)
    if (file !== undefined && !names.has(file)) throw new Error('Choose a file listed in the comparison.')
    const out = bounded(max, offset)
    const same = async (name: string) => await from.fingerprint(name) === await next.fingerprint(name)
    const tests = from.tests.union(next.tests)
    if (file === undefined) {
      const changed: string[] = []
      for (const name of [...tests].toSorted()) if (!await same(name)) changed.push(name)
      // Whoever still writes down what has to hold must not hear of skills yet.
      const what = named ? `Skills or extensions for testing differ in ${changed.join(', ')}.` : 'Files for testing differ.'
      if (changed.length && !out.add(what + ' They are no part of the app.\n')) return out.text()
    }
    for (const name of file === undefined ? ordered(names.union(from.unseen).union(next.unseen).difference(tests)) : [file]) {
      if (!names.has(name)) {
        if (await same(name)) continue
        if (!out.add(`diff --git a/${name} b/${name}\nHidden files or links differ. Their contents are not shown.\n`)) break
        continue
      }
      const a = from.names.has(name) ? await from.read(name) : undefined
      const b = next.names.has(name) ? await next.read(name) : undefined
      if (a?.text === b?.text && a?.hash === b?.hash && a?.mode === b?.mode) continue
      if (!out.add(`diff --git a/${name} b/${name}\n`)) break
      if (a?.mode !== b?.mode) {
        if (!a || !b) {
          if (!out.add(a ? `deleted file mode ${a.mode}\n` : `new file mode ${b!.mode}\n`)) break
        } else if (!out.add(`old mode ${a.mode}\nnew mode ${b.mode}\n`)) break
      }
      if (a?.hash || b?.hash) {
        if (!out.add('Binary or large files differ.\n')) break
        continue
      }
      if (!out.add(`--- ${a ? 'a/' + name : '/dev/null'}\n+++ ${b ? 'b/' + name : '/dev/null'}\n`)) break
      for (const part of changes(a?.text ?? '', b?.text ?? '')) {
        if (!out.add(part)) return out.text()
      }
    }
    return out.text()
  }

  async function initial() {
    const readmes = []
    for (const build of ['before', 'after'] as const) {
      const file = select(build).names.values().find(name => readme.test(name))
      if (file) readmes.push({ build, text: await source({ build, file }) })
    }
    return { readme: readmes, diff: await compare({}, 60_000) }
  }

  return { files, source, diff: (query: Comparison = {}) => compare(query, limit), initial, select }
}
