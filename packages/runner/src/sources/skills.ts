import { hash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { parse } from 'yaml'
import { digest, linkProblem } from '../store/files.ts'
import { bounded, contents, entries, limit, numbered } from './files.ts'

// All paths begin in the build, whose own folder is root. Only what is listed in files can be read.
export type Skill = {
  root: string; file: string; files: string[]; name: string; description?: string; manual: boolean
  package?: string; hash: string; problem?: string; installed?: true
}

const hidden = /^(?:\..*|node_modules)$/

// The files of a folder, or of the whole build, and the places in it where skills can lie.
async function walk(root: string, from = '') {
  const files: string[] = []
  const places: { package: string; path: string }[] = []
  const folders = [from]
  for (const folder of folders) {
    for (const entry of await entries(root, folder)) {
      const path = join(folder, entry.name)
      if (/^\.(?:agents|claude|github)$/.test(entry.name)) places.push({ package: folder, path: join(path, 'skills') })
      if (hidden.test(entry.name) || (!from && entry.name === 'vendor')) continue
      if (entry.isDirectory()) folders.push(path)
      else if (entry.isFile()) files.push(path)
    }
  }
  return { files: files.toSorted(), places }
}

async function isFolder(path: string) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

// Teams keep a skill in one folder and link it for each tool, so its real path tells whether it is the same one.
async function* search(root: string, place: string) {
  const seen = new Set<string>()
  const queue = [{ path: place, depth: 0 }]
  for (const { path, depth } of queue) {
    const folder = relative(root, await realpath(join(root, path)))
    if (seen.has(folder) || folder.startsWith('..')) continue
    seen.add(folder)
    const all = await entries(root, folder)
    if (depth && all.some(entry => entry.name === 'SKILL.md')) {
      yield { folder }
      continue
    }
    if (depth === 4) continue
    for (const entry of all) {
      if (hidden.test(entry.name)) continue
      const next = join(folder, entry.name)
      const problem = entry.isSymbolicLink() ? await linkProblem(root, join(root, next)) : undefined
      if (problem) yield { folder: next, problem }
      else if (await isFolder(join(root, next))) queue.push({ path: next, depth: depth + 1 })
    }
  }
}

// One mistake makes a whole header invalid, mostly a colon in the description. Then each field is read for itself.
function header(text: string): Record<string, unknown> {
  const fields = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1] ?? ''
  const yaml = (part: string) => parse(part, { schema: 'failsafe', logLevel: 'error' })
  try {
    return yaml(fields) ?? {}
  } catch {}
  const found: Record<string, unknown> = {}
  for (const field of fields.split(/\r?\n(?=\S)/)) {
    const [, name, value] = /^([\w-]+):(.*)/s.exec(field) ?? []
    if (!name) continue
    try {
      found[name] = yaml(field)[name]
    } catch {
      found[name] = value
    }
  }
  return found
}

function onlyByName(text: string) {
  try {
    return parse(text, { logLevel: 'error' })?.policy?.allow_implicit_invocation === false
  } catch {
    // Keep an explicit opt-out even when another field is malformed.
    return /^\s*allow_implicit_invocation:\s*false\b/im.test(text)
  }
}

const line = (value: unknown) => typeof value === 'string' ? value.replaceAll(/\s+/g, ' ').trim() : ''

async function readSkill(root: string, folder: string): Promise<Skill> {
  const file = join(folder, 'SKILL.md')
  const { files } = await walk(root, folder)
  const text = async (name: string) => files.includes(name) ? (await contents(root, name)).text : undefined
  const main = await text(file)
  const fields = header(main ?? '')
  const description = line(fields.description) || undefined
  const codex = await text(join(folder, 'agents/openai.yaml'))
  const hashes = await Promise.all(files.map(async name => [relative(folder, name), await digest(join(root, name))]))
  return {
    root, file, files, name: line(fields.name) || basename(join(root, folder)), description,
    manual: !description || /^(?:true|yes|on|1)$/i.test(line(fields['disable-model-invocation'])) || (codex !== undefined && onlyByName(codex)),
    hash: hash('sha256', JSON.stringify(hashes)),
    ...(main === undefined && { problem: 'is not a regular UTF-8 text file of at most 2 MiB' }),
    // A team can't correct what a package says.
    ...(/(?:^|\/)(?:node_modules|vendor)\//.test(folder) && { installed: true }),
  }
}

export async function readSkills(build: string) {
  const root = await realpath(build)
  const found = new Map<string, { packages: Set<string>; problem?: string }>()
  for (const place of (await walk(root)).places) {
    if (!await isFolder(join(root, place.path))) continue
    for await (const { folder, problem } of search(root, place.path)) {
      found.getOrInsertComputed(folder, () => ({ packages: new Set(), problem })).packages.add(place.package)
    }
  }
  const skills: Skill[] = []
  for (const [folder, { packages, problem }] of found) {
    // One that several packages use belongs to the whole repository.
    const [only] = packages.size === 1 ? packages : []
    skills.push({
      ...problem ? { root, file: folder, files: [], name: basename(folder), manual: true, hash: '', problem } : await readSkill(root, folder),
      ...(only && { package: only }),
    })
  }
  return skills.toSorted((a, b) => a.file < b.file ? -1 : 1)
}

export async function readDocument({ root, name, files }: Skill, file: string, offset?: number) {
  if (!files.includes(file)) throw new Error(`Choose a file of the skill “${name}”.\n${files.join('\n')}`)
  const { text } = await contents(root, file)
  if (text === undefined) throw new Error('Choose a UTF-8 text file of at most 2 MiB.')
  const out = bounded(limit, offset)
  numbered(out, text, {})
  return out.text()
}
