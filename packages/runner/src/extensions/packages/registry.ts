import { spawnSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dependencies, exactVersion, inside, object, packageName, type Project } from './manifest.ts'
import { requirement, type Lock } from './lock.ts'
import { limits } from './tree.ts'

type Entry = Record<string, unknown>
type Archive = { name: string; version: string; url: string }
type Metadata = { versions: Record<string, Entry>; time: Record<string, string>; 'dist-tags': unknown }
type Fields = Record<string, string>

class Problem extends Error {}

// npm silently skips links when unpacking a tarball. Reject the archive as a whole instead.
function checkArchive(name: string, bytes: Buffer) {
  const { stdout, status } = spawnSync('tar', ['-tzvf', '-', '--numeric-owner', '--quoting-style=escape'], {
    input: bytes, encoding: 'utf8', maxBuffer: 8 * 1024 ** 2, env: { PATH: process.env.PATH, LC_ALL: 'C.UTF-8' },
  })
  if (status !== 0) throw new Problem('The archive of ' + name + ' is incomplete or unreadable.')
  let size = 0
  const rows = stdout.trimEnd().split('\n')
  if (rows.length > limits.files) throw new Problem(name + ' has too many files.')
  for (const row of rows) {
    const file = /^[-d]\S+ +\d+\/\d+ +(\d+) +\S+ +\S+ (.+)$/.exec(row)
    if (!file || !inside(file[2]!.replace(/\/$/, ''))) throw new Problem('Use only ordinary files without links in ' + name + '.')
    size += Number(file[1])
    if (size > limits.bytes) throw new Problem(name + ' is too large.')
  }
}

// Keep credentials out of npm, its cache, redirects and all the files that leave this container.
async function get(address: string, registry: string, auth: Fields, name: string, accept: string) {
  const origin = new URL(registry)
  let url = URL.parse(address)
  if (url?.origin !== origin.origin) throw new Problem('Download ' + name + ' from its own registry.')
  const prefix = Object.keys(auth).filter(path => registry.startsWith(path)).toSorted((a, b) => b.length - a.length)[0]
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!url || url.protocol !== 'https:' || url.username || url.password) break
    const headers: Fields = { accept }
    if (prefix && url.href.startsWith(prefix)) headers.authorization = auth[prefix]!
    const response = await fetch(url, { redirect: 'manual', headers })
    if (response.ok && response.body) {
      const parts: Uint8Array[] = []
      let size = 0
      for await (const part of response.body) {
        size += part.length
        if (size > limits.bytes) throw new Problem(name + ' is too large.')
        parts.push(part)
      }
      return Buffer.concat(parts)
    }
    await response.body?.cancel()
    const next = response.headers.get('location')
    if (response.status === 401 || response.status === 403) throw new Problem('Check your npm sign-in for ' + origin.host + '.')
    if (response.status < 300 || response.status >= 400 || !next) break
    url = URL.parse(next, url)
  }
  throw new Problem('Could not download ' + name + ' from ' + origin.host + '.')
}

// npm gets one loopback registry. It can ask for a package by name or for an archive
// the registry advertised. The SDK is a workspace, even when npm looks up a peer.
export async function registry(registries: Project['registries'], auth: Fields) {
  const archives = new Map<string, Archive>()
  const checked = new Map<string, string>()
  const metadata = new Map<string, Promise<Metadata>>()
  const pins = new Map<string, Set<string>>()
  let problem: string | undefined
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'GET' || !request.url?.startsWith('/')) return response.writeHead(403).end()
      const archive = archives.get(url + request.url!.slice(1))
      if (archive) {
        const bytes = await get(archive.url, from(archive.name), auth, archive.name, '*/*')
        const integrity = checked.get(archive.name + '@' + archive.version)
        if (integrity) {
          const [algorithm, digest] = integrity.split('-')
          if (hash(algorithm!, bytes, 'base64') !== digest) throw new Problem('The checksum of ' + archive.name + ' differs from package-lock.json.')
        }
        checkArchive(archive.name, bytes)
        response.end(bytes)
        return
      }
      const name = decodeURIComponent(request.url!.slice(1))
      if (packageName(name) && name !== '@vostride/sdk') {
        const pack = await lookup(name)
        for (const version of pins.get(name) ?? []) {
          const entry = pack.versions[version]
          if (entry) {
            delete pack.time[version]
            allowPins(entry)
          }
        }
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify(pack))
        return
      }
    } catch (error) {
      problem ??= error instanceof Problem ? error.message : 'A package download failed. Check the registry and your connection.'
    }
    response.writeHead(404).end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/'
  function from(name: string) {
    return registries[name.split('/')[0] + ':registry'] ?? registries.registry!
  }
  function remember(archive: Archive) {
    const local = url + 'files/' + archives.size
    archives.set(local, archive)
    return local
  }
  function lookup(name: string) {
    return metadata.getOrInsertComputed(name, async () => {
      const registry = from(name)
      const body = await get(registry + name.replace('/', '%2f'), registry, auth, name, 'application/json')
      const value: unknown = JSON.parse(body.toString())
      if (!object(value) || !object(value.versions)) throw new Problem('The registry did not give the versions of ' + name + '.')
      const versions: Record<string, Entry> = {}
      const time: Fields = {}
      for (const [version, item] of Object.entries(value.versions)) {
        if (!exactVersion(version) || !object(item) || item.name !== name || item.version !== version || !object(item.dist)) continue
        const { integrity, shasum, tarball } = item.dist
        if (typeof tarball !== 'string') continue
        const published = object(value.time) && value.time[version]
        time[version] = typeof published === 'string' ? published : '9999-12-31T00:00:00Z'
        const dist = { integrity, shasum, tarball: remember({ name, version, url: tarball }) }
        // A shrinkwrap in the archive could send npm elsewhere while it writes the lock.
        versions[version] = { ...item, dist, _hasShrinkwrap: false, hasShrinkwrap: false }
      }
      return { versions, time, 'dist-tags': value['dist-tags'] }
    })
  }

  // Exempt only the versions reached by exact pins. Wait for npm to ask:
  // an optional peer or a library in a bundle might never need a registry.
  function allowPins(entry: Entry) {
    for (const list of [entry.dependencies, entry.optionalDependencies, entry.peerDependencies]) {
      if (!dependencies(list)) continue
      for (const [key, spec] of Object.entries(list)) {
        if (spec.startsWith('file:added/')) continue
        const { real: name, range: version } = requirement(key, spec)
        if (exactVersion(version)) pins.getOrInsertComputed(name, () => new Set()).add(version)
      }
    }
  }

  function local(lock: Lock) {
    const result = structuredClone(lock)
    for (const [path, entry] of Object.entries(result.packages)) {
      if (typeof entry.integrity !== 'string') continue
      const name = String(entry.name ?? path.split('node_modules/').at(-1))
      const version = String(entry.version)
      checked.set(name + '@' + version, entry.integrity)
      if (typeof entry.resolved === 'string') entry.resolved = remember({ name, version, url: entry.resolved })
    }
    return result
  }
  function original(lock: Lock) {
    for (const entry of Object.values(lock.packages)) {
      if (!entry.link && typeof entry.resolved === 'string') {
        const archive = archives.get(entry.resolved)
        if (!archive) throw new Problem('npm tried to download a package outside its registry.')
        entry.resolved = archive.url
      }
    }
  }
  return { url, allowPins, local, original, problem: () => problem, [Symbol.asyncDispose]: () => server[Symbol.asyncDispose]() }
}
