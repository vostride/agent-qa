import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { chmod, copyFile, link, mkdir, mkdtempDisposable, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { expect, onTestFinished, test, vi } from 'vitest'
import { receipts, setup } from './receipts.ts'

async function home() {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'book shop-'))
  onTestFinished(remove)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const project = join(path, 'books')
  await mkdir(project)
  vi.stubEnv('HOME', path)
  const root = join(path, '.vostride', 'tickets')
  return { project, path, root }
}

async function store() {
  const { project, path, root } = await home()
  const binding = { project, history: await setup(project) }
  const folder = join(root, (await readdir(root))[0]!)
  const file = join(folder, 'history.db')
  const read = () => receipts(binding, 'read', sql => sql.get`SELECT generation FROM store`!.generation)
  return { project, path, binding, root, folder, file, read }
}

test('only explicit setup creates history and simultaneous grants share it', async () => {
  const { project, path } = await home()
  await expect(receipts({ project, history: crypto.randomUUID() }, 'read', () => {})).rejects.toThrow('Restore')
  expect(await readdir(path)).toEqual(['books'])
  const ids = await Promise.all(Array.from({ length: 6 }, () => setup(project)))
  expect(new Set(ids).size).toBe(1)
  expect(await setup(project, ids[0])).toBe(ids[0])
  await expect(setup(project, crypto.randomUUID())).rejects.toThrow('Restore')
  const other = await setup(project + '-other')
  expect(other).not.toBe(ids[0])
  await expect(receipts({ project, history: other }, 'write', () => {})).rejects.toThrow('Restore')
})

test('a snapshot changes no bytes and cannot write', async () => {
  const { file, folder, root, binding, read } = await store()
  for (const directory of [root, folder]) expect((await stat(directory)).mode & 0o777).toBe(0o700)
  expect((await stat(file)).mode & 0o777).toBe(0o600)
  expect((await stat(join(folder, 'commits'))).mode & 0o777).toBe(0o600)
  const original = await readFile(file)
  expect(await read()).toBe(binding.history)
  await expect(receipts(binding, 'read', sql => sql.run`DELETE FROM store`)).rejects.toThrow()
  expect(await readFile(file)).toEqual(original)
})

test('a missing or corrupt database never becomes empty history, even on a later setup', async () => {
  const { file, project, binding, read } = await store()
  await rm(file)
  await expect(read()).rejects.toThrow('Restore')
  await expect(setup(project, binding.history)).rejects.toThrow('Restore')
  await expect(setup(project)).rejects.toThrow('Restore')
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
  await writeFile(file, 'damaged', { mode: 0o600 })
  await expect(read()).rejects.toThrow('Restore')
  await expect(setup(project)).rejects.toThrow('Restore')
  expect(await readFile(file, 'utf8')).toBe('damaged')
})

test('a copy cannot send, even with the same project, generation and temporary CI home', async () => {
  const { project, file, path, binding, read } = await store()
  const copy = file + '.copy'
  await copyFile(file, copy)
  await rename(copy, file)
  await expect(read()).rejects.toThrow('Restore')
  await expect(setup(project)).rejects.toThrow('Restore')
  const fresh = join(path, 'runner')
  await mkdir(fresh)
  vi.stubEnv('HOME', fresh)
  await expect(receipts(binding, 'write', () => {})).rejects.toThrow('Restore')
  await expect(setup(project, binding.history)).rejects.toThrow('Restore')
  expect(await setup(project)).not.toBe(binding.history)
  await expect(read()).rejects.toThrow('Restore')
})

test('the history stays usable when its disk gets another number, as after a restart', async () => {
  const { binding, read } = await store()
  const { lstatSync } = fs
  const entry = vi.spyOn(fs, 'lstatSync').mockImplementation((path, options) => {
    const info = lstatSync(path, options)!
    return Object.assign(info, { dev: typeof info.dev === 'bigint' ? info.dev + 1n : info.dev + 1 })
  })
  syncBuiltinESMExports()
  onTestFinished(() => {
    entry.mockRestore()
    syncBuiltinESMExports()
  })
  await receipts(binding, 'write', () => {})
  expect(await read()).toBe(binding.history)
  expect(entry).toHaveBeenCalled()
})

test('links and permissions cannot divert receipts', async () => {
  const { project, file, root, path, read } = await store()
  await chmod(file, 0o644)
  await expect(read()).rejects.toThrow('private')
  await chmod(file, 0o000)
  await expect(read()).rejects.toThrow('private')
  await chmod(file, 0o600)
  await link(file, file + '.link')
  await expect(read()).rejects.toThrow('links')
  await rm(file)
  await symlink(join(project, 'data'), file)
  await expect(read()).rejects.toThrow('links')
  await rename(root, join(path, 'saved'))
  await symlink(project, root)
  await expect(setup(project)).rejects.toThrow('links')
  expect(await readdir(project)).toEqual([])
})

test('an exclusive lock blocks delivery and a killed writer leaves the last commit', async () => {
  const { file, binding, read } = await store()
  {
    using db = new DatabaseSync(file)
    db.exec('BEGIN EXCLUSIVE')
    await expect(receipts(binding, 'write', () => {})).rejects.toThrow('locked')
  }
  const script = `
    import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(process.argv[1])
    db.exec('PRAGMA cache_size = 1; BEGIN IMMEDIATE; DELETE FROM store; CREATE TABLE scratch (value); INSERT INTO scratch VALUES (zeroblob(100000))')
    process.kill(process.pid, 'SIGKILL')
  `
  await expect(promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, file])).rejects.toMatchObject({ signal: 'SIGKILL' })
  expect(await read()).toBe(binding.history)
})

test('a crash after commit but before marking it cannot block the next writer', async () => {
  const { file, folder, binding, read } = await store()
  {
    using db = new DatabaseSync(file)
    db.exec('BEGIN IMMEDIATE; UPDATE store SET commits = commits + 1; COMMIT')
  }
  expect(await read()).toBe(binding.history)
  await receipts(binding, 'write', () => {})
  const marker = join(folder, 'commits')
  expect((await stat(marker)).size).toBe(2)
  await chmod(marker, 0o400)
  await expect(receipts(binding, 'write', () => {})).rejects.toThrow('private')
  await rm(marker)
  await expect(read()).rejects.toThrow('Restore')
})
