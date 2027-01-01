import { execFile } from 'node:child_process'
import { mkdir, mkdtempDisposable, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, onTestFinished, test, vi } from 'vitest'
import { privateFile } from './private.ts'

const list = privateFile('list.json', (rows): string[] | undefined => {
  if (Array.isArray(rows) && rows.every(row => typeof row === 'string')) return rows
})

async function setup() {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'list-'))
  const [home, project] = [join(path, 'home'), join(path, 'app')]
  await Promise.all([mkdir(home), mkdir(project)])
  vi.stubEnv('HOME', home)
  onTestFinished(() => { vi.unstubAllEnvs() })
  return { home, project, folder: join(home, '.vostride'), [Symbol.asyncDispose]: remove }
}

test('a program killed while saving loses nothing and lets nobody else write over it', async () => {
  await using made = await setup()
  const { folder, project } = made
  await list.change(project, () => ['old'])
  const script = `
    import { privateFile } from './private.ts'
    await privateFile('list.json', rows => rows).change(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))
  `
  await expect(promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, project], {
    cwd: import.meta.dirname, env: { HOME: made.home, PATH: process.env.PATH },
  })).rejects.toMatchObject({ signal: 'SIGKILL' })

  expect((await readdir(folder)).toSorted()).toEqual(['list.json', 'list.json.part'])
  expect(await list.read()).toEqual(['old'])
  await expect(list.change(project, rows => [...rows, 'next'])).rejects.toThrow('remove the unfinished ~/.vostride/list.json.part')
  expect(await list.read()).toEqual(['old'])
  await rm(join(folder, 'list.json.part'))
  await list.change(project, rows => [...rows, 'next'])
  expect(await list.read()).toEqual(['old', 'next'])
})

test('what could not be read again is not saved, and a failed change leaves no file behind', async () => {
  await using made = await setup()
  const { folder, project } = made
  expect(await list.read()).toEqual([])
  expect(await readdir(made.home)).toEqual([])
  await list.change(project, () => ['old'])
  const text = await readFile(join(folder, 'list.json'), 'utf8')
  await expect(list.change(project, () => [7 as unknown as string])).rejects.toThrow('nothing was saved')
  await expect(list.change(project, () => { throw new Error('Changed my mind') })).rejects.toThrow('Changed my mind')
  expect(await readFile(join(folder, 'list.json'), 'utf8')).toBe(text)
  expect(await readdir(folder)).toEqual(['list.json'])
})
