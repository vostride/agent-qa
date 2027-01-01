import { lstatSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { dependencies, exactVersion, object, packageName, readJson, readManifest, readPackage, type Project } from './manifest.ts'

type Entry = Record<string, unknown>
export type Lock = { lockfileVersion: 3; packages: Record<string, Entry> }
const file = '.vostride/package-lock.json'
const sdk = '@vostride/sdk'

// npm chose these versions. Keep every other field from the caller.
export function pinVersions(manifest: Project['manifest'], names: string[], lock: Lock) {
  for (const name of names) {
    const version = lock.packages['node_modules/' + name]?.version
    if (!exactVersion(version)) throw new Error('npm did not find an exact version of ' + name + '.')
    if (manifest.devDependencies && Object.hasOwn(manifest.devDependencies, name)) manifest.devDependencies[name] = version
    else (manifest.dependencies ??= {})[name] = version
  }
}

function invalid(reason: string): never {
  throw new Error(`${file} ${reason}. Run pnpm extension update to write the lock again.`)
}

function checksum(value: unknown) {
  if (typeof value !== 'string') return false
  const [, algorithm, digest] = /^(sha1|sha256|sha384|sha512)-([a-zA-Z0-9+/]+={0,2})$/.exec(value) ?? []
  if (!algorithm || !digest) return false
  const bytes = algorithm === 'sha1' ? 20 : Number(algorithm.slice(3)) / 8
  if (digest.length !== Math.ceil(bytes / 3) * 4) return false
  const decoded = Uint8Array.fromBase64(digest)
  return decoded.byteLength === bytes && decoded.toBase64() === digest
}

function checkArchive(entry: Entry, name: string, registries: Project['registries']) {
  if (!checksum(entry.integrity)) invalid(`needs a valid checksum for ${name}`)
  const { resolved, version } = entry
  const [scope, part] = name.split('/')
  const registry = (part && registries[scope + ':registry']) || registries.registry!
  if (resolved === undefined || resolved === `${registry}${name}/-/${part ?? name}-${version}.tgz`) return
  if (typeof resolved !== 'string' || URL.parse(resolved)?.host !== new URL(registry).host) invalid(`must take ${name} from its registry`)
  // GitHub, GitLab and others name their files in their own way, so this one could be another package on the same host.
  // Without an address npm asks the registry for this name and version and compares the checksum.
  delete entry.resolved
}

export function requirement(name: string, spec: string) {
  const alias = /^npm:(@?[^@]+)(?:@(.*))?$/.exec(spec)
  const real = alias?.[1] ?? name
  const range = alias ? alias[2] ?? '*' : spec
  if (!packageName(real) || (alias && (name === sdk || real === sdk)) || !/^[\w.*+<>=~^| -]*$/.test(range)) {
    invalid(`needs a registry dependency for ${name}`)
  }
  return { real, range }
}

// npm can put a dependency beside its user or higher up, all the way to the root.
function locate(packages: Record<string, unknown>, from: string, name: string) {
  let parent = from
  for (;;) {
    const path = (parent && parent + '/') + 'node_modules/' + name
    if (Object.hasOwn(packages, path)) return { path, parent }
    if (!parent) return
    parent = parent.slice(0, Math.max(0, parent.lastIndexOf('/node_modules/')))
  }
}

function sameList(a: unknown = {}, b: unknown = {}) {
  return isDeepStrictEqual(a, b)
}

function required(entry: Entry) {
  const { dependencies: list = {}, optionalDependencies: optional = {} } = entry
  if (!dependencies(list) || !dependencies(optional)) return list
  return Object.fromEntries(Object.entries(list).filter(([name]) => !Object.hasOwn(optional, name)))
}

function checkNeeds(name: string, source: Entry, target: Entry) {
  if (!sameList(required(source), required(target))) invalid(`disagrees with the package.json of ${name} about dependencies`)
  for (const key of ['optionalDependencies', 'peerDependencies']) {
    if (!sameList(source[key], target[key])) invalid(`disagrees with the package.json of ${name} about ${key}`)
  }
}

// npm update can keep a file link but drop what it needs when the ignored folder is missing.
export function checkAdded(lock: Lock, name: string, source: Entry) {
  const target = lock.packages['added/' + name]
  if (!target || (source.name !== undefined && source.name !== name) || source.version !== target.version) {
    invalid(`disagrees with the package.json of ${name}`)
  }
  checkNeeds(name, source, target)
}

// npm trusts the lock even when it gives another package the name of a dependency.
export async function checkInstalled(folder: string, lock: Lock, signal: AbortSignal) {
  for (const [path, entry] of Object.entries(lock.packages)) {
    signal.throwIfAborted()
    if (!path || entry.link) continue
    const name = path.split('node_modules/').at(-1)!
    const source = await readJson(folder, path + '/package.json')
    if (!source && entry.optional === true && !lstatSync(join(folder, path), { throwIfNoEntry: false })) continue
    if (path.startsWith('added/') && !path.includes('/node_modules/')) {
      if (!source) invalid(`is missing ${path}`)
      checkAdded(lock, path.slice(6), source)
      continue
    }
    if (!source || source.name !== (entry.name ?? name) || source.version !== entry.version) {
      invalid(`does not match the installed package ${name}`)
    }
    checkNeeds(name, source, entry)
  }
}

function checkTarget(name: string, local: Entry) {
  if ('resolved' in local || 'link' in local || 'integrity' in local || 'inBundle' in local ||
    (local.name !== undefined && local.name !== name) || (name === sdk && local.name !== sdk) ||
    (local.version !== undefined && !exactVersion(local.version))) {
    invalid(`has the wrong source for ${name}`)
  }
}

// The lock that comes back is for npm. From the file itself npm could take another package of the same host, or one without a checksum.
export function checkLock({ manifest, registries }: Project, value: unknown): Lock {
  if (!object(value) || value.lockfileVersion !== 3 || !object(value.packages) || 'dependencies' in value) {
    invalid('needs npm lockfileVersion 3 and a packages object')
  }
  const packages = value.packages
  function entry(path: string) {
    const item = packages[path]
    if (!object(item)) invalid('has a missing or invalid package entry')
    // npm never writes a field such as _resolved here, but would follow it to any host.
    if (Object.keys(item).some(key => key.startsWith('_'))) invalid('has a field that npm never writes in a package entry')
    // With this mark it follows the npm-shrinkwrap.json of the package instead of this lock, to any host and without checksums.
    delete item.hasShrinkwrap
    return item
  }

  const root = entry('')
  for (const key of ['dependencies', 'devDependencies']) {
    if (!sameList(root[key], manifest[key])) invalid(`disagrees with package.json about ${key}`)
  }
  if (!isDeepStrictEqual(root.workspaces === undefined ? [] : root.workspaces, manifest.workspaces ?? [])) {
    invalid('disagrees with package.json about workspaces')
  }
  if ('resolved' in root || 'link' in root || 'integrity' in root || 'optionalDependencies' in root || 'peerDependencies' in root) {
    invalid('has unexpected sources in the project entry')
  }
  const links = new Map(Object.keys(manifest.added ?? {}).map(name => [name, 'added/' + name]))
  if (manifest.workspaces?.includes('sdk')) links.set(sdk, 'sdk')

  // Generate only paths reachable from the project. This also excludes stray trees and handles cycles.
  const pending = new Set([''])
  const visited = new Set([''])
  // A package can bring others along in its archive, which its checksum covers.
  const suppliers = new Map<string, string>()
  for (const from of pending) {
    const owner = entry(from)
    const { dependencies: required = {}, optionalDependencies: optional = {}, peerDependencies: peers = {} } = owner
    if (!dependencies(required) || !dependencies(optional) || !dependencies(peers)) invalid('has an invalid dependency name or version')
    const requests = { ...peers, ...required, ...optional }
    if (!from) {
      Object.assign(requests, manifest.devDependencies)
      if (links.has(sdk)) requests[sdk] = '*'
    }

    for (const [name, spec] of Object.entries(requests)) {
      const target = links.get(name)
      const { real, range } = !from && target ? { real: name, range: '*' } : requirement(name, spec)
      const found = locate(packages, from, name)
      if (!found) {
        const meta = object(owner.peerDependenciesMeta) && owner.peerDependenciesMeta[name]
        if (Object.hasOwn(optional, name)) continue
        if (Object.hasOwn(peers, name) && !Object.hasOwn(required, name) && object(meta) && meta.optional === true) continue
        invalid(`is missing a dependency on ${name}`)
      }

      const { path, parent } = found
      const item = entry(path)
      if (target && !parent) {
        if (real !== name || !isDeepStrictEqual(item, { link: true, resolved: target })) {
          invalid(`needs a link from ${name} to ${target}`)
        }
        checkTarget(name, entry(target))
        visited.add(path).add(target)
        pending.add(target)
        continue
      }
      if (name === sdk || 'link' in item) invalid(`cannot link ${name} here or download the SDK`)
      if (('name' in item ? item.name : name) !== real) invalid(`puts another package in place of ${name}`)
      if (!exactVersion(item.version) || (exactVersion(range) && item.version !== range)) invalid(`has the wrong version of ${name}`)
      if ('inBundle' in item) {
        const supplier = suppliers.get(parent) ?? parent
        const { integrity, bundleDependencies: names } = entry(supplier)
        if (item.inBundle !== true || 'resolved' in item || 'integrity' in item || !checksum(integrity) || !Array.isArray(names)) {
          invalid(`needs a package with a checksum that brings ${name} along, without a separate download`)
        }
        // Packages list what they bring along for themselves, but not what that needs in turn. A separate package can use it too,
        // and says nothing about where it is. If it were missing in the archive, npm would fetch it without a checksum, unless it is listed.
        if (parent === supplier && !names.includes(name)) {
          if (suppliers.get(from) !== supplier) continue
          names.push(name)
        }
        suppliers.set(path, supplier)
      } else checkArchive(item, real, registries)
      visited.add(path)
      pending.add(path)
    }
  }
  if (visited.size !== Object.keys(packages).length) {
    invalid('has an entry that no dependency needs, or one that is wrongly marked inBundle')
  }
  return value as Lock
}

export async function readPackages(path: string) {
  const folder = await realpath(path)
  const project = await readManifest(folder)
  const value = await readJson(folder, file)
  if (!project && !value) return
  if (!project) invalid('has no matching package.json')
  if (!value) invalid('is missing')
  const lock = checkLock(project, value)
  for (const [name, source] of Object.entries(project.manifest.added ?? {})) {
    if (!source.startsWith('./')) continue
    const local = await readPackage(folder, source)
    checkAdded(lock, name, local.manifest)
  }
  return { ...project, lock }
}
