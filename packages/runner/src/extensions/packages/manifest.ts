import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { directory, regular } from '../../store/files.ts'

type Fields = Record<string, string>
type Manifest = Record<string, unknown> & {
  dependencies?: Fields
  devDependencies?: Fields
  added?: Fields
  workspaces?: string[]
}

export type Project = { manifest: Manifest; registries: Fields }

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// New names are lowercase, but npm still serves older ones such as JSONStream.
export function packageName(name: string) {
  return name.length <= 214 && !name.includes('..') && !['node_modules', 'favicon.ico'].includes(name.toLowerCase()) &&
    /^(?:[a-z0-9][a-z0-9._-]*|@[a-z0-9_][a-z0-9._-]*\/[a-z0-9_][a-z0-9._-]*)$/i.test(name)
}

export function exactVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256) return false
  const match = /^(\d+\.\d+\.\d+)(?:-([a-zA-Z0-9.-]+))?(?:\+([a-zA-Z0-9.-]+))?$/.exec(value)
  if (!match) return false
  return match[1]!.split('.').every(n => !/^0\d/.test(n) && Number.isSafeInteger(Number(n))) &&
    !match[2]?.split('.').some(part => !part || /^0\d+$/.test(part)) && !match[3]?.split('.').includes('')
}

export function dependencies(value: unknown): value is Fields {
  return object(value) && Object.entries(value).every(([name, source]) => packageName(name) && typeof source === 'string')
}

export function inside(path: string) {
  return !/[\\\p{Cc}]/u.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git')
}

function address(text: string) {
  const url = URL.parse(text)
  const match = /^https:\/\/[^/@]+(?:\/(.*))?$/.exec(text)
  if (!url || !match || /[\s\\%?#${};\p{Cc}]/u.test(text)) return
  const path = match[1]
  if (path && !inside(path.replace(/\/$/, ''))) return
  return url
}

export const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

// Read the repository, reference and folder the same way for a manifest and a new download.
export function gitAddress(text: string) {
  if (!address(text)) return
  const match = /^https:\/\/([^/]+\/[^@]+?)(?:\.git)?(?:(?:\/tree\/|@)([^/]+)(?:\/(.+))?)?$/.exec(text.replace(/\/$/, ''))
  if (!match) return
  const [, repo, ref = '', folder = ''] = match
  if ((ref && !/^[\w][\w.-]*$/.test(ref)) || (folder && !inside(folder))) return
  return { repo: repo!, ref, folder }
}

function pinned(source: string) {
  const git = gitAddress(source)
  return git && commitId.test(git.ref) && source.includes('/tree/' + git.ref)
}

function registries(text: string) {
  const result: Fields = { registry: 'https://registry.npmjs.org/' }
  for (const [number, raw] of text.split(/\r\n?|\n/).entries()) {
    const line = raw.trim()
    if (!line || /^[#;]/.test(line)) continue
    const at = `.vostride/.npmrc line ${number + 1}`
    const match = /^((@[^:]+:)?registry)\s*=\s*(.*)$/.exec(line)
    if (!match || (match[2] && !packageName(match[2].slice(0, -1) + '/x'))) {
      // A key can follow a registry path. Show the option alone, never the path or its value.
      const option = /^(?:\/\/[^=]+:)?([\w-]+)\s*=/.exec(line)?.[1]
      throw new Error(`${at} only accepts registries.${option ? ' Remove ' + option + '.' : ''}`)
    }
    const url = address(match[3]!)
    if (!url) throw new Error(`${at} needs an HTTPS registry address without credentials, variables, a query or a fragment.`)
    result[match[1]!] = url.href.endsWith('/') ? url.href : url.href + '/'
  }
  return result
}

// The JSON parser and the file system can both quote private input in their errors.
async function text(folder: string, file: string) {
  try {
    await using input = await regular(join(folder, file))
    return await input.readFile('utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
  }
  throw new Error(`Use a readable file without links for ${file}.`)
}

export async function readJson(folder: string, file: string) {
  const contents = await text(folder, file)
  if (contents === undefined) return
  try {
    const value: unknown = JSON.parse(contents)
    if (object(value)) return value
  } catch {}
  throw new Error(`${file} needs a JSON object.`)
}

const file = '.vostride/package.json'

export function checkManifest(value: Record<string, unknown>): asserts value is Manifest {
  const { dependencies: required = {}, devDependencies: dev = {}, added = {}, workspaces = [] } = value
  if (!dependencies(required) || !dependencies(dev) || !dependencies(added)) {
    throw new Error(`Use npm package names without “..” and string values in dependencies, devDependencies and added in ${file}.`)
  }
  if (!Array.isArray(workspaces) || workspaces.some(name => name !== 'sdk') || workspaces.length > 1) {
    throw new Error(`Only sdk can be a workspace in ${file}.`)
  }
  for (const key of ['overrides', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
    if (key in value) throw new Error(`Use dependencies instead of ${key} in ${file}.`)
  }
  for (const [name, version] of Iterator.concat(Object.entries(required), Object.entries(dev))) {
    if (name === '@vostride/sdk') throw new Error(`Use the sdk workspace for @vostride/sdk in ${file}.`)
    if (Object.hasOwn(required, name) && Object.hasOwn(dev, name)) throw new Error(`${file} names ${name} twice.`)
    if (Object.hasOwn(added, name)) continue
    if (!exactVersion(version)) throw new Error(`${file} needs an exact version of ${name} or a matching source in added.`)
  }
  for (const [name, source] of Object.entries(added)) {
    if (required[name] !== 'file:added/' + name) throw new Error(`${file} needs file:added/${name} in dependencies for ${name}.`)
    if (!pinned(source) && !(source.startsWith('./') && inside(source.slice(2)))) {
      throw new Error(`${file} needs an HTTPS Git address with a full commit or a folder in this project for ${name}.`)
    }
  }
}

export async function readManifest(project: string): Promise<Project | undefined> {
  const folder = await realpath(project)
  const manifest = await readJson(folder, file)
  const settings = registries(await text(folder, '.vostride/.npmrc') ?? '')
  if (!manifest) return
  checkManifest(manifest)
  for (const [name, source] of Object.entries(manifest.added ?? {})) {
    if (!source.startsWith('./')) continue
    try {
      await directory(join(folder, source))
    } catch {
      throw new Error(`The folder for ${name} in ${file} must exist in this project without links.`)
    }
  }
  return { manifest, registries: settings }
}

// The package lies in a folder below root, such as added/orders. Several of them are read, so each error names its file.
export async function readPackage(root: string, folder: string) {
  const file = join(folder, 'package.json')
  const manifest = await readJson(root, file)
  if (!manifest) throw new Error(`${file} is missing.`)
  const { vostride = {} } = manifest
  if (!object(vostride)) throw new Error(`Use an object for vostride in ${file}.`)
  const { extensions = {}, skills = [] } = vostride
  if (!object(extensions) || !Object.keys(extensions).every(name => /^[a-z\d]+(?:-[a-z\d]+)*$/.test(name))) {
    throw new Error(`Use extension names with small letters and digits, with single hyphens between them, in ${file} under vostride.extensions.`)
  }
  if (!Array.isArray(skills)) throw new Error(`Use a list of folders in ${file} under vostride.skills.`)
  for (const [key, paths] of [['extensions', Object.values(extensions)], ['skills', skills]] as const) {
    for (const path of paths) {
      try {
        if (typeof path !== 'string' || !inside(path.replace(/^\.\//, ''))) throw new Error()
        if (key === 'skills') await directory(join(root, folder, path))
        else {
          await using _ = await regular(join(root, folder, path))
        }
      } catch {
        const kind = key === 'skills' ? 'folders' : 'files'
        throw new Error(`Use existing ${kind} inside the package without links in ${file} under vostride.${key}.`)
      }
    }
  }
  return { manifest, extensions: extensions as Fields, skills: skills as string[] }
}
