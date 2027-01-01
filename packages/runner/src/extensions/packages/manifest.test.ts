import { mkdir, mkdtempDisposable, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { readManifest, readPackage } from './manifest.ts'

async function studio() {
  const temp = await mkdtempDisposable(join(tmpdir(), 'studio-'))
  const folder = await realpath(temp.path)
  const project = join(folder, '.vostride')
  await mkdir(project)
  await mkdir(join(folder, 'tools'))
  const put = (manifest: unknown) => writeFile(join(project, 'package.json'), JSON.stringify(manifest))
  return { folder, project, put, [Symbol.asyncDispose]: temp.remove }
}

test('names only exact versions and keeps the source of each file dependency', async () => {
  await using app = await studio()
  const manifest = {
    dependencies: { '@press/stamps': '1.0.0-rc.1+abc', InkWell: '0.9.4', stencil: 'file:added/stencil', tools: 'file:added/tools' },
    added: { stencil: 'https://git.example.org/print/design/tree/' + 'b'.repeat(40) + '/lib/stencil', tools: './tools' },
  }
  await app.put(manifest)
  await writeFile(join(app.project, '.npmrc'), '# Downloads\r\nregistry = https://npm.example.org/store\r\n; Ink\n@press:registry=https://ink.example.org/')
  expect(await readManifest(app.folder)).toEqual({
    manifest, registries: { registry: 'https://npm.example.org/store/', '@press:registry': 'https://ink.example.org/' },
  })
})

test('refuses invalid package names, floating versions and sources without a matching dependency', async () => {
  await using app = await studio()
  for (const name of [
    '../tint', 't..int', '@../tint', '@draw', 'pen/ink', '_ink', 'bad\nline', 'a'.repeat(215),
    'node_modules', 'Node_Modules', 'favicon.ico', 'FAVICON.ICO',
  ]) {
    await app.put({ dependencies: { [name]: '1.2.3' } })
    await expect(readManifest(app.folder)).rejects.toThrow(/npm package names.*package\.json/)
  }
  for (const source of ['*', 'latest', 'v1.0.0', '^2.0.0', '01.0.0', '1.0.0-01', '1.0.0+.', 'npm:pen@1.0.0', 'file:added/ink']) {
    await app.put({ dependencies: { ink: source } })
    await expect(readManifest(app.folder)).rejects.toThrow(/package\.json.*exact version/)
  }
  for (const manifest of [
    { dependencies: null }, { devDependencies: { ink: '*' } }, { workspaces: ['added/*'] },
    { dependencies: { ink: 'file:added/pen' }, added: { ink: './tools' } },
    { dependencies: { ink: '1.2.3' }, added: { ink: './tools' } },
    { added: { tools: './tools' } }, { overrides: { ink: 'file:../ink' } },
  ]) {
    await app.put(manifest)
    await expect(readManifest(app.folder)).rejects.toThrow(/package\.json/)
  }
})

test('keeps local folders in the project and requires a full Git commit without credentials', async () => {
  await using app = await studio()
  await symlink('tools', join(app.folder, 'alias'))
  const repo = 'https://git.example.org/paint/kit/tree/'
  const commit = 'c'.repeat(40)
  for (const source of [
    './alias', './absent', './tools/../tools', './..', '/tools', '.\\tools', repo + 'main', repo + commit.slice(0, 12),
    repo + commit + '/../../tools', repo + commit + '/%2e%2e/tools', repo + commit + '?copy=1', repo + 'main/tree/' + commit,
    repo.replace('https://', 'https://user:private@') + commit,
  ]) {
    await app.put({ dependencies: { ink: 'file:added/ink' }, added: { ink: source } })
    await expect(readManifest(app.folder)).rejects.toThrow(/package\.json/)
    await expect(readManifest(app.folder)).rejects.not.toThrow(/private/)
  }
})

test('reports a setting by name without quoting credentials, input or parser errors', async () => {
  await using app = await studio()
  await app.put({})
  for (const [setting, option] of [
    ['//example.org/team/:_authToken=confidential', '_authToken'],
    ['registry=https://example.org/\rgit=confidential', 'git'],
    ['proxy=https://user:confidential@example.org/', 'proxy'],
    ['registry=https://user:confidential@example.org/', 'HTTPS'],
    ['@press:registry=https://example.org/?key=confidential', 'HTTPS'],
    ['registry=https://example.org/${confidential}', 'HTTPS'],
    ['confidential', 'registries'],
  ] as const) {
    await writeFile(join(app.project, '.npmrc'), setting)
    const result = readManifest(app.folder)
    await expect(result).rejects.toThrow(/\.vostride\/\.npmrc line/)
    await expect(result).rejects.toThrow(option)
    await expect(result).rejects.not.toThrow(/confidential/)
  }
  await writeFile(join(app.project, 'package.json'), 'confidential')
  await expect(readManifest(app.folder)).rejects.toThrow(/^\.vostride\/package\.json needs a JSON object\.$/)
})

test.each(['package.json', '.npmrc'])('refuses a link even to another file in this project for %s', async file => {
  await using app = await studio()
  await writeFile(join(app.folder, 'copy'), file === 'package.json' ? '{}' : '')
  await symlink('../copy', join(app.project, file))
  await expect(readManifest(app.folder)).rejects.toThrow('without links for .vostride/' + file)
})

test('reads extension files and skill folders inside a package, allowing plain libraries too', async () => {
  await using app = await studio()
  await app.put({ name: 'canvas' })
  expect(await readPackage(app.folder, '.vostride')).toEqual({ manifest: { name: 'canvas' }, extensions: {}, skills: [] })
  const vostride = { extensions: { 'mix-2': './mix.ts' }, skills: ['./paint'] }
  await writeFile(join(app.project, 'mix.ts'), '')
  await mkdir(join(app.project, 'paint'))
  await app.put({ vostride })
  expect(await readPackage(app.folder, '.vostride')).toEqual({ manifest: { vostride }, ...vostride })

  await symlink('mix.ts', join(app.project, 'other.ts'))
  await symlink('paint', join(app.project, 'related'))
  for (const wrong of [
    { extensions: { mix: 'other.ts' } }, { extensions: { mix: './paint/../mix.ts' } },
    ...['MIX', 'mix-', '-mix', 'mix--2', 'mix_2', ''].map(name => ({ extensions: { [name]: './mix.ts' } })),
    { extensions: { mix: join(app.project, 'mix.ts') } }, { extensions: { mix: 'paint' } },
    { skills: ['related'] }, { skills: ['../tools'] }, { skills: 'paint' }, { skills: [false] },
  ]) {
    await app.put({ vostride: wrong })
    await expect(readPackage(app.folder, '.vostride')).rejects.toThrow(/ \.vostride\/package\.json under vostride\.(extensions|skills)/)
  }
  await expect(readPackage(app.folder, 'tools')).rejects.toThrow('tools/package.json is missing.')
})
