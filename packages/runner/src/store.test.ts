import { chmod, mkdir, mkdtempDisposable, readdir, readFile, readlink, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { startRun } from './store.ts'

const never = new AbortController().signal

async function builds() {
  const { path, remove } = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  const [before, after] = [join(path, 'old'), join(path, 'new')]
  await mkdir(join(before, 'pages'), { recursive: true })
  await mkdir(after)
  await writeFile(join(before, 'pages/start.html'), '<h1>Notes</h1>\n')
  await writeFile(join(before, 'open.sh'), 'echo open\n')
  await writeFile(join(after, 'server.mjs'), '')
  return { path, before, after, [Symbol.asyncDispose]: remove }
}

test('a run keeps both builds as they were, and the container can read them', async () => {
  await using made = await builds()
  await mkdir(join(made.before, 'empty'), { mode: 0o700 })
  await chmod(join(made.before, 'pages/start.html'), 0o600)
  await chmod(join(made.before, 'open.sh'), 0o700)
  const run = await startRun(made.path, '{}', made, never)
  await writeFile(join(made.before, 'open.sh'), 'echo changed\n')

  const kept = join(run.folder, run.builds.before.folder)
  const modes = await Promise.all(['pages', 'empty', 'pages/start.html', 'open.sh'].map(async (name) => ((await stat(join(kept, name))).mode & 0o777).toString(8)))
  expect(modes).toEqual(['755', '755', '644', '755'])
  expect(await readFile(join(kept, 'open.sh'), 'utf8')).toBe('echo open\n')
  // The SHA-256 of [["open.sh","…"],["pages/start.html","…"]], each with the SHA-256 of its content
  expect(run.builds.before.hash).toBe('397c393f2807c8490be23b5c8f1437beee0556f894553cbcbd051f3bbede39c0')
})

test('the project itself can be a build, without its history and without earlier runs', async () => {
  await using made = await builds()
  await mkdir(join(made.path, '.git'))
  await writeFile(join(made.path, '.git/config'), 'url = https://ada:hunter2@example.com')
  await startRun(made.path, '{}', made, never)
  const second = await startRun(made.path, '{}', { before: made.path, after: made.after }, never)
  expect(second.id).toBe('2')
  expect((await readdir(join(second.folder, 'builds/before'))).toSorted()).toEqual(['new', 'old'])
})

test('many at the same moment get a folder each', async () => {
  await using made = await builds()
  const runs = await Promise.all(Array.from({ length: 8 }, () => startRun(made.path, '{}', made, never)))
  expect(runs.map(({ id }) => Number(id)).toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
})

test('links between the packages of an app stay links', async () => {
  await using made = await builds()
  await mkdir(join(made.after, 'node_modules/.bin'), { recursive: true })
  await symlink('../../server.mjs', join(made.after, 'node_modules/.bin/notes'))
  await symlink('.bin', join(made.after, 'node_modules/tools'))
  await symlink('..', join(made.after, 'node_modules/notes'))
  const run = await startRun(made.path, '{}', made, never)
  const packages = join(run.folder, run.builds.after.folder, 'node_modules')
  expect(await Promise.all(['.bin/notes', 'tools', 'notes'].map((name) => readlink(join(packages, name))))).toEqual(['../../server.mjs', '.bin', '..'])

  const again = await startRun(made.path, '{}', { before: join(run.folder, run.builds.after.folder), after: made.before }, never)
  expect(again.builds.before.hash).toBe(run.builds.after.hash)
  expect(run.builds.after.hash).not.toBe(run.builds.before.hash)
})

test.each([
  ['to another place on this computer', '/etc/hosts'],
  ['out of the folder', '../old/open.sh'],
  ['out of it by a detour', 'pages/up/../old/open.sh'],
  ['to nothing', 'paper.txt'],
])('a link %s is refused by name before anything is made', async (_name, target) => {
  await using made = await builds()
  await mkdir(join(made.after, 'pages'))
  await symlink('..', join(made.after, 'pages/up'))
  await symlink(target, join(made.after, 'odd'))
  await expect(startRun(made.path, '{}', made, never)).rejects.toThrow(/link.*new\/odd$/)
  expect(await readdir(made.path)).not.toContain('runs')
})

test('what cannot be copied leaves no half a run behind', async () => {
  await using made = await builds()
  await chmod(join(made.before, 'open.sh'), 0o000)
  await expect(startRun(made.path, '{}', made, never)).rejects.toThrow(/^Cannot copy the builds.*\n.*permission denied/)
  expect(await readdir(join(made.path, 'runs'))).toEqual([])
})

test('stopped while it copies, it leaves nothing behind either', async () => {
  await using made = await builds()
  const stop = new AbortController()
  const copying = startRun(made.path, '{}', made, stop.signal)
  stop.abort()
  await expect(copying).rejects.toBe(stop.signal.reason)
  expect(await readdir(join(made.path, 'runs'))).toEqual([])
})
