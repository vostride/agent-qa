import { hash } from 'node:crypto'
import { mkdir, mkdtempDisposable, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { checkAdded, checkLock, readPackages } from './lock.ts'

const registry = 'https://registry.npmjs.org/'
const scoped = 'https://packages.example.org/print/'
const print = 'node_modules/@press/print'
const dye = 'node_modules/dye'
const nested = print + '/' + dye
const sdk = 'node_modules/@vostride/sdk'

function archive(name: string, version: string, from = registry) {
  const resolved = from + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz'
  return { version, resolved, integrity: 'sha512-' + hash('sha512', resolved, 'base64') }
}

function palette() {
  const root = {
    dependencies: { '@press/print': '1.0.0', dye: '1.1.0', '@press/mix': 'file:added/@press/mix', paper: 'file:added/paper' },
    devDependencies: { '@types/node': '26.0.0' }, workspaces: ['sdk'],
  }
  const added = { '@press/mix': 'https://git.example.org/art/paint/tree/' + 'b'.repeat(40) + '/mix', paper: './paper' }
  const project = { manifest: { ...root, added }, registries: { registry, '@press:registry': scoped } }
  const packages: Record<string, Record<string, unknown>> = {
    '': structuredClone(root),
    [print]: { ...archive('@press/print', '1.0.0', scoped), dependencies: { dye: '^2.0.0' }, peerDependencies: { '@vostride/sdk': '^0.4.0' } },
    [nested]: archive('dye', '2.3.0'),
    [dye]: archive('dye', '1.1.0'),
    'node_modules/@types/node': { ...archive('@types/node', '26.0.0'), dev: true },
    'node_modules/@press/mix': { link: true, resolved: 'added/@press/mix' },
    'added/@press/mix': { version: '0.3.1', dependencies: { dye: '1.1.0' } },
    'node_modules/paper': { link: true, resolved: 'added/paper' },
    'added/paper': { version: '1.4.0', dependencies: { dye: '2.x' } },
    'added/paper/node_modules/dye': archive('dye', '2.3.0'),
    [sdk]: { link: true, resolved: 'sdk' }, sdk: { name: '@vostride/sdk', version: '0.4.0' },
  }
  return { project, lock: { lockfileVersion: 3, requires: true, packages }, packages }
}

test('reads an npm project with scoped packages, Git and local links, two versions and an SDK peer', async () => {
  await using app = await mkdtempDisposable(join(tmpdir(), 'palette-'))
  const { project, lock, packages } = palette()
  const files = join(app.path, '.vostride')
  const filename = join(files, 'package-lock.json')
  expect(await readPackages(app.path)).toBeUndefined()
  await mkdir(files)
  await mkdir(join(app.path, 'paper'))
  const paper = join(app.path, 'paper/package.json')
  await writeFile(paper, JSON.stringify({ name: 'paper', ...packages['added/paper'], devDependencies: { pen: '*' } }))
  await writeFile(join(files, 'package.json'), JSON.stringify(project.manifest))
  await writeFile(join(files, '.npmrc'), '@press:registry=' + scoped)
  await expect(readPackages(app.path)).rejects.toThrow(/package-lock\.json.*missing.*pnpm extension update/)
  await writeFile(filename, JSON.stringify(lock))
  expect(await readPackages(app.path)).toEqual({ ...project, lock })
  await writeFile(paper, JSON.stringify({ name: 'paper', ...packages['added/paper'], vostride: { skills: ['../outside'] } }))
  await expect(readPackages(app.path)).rejects.toThrow(/ paper\/package\.json under vostride\.skills/)
  await writeFile(paper, '<<<<<<< private')
  await expect(readPackages(app.path)).rejects.toThrow(/^paper\/package\.json needs a JSON object\.$/)
  await writeFile(paper, JSON.stringify({ name: 'paper', version: '1.4.0', dependencies: { dye: '3.x' } }))
  await expect(readPackages(app.path)).rejects.toThrow(/package-lock\.json.*paper.*dependencies.*pnpm extension update/)

  delete packages[nested]!.integrity
  await writeFile(filename, JSON.stringify(lock))
  await expect(readPackages(app.path)).rejects.toThrow(/package-lock\.json.*checksum for dye/)
  await writeFile(filename, '<<<<<<< private')
  await expect(readPackages(app.path)).rejects.toThrow(/^\.vostride\/package-lock\.json needs a JSON object\.$/)
})

test('catches a file link whose dependency list was dropped while updating without the source', () => {
  const { project, lock, packages } = palette()
  const source = packages['added/@press/mix']!
  packages['added/@press/mix'] = {}
  const checked = checkLock(project, lock)
  expect(() => checkAdded(checked, '@press/mix', source)).toThrow(/package-lock\.json.*@press\/mix.*pnpm extension update/)
  expect(() => checkAdded(checked, '@press/mix', { name: '@press/mix' })).not.toThrow()
})

test('never reads the lock or the project files through links', async () => {
  await using app = await mkdtempDisposable(join(tmpdir(), 'palette-'))
  const files = join(app.path, '.vostride')
  await mkdir(files)
  await symlink('../missing', join(files, 'package-lock.json'))
  await expect(readPackages(app.path)).rejects.toThrow(/without links.*package-lock\.json/)
  await mkdir(join(app.path, 'other'))
  await symlink('../.vostride', join(app.path, 'other/.vostride'))
  await expect(readPackages(join(app.path, 'other'))).rejects.toThrow(/without links/)
})

test('refuses old locks, changed lists, missing packages and paths outside the dependency tree', () => {
  const { project, lock, packages } = palette()
  for (const value of [null, { ...lock, lockfileVersion: 1 }, { ...lock, packages: null }, { ...lock, dependencies: {} }]) {
    expect(() => checkLock(project, value)).toThrow(/package-lock\.json.*lockfileVersion 3/)
  }
  for (const changed of [
    { '': { ...packages[''], dependencies: {} } }, { '': { ...packages[''], devDependencies: {} } },
    { [dye]: archive('dye', '2.3.0') }, { [dye]: null }, { 'node_modules/unused': archive('unused', '1.0.0') },
    { 'node_modules/../other': {} }, { 'node_modules/paper/node_modules/dye': archive('dye', '1.0.0') },
    { 'added/missing': {} }, { [print]: { ...packages[print], dependencies: { '../out': '*' } } },
  ]) {
    expect(() => checkLock(project, { ...lock, packages: { ...packages, ...changed } })).toThrow(/package-lock\.json.*pnpm extension update/)
  }
  delete packages[dye]
  expect(() => checkLock(project, lock)).toThrow(/missing.*dye.*pnpm extension update/)
})

test('a checksum must identify one file, and an address must lead to the registry of its scope', () => {
  for (const fields of [
    { integrity: '' }, { integrity: 'sha512-bad' }, { integrity: 'sha1-' + 'a'.repeat(28) },
    { integrity: archive('extra', '1.0.0').integrity + ' ' + archive('dye', '1.1.0').integrity },
    { resolved: null }, { resolved: 'added/paper' }, { resolved: registry + '@press/print/-/print-1.0.0.tgz' },
    { resolved: 'https://packages.example.org.other.example.org/print/@press/print/-/print-1.0.0.tgz' },
    { resolved: 'https://packages.example.org:private@other.example.org/print/@press/print/-/print-1.0.0.tgz' },
    { resolved: undefined, _resolved: 'https://other.example.org/private.tgz' }, { _hasShrinkwrap: true },
    { name: '@press/ink' }, { version: '^1.0.0' }, { dependencies: { dye: 'file:outside' } },
  ]) {
    const { project, lock, packages } = palette()
    Object.assign(packages[print]!, fields)
    const check = () => checkLock(project, lock)
    expect(check).toThrow(/package-lock\.json/)
    expect(check).not.toThrow(/private/)
  }
})

test('leaves out an address that only the registry can judge, so that npm asks for this name and version', () => {
  for (const file of [
    'download/@press/print/1.0.0/' + 'c'.repeat(64), '../api/v4/projects/7/packages/npm/@press/print/-/@press/print-1.0.0.tgz',
    '@press%2fprint/-/print-1.0.0.tgz', '@press/ink/-/ink-1.0.0.tgz',
  ]) {
    const { project, lock, packages } = palette()
    const expected = structuredClone(lock)
    delete expected.packages[print]!.resolved
    packages[print]!.resolved = scoped + file
    const checked = checkLock(project, lock)
    expect(checked).toEqual(expected)
    expect(checkLock(project, checked)).toEqual(expected)
  }
})

test('lets npm follow this lock and no other list of versions that a package brings along', () => {
  const { project, lock, packages } = palette()
  const expected = structuredClone(lock)
  for (const path of [print, nested, 'added/paper']) packages[path]!.hasShrinkwrap = true
  expect(checkLock(project, lock)).toEqual(expected)
})

test('only the SDK workspace and each matching added source can be linked', () => {
  for (const change of [
    { [sdk]: archive('@vostride/sdk', '0.4.0') }, { sdk: { name: 'other' } },
    { [sdk]: { link: true, resolved: 'added/paper' } }, { [dye]: { link: true, resolved: 'sdk' } },
    { 'node_modules/paper': { link: true, resolved: '../paper' } }, { 'added/paper': { link: true, resolved: 'sdk' } },
    { 'node_modules/@press/mix': { link: true, resolved: 'added/paper' } },
    { 'added/@press/mix': { name: 'other' } },
  ]) {
    const { project, lock, packages } = palette()
    Object.assign(packages, change)
    expect(() => checkLock(project, lock)).toThrow(/package-lock\.json.*(link|source)/)
  }
})

test('optional peer metadata cannot make an unrelated dependency disappear', () => {
  const { project, lock, packages } = palette()
  packages['']!.peerDependenciesMeta = { '@types/node': { optional: true } }
  delete packages['node_modules/@types/node']
  expect(() => checkLock(project, lock)).toThrow(/missing.*@types\/node/)
})

test('a package without a checksum must be bundled and named by its checked parent', () => {
  const { project, lock, packages } = palette()
  packages[nested] = { version: '2.3.0', inBundle: true }
  for (const list of [undefined, 'dye', true, ['brush']]) {
    packages[print]!.bundleDependencies = list
    expect(() => checkLock(project, lock)).toThrow(/package-lock\.json.*(brings dye along|inBundle)/)
  }
  packages[print]!.bundleDependencies = ['dye']
  expect(() => checkLock(project, lock)).not.toThrow()
  packages[nested]!.resolved = archive('dye', '2.3.0').resolved
  expect(() => checkLock(project, lock)).toThrow(/brings dye along, without a separate download/)
  delete packages[nested]!.resolved
  const { integrity } = packages[print]!
  delete packages[print]!.integrity
  expect(() => checkLock(project, lock)).toThrow(/checksum for @press\/print/)
  // The checksum of an archive covers what it brings along. A linked folder has none.
  Object.assign(packages[print]!, { integrity })
  Object.assign(packages['added/paper']!, { bundleDependencies: ['dye'] })
  packages['added/paper/node_modules/dye'] = { version: '2.3.0', inBundle: true }
  expect(() => checkLock(project, lock)).toThrow(/checksum that brings dye along/)
})

test('lists all that comes in an archive, because npm fetches the rest without a checksum', () => {
  // dye comes with print and brings pigment and powder. brush is a download of its own and uses the same pigment.
  function bundle() {
    const { project, lock, packages } = palette()
    Object.assign(packages[print]!, { dependencies: { brush: '^1.0.0', dye: '^2.0.0' }, bundleDependencies: ['dye'] })
    Object.assign(packages, {
      [print + '/node_modules/brush']: { ...archive('brush', '1.0.0'), dependencies: { pigment: '^1.0.0' } },
      [nested]: { version: '2.3.0', inBundle: true, dependencies: { pigment: '^1.0.0' } },
      [print + '/node_modules/pigment']: { version: '1.2.0', inBundle: true, dependencies: { powder: '^3.0.0' } },
      [print + '/node_modules/pigment/node_modules/powder']: { version: '3.1.0', inBundle: true, dependencies: { pigment: '*' } },
    })
    return { project, lock, packages }
  }
  const { project, lock, packages } = bundle()
  const expected = structuredClone(lock)
  expected.packages[print]!.bundleDependencies = ['dye', 'pigment']
  expect(checkLock(project, lock)).toEqual(expected)
  // Now only brush asks for pigment, and nothing in the archive does.
  Object.assign(packages[nested]!, { dependencies: {} })
  packages[print]!.bundleDependencies = ['dye']
  expect(() => checkLock(project, lock)).toThrow(/wrongly marked inBundle.*pnpm extension update/)
})

test('follows hoisted dependencies, declared aliases and cycles without adding missing optional peers', () => {
  const { project, lock, packages } = palette()
  Object.assign(packages[print]!, {
    dependencies: { dye: '2.x', tint: 'npm:dye@1.1.0' },
    optionalDependencies: { panel: '^3.1.0' },
    peerDependencies: { cloth: '*' }, peerDependenciesMeta: { cloth: { optional: true } },
  })
  packages['node_modules/tint'] = { ...archive('dye', '1.1.0'), name: 'dye' }
  packages[nested]!.dependencies = { '@press/print': '^1' }
  expect(checkLock(project, lock)).toEqual(lock)
  packages[print]!.dependencies = { dye: '2.x', tint: '1.1.0' }
  expect(() => checkLock(project, lock)).toThrow(/another package/)
})
