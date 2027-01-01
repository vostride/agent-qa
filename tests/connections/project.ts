import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, vi } from 'vitest'

// A made-up publisher with a repository, a second worktree of it, somebody else's clone and a home folder of its own
export async function press() {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'press-'))
  const [home, shop, feature, clone] = ['home', 'shop', 'feature', 'clone'].map(name => join(path, name)) as [string, string, string, string]
  const git = (folder: string, ...args: string[]) => execFileSync('git', [
    '-C', folder, '-c', 'user.name=Robin', '-c', 'user.email=robin@example.org', '-c', 'protocol.file.allow=always', ...args,
  ], { encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()
  // These tests also run in CI, where a job would speak of a pull request of its own.
  for (const name of Object.keys(process.env)) if (/^(?:CI|GITHUB|GITLAB)(?:_|$)/.test(name)) vi.stubEnv(name, undefined)
  vi.stubEnv('HOME', home)
  onTestFinished(() => { vi.unstubAllEnvs() })

  await Promise.all([mkdir(home), mkdir(shop)])
  git(shop, 'init', '-q', '-b', 'main')
  await writeFile(join(shop, 'server.mjs'), 'export const books = 3\n')
  git(shop, 'add', '.')
  git(shop, 'commit', '-qm', 'Count the books')
  git(shop, 'worktree', 'add', '-q', '-b', 'edits', feature)
  git(path, 'clone', '-q', shop, clone)
  return { path, home, shop, feature, clone, git, project: join(shop, '.git'), commit: git(shop, 'rev-parse', 'HEAD'), [Symbol.asyncDispose]: remove }
}
