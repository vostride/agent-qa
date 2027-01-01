import { link, mkdir, mkdtempDisposable, realpath, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { pinned, repository } from './git.ts'
import { checkInstalled, type Lock } from './lock.ts'
import { signIns } from './sign-in.ts'
import { limits, tree } from './tree.ts'

test('a copied Git address and an SSH clone address name the same repository', () => {
  const repo = 'git.example.org/paint/brush'
  const commit = 'a'.repeat(64)
  for (const text of ['git:' + repo, 'git:git@git.example.org:paint/brush.git', 'git:git@git.example.org:/paint/brush.git', 'ssh://git@' + repo + '.git', 'https://' + repo + '.git']) {
    expect(repository(text)).toEqual({ repo, ref: '', folder: '' })
  }
  const source = repository('https://' + repo + '/tree/v1.10/tools/add')
  expect(source).toEqual({ repo, ref: 'v1.10', folder: 'tools/add' })
  expect(repository('git:' + repo + '@v1.10/tools/add')).toEqual(source)
  expect(repository(pinned(source, commit))).toEqual({ ...source, ref: commit })
  for (const text of ['http://' + repo, 'https://user:private@' + repo, repo + '/tree/v1/../add', repo + '/tree/v1/%2e%2e', repo + '?token=private']) {
    expect(() => repository(text)).toThrow(/Git repository without credentials/)
    expect(() => repository(text)).not.toThrow(/private/)
  }
})

test('reads only sign-ins for the registry paths in use, never the project or another host', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'sign-in-'))
  const file = join(temp.path, 'config')
  const line = '//packages.example.org/'
  const path = 'https://packages.example.org/ink/'
  const registries = { registry: path, '@paper:registry': 'https://other.example.org/' }
  await writeFile(file, [
    line + ':_authToken=default', line + 'ink/:_authToken="$' + '{INK}"',
    line + 'inks/:_authToken=unrelated', '//other.example.org/:_authToken=$' + '{UNSET}',
    '//else.example.org/:_authToken=another', 'git=./different', 'registry=https://another.example.org/',
  ].join('\n'))
  onTestFinished(() => { vi.unstubAllEnvs() })
  vi.stubEnv('npm_config_userconfig', file)
  vi.stubEnv('INK', 'indigo')
  vi.stubEnv('UNSET', undefined)
  expect(await signIns(registries)).toEqual({ [path]: 'Bearer indigo' })
  await writeFile(file, line + ':username=sample\n' + line + ':_password=' + Buffer.from('blue').toBase64())
  expect(await signIns(registries)).toEqual({ ['https:' + line]: 'Basic ' + Buffer.from('sample:blue').toBase64() })
  await writeFile(file, line + ':username=sample\n' + line + ':_password=wrong-format')
  await expect(signIns(registries)).rejects.toThrow('Check your npm sign-in for packages.example.org.')
  await symlink('config', file + '.link')
  vi.stubEnv('npm_config_userconfig', file + '.link')
  await expect(signIns(registries)).rejects.toThrow('without links')
})

test('checks what was unpacked, including what an alias needs and entries marked optional', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'ink-'))
  const folder = await realpath(temp.path)
  const path = 'node_modules/palette'
  const version = '1.2.0'
  const match = { version, name: 'paint', optionalDependencies: { ink: '*' }, peerDependencies: { base: '^1' } }
  const lock: Lock = { lockfileVersion: 3, packages: { [path]: match } }
  const signal = AbortSignal.timeout(5000)
  const check = () => checkInstalled(folder, lock, signal)
  await expect(check()).rejects.toThrow(/palette/)
  lock.packages[path] = { ...match, optional: true }
  await expect(check()).resolves.toBeUndefined()
  await mkdir(join(folder, path), { recursive: true })
  await writeFile(join(folder, path, 'index.js'), 'partial')
  await expect(check()).rejects.toThrow(/palette/)
  const put = (extra: object) => writeFile(join(folder, path, 'package.json'), JSON.stringify({ ...match, ...extra }))
  await put({ dependencies: { ink: '^2' } })
  await expect(check()).resolves.toBeUndefined()
  for (const fields of [{ name: 'other' }, { version: '1.3.0' }, { dependencies: { mix: '^2' } }, { optionalDependencies: {} }, { peerDependencies: {} }]) {
    await put(fields)
    await expect(check()).rejects.toThrow(/palette/)
  }
  await mkdir(join(folder, path, 'node_modules/@ink/base'), { recursive: true })
  await expect(tree(folder, signal, { lock })).rejects.toThrow(/missing.*@ink\/base/)
})

test('counts the whole tree and refuses hard links before copying their contents', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'ink-'))
  const folder = await realpath(temp.path)
  const large = join(folder, 'roll')
  await writeFile(large, '')
  await truncate(large, limits.bytes)
  await writeFile(join(folder, 'extra'), 'a')
  const signal = AbortSignal.timeout(5000)
  await expect(tree(folder, signal)).rejects.toThrow(/too large/)
  await truncate(large, 0)
  await link(large, join(folder, 'copy'))
  await expect(tree(folder, signal)).rejects.toThrow(/without links/)
})
