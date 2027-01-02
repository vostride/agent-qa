import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { projectOf } from '../extensions/git.ts'
import { copyAsRoot, docker, userId } from './docker.ts'
import { reap } from './owner.ts'

afterEach(() => { vi.unstubAllEnvs() })

test('Docker, tar and Git get no keys from the runner’s environment', async () => {
  await using files = await mkdtempDisposable(join(await realpath(tmpdir()), 'recipes-'))
  const build = join(files.path, 'build')
  await mkdir(build)
  vi.stubEnv('VOSTRIDE_BOOKS__BOT', 'example.org temporary')
  vi.stubEnv('VOSTRIDE_OTHER', 'temporary')
  vi.stubEnv('PATH', files.path + ':' + process.env.PATH)
  for (const name of ['docker', 'tar', 'git']) {
    await writeFile(join(files.path, name), `#!/bin/sh
if [ -n "$VOSTRIDE_BOOKS__BOT$VOSTRIDE_OTHER" ]; then exit 23; fi
case "${name}" in
  git) case "$*" in
    *' worktree list '*) echo "worktree $(dirname "$0")";;
    *) dirname "$0"; dirname "$0";;
  esac;;
  tar) echo archive;;
  docker) if [ "$1" = cp ]; then cat >/dev/null; else echo yes; fi;;
esac`, { mode: 0o700 })
  }
  expect(await projectOf(build)).toBe(files.path)
  expect(await docker(['version'])).toBe('yes')
  await copyAsRoot(build, 'book:/app', AbortSignal.timeout(5000))
})

test('the account lookup waits for Docker to close its pipe after the archive ends', async () => {
  await using files = await mkdtempDisposable(join(tmpdir(), 'accounts-'))
  vi.stubEnv('PATH', files.path + ':' + process.env.PATH)
  await writeFile(join(files.path, 'passwd'), 'reader:x:1500:1500:Reader:/tmp:/bin/false\n')
  await writeFile(join(files.path, 'docker'), `#!/bin/sh
tar -cf - -C "$(dirname "$0")" passwd
sleep 1`, { mode: 0o700 })
  expect(await userId('manual', 'reader', AbortSignal.timeout(5000))).toBe(1500)
})

test('an interruption during cleanup leaves no other containers of a dead runner behind', async () => {
  await using files = await mkdtempDisposable(join(tmpdir(), 'reading-'))
  vi.stubEnv('PATH', files.path + ':' + process.env.PATH)
  const removed = join(files.path, 'docker.removed')
  const ids = ['a'.repeat(64), 'b'.repeat(64)]
  const containers = ids.map(id => `${id} vostride-${crypto.randomUUID()} ${process.pid} Sun Jan 1 00:00:00 2023`)
  await writeFile(join(files.path, 'docker'), `#!/bin/sh
case "$1" in
  ps) echo '${containers.join('\n')}';;
  rm) echo "$4" >> "$0.removed"; if [ "$4" = "${ids[0]}" ]; then sleep 1; fi;;
esac`, { mode: 0o700 })
  const stop = new AbortController()
  const cleaning = reap(stop.signal)
  await vi.waitFor(() => expect(existsSync(removed)).toBe(true), { timeout: 5000 })
  stop.abort()
  await cleaning
  expect((await readFile(removed, 'utf8')).trim().split('\n')).toEqual(ids)
})
