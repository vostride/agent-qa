import { mkdir, mkdtempDisposable, rename, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { Asked } from '@vostride/protocol/cases'
import { startRun } from '../store.ts'
import { acceptPromises, sources } from '../sources.ts'

async function builds() {
  const { path, remove } = await mkdtempDisposable(join(tmpdir(), 'catalog-'))
  const before = join(path, 'old')
  const after = join(path, 'new')
  const previous = join(path, 'last')
  for (const folder of [before, after, previous]) await mkdir(folder)
  const controller = new AbortController()
  const messages = [{ run: '1', from: 'message' as const, words: '' }]
  return { path, before, after, previous, messages, signal: controller.signal, controller, [Symbol.asyncDispose]: remove }
}

test('read the numbered files of the saved builds even if the original changes', async () => {
  await using made = await builds()
  await writeFile(join(made.before, 'README.md'), 'Hello.\n')
  await writeFile(join(made.after, 'README.md'), 'Hello.\r\nThe index lists books.\r\n')
  await mkdir(join(made.after, 'app'))
  await writeFile(join(made.after, 'app/books.js'), 'list([1])\nlist([2])\n')
  const input = Asked.parse({
    version: 1, before: 'old', after: 'new', message: '',
    recipe: { image: 'node:24', start: ['node', 'app/books.js'], ready: 'Listening on {port}' },
  })
  const saved = await startRun(made.path, JSON.stringify(input), made, made.signal)
  const files = await sources({
    before: join(saved.folder, saved.builds.before.folder), after: join(saved.folder, saved.builds.after.folder),
    messages: made.messages, signal: made.signal,
  })
  await writeFile(join(made.after, 'README.md'), 'Unrelated edits.')
  expect(files.files({ build: 'before' })).toBe('README.md\n')
  expect(files.files({ build: 'after' })).toBe('README.md\napp/books.js\n')
  expect(files.files({ build: 'after', offset: 10 })).toBe('app/books.js\n')
  expect(await files.source({ build: 'after', search: '([' })).toBe('app/books.js:1\tlist([1])\napp/books.js:2\tlist([2])\n')
  expect(await files.source({ build: 'after', file: 'README.md', line: 2 })).toBe('2\tThe index lists books.\n')
  expect(await files.source({ build: 'after', file: 'app/books.js', through: 1, search: 'list' })).toBe('1\tlist([1])\n')
  expect((await files.initial()).readme).toEqual([
    { build: 'before', text: '1\tHello.\n' },
    { build: 'after', text: '1\tHello.\n2\tThe index lists books.\n' },
  ])
  await expect(files.source({ build: 'after', file: 'README.md', line: 2, through: 1 })).rejects.toThrow(/range/)
  await expect(files.source({ build: 'after' })).rejects.toThrow(/file or text/)
  await expect(files.diff({ since: 'previous' })).rejects.toThrow(/fix/)
})

test('the two comparisons have different starting points and neither includes a host path', async () => {
  await using made = await builds()
  const name = 'summary.js'
  await writeFile(join(made.before, name), 'count()\norder()\n')
  await writeFile(join(made.previous, name), 'count()\nsortBooks()\n')
  await writeFile(join(made.after, name), 'count()\nsortAll()\n')
  await writeFile(join(made.before, 'removed'), 'previous\n')
  await writeFile(join(made.after, 'added'), 'new\n')
  await writeFile(join(made.after, 'empty'), '')
  await writeFile(join(made.after, 'image'), Uint8Array.of(0, 1, 2, 3))
  const files = await sources(made)
  const all = await files.diff()
  expect(all).toContain('@@ -2,1 +2,1 @@\n-order()\n+sortAll()')
  expect(all).toContain('--- /dev/null\n+++ b/added')
  expect(all).toContain('--- a/removed\n+++ /dev/null')
  expect(all).toContain('diff --git a/empty b/empty')
  expect(all).toContain('Binary or large files differ')
  expect(all).not.toContain(made.path)
  expect(all).not.toContain('sortBooks')
  expect(await files.diff({ file: name, since: 'previous' })).toContain('-sortBooks()\n+sortAll()')
  expect(await files.diff({ file: name })).not.toContain('removed')
  await expect(files.source({ build: 'after', file: 'image' })).rejects.toThrow(/text file/)
})

test('only regular files of the chosen build are available to listing, search, diff and quotes', async () => {
  await using made = await builds()
  await writeFile(join(made.before, 'somewhere'), 'outside')
  await mkdir(join(made.after, '.git'))
  await writeFile(join(made.after, '.git/data'), 'outside')
  await mkdir(join(made.after, 'checks/runs/1/builds'), { recursive: true })
  await writeFile(join(made.after, 'checks/runs/1/asked.json'), 'outside')
  await symlink('../old', join(made.after, 'alias'))
  await symlink('../old/somewhere', join(made.after, 'shortcut'))
  await writeFile(join(made.after, 'one'), 'readable')
  const files = await sources(made)
  expect(files.files({ build: 'after' })).toBe('one\n')
  expect(await files.source({ build: 'after', search: 'outside' })).toBe('')
  expect(await files.diff({ since: 'previous' })).not.toContain('outside')
  for (const file of ['../old/somewhere', 'checks/runs/1/asked.json', 'alias/somewhere', 'shortcut', '.git/data', './one', join(made.after, 'one')]) {
    await expect(files.source({ build: 'after', file })).rejects.toThrow(/listed/)
    await expect(files.diff({ file })).rejects.toThrow(/listed/)
    await expect(files.verify({ from: 'after', file, line: 1, through: 1, words: 'outside' })).rejects.toThrow(/listed|relative/)
  }
  await expect(files.source({ build: 'previous' as 'before', file: 'one' })).rejects.toThrow(/before or after/)
})

test('an app may have a folder called runs', async () => {
  await using made = await builds()
  for (const [folder, count] of [[made.before, 10], [made.after, 5]] as const) {
    await mkdir(join(folder, 'pages/runs'), { recursive: true })
    await writeFile(join(folder, 'pages/runs/list.js'), `newest(${count})\n`)
  }
  const files = await sources(made)
  expect(files.files({ build: 'after' })).toBe('pages/runs/list.js\n')
  expect(await files.diff()).toContain('-newest(10)\n+newest(5)')
})

test('the comparison names hidden files and links that changed but shows nothing of them', async () => {
  await using made = await builds()
  for (const [folder, secret, version] of [[made.before, 'token-1', 'v1'], [made.after, 'token-2', 'v2'], [made.previous, 'token-2', 'v2']] as const) {
    await mkdir(join(folder, '.output/server'), { recursive: true })
    await writeFile(join(folder, '.output/server/index.js'), secret)
    await writeFile(join(folder, '.output/server/page.js'), secret)
    await writeFile(join(folder, '.settings'), 'same')
    await writeFile(join(folder, '.DS_Store'), Math.random().toString())
    await symlink(version, join(folder, 'current'))
  }
  const files = await sources(made)
  const notice = 'Hidden files or links differ. Their contents are not shown.\n'
  expect(await files.diff()).toBe(`diff --git a/.output b/.output\n${notice}diff --git a/current b/current\n${notice}`)
  expect(await files.diff({ since: 'previous' })).toBe('')
  expect(files.files({ build: 'after' })).toBe('')
  await expect(files.diff({ file: '.settings' })).rejects.toThrow(/listed/)
})

test('changed skills and extensions are one line, and only the last reader hears what they are', async () => {
  await using made = await builds()
  const write = async (folder: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(folder, name)), { recursive: true })
      await writeFile(join(folder, name), text)
    }
  }
  const skills = (text: string) => ({ '.agents/skills/lend/SKILL.md': text, '.skills/print/SKILL.md': text, '.skills/print/sizes.md': text })
  const till = (text: string) => ({ '.vostride/extensions/clock.ts': text, 'shop/.claude/skills/sell/SKILL.md': text })
  const app = (text: string) => ({
    '.github/workflows/test.yml': text, 'public/.well-known/skills/lend/SKILL.md': text,
    '.vostride/README.md': 'Each book has a cover.', 'app.js': 'start()', 'skills/give/SKILL.md': 'Give a book',
  })
  await write(made.before, { ...app('old'), ...skills('old'), ...till('old') })
  await write(made.previous, { ...app('new'), ...skills('new'), ...till('old') })
  await write(made.after, { ...app('new'), ...skills('new'), ...till('new') })
  for (const build of [made.before, made.previous, made.after]) {
    await mkdir(join(build, 'desk/.claude'), { recursive: true })
    await symlink('../../.skills', join(build, 'desk/.claude/skills'))
  }
  // What the site publishes is part of the app, and a change can't make it a skill with a link of its own.
  await mkdir(join(made.after, '.claude'))
  await symlink('../public/.well-known/skills', join(made.after, '.claude/skills'))

  const files = await sources(made)
  const line = 'Files for testing differ. They are no part of the app.\n'
  const named = (places: string) => `Skills or extensions for testing differ in ${places}. They are no part of the app.\n`
  const hidden = ['.github', 'public/.well-known']
    .map(name => `diff --git a/${name} b/${name}\nHidden files or links differ. Their contents are not shown.\n`).join('')
  expect(await files.diff()).toBe(line + hidden)
  expect((await files.initial()).diff).toBe(line + hidden)
  expect(await files.diff({ since: 'previous' })).toBe(line)
  const all = named('.agents/skills, .claude/skills, .skills, .vostride, shop/.claude/skills')
  expect(await files.diff({ named: true })).toBe(all + hidden)
  expect(await files.diff({ named: true, offset: all.length })).toBe(hidden)
  expect(await files.diff({ named: true, since: 'previous' })).toBe(named('.claude/skills, .vostride, shop/.claude/skills'))
  expect(await files.diff({ named: true, file: 'app.js' })).toBe('')
  expect(files.files({ build: 'after' })).toBe('app.js\nskills/give/SKILL.md\n')
  const source = { from: 'before' as const, file: '.vostride/README.md', line: 1, through: 1, words: 'Each book has a cover.' }
  await expect(files.verify(source)).rejects.toThrow(/installed package.*outside .vostride/)
})

test.each([
  ['public/.well-known/skills', '.agents/skills', '../public/.well-known/skills', 'public/.well-known'],
  ['docs/.mintlify/skills', '.agents/skills', '../docs/.mintlify/skills', 'docs/.mintlify'],
  ['.agents/skills', 'public/.well-known/skills', '../../.agents/skills', 'public/.well-known'],
  ['.agents/skills', 'public/guide', '../.agents/skills', 'public/guide'],
] as const)('the site publishes %s through an existing link at %s', async (folder, link, target, published) => {
  await using made = await builds()
  for (const [build, text] of [[made.before, 'Borrow one.'], [made.previous, 'Borrow two.'], [made.after, 'Borrow three.']] as const) {
    await mkdir(join(build, folder, 'lend'), { recursive: true })
    await writeFile(join(build, folder, 'lend/SKILL.md'), text)
    await mkdir(dirname(join(build, link)), { recursive: true })
    await symlink(target, join(build, link))
  }
  const files = await sources(made)
  const notice = `diff --git a/${published} b/${published}\nHidden files or links differ. Their contents are not shown.\n`
  expect((await files.initial()).diff).toBe(notice)
  expect(await files.diff({ named: true, since: 'previous' })).toBe(notice)
  expect(await files.source({ build: 'after', search: 'Borrow' })).toBe('')
})

test('a link in a skill cannot hide changes to other files the site publishes', async () => {
  await using made = await builds()
  for (const [build, text] of [[made.before, '[]'], [made.after, '[{}]']] as const) {
    await mkdir(join(build, 'public/.well-known'), { recursive: true })
    await writeFile(join(build, 'public/.well-known/assetlinks.json'), text)
    await mkdir(join(build, '.agents/skills/lend'), { recursive: true })
    await writeFile(join(build, '.agents/skills/lend/SKILL.md'), 'Check the links.')
    await symlink('../../../public/.well-known', join(build, '.agents/skills/lend/references'))
  }
  const files = await sources(made)
  expect(await files.diff()).toContain('diff --git a/public/.well-known b/public/.well-known\nHidden files or links differ.')
})

test('skills stay files for testing when node_modules links their whole package', async () => {
  await using made = await builds()
  for (const [build, text] of [[made.before, 'Lend a book.'], [made.after, 'Lend two books.']] as const) {
    for (const folder of ['desk/.claude/skills/lend', 'shelf/.skills/sort', 'shelf/.claude', 'node_modules/@library']) await mkdir(join(build, folder), { recursive: true })
    await writeFile(join(build, 'desk/.claude/skills/lend/SKILL.md'), text)
    await writeFile(join(build, 'shelf/.skills/sort/SKILL.md'), text)
    await symlink('../.skills', join(build, 'shelf/.claude/skills'))
    for (const name of ['desk', 'shelf']) await symlink('../../' + name, join(build, 'node_modules/@library', name))
  }
  const files = await sources(made)
  expect(await files.diff({ named: true })).toBe('Skills or extensions for testing differ in desk/.claude/skills, shelf/.skills. They are no part of the app.\n')
})

test('the files of the app come before its packages', async () => {
  await using made = await builds()
  for (const [folder, text] of [[made.before, 'old\n'], [made.after, 'new\n']] as const) {
    for (const path of ['node_modules/dates', 'parts/list/node_modules/dates', 'parts/list/page']) {
      await mkdir(join(folder, path), { recursive: true })
      await writeFile(join(folder, path, 'index.js'), text)
    }
    await writeFile(join(folder, 'start.js'), text)
  }
  const files = await sources(made)
  const names = ['parts/list/page/index.js', 'start.js', 'node_modules/dates/index.js', 'parts/list/node_modules/dates/index.js']
  expect(files.files({ build: 'after' }).trim().split('\n')).toEqual(names)
  expect((await files.source({ build: 'after', search: 'new' })).trim().split('\n')).toEqual(names.map(name => `${name}:1\tnew`))
  expect((await files.diff()).matchAll(/^diff --git a\/(\S+)/gm).map(match => match[1]).toArray()).toEqual(names)
})

test('large replies say where they stop and later lines are still addressable', async () => {
  await using made = await builds()
  const file = 'catalog.txt'
  await writeFile(join(made.after, file), 'a long line about a title\n'.repeat(4000) + 'last')
  const files = await sources(made)
  const start = (await files.initial()).diff
  expect(start.length).toBeLessThanOrEqual(60_000)
  expect(start.length).toBeGreaterThan(59_900)
  const diff = await files.diff()
  expect(diff.length).toBeLessThanOrEqual(25_000)
  expect(diff).toContain('shortened')
  const next = Number(/offset (\d+)/.exec(diff)![1])
  expect(await files.diff({ offset: next })).toMatch(/^.{0,26}\n\+a long line/)
  let offset = 0
  let complete = ''
  for (;;) {
    const text = await files.source({ build: 'after', file, offset })
    expect(text.length).toBeLessThanOrEqual(25_000)
    const marker = /\n… Result shortened. Continue with offset (\d+)\.\n$/.exec(text)
    complete += text.slice(0, marker?.index)
    if (!marker) break
    expect(Number(marker[1])).toBeGreaterThan(offset)
    offset = Number(marker[1])
  }
  expect(complete).toBe(Array.from({ length: 4000 }, (_, i) => `${i + 1}\ta long line about a title\n`).join('') + '4001\tlast\n')
  expect(await files.source({ build: 'after', file, line: 4001 })).toBe('4001\tlast\n')
  expect(await files.source({ build: 'after', search: 'last' })).toBe('catalog.txt:4001\tlast\n')
})

test('a directory replaced after listing cannot redirect a read into a different build', async () => {
  await using made = await builds()
  await mkdir(join(made.after, 'app'))
  await writeFile(join(made.after, 'app/title'), 'original')
  await writeFile(join(made.before, 'title'), 'elsewhere')
  const files = await sources(made)
  await rename(join(made.after, 'app'), join(made.after, 'saved'))
  await symlink('../old', join(made.after, 'app'))
  await expect(files.source({ build: 'after', file: 'app/title' })).rejects.toThrow(/saved build/)
})

test('an interruption also stops reads of already listed files', async () => {
  await using made = await builds()
  const files = await sources(made)
  made.controller.abort()
  await expect(files.diff()).rejects.toBe(made.signal.reason)
  await expect(files.source({ build: 'before', file: 'a' })).rejects.toBe(made.signal.reason)
  await expect(files.verify({ from: 'message', words: 'a' })).rejects.toBe(made.signal.reason)
  const exclusions = [{ says: 'a', reason: 'b', sources: [{ from: 'message' as const, words: 'a' }] }]
  await expect(acceptPromises(files, { writtenBy: 'session', entries: [], exclusions })).rejects.toBe(made.signal.reason)
  await expect(sources(made)).rejects.toBe(made.signal.reason)
})
