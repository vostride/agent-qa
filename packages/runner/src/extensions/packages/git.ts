import { spawn } from 'node:child_process'
import { addAbortListener, once } from 'node:events'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { commitId, gitAddress, inside } from './manifest.ts'
import { limits } from './tree.ts'

export function repository(source: string) {
  const text = source.replace(/^git:/, '').replace(/^git@([^:/]+):\/?/, '$1/').replace(/^(?:https:\/\/|ssh:\/\/git@)/, '')
  const git = gitAddress('https://' + text)
  if (!git) throw new Error('Use a Git repository without credentials and a tag, branch or full commit.')
  return git
}

type Repository = ReturnType<typeof repository>

export function pinned({ repo, folder }: Repository, commit: string) {
  return 'https://' + repo + '/tree/' + commit + (folder && '/' + folder)
}

class NeedsHost extends Error {}
class InvalidSource extends Error {}
class Unadvertised extends Error {}

// A credential helper and the transport can still be working when git itself is interrupted.
async function run(cwd: string, ssh: string, args: string[], signal: AbortSignal, input?: string) {
  signal.throwIfAborted()
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:VOSTRIDE_|GIT_TRACE|GIT_CURL_VERBOSE)/.test(key)))
  const child = spawn('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'http.followRedirects=false',
    '-c', 'credential.interactive=false', '-c', 'fetch.fsckObjects=true', '-c', 'fetch.unpackLimit=1', ...args,
  ], {
    cwd, detached: true,
    env: {
      ...env, LC_ALL: 'C', GIT_ALLOW_PROTOCOL: 'https:ssh', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false',
      GCM_INTERACTIVE: 'never', SSH_ASKPASS_REQUIRE: 'never', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_SSH_COMMAND: ssh + ' -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ClearAllForwardings=yes',
      GIT_DIR: cwd, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_OBJECT_DIRECTORY: undefined,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined, GIT_COMMON_DIR: undefined,
    },
  })
  const stop = () => {
    if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
    }
  }
  using _ = addAbortListener(signal, stop)
  const chunks: Buffer[] = []
  let bytes = 0
  let error = ''
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length
    if (bytes > (input ? limits.bytes : 8 * 1024 ** 2)) stop()
    else chunks.push(chunk)
  })
  child.stderr.on('data', chunk => { if (error.length < 16_384) error += chunk })
  child.stdin.on('error', () => {}).end(input)
  const [code] = await once(child, 'close')
  signal.throwIfAborted()
  if (code !== 0) {
    if (/^error: Server does not allow request for unadvertised object/m.test(error)) throw new Unadvertised()
    // The person's Git may have a sign-in, a network, a certificate or an SSH key that the container lacks.
    if (/^fatal: (Authentication failed|unable to (access|get password)|could not read (Username|Password)|repository .*not found)/im.test(error)) {
      throw new NeedsHost()
    }
    if (/^fatal: (Not a valid object name|not a tree object)/m.test(error)) throw new InvalidSource('The Git repository has no such commit or folder.')
    throw new Error()
  }
  return Buffer.concat(chunks)
}

async function take(source: Repository, to: string, remote: string, signal: AbortSignal) {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'repository-'))
  let ssh = 'ssh'
  const git = (args: string[], input?: string) => run(temp.path, ssh, args, signal, input)
  // The person's own command can name their key.
  ssh = process.env.GIT_SSH_COMMAND || (await git(['config', '--default', ssh, '--get', 'core.sshCommand'])).toString().trim()
  const { ref, folder } = source
  let commit = ref
  if (!commitId.test(commit)) {
    const names = ref ? ['refs/tags/' + ref, 'refs/tags/' + ref + '^{}', 'refs/heads/' + ref] : ['HEAD', 'refs/tags/*']
    const list = await git(['ls-remote', '--sort=-version:refname', '--', remote, ...names])
    const refs = new Map<string, string>()
    for (const row of list.toString().trimEnd().split('\n')) {
      const [id, name] = row.split('\t')
      if (id && name) refs.set(name, id)
    }
    const tag = ref ? 'refs/tags/' + ref : refs.keys().find(name => name.startsWith('refs/tags/'))?.replace(/\^\{\}$/, '')
    commit = (tag && (refs.get(tag + '^{}') ?? refs.get(tag))) ?? refs.get(ref ? 'refs/heads/' + ref : 'HEAD') ?? ''
    if (!commitId.test(commit)) throw new InvalidSource('No matching tag, branch or commit.')
  }
  await git(['init', '--bare', '--template=', '--object-format=' + (commit.length === 64 ? 'sha256' : 'sha1')])
  const fetch = (ids: Iterable<string>, ...depth: string[]) => git([
    'fetch', '--quiet', ...depth, '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--', remote, ...ids,
  ])
  try {
    await fetch([commit], '--depth=1')
  } catch (error) {
    if (!(error instanceof Unadvertised)) throw error
    // An SSH server usually drops GIT_PROTOCOL. Git then hands out only the tips of branches and tags, so an older commit needs their history.
    const tips = await git(['ls-remote', '--refs', '--', remote, 'refs/heads/*', 'refs/tags/*'])
    await fetch(new Set(tips.toString().match(/^[a-f0-9]+/gm)))
  }
  // Read blobs directly. A checkout could run filters, and an archive could omit or rewrite files.
  const tree = await git(['ls-tree', '-rzl', commit + '^{commit}:' + folder])
  const files = []
  let bytes = 0
  for (const row of new TextDecoder('utf-8', { fatal: true }).decode(tree).split('\0')) {
    if (!row) continue
    const match = /^(100644|100755) blob ([a-f0-9]+) +(\d+)\t(.+)$/s.exec(row)
    if (!match || !inside(match[4]!)) throw new InvalidSource('The Git folder must contain only ordinary files without links.')
    const [, mode, id, length, path] = match
    if (path!.split('/').includes('node_modules') || path!.split('/').includes('.npmrc')) continue
    bytes += Number(length)
    if (bytes > limits.bytes || files.length >= limits.files) throw new InvalidSource('The Git folder is too large.')
    files.push({ path: path!, mode, id, length: Number(length) })
  }
  if (!files.length) throw new InvalidSource('The Git folder is empty.')
  const data = await git(['cat-file', '--batch'], files.map(file => file.id).join('\n') + '\n')
  let offset = 0
  for (const { path, mode, id, length } of files) {
    signal.throwIfAborted()
    const end = data.indexOf(10, offset)
    if (end < 0 || data.toString('utf8', offset, end) !== id + ' blob ' + length || data[end + 1 + length] !== 10) throw new Error()
    const file = join(to, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, data.subarray(end + 1, end + 1 + length), { flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644 })
    offset = end + 2 + length
  }
  return pinned(source, commit)
}

export async function gitFolder(source: Repository, to: string, onHost: boolean, signal: AbortSignal) {
  const { repo } = source
  // The short SSH form also finds a repository below the home folder of the server.
  const remotes = onHost ? ['https://' + repo, 'ssh://git@' + repo, 'git@' + repo.replace('/', ':')] : ['https://' + repo]
  for (const remote of remotes) {
    try {
      return await take(source, to, remote + '.git', signal)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof NeedsHost && !onHost) return
      if (error instanceof InvalidSource) throw error
      if (!onHost) throw new Error('Git can’t fetch ' + repo + '. Check the repository, commit and folder.', { cause: error })
    }
  }
  throw new Error('Git can’t read ' + repo + ' on this computer.')
}
