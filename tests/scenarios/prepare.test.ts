import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, readdir, readFile, readlink, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { expect, test, vi } from 'vitest'
import { parseAsked, type Asked } from '../../packages/protocol/src/cases.ts'
import { pair } from './prepare.ts'

const recipe: Asked['recipe'] = {
  image: 'node:24',
  start: ['node', 'menu.mjs', '{port}'],
  environment: { MENU_DAY: '2026-05-04' },
  ready: 'The menu is open',
  people: { Ada: '/guests/ada' },
  startData: { Soup: '3' },
}

const patches = {
  change: `From 1f0c3a7b9d2e4f6081a2b3c4d5e6f70819a2b3c4 Mon Sep 17 00:00:00 2001
From: Ada <ada@example.com>
Date: Mon, 4 May 2026 09:00:00 +0000
Subject: [PATCH 1/2] [menu] Raise all prices, because the =?UTF-8?q?caf=C3=A9?=
 pays more for its flour

Flour costs more than last year.
Nobody has told the guests.

The menu says it now.
---
 menu.txt | 4 ++--
 note.txt | 1 +
 2 files changed, 3 insertions(+), 2 deletions(-)
 create mode 100644 note.txt

diff --git a/menu.txt b/menu.txt
index 1f0c3a7..2a1b4c8 100644
--- a/menu.txt
+++ b/menu.txt
@@ -1,3 +1,3 @@
-Tea 2
-Cake 3
+Tea 3
+Cake 4
 Soup 5
diff --git a/note.txt b/note.txt
new file mode 100644
index 0000000..3b2c5d9
--- /dev/null
+++ b/note.txt
@@ -0,0 +1 @@
+Prices are new.${'  '}
`,
  fix: `From 4c3d6e0a4c3d6e0a4c3d6e0a4c3d6e0a4c3d6e0a Mon Sep 17 00:00:00 2001
From: Ada <ada@example.com>
Date: Tue, 5 May 2026 09:00:00 +0000
Subject: [PATCH] Raise the soup, too

---
 menu.txt | 2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)

diff --git a/menu.txt b/menu.txt
index 2a1b4c8..5d4e7f1 100644
--- a/menu.txt
+++ b/menu.txt
@@ -1,3 +1,3 @@
 Tea 3
 Cake 4
-Soup 5
+Soup 6
`,
  otherFix: `This one gives the guests something for it.

--- a/menu.txt
+++ b/menu.txt
@@ -1,3 +1,3 @@
 Tea 3
 Cake 4
-Soup 5
+Soup 6, with bread
`,
}

const old = { 'menu.txt': 'Tea 2\nCake 3\nSoup 5\n', 'today.txt': '-> menu.txt' }
const raised = (soup: string) => ({ 'menu.txt': `Tea 3\nCake 4\n${soup}\n`, 'note.txt': 'Prices are new.  \n', 'today.txt': '-> menu.txt' })

async function cafe() {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'vostride-'))
  const [base, temporary] = [join(path, 'cafe'), join(path, 'temporary')]
  const [change, fix, otherFix] = [join(path, 'change.patch'), join(path, 'fix.patch'), join(path, 'other-fix.patch')]
  await mkdir(base)
  await mkdir(temporary)
  await writeFile(join(base, 'menu.txt'), old['menu.txt'])
  await symlink('menu.txt', join(base, 'today.txt'))
  await writeFile(change, patches.change)
  await writeFile(fix, patches.fix)
  await writeFile(otherFix, patches.otherFix)
  vi.stubEnv('TMPDIR', temporary)
  return {
    ...{ path, base, temporary, change, fix, otherFix },
    async [Symbol.asyncDispose]() {
      vi.unstubAllEnvs()
      await remove()
    },
  }
}

async function tree(folder: string) {
  const files: Record<string, string> = {}
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    files[relative(folder, path)] = entry.isSymbolicLink() ? `-> ${await readlink(path)}` : await readFile(path, 'utf8')
  }
  return files
}

test('a change and two fixes for it become three pairs, and none knows of another', async () => {
  await using made = await cafe()
  const { path, base, change, fix, otherFix } = made
  const earlier = join(path, 'runs/7')
  await using changed = await pair({ base, change, recipe })
  await using fixed = await pair({ base, change, fix, recipe, earlier })
  await using fixedOtherwise = await pair({ base, change, fix: otherFix, recipe, earlier, request: 'Raise every price.', accessibility: 'error' })
  await writeFile(join(base, 'menu.txt'), 'Closed\n')

  const message = '[menu] Raise all prices, because the café pays more for its flour\n\nFlour costs more than last year.\nNobody has told the guests.\n\nThe menu says it now.'
  for (const [{ file, before, after }, build, input] of [
    [changed, raised('Soup 5'), { message }],
    [fixed, raised('Soup 6'), { message: 'Raise the soup, too', earlier: '../../runs/7' }],
    [fixedOtherwise, raised('Soup 6, with bread'), { message: '', earlier: '../../runs/7', request: 'Raise every price.', accessibility: 'error' }],
  ] as const) {
    const folder = dirname(file)
    expect([before, after]).toEqual([join(folder, 'before'), join(folder, 'after')])
    expect((await readdir(folder)).toSorted()).toEqual(['after', 'before', 'check.json'])
    expect([await tree(before), await tree(after)]).toEqual([old, build])
    const all = { version: 1, before: 'before', after: 'after', recipe, accessibility: 'warning', decisions: [], cases: [], ...input }
    expect(parseAsked(await readFile(file, 'utf8'))).toEqual(all)
  }
})

test('a link to the app does not let a patch change the original', async () => {
  await using made = await cafe()
  const base = join(made.path, 'current')
  await symlink(made.base, base)
  await using changed = await pair({ base, change: made.change, recipe })
  expect(await tree(made.base)).toEqual(old)
  await writeFile(join(made.base, 'menu.txt'), 'Closed\n')
  expect(await tree(changed.before)).toEqual(old)
  expect(await tree(changed.after)).toEqual(raised('Soup 5'))
})

test('the app’s Git history and settings stay out of both builds', async () => {
  await using made = await cafe()
  execFileSync('git', ['init', '--quiet', made.base])
  execFileSync('git', ['-C', made.base, 'config', '--local', 'apply.whitespace', 'fix'])
  await using changed = await pair({ base: made.base, change: made.change, recipe })
  expect(await readFile(join(changed.after, 'note.txt'), 'utf8')).toBe('Prices are new.  \n')
  for (const folder of [changed.before, changed.after]) expect(await readdir(folder)).not.toContain('.git')
})

test('reusing a recipe cannot bring along the previous paths, message, cases or expected result', async () => {
  await using made = await cafe()
  const saved = { recipe, before: 'first', after: 'second', message: 'The soup is free', cases: [], expected: 'broken' }
  await using changed = await pair({ base: made.base, change: made.change, ...saved })
  expect(JSON.parse(await readFile(changed.file, 'utf8'))).toEqual({
    version: 1, before: 'before', after: 'after', recipe, message: expect.stringMatching(/^\[menu\] Raise all prices/),
  })
})

test('a repository around the folder and personal settings of Git change nothing', async () => {
  await using made = await cafe()
  execFileSync('git', ['init', '--quiet', made.path])
  await writeFile(join(made.path, '.gitconfig'), '[apply]\n\twhitespace = fix\n')
  vi.stubEnv('HOME', made.path)
  await using changed = await pair({ base: made.base, change: made.change, recipe })
  expect(await tree(changed.after)).toEqual(raised('Soup 5'))
})

test.each([
  ['change', 'fix', undefined],
  ['fix', 'change', 'change'],
] as const)('a %s that does not fit its build is an error, and nothing stays behind', async (_name, change, fix) => {
  await using made = await cafe()
  const preparing = pair({ base: made.base, change: made[change], fix: fix && made[fix], recipe })
  await expect(preparing).rejects.toThrow(/git apply .*\.patch\n.*menu\.txt: patch does not apply/s)
  expect(await readdir(made.temporary)).toEqual([])
})
