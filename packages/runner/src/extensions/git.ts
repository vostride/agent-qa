import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, readdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export type Revision = { main: boolean; branch?: string; commit?: string }

function environment() {
  // With their home, Git knows what this person ignores everywhere and whose checkouts they trust.
  const { HOME, PATH, XDG_CONFIG_HOME } = process.env
  return {
    HOME, PATH, XDG_CONFIG_HOME,
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0',
  }
}

async function git(folder: string, args: string[], env: NodeJS.ProcessEnv = environment()) {
  try {
    const { stdout } = await promisify(execFile)('git', [
      '-C', folder, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args,
    ], { env, maxBuffer: Infinity })
    return stdout.replace(/\n$/, '')
  } catch {
    // A build need not have Git or even be in a repository.
    return undefined
  }
}

export async function projectOf(folder: string) {
  const common = await git(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  return await realpath(common || folder)
}

async function cleanCommit(folder: string, nested = false): Promise<string | undefined> {
  const paths = await git(folder, [
    'rev-parse', '--path-format=absolute', '--show-toplevel',
    '--git-path', 'index', '--git-path', 'objects', '--git-path', 'info', 'HEAD^{commit}',
  ])
  const [root, index, objects, info, commit, extra] = paths?.split('\n') ?? []
  if (!root || !index || !objects || !info || !commit || extra !== undefined || (nested && root !== folder)) return

  // Even status can run a project's clean filters. Of its settings take only what this checkout ignores and
  // how this disk keeps names and modes.
  const settings = await git(folder, ['config', '--null', '--get-regexp', '^core\\.(excludesfile|filemode|ignorecase|precomposeunicode)$'])
  const harmless = settings?.split('\0').filter(Boolean).flatMap(setting => ['-c', setting.replace('\n', '=')]) ?? []
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'vostride-git-'))
  await mkdir(join(scratch.path, 'refs'))
  await symlink(info, join(scratch.path, 'info'))
  await writeFile(join(scratch.path, 'HEAD'), commit + '\n')
  if (commit.length === 64) {
    await writeFile(join(scratch.path, 'config'), '[core]\nrepositoryformatversion = 1\n[extensions]\nobjectformat = sha256\n')
  }
  const env = { ...environment(), GIT_DIR: scratch.path, GIT_WORK_TREE: root, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects }
  const files = await git(root, ['ls-files', '-z', '-v', '--stage'], env)
  if (files === undefined) return
  const modules: string[] = []
  for (const file of files.split('\0').slice(0, -1)) {
    const path = join(root, file.slice(file.indexOf('\t') + 1))
    // A sparse checkout leaves files out. If one is there all the same, status hides its changes.
    if (file.startsWith('S ') ? existsSync(path) : !file.startsWith('H ')) return
    if (file.startsWith('H 160000 ')) modules.push(path)
  }
  if (await git(root, [...harmless, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=dirty'], env) !== '') return
  // Check submodules ourselves so Git never starts a helper from their configuration either.
  for (const path of modules) {
    if (!path.startsWith(root + '/')) return
    try {
      // Its folder is empty until somebody fetches it.
      if (!(await readdir(path)).length) continue
    } catch {
      return
    }
    if (!await cleanCommit(path, true)) return
  }
  return commit
}

async function secondParent(folder: string, commit: string) {
  // A shallow checkout still has the parent IDs, even when HEAD^2 cannot be resolved.
  const raw = await git(folder, ['cat-file', 'commit', commit])
  const parents = raw?.split('\n\n', 1)[0]?.matchAll(/^parent ([a-f0-9]+)$/gm).toArray()
  return parents?.length === 2 ? parents[1]![1] : undefined
}

export async function revision(folder: string): Promise<Revision> {
  const commit = await cleanCommit(folder)
  if (!commit) return { main: false }

  const current = await git(folder, ['symbolic-ref', '--quiet', 'HEAD'])
  const env = process.env
  const pull = /^refs\/pull\/\d+\/(head|merge)$/.exec(env.GITHUB_REF ?? '')
  const trial = !current && await git(folder, [
    'for-each-ref', '--points-at', commit, '--format=%(refname)', 'refs/pull/*/merge', 'refs/remotes/pull/*/merge',
  ])
  if (trial || (pull?.[1] === 'merge' && (!env.GITHUB_SHA || env.GITHUB_SHA === commit))) {
    const head = await secondParent(folder, commit)
    return head ? { main: false, commit: head } : { main: false }
  }
  if (pull || env.GITHUB_HEAD_REF || env.GITHUB_EVENT_NAME?.startsWith('pull_request')) {
    if (env.GITHUB_EVENT_NAME === 'pull_request_target' && commit === env.GITHUB_SHA) return { main: false }
    return { main: false, commit }
  }
  if (env.CI_MERGE_REQUEST_IID || env.CI_PIPELINE_SOURCE === 'merge_request_event') {
    const head = env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA
    if (head && head !== commit) return head === await secondParent(folder, commit) ? { main: false, commit: head } : { main: false }
    return { main: false, commit }
  }

  const ci = !env.CI_COMMIT_SHA || env.CI_COMMIT_SHA === commit ? env.CI_COMMIT_BRANCH : undefined
  const branch = current?.startsWith('refs/heads/') ? current.slice('refs/heads/'.length) : ci
  if (!branch) return { main: false, commit }
  const origin = await git(folder, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
  const main = origin ? origin === 'refs/remotes/origin/' + branch : branch === 'main' || branch === 'master'
  return { main, branch, commit }
}
