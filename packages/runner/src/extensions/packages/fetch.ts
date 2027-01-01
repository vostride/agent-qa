import { constants, copyFile, mkdir, mkdtempDisposable, readFile, realpath, rename, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { Readable } from 'node:stream'
import { docker, findImage, remove, withoutProxies } from '../../rooms/docker.ts'
import { ownership } from '../../rooms/owner.ts'
import { bundle } from '../bundle.ts'
import { gitFolder, repository } from './git.ts'
import { checkAdded, checkInstalled, checkLock, pinVersions, requirement, type Lock } from './lock.ts'
import { checkManifest, dependencies, exactVersion, inside, packageName, readPackage, type Project } from './manifest.ts'
import type { Install } from './npm.ts'
import { signIns } from './sign-in.ts'
import { tree } from './tree.ts'

type Request = {
  folder: string
  project: Project & { lock?: Lock }
  signal: AbortSignal
  say?: (line: string) => void
  parent?: string
  latest?: string[]
  sources?: string[]
  previous?: Project & { lock: Lock }
}

const sdkFolder = join(import.meta.dirname, '../../../../sdk')
let program: Promise<string> | undefined

async function start(signal: AbortSignal, say: (line: string) => void) {
  const [image, labels, code] = await Promise.all([
    findImage('node:26', signal, say), ownership(signal), program ??= bundle(join(import.meta.dirname, 'download.ts')),
  ])
  const id = 'vostride-' + crypto.randomUUID()
  signal.throwIfAborted()
  const close = () => remove(id)
  try {
    // Never mount a project or a home folder. Only checked files go in the disposable output volume.
    await docker([
      'create', '--name', id, '--label', 'vostride.run=packages', '--label', 'vostride.attempt=download', ...labels,
      '--pull', 'never', '--init', '--user', 'node', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=768m', '--volume', '/var/tmp', '--workdir', '/tmp',
      '--pids-limit', '96', '--memory', '1280m', '--cpus', '1', ...withoutProxies, '--env', 'HOME=/tmp',
      '--entrypoint', 'sleep', image, '660',
    ])
    await docker(['start', id], { signal })
    await docker(['exec', '--interactive', id, 'node', '-e', "const fs = require('node:fs'); fs.writeFileSync('download.mjs', fs.readFileSync(0))"],
      { signal, input: Readable.from([code]) })
  } catch (error) {
    await close()
    throw error
  }
  async function run(job: { git: ReturnType<typeof repository> } | { npm: Install }) {
    const input = Readable.from([JSON.stringify(job)])
    const answer = await docker(['exec', '--interactive', id, 'node', 'download.mjs'], { signal, input, seconds: 600 })
    const result = JSON.parse(answer)
    if (result.problem) throw new Error(result.problem)
    return result
  }
  const copy = (folder: string) => docker(['cp', '--quiet', id + ':/var/tmp/out/.', folder], { signal, seconds: 600 })
  return { run, copy, [Symbol.asyncDispose]: close }
}

// In particular, npm must not see a linked package's devDependencies, scripts or settings.
function forNpm(name: string, entry: Record<string, unknown>) {
  const { version, dependencies: required, optionalDependencies, peerDependencies, peerDependenciesMeta } = entry
  if (version !== undefined && !exactVersion(version)) throw new Error('Use an exact version in the package.json of ' + name + '.')
  for (const list of [required, optionalDependencies, peerDependencies]) {
    if (list === undefined) continue
    if (!dependencies(list)) throw new Error('Check the dependencies in the package.json of ' + name + '.')
    for (const [key, spec] of Object.entries(list)) requirement(key, spec)
  }
  return { name, version, dependencies: required, optionalDependencies, peerDependencies, peerDependenciesMeta }
}

// With a lock, replay it. Without one, resolve the requested changes beside the
// project. The caller can load the result before publishing either file or tree.
export async function fetchPackages(request: Request) {
  const { parent, project, latest = [], sources = [], previous } = request
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(600_000)])
  signal.throwIfAborted()
  const { manifest, registries, lock: supplied } = structuredClone(project)
  checkManifest(manifest)
  const lock = supplied && checkLock({ manifest, registries }, supplied)
  if (lock && (latest.length || sources.length || previous)) throw new Error('Use the locked packages as they are or ask for new versions.')
  if (latest.some(name => !packageName(name) || name === '@vostride/sdk' || Object.hasOwn(manifest.added ?? {}, name))) {
    throw new Error('Use npm package names for the versions to look up.')
  }
  const seed = previous && checkLock(previous, structuredClone(previous.lock))
  const root = await realpath(request.folder)
  const temp = await mkdtempDisposable(join(await realpath(parent ?? tmpdir()), 'packages-'))
  const { path } = temp
  try {
    await using worker = await start(signal, request.say ?? (() => {}))
    const added: Install['added'] = {}
    const total = { bytes: 0, files: 0 }
    async function add(source: string, expected?: string) {
      const scratch = join(path, 'source')
      await mkdir(scratch)
      if (source.startsWith('.')) {
        source = source.replace(/\/$/, '')
        if (!source.startsWith('./') || !inside(source.slice(2))) throw new Error('Use a folder in this project without “..”.')
        await tree(join(root, source), signal, { copy: scratch, total })
      } else {
        const git = repository(source)
        const result = await worker.run({ git })
        if (result.source) await worker.copy(scratch)
        source = result.source ?? await gitFolder(git, scratch, true, signal)
        await tree(scratch, signal, { total })
      }
      const { manifest: entry } = await readPackage(path, 'source')
      const name = entry.name ?? expected
      if (typeof name !== 'string' || !packageName(name) || name === '@vostride/sdk' || (expected && expected !== name)) {
        throw new Error('Check the package name in the package.json of ' + (expected ?? 'the added folder') + '.')
      }
      if (!expected && (Object.hasOwn(manifest.dependencies ?? {}, name) || Object.hasOwn(manifest.devDependencies ?? {}, name) || latest.includes(name))) {
        throw new Error('The project already has a package named ' + name + '.')
      }
      if (lock) checkAdded(lock, name, entry)
      added[name] = forNpm(name, entry)
      const target = join(path, 'added', name)
      await mkdir(dirname(target), { recursive: true })
      await rename(scratch, target)
      if (expected) return
      manifest.dependencies ??= {}
      manifest.dependencies[name] = 'file:added/' + name
      manifest.added ??= {}
      manifest.added[name] = source
    }
    for (const [name, source] of Object.entries(manifest.added ?? {})) await add(source, name)
    for (const source of sources) await add(source)
    checkManifest(manifest)
    const { name, version, dependencies, devDependencies, workspaces } = manifest
    const clean = { name, version, dependencies, devDependencies, workspaces, added: manifest.added }
    const sdk = JSON.parse(await readFile(join(sdkFolder, 'package.json'), 'utf8'))
    const auth = await signIns(registries)
    const result = await worker.run({ npm: {
      project: { manifest: clean, registries }, lock, previous: seed, latest, added, sdk, auth,
    } })
    pinVersions(manifest, latest, result.lock)
    checkManifest(manifest)
    const checked = checkLock({ manifest, registries }, result.lock)
    await worker.copy(path)
    if (workspaces?.includes('sdk')) {
      await copyFile(join(sdkFolder, 'sdk.d.ts'), join(path, 'sdk/sdk.d.ts'), constants.COPYFILE_EXCL)
    }
    await tree(path, signal)
    await checkInstalled(path, checked, signal)
    for (const [link, entry] of Object.entries(checked.packages)) {
      signal.throwIfAborted()
      if (entry.link) await symlink(relative(dirname(link), String(entry.resolved)), join(path, link))
    }
    signal.throwIfAborted()
    return { path, manifest, registries, lock: checked, [Symbol.asyncDispose]: temp.remove }
  } catch (error) {
    await temp.remove()
    signal.throwIfAborted()
    throw error
  }
}
