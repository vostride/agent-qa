import { execFile } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { checkAdded, checkInstalled, checkLock, pinVersions, type Lock } from './lock.ts'
import { checkManifest, readJson, type Project } from './manifest.ts'
import { registry } from './registry.ts'
import { tree } from './tree.ts'

export type Install = {
  project: Project
  lock?: Lock
  previous?: Lock
  latest: string[]
  added: Record<string, Record<string, unknown>>
  sdk: { name: string; version: string }
  auth: Record<string, string>
}

export async function install({ project, lock, previous, latest, added, sdk, auth }: Install, folder: string, signal: AbortSignal) {
  const { manifest, registries } = project
  async function put(file: string, data: unknown) {
    const path = join(folder, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify(data))
  }

  await put('package.json', manifest)
  if (manifest.workspaces?.includes('sdk')) await put('sdk/package.json', sdk)
  for (const [name, entry] of Object.entries(added)) await put('added/' + name + '/package.json', entry)

  await using source = await registry(registries, auth)
  async function npm(...args: string[]) {
    try {
      await promisify(execFile)('npm', [
        '--registry=' + source.url, '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund', '--no-update-notifier',
        // While making a lock, npm treats even the registry archive of a bundle as a remote URL.
        // Direct every other address to our loopback server, which refuses proxy requests.
        '--proxy=' + source.url, '--https-proxy=' + source.url, '--noproxy=127.0.0.1',
        '--allow-git=none', '--allow-file=none', '--allow-directory=root',
        '--loglevel=error', '--fetch-retries=0', '--logs-max=0', ...args,
      ], { cwd: folder, signal })
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? ''
      const message = /EINTEGRITY/.test(stderr) ? 'The package checksum differs from package-lock.json.'
        : /ETARGET|ENOVERSIONS|E404/.test(stderr) ? 'No matching npm version is available. Name an exact version for a release less than a day old.'
          : /ERESOLVE/.test(stderr) ? 'The packages need incompatible versions of a dependency.'
            : 'npm could not install the dependencies. Check the package versions and run pnpm extension update.'
      throw new Error(source.problem() ?? message, { cause: error })
    }
  }

  if (!lock) {
    // Keep a named release eligible on update, even while it is less than a day old.
    source.allowPins({ dependencies: { ...manifest.dependencies, ...manifest.devDependencies } })
    for (const entry of Object.values(added)) source.allowPins(entry)
    if (previous) await put('package-lock.json', source.local(previous))
    await npm('install', '--allow-remote=all', '--package-lock-only', '--save-exact', '--min-release-age=1', '--', ...latest.map(name => name + '@latest'))
    const result = await readJson(folder, 'package-lock.json') as Lock
    source.original(result)
    pinVersions(manifest, latest, result)
    checkManifest(manifest)
    lock = checkLock(project, result)
    for (const [name, entry] of Object.entries(added)) checkAdded(lock, name, entry)
  }
  // The list may have changed during resolution. Install only from the checked lock.
  await put('package.json', manifest)
  await put('package-lock.json', source.local(lock))
  await npm('ci', '--allow-remote=none')
  await checkInstalled(folder, lock, signal)
  await rm(join(folder, 'node_modules/.package-lock.json'), { force: true })
  for (const name of Object.keys(added)) await rm(join(folder, 'added', name, 'package.json'))
  for (const file of ['package.json', 'package-lock.json']) await rm(join(folder, file))
  await tree(folder, signal, { lock })
  return { lock }
}
