import { mkdir, mkdtempDisposable, readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, expect, test, vi } from 'vitest'
import { servers } from '../../../../../tests/packages/servers.ts'
import { docker, remove } from '../../rooms/docker.ts'
import { fetchPackages } from './fetch.ts'
import { checkLock, readPackages } from './lock.ts'

let world: Awaited<ReturnType<typeof servers>>
beforeAll(async () => {
  world = await servers()
  for (const [key, value] of Object.entries(world.env)) vi.stubEnv(key, value)
  return async () => {
    vi.unstubAllEnvs()
    await world[Symbol.asyncDispose]()
  }
})

async function shop(dependencies: Record<string, string> = {}) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'ink-'))
  const folder = temp.path
  const files = join(folder, '.vostride')
  await mkdir(files)
  const { registries } = world
  const manifest = { private: true, workspaces: ['sdk'], dependencies }
  const put = (path: string, data: string) => writeFile(join(folder, path), data)
  await put('.vostride/.npmrc', Object.entries(registries).map(([key, value]) => key + '=' + value).join('\n'))
  const save = async (result: Awaited<ReturnType<typeof fetchPackages>>) => {
    await put('.vostride/package.json', JSON.stringify(result.manifest))
    await put('.vostride/package-lock.json', JSON.stringify(result.lock))
  }
  const get = (options: Partial<Parameters<typeof fetchPackages>[0]> = {}) => fetchPackages({
    folder, project: { manifest, registries }, signal: AbortSignal.timeout(50_000), ...options,
  })
  return { folder, files, put, get, save, [Symbol.asyncDispose]: temp.remove }
}

const text = (folder: string, file: string) => readFile(join(folder, file), 'utf8')

test('chooses yesterday’s version, respects exact pins through two levels and never asks for the SDK', async () => {
  await using project = await shop({ '@ink/press': '1.2.0' })
  await using result = await project.get({ latest: ['line'] })
  expect(result.manifest.dependencies).toEqual({ line: '1.0.0', '@ink/press': '1.2.0' })
  expect(await text(result.path, 'node_modules/line/index.js')).toBe('"line@1.0.0"')
  expect(await text(result.path, 'node_modules/dye/index.js')).toBe('"dye@1.0.0"')
  expect(await text(result.path, 'node_modules/@ink/press/index.js')).toBe('"@ink/press@1.2.0"')
  const sdk = JSON.parse(await text(result.path, 'node_modules/@vostride/sdk/package.json'))
  expect(await text(result.path, 'node_modules/@vostride/sdk/' + sdk.types)).toContain('export')
  const requests = await world.requests()
  expect(requests).toContain('127.0.0.1 /private/@ink/press signed')
  expect(requests).toContain('127.0.0.2 /private/@ink/press/-/press-1.2.0.tgz anonymous')
  expect(requests).not.toMatch(/sdk|audit|POST|127\.0\.0\.2 .* signed|\/public\/.* signed/i)
  expect(JSON.stringify(result)).not.toMatch(/sky-blue|wrong-address|127\.0\.0\.1:\d+\/files/)
  await using named = await shop({ line: '1.1.0' })
  await using fresh = await named.get()
  expect(await text(fresh.path, 'node_modules/point/index.js')).toBe('"point@1.0.0"')
  expect(await text(fresh.path, 'node_modules/dye/index.js')).toBe('"dye@1.0.0"')
  await expect(project.get({ latest: ['point'] })).rejects.toThrow(/less than a day/)
})

test('checks the checksum again when a private registry supplies its own archive address', async () => {
  await using project = await shop({ '@ink/pad': '1.0.0' })
  await using first = await project.get()
  expect(first.lock.packages['node_modules/@ink/pad']).not.toHaveProperty('resolved')
  await using again = await project.get({ project: first })
  expect(await text(again.path, 'node_modules/@ink/pad/index.js')).toBe('"@ink/pad@1.0.0"')
  const requests = await world.requests()
  expect(requests).toContain('127.0.0.1 /private/files/pad.tgz signed')
  expect(requests).toContain('127.0.0.2 /private/files/pad.tgz anonymous')
  vi.stubEnv('INK_TOKEN', undefined)
  try {
    await expect(project.get({ project: first })).rejects.toThrow('Check your npm sign-in for ' + world.origin + '.')
  } finally {
    vi.stubEnv('INK_TOKEN', world.env.INK_TOKEN)
  }
  first.lock.packages['node_modules/@ink/pad']!.integrity = 'sha512-' + Buffer.alloc(64).toBase64()
  await expect(project.get({ project: first })).rejects.toThrow(/checksum/)
})

test('updating, adding and removing packages keep an explicitly chosen recent release', async () => {
  await using project = await shop({ line: '1.1.0' })
  await using original = await project.get()
  await using updated = await project.get({ previous: original, latest: ['line'] })
  expect(updated.lock).toEqual(original.lock)
  const manifest = { ...original.manifest, devDependencies: { paper: '1.0.0' } }
  await using changed = await project.get({ project: { manifest, registries: world.registries }, latest: ['palette', 'paper'], previous: original })
  expect(changed.manifest.dependencies).toEqual({ line: '1.1.0', palette: '1.0.0' })
  expect(changed.manifest.devDependencies).toEqual({ paper: '1.0.0' })
  await using restored = await project.get({ previous: changed })
  expect(restored.lock).toEqual(original.lock)
})

test('selects the highest version tag or the default branch when a repository has no tags', async () => {
  await using project = await shop()
  const from = 'git:' + world.origin + '/public/'
  await using version = await project.get({ sources: [from + 'paint'] })
  await using head = await project.get({ sources: [from + 'plain'] })
  expect(await text(version.path, 'added/paint/tools/index.ts')).toBe('first')
  expect(await text(head.path, 'added/paint/tools/index.ts')).toBe('second')
})

test('keeps a Git folder at its commit after the tag moves, including during concurrent downloads', async () => {
  await using project = await shop()
  const repo = world.origin + '/public/paint'
  await using first = await project.get({ sources: ['git:' + repo + '/tree/v1.10/tools'] })
  const pinned = first.manifest.added!.brush!
  expect(pinned).toMatch(/\/tree\/[0-9a-f]{40}\/tools$/)
  expect(await text(first.path, 'node_modules/brush/index.ts')).toBe('first')
  expect((await readdir(join(first.path, 'added/brush'))).toSorted()).toEqual(['index.ts', 'package.json'])
  first.manifest.added!.brush = pinned.replace('/tree/', '.git/tree/')
  await project.save(first)
  await world.run('git', '-C', 'paint.git', 'tag', '-f', 'v1.10', 'later')
  const checked = (await readPackages(project.folder))!
  const both = await Promise.all([project.get({ project: checked }), project.get({ project: checked })])
  await using a = both[0]
  await using b = both[1]
  expect(a.path).not.toBe(b.path)
  for (const result of both) {
    expect(result.manifest).toEqual(first.manifest)
    expect(await text(result.path, 'added/brush/index.ts')).toBe('first')
    expect(await text(result.path, 'node_modules/dye/index.js')).toBe('"dye@1.0.0"')
  }
  const before = await world.requests()
  expect(before).not.toMatch(/unused|sdk/i)
  // The lock is self-consistent, but omits a dependency of the pinned Git folder.
  delete checked.lock.packages['added/brush']!.dependencies
  delete checked.lock.packages['node_modules/dye']
  expect(() => checkLock(checked, checked.lock)).not.toThrow()
  await expect(project.get({ project: checked })).rejects.toThrow(/package.json of brush about dependencies/)
  expect((await world.requests()).slice(before.length)).not.toContain('/public/dye')
})

test('a private repository uses Git on this computer without forwarding its sign-in', async () => {
  await using project = await shop()
  const source = (team: string) => 'git:' + world.origin + '/' + team + '/paint/tree/later/tools'
  await using result = await project.get({ sources: [source('private')] })
  expect(await text(result.path, 'added/brush/index.ts')).toBe('second')
  await using ssh = await project.get({ sources: [source('ssh')] })
  expect(await text(ssh.path, 'added/brush/index.ts')).toBe('second')
  for (const team of ['move', 'denied']) {
    await expect(project.get({ sources: [source(team)] })).rejects.toThrow('Git can’t read ' + world.origin + '/' + team + '/paint on this computer.')
  }
  await expect(project.get({ sources: [source('private') + '/brush'] })).rejects.toThrow('The Git repository has no such commit or folder.')
  expect(await world.requests()).not.toMatch(/127\.0\.0\.2 .* signed/)
  expect(await readdir(project.files)).toEqual(['.npmrc'])
})

test('installs from an SSH-only repository and replays its saved commit after the branch has moved on', async () => {
  await using project = await shop()
  const commit = () => world.run('git', '-C', 'paint.git', '-c', 'user.name=Painter', '-c', 'user.email=artist@example.test', 'commit', '--allow-empty', '-qm', 'Next')
  // No tag names this commit, so the server stops offering it once the branch moves on.
  await commit()
  // Only SSH serves this address. The test HTTPS server listens on a different port.
  await using first = await project.get({ sources: ['git:git@127.0.0.1:/ssh/paint.git@later/tools'] })
  expect(first.manifest.added!.brush).toMatch(/^https:\/\/127\.0\.0\.1\/ssh\/paint\/tree\/[0-9a-f]{40}\/tools$/)
  await project.save(first)
  await commit()
  await using again = await project.get({ project: (await readPackages(project.folder))! })
  expect(again.manifest).toEqual(first.manifest)
  expect(await text(again.path, 'node_modules/brush/index.ts')).toBe('second')
})

test('uses SSH when the container does not trust the certificate of the server', async () => {
  await using project = await shop()
  // The test certificate names the first two loopback addresses only.
  await using result = await project.get({ sources: ['ssh://git@127.0.0.3:23160/ssh/paint.git@later/tools'] })
  expect(await text(result.path, 'node_modules/brush/index.ts')).toBe('second')
})

test('reads a repository below the home folder of a server with the SSH command from the environment or Git’s settings', async () => {
  await using project = await shop()
  const sources = ['git:git@127.0.0.1:home/paint.git@later/tools']
  vi.stubEnv('GIT_SSH_COMMAND', 'ssh -i sky')
  try {
    await using result = await project.get({ sources })
    expect(await text(result.path, 'node_modules/brush/index.ts')).toBe('second')
  } finally {
    vi.stubEnv('GIT_SSH_COMMAND', undefined)
  }
  await world.run('git', 'config', '--global', 'core.sshCommand', 'ssh -i sky')
  try {
    await using result = await project.get({ sources })
    expect(await text(result.path, 'node_modules/brush/index.ts')).toBe('second')
  } finally {
    await world.run('git', 'config', '--global', '--unset', 'core.sshCommand')
  }
})

test('moves local files with their own libraries, without running scripts, fetching development packages or following links', async () => {
  await using project = await shop({ dye: '1.1.0' })
  await mkdir(join(project.folder, 'wash'))
  await project.put('wash/package.json', JSON.stringify({
    name: '@shop/wash', version: '1.0.0', scripts: { install: 'exit 23' }, devDependencies: { unused: '*' }, dependencies: { dye: '1.0.0' },
  }))
  await project.put('wash/tool.ts', 'clean')
  const saved = join(project.folder, 'installed')
  {
    await using result = await project.get({ sources: ['./wash/'], parent: project.folder })
    expect(result.manifest.added).toEqual({ '@shop/wash': './wash' })
    await rename(result.path, saved)
  }
  expect(await text(saved, 'node_modules/@shop/wash/tool.ts')).toBe('clean')
  expect(await text(saved, 'node_modules/@shop/wash/node_modules/dye/index.js')).toBe('"dye@1.0.0"')
  expect(await text(saved, 'node_modules/dye/index.js')).toBe('"dye@1.1.0"')
  expect(await world.requests()).not.toMatch(/unused/)
  await symlink('tool.ts', join(project.folder, 'wash/link'))
  await expect(project.get({ sources: ['./wash'] })).rejects.toThrow(/without links/)
  await expect(project.get({ sources: ['../wash'] })).rejects.toThrow(/folder in this project/)
  await expect(project.get({ sources: ['git:' + world.origin + '/public/paint/tree/linked/tools'] })).rejects.toThrow(/without links/)
  await expect(project.get({ latest: ['linked'] })).rejects.toThrow(/without links/)
})

test('rejects a broken archive, a wrong checksum and a false alias that agrees with the rest of the lock', async () => {
  await using project = await shop({ line: '1.0.0', point: '1.0.0' })
  await using result = await project.get()
  await project.save(result)
  const original = await text(project.files, 'package-lock.json')
  const checked = (await readPackages(project.folder))!
  const packages = checked.lock.packages
  const dye = packages['node_modules/dye']!
  const point = packages['node_modules/point']!
  dye.integrity = point.integrity
  await expect(project.get({ project: checked })).rejects.toThrow(/checksum/)
  packages['node_modules/line']!.dependencies = { dye: 'npm:point@1.0.0' }
  packages['node_modules/dye'] = { ...point, name: 'point' }
  expect(() => checkLock(checked, checked.lock)).not.toThrow()
  await expect(project.get({ project: checked })).rejects.toThrow(/package.json of line about dependencies/)
  await expect(project.get({ latest: ['torn'] })).rejects.toThrow(/checksum|incomplete/)
  expect(await text(project.files, 'package-lock.json')).toBe(original)
  expect((await readdir(project.files)).toSorted()).toEqual(['.npmrc', 'package-lock.json', 'package.json'])
})

test('keeps real aliases and bundled libraries and permits an absent optional package for another system', async () => {
  await using project = await shop({ palette: '1.0.0', box: '1.0.0', paper: '1.0.0' })
  await using result = await project.get()
  expect(await text(result.path, 'node_modules/blue/index.js')).toBe('"dye@1.0.0"')
  expect(await text(result.path, 'node_modules/box/node_modules/card/package.json')).toContain('"card"')
  expect(await readdir(join(result.path, 'node_modules'))).not.toContain('snow')
  expect(result.lock.packages['node_modules/snow']!.optional).toBe(true)
  expect(await world.requests()).not.toContain('/public/card')
  await using again = await project.get({ project: result })
  expect(again.lock).toEqual(result.lock)
})

test('refuses a registry package that asks npm to fetch a dependency directly from another host', async () => {
  await using project = await shop()
  await expect(project.get({ latest: ['wander'] })).rejects.toThrow()
  expect(await world.requests()).not.toContain('/outside.tgz')
})

test('removes the download container even when Docker loses the reply to create', async () => {
  await using project = await shop()
  await world.dropCreateReply()
  await expect(project.get()).rejects.toThrow(/docker create/)
  const id = await world.current()
  expect(id).toMatch(/^[0-9a-f]{64}$/)
  try {
    expect(await docker(['ps', '-aq', '--filter', 'id=' + id])).toBe('')
  } finally {
    await remove(id)
  }
})

test('stopping a download removes the container, its output volume and unfinished files', async () => {
  await using project = await shop({ waiting: '1.0.0' })
  const stop = new AbortController()
  const started = project.get({ parent: project.folder, signal: stop.signal })
  const stopped = expect(started).rejects.toThrow('Stopped')
  let id = ''
  let volume = ''
  try {
    await expect.poll(world.requests, { timeout: 30_000 }).toContain('/public/waiting ')
    id = await world.current()
    const [details] = JSON.parse(await docker(['inspect', id]))
    expect(details.Config.User).toBe('node')
    expect(details.Config.Env.join('\n')).not.toMatch(/sky-blue|INK_TOKEN|PASSWORD|PROXY=.+/i)
    expect(details.HostConfig).toMatchObject({ ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'] })
    expect(details.Mounts.filter((item: { Type: string }) => item.Type !== 'tmpfs')).toMatchObject([{ Type: 'volume', Destination: '/var/tmp' }])
    volume = details.Mounts.find((item: { Type: string }) => item.Type === 'volume').Name
  } finally {
    stop.abort(new Error('Stopped'))
    await stopped
  }
  expect(await readdir(project.folder)).toEqual(['.vostride'])
  expect(await docker(['ps', '-aq', '--filter', 'name=' + id])).toBe('')
  expect(await docker(['volume', 'ls', '-q', '--filter', 'name=' + volume])).toBe('')
})
