import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtempDisposable, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { projectOf, revision } from './git.ts'
import { readKey, saveKey } from './keys.ts'

async function repository() {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'library-'))
  const app = join(path, 'the app')
  await mkdir(app)
  const git = (...args: string[]) => execFileSync('git', ['-C', app, ...args], {
    encoding: 'utf8', stdio: 'pipe',
    env: { PATH: process.env.PATH, HOME: path, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim()
  for (const key of [
    'GITHUB_REF', 'GITHUB_SHA', 'GITHUB_EVENT_NAME', 'GITHUB_HEAD_REF', 'CI_COMMIT_BRANCH', 'CI_COMMIT_SHA',
    'CI_MERGE_REQUEST_IID', 'CI_MERGE_REQUEST_SOURCE_BRANCH_SHA', 'CI_PIPELINE_SOURCE', 'VOSTRIDE_BOOKS__BOT', 'XDG_CONFIG_HOME',
  ]) vi.stubEnv(key, undefined)
  vi.stubEnv('HOME', path)
  onTestFinished(() => { vi.unstubAllEnvs() })

  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Sam')
  git('config', 'user.email', 'sam@example.org')
  await mkdir(join(app, 'pages'))
  const file = join(app, 'pages', 'book.txt')
  await writeFile(file, 'Travel')
  git('add', '.')
  git('commit', '-qm', 'Add a book')
  const commit = git('rev-parse', 'HEAD')
  return { app, path, file, commit, git, [Symbol.asyncDispose]: remove }
}

test('a second worktree shares the key, a separate project beside it does not', async () => {
  await using made = await repository()
  const { app, path, git, commit } = made
  const other = join(path, 'other')
  git('worktree', 'add', '-q', '-b', 'edits', other)
  const project = await projectOf(join(app, 'pages'))
  expect(project).toBe(join(app, '.git'))
  expect(await projectOf(other)).toBe(project)
  const request = { project, extension: 'books', key: 'bot', origin: 'https://xn--bcher-kva.example' }
  const value = crypto.randomUUID()
  await saveKey({ ...request, value })
  expect(await readKey({ ...request, project: await projectOf(other) })).toEqual({ value, from: 'home' })
  expect(await revision(other)).toEqual({ main: false, branch: 'edits', commit })
  expect(await revision(app)).toEqual({ main: true, branch: 'main', commit })
  const checks = join(path, 'checks')
  await mkdir(checks)
  git('-C', checks, 'init', '-q', '-b', 'main')
  vi.stubEnv('GIT_DIR', join(app, '.git'))
  vi.stubEnv('GIT_WORK_TREE', app)
  expect(await readKey({ ...request, project: await projectOf(checks) })).toHaveProperty('problem')
  expect(await revision(checks)).toEqual({ main: false })
  vi.stubEnv('HOME', join(other, 'pages'))
  await expect(saveKey({ ...request, value })).rejects.toThrow('outside the project')
  expect(await readdir(join(other, 'pages'))).toEqual(['book.txt'])
})

test('a folder that only points to a repository gets neither its project nor its key', async () => {
  await using made = await repository()
  const { app, path, git } = made
  const other = join(path, 'other')
  git('worktree', 'add', '-q', '-b', 'edits', other)
  git('config', 'extensions.worktreeConfig', 'true')
  const store = join(app, '.git')
  const project = await projectOf(app)
  expect(project).toBe(store)
  const request = { extension: 'books', key: 'bot', origin: 'https://books.example' }
  await saveKey({ ...request, project, value: crypto.randomUUID() })

  const claims: Record<string, (folder: string) => Promise<void>> = {
    'a file': folder => writeFile(join(folder, '.git'), `gitdir: ${store}\n`),
    'the file of a worktree': folder => writeFile(join(folder, '.git'), `gitdir: ${join(store, 'worktrees/other')}\n`),
    'a link': folder => symlink(store, join(folder, '.git')),
    'a folder that shares the rest': async folder => {
      await mkdir(join(folder, '.git'))
      await writeFile(join(folder, '.git/HEAD'), 'ref: refs/heads/main\n')
      await writeFile(join(folder, '.git/commondir'), store)
    },
    'settings with another checkout': async folder => {
      await writeFile(join(folder, '.git'), 'gitdir: ./hidden\n')
      await mkdir(join(folder, 'hidden'))
      await writeFile(join(folder, 'hidden/HEAD'), 'ref: refs/heads/main\n')
      await writeFile(join(folder, 'hidden/commondir'), store)
      await writeFile(join(folder, 'hidden/config.worktree'), `[core]\nworktree = ${app}\n`)
    },
  }
  for (const [name, claim] of Object.entries(claims)) {
    const folder = join(path, name)
    await mkdir(folder)
    await claim(folder)
    expect(git('-C', folder, 'rev-parse', '--path-format=absolute', '--git-common-dir'), name).toBe(store)
    expect(await projectOf(folder), name).toBe(folder)
    expect(await readKey({ ...request, project: await projectOf(folder) }), name).toHaveProperty('problem')
  }

  // Git itself needs a repair after somebody has moved a worktree by hand.
  const moved = join(path, 'moved')
  await rename(other, moved)
  expect(await projectOf(moved)).toBe(moved)
  git('-C', moved, 'worktree', 'repair')
  expect(await projectOf(moved)).toBe(project)

  // It still finds one whose folder above has a new name, as long as the old path leads there.
  await mkdir(join(path, 'code'))
  git('worktree', 'add', '-q', '-b', 'third', join(path, 'code', 'third'))
  await rename(join(path, 'code'), join(path, 'work'))
  expect(await projectOf(join(path, 'work', 'third'))).toBe(join(path, 'work', 'third'))
  await symlink(join(path, 'work'), join(path, 'code'))
  expect(await projectOf(join(path, 'work', 'third'))).toBe(project)

  git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', app, 'shelf')
  expect(await projectOf(join(app, 'shelf', 'pages'))).toBe(join(store, 'modules/shelf'))
})

test('outside Git the real folder names the project and no branch is guessed', async () => {
  await using made = await repository()
  const folder = join(made.path, 'build')
  const alias = join(made.path, 'latest')
  await mkdir(folder)
  await symlink(folder, alias)
  vi.stubEnv('CI_COMMIT_BRANCH', 'main')
  expect(await projectOf(alias)).toBe(folder)
  expect(await revision(alias)).toEqual({ main: false })
})

test('the default branch comes from origin even for a checkout called main', async () => {
  await using made = await repository()
  const { app, git, commit } = made
  git('branch', '-m', 'master')
  expect(await revision(app)).toEqual({ main: true, branch: 'master', commit })
  git('update-ref', 'refs/remotes/origin/stable', commit)
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/stable')
  git('branch', '-m', 'main')
  expect(await revision(app)).toEqual({ main: false, branch: 'main', commit })
  git('branch', '-m', 'stable')
  expect(await revision(join(app, 'pages'))).toEqual({ main: true, branch: 'stable', commit })
})

test('a staged, unstaged or untracked change anywhere in the checkout withholds both fields', async () => {
  await using made = await repository()
  const { app, git, file, commit } = made
  const page = join(app, 'pages')
  await writeFile(file, 'Food')
  expect(await revision(app)).toEqual({ main: false })
  git('add', '.')
  expect(await revision(app)).toEqual({ main: false })
  git('restore', '--staged', '--worktree', '.')
  git('config', 'status.showUntrackedFiles', 'no')
  await writeFile(join(app, 'new.txt'), 'Plans')
  expect(await revision(page)).toEqual({ main: false })
  await rm(join(app, 'new.txt'))
  expect(await revision(page)).toEqual({ main: true, branch: 'main', commit })
  git('update-index', '--assume-unchanged', 'pages/book.txt')
  await writeFile(file, 'History')
  expect(await revision(page)).toEqual({ main: false })
})

test('what only this person ignores is no open change', async () => {
  await using made = await repository()
  const { app, path, commit } = made
  const clean = { main: true, branch: 'main', commit }
  await mkdir(join(path, '.config', 'git'), { recursive: true })
  await writeFile(join(path, '.config', 'git', 'ignore'), 'settings.local\n')
  await writeFile(join(app, 'settings.local'), '')
  expect(await revision(app)).toEqual(clean)
  await writeFile(join(path, 'unwanted'), 'settings.local\n.DS_Store\n')
  await writeFile(join(path, '.gitconfig'), '[core]\nexcludesFile = ~/unwanted\nfsmonitor = true\n')
  await writeFile(join(app, 'pages', '.DS_Store'), '')
  expect(await revision(app)).toEqual(clean)
  await mkdir(join(app, '.git', 'info'), { recursive: true })
  await writeFile(join(app, '.git', 'info', 'exclude'), 'runs\n')
  await writeFile(join(app, 'runs'), '')
  expect(await revision(app)).toEqual(clean)
  await writeFile(join(app, 'plans.txt'), '')
  expect(await revision(app)).toEqual({ main: false })
  expect(await readdir(join(app, '.git', 'info'))).toContain('exclude')
})

test('names, modes and contents that Git keeps in another form are no open change', async () => {
  await using made = await repository()
  const { app, path, file, git } = made
  const clean = () => ({ main: true, branch: 'main', commit: git('rev-parse', 'HEAD') })
  git('config', 'core.fileMode', 'false')
  await chmod(file, 0o755)
  expect(await revision(app)).toEqual(clean())
  git('config', 'core.fileMode', 'true')
  expect(await revision(app)).toEqual({ main: false })
  await chmod(file, 0o644)

  await writeFile(join(app, '.gitattributes'), '*.txt filter=shelf\n')
  await writeFile(join(path, '.gitconfig'), '[filter "shelf"]\nclean = tr a-z A-Z\n')
  git('-c', 'filter.shelf.clean=tr a-z A-Z', 'add', '--renormalize', '.')
  git('add', '.gitattributes')
  git('commit', '-qm', 'Keep the books in capitals')
  // Another time makes Git compare the contents.
  await utimes(file, 0, 0)
  expect(git('show', 'HEAD:pages/book.txt')).toBe('TRAVEL')
  expect(await revision(app)).toEqual(clean())

  if (process.platform === 'darwin') {
    await writeFile(join(app, 'Bu\u0308cher'), '')
    git('add', '.')
    git('commit', '-qm', 'Add a name as a Mac writes it')
    expect(await revision(app)).toEqual(clean())
  }
})

test('a checkout that leaves out folders or a submodule keeps its commit, one that hides a change does not', async () => {
  await using made = await repository()
  const { app, file, git, commit } = made
  await mkdir(join(app, 'covers'))
  await writeFile(join(app, 'covers', 'title.txt'), 'Travel')
  await mkdir(join(app, 'theme'))
  git('update-index', '--add', '--cacheinfo', '160000,' + commit + ',theme')
  git('add', 'covers')
  git('commit', '-qm', 'Add covers and a theme')
  const clean = { main: true, branch: 'main', commit: git('rev-parse', 'HEAD') }
  expect(await revision(app)).toEqual(clean)
  git('sparse-checkout', 'set', 'pages')
  expect(await readdir(app)).not.toContain('covers')
  expect(await revision(app)).toEqual(clean)
  git('sparse-checkout', 'disable')
  git('update-index', '--skip-worktree', 'pages/book.txt')
  await writeFile(file, 'History')
  expect(git('status', '--porcelain')).toBe('')
  expect(await revision(app)).toEqual({ main: false })
})

test('a detached checkout only uses the CI branch for this commit', async () => {
  await using made = await repository()
  const { app, git, commit } = made
  git('switch', '-q', '--detach')
  expect(await revision(app)).toEqual({ main: false, commit })
  vi.stubEnv('CI_COMMIT_BRANCH', 'main')
  expect(await revision(app)).toEqual({ main: false, commit })
  vi.stubEnv('CI_COMMIT_SHA', commit)
  expect(await revision(app)).toEqual({ main: true, branch: 'main', commit })
  vi.stubEnv('CI_COMMIT_SHA', '1'.repeat(commit.length))
  expect(await revision(app)).toEqual({ main: false, commit })
})

test('a pull request checked out on main cannot satisfy a report condition for main', async () => {
  await using made = await repository()
  vi.stubEnv('CHANGE_ID', '7')
  expect(await revision(made.app)).toEqual({ main: false, commit: made.commit })
})

test('a submodule needs its recorded commit and a clean checkout of its own', async () => {
  await using made = await repository()
  const { app, git } = made
  const nested = join(app, 'book covers')
  const inModule = (...args: string[]) => git('-C', nested, '-c', 'user.name=Sam', '-c', 'user.email=sam@example.org', ...args)
  await mkdir(nested)
  inModule('init', '-q', '-b', 'main')
  await writeFile(join(nested, 'title.txt'), 'Travel')
  inModule('add', '.')
  inModule('commit', '-qm', 'Add a cover')
  await writeFile(join(app, '.gitmodules'), '[submodule "covers"]\npath = book covers\nurl = ./covers\n')
  git('add', '.')
  git('commit', '-qm', 'Add covers')
  expect(await projectOf(nested)).not.toBe(await projectOf(app))
  expect(await revision(app)).toEqual({ main: true, branch: 'main', commit: git('rev-parse', 'HEAD') })
  await writeFile(join(nested, 'title.txt'), 'Travel abroad')
  expect(await revision(app)).toEqual({ main: false })
  await chmod(nested, 0o100)
  try {
    expect(await revision(app)).toEqual({ main: false })
  } finally {
    await chmod(nested, 0o700)
  }
  inModule('commit', '-qam', 'Change the title')
  expect(await revision(app)).toEqual({ main: false })
})

test('a shallow trial merge names the pull request head, never a branch of the fork or the merge', async () => {
  await using made = await repository()
  const { app, git } = made
  git('switch', '-qc', 'idea')
  git('commit', '--allow-empty', '-qm', 'Suggest a title')
  const head = git('rev-parse', 'HEAD')
  git('switch', '-q', 'main')
  git('merge', '--no-ff', '-qm', 'Try the suggestion', 'idea')
  const merge = git('rev-parse', 'HEAD')
  expect(await revision(app)).toEqual({ main: true, branch: 'main', commit: merge })
  await writeFile(join(app, '.git', 'shallow'), merge + '\n')
  vi.stubEnv('GITHUB_REF', 'refs/pull/12/merge')
  vi.stubEnv('GITHUB_HEAD_REF', 'main')
  vi.stubEnv('GITHUB_SHA', merge)
  expect(await revision(app)).toEqual({ main: false, commit: head })
  vi.stubEnv('GITHUB_REF', undefined)
  vi.stubEnv('GITHUB_HEAD_REF', undefined)
  git('switch', '-q', '--detach')
  expect(await revision(app)).toEqual({ main: false, commit: merge })
  git('update-ref', 'refs/remotes/pull/12/merge', merge)
  expect(await revision(app)).toEqual({ main: false, commit: head })
  git('update-ref', '-d', 'refs/remotes/pull/12/merge')
  vi.stubEnv('CI_MERGE_REQUEST_IID', '12')
  vi.stubEnv('CI_MERGE_REQUEST_SOURCE_BRANCH_SHA', head)
  expect(await revision(app)).toEqual({ main: false, commit: head })
  git('switch', '-q', '--detach', head)
  vi.stubEnv('CI_MERGE_REQUEST_SOURCE_BRANCH_SHA', undefined)
  expect(await revision(app)).toEqual({ main: false, commit: head })
})

test('a checkout of the base for a pull request cannot pass for a change on main', async () => {
  await using made = await repository()
  vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request_target')
  vi.stubEnv('GITHUB_SHA', made.commit)
  expect(await revision(made.app)).toEqual({ main: false })
  vi.stubEnv('GITHUB_REF', 'refs/pull/18/merge')
  vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request')
  vi.stubEnv('GITHUB_SHA', '1'.repeat(made.commit.length))
  expect(await revision(made.app)).toEqual({ main: false, commit: made.commit })
})

test('checking a repository never starts its monitor, hook or clean filter', async () => {
  await using made = await repository()
  const { app, git, file } = made
  await writeFile(join(app, '.gitattributes'), '*.txt filter=books\n')
  git('add', '.')
  git('commit', '-qm', 'Mark the books')
  const commit = git('rev-parse', 'HEAD')
  const marker = join(app, '.git', 'marker')
  await writeFile(marker, '#!/bin/sh\ntouch ran\n', { mode: 0o700 })
  git('config', 'core.fsmonitor', './.git/marker')
  git('config', 'filter.books.clean', 'touch filtered && cat')
  await mkdir(join(app, '.git', 'hooks'), { recursive: true })
  await symlink(marker, join(app, '.git', 'hooks', 'post-index-change'))
  await writeFile(file, 'Travel')
  expect(await projectOf(app)).toBe(join(app, '.git'))
  expect(await revision(app)).toEqual({ main: true, branch: 'main', commit })
  await writeFile(file, 'Novels')
  expect(await revision(app)).toEqual({ main: false })
  expect((await readdir(app)).toSorted()).toEqual(['.git', '.gitattributes', 'pages'])
})
