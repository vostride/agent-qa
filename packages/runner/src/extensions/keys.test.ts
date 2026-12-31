import { execFile } from 'node:child_process'
import { chmod, link, mkdir, mkdtempDisposable, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, onTestFinished, test, vi } from 'vitest'
import { address } from './address.ts'
import { readKey, saveKey } from './keys.ts'

async function setup() {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'books-'))
  const project = join(path, 'shop')
  const home = join(path, 'home')
  await mkdir(project)
  await mkdir(home)
  vi.stubEnv('HOME', home)
  vi.stubEnv('VOSTRIDE_CHAT__BOT', undefined)
  vi.stubEnv('VOSTRIDE_CHAT__TOKEN', undefined)
  vi.stubEnv('VOSTRIDE_MAIL__BOT', undefined)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const folder = join(home, '.vostride')
  const request = { project, extension: 'chat', key: 'bot', origin: address('bücher.example').origin }
  return { home, folder, path: join(folder, 'keys.json'), request, [Symbol.asyncDispose]: remove }
}

test('one key belongs to one project, extension, name and approved origin', async () => {
  await using made = await setup()
  const { request, path, folder } = made
  const value = crypto.randomUUID()
  const { problem } = await readKey(request) as { problem: string }
  expect(problem).toContain('pnpm extension key chat')
  expect(problem).toContain('VOSTRIDE_CHAT__BOT')
  expect(await readdir(made.home)).toEqual([])
  await saveKey({ ...request, value })
  expect((await stat(folder)).mode & 0o777).toBe(0o700)
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect(await readdir(request.project)).toEqual([])
  expect(await readKey({ ...request, origin: 'https://XN--BCHER-KVA.example:443' })).toEqual({ value, from: 'home' })
  for (const change of [{ project: made.home }, { extension: 'mail' }, { key: 'token' }]) {
    expect(await readKey({ ...request, ...change })).toEqual({ problem: expect.stringContaining('No key') })
  }
  for (const text of ['bücher.example:8443', 'bücher.example.other', 'http://bücher.example', 'bücher.example.']) {
    const { origin, shown } = address(text)
    const result = await readKey({ ...request, origin })
    expect(result).toEqual({ problem: expect.stringContaining('xn--bcher-kva.example') })
    expect(result).toEqual({ problem: expect.stringContaining(shown) })
    expect(JSON.stringify(result)).not.toContain(value)
  }

  const changed = { ...request, origin: 'https://books.example' }
  await saveKey({ ...changed, value: 'new-token' })
  expect(await readKey(request)).toHaveProperty('problem')
  expect(await readKey(changed)).toEqual({ value: 'new-token', from: 'home' })
  expect(await readFile(path, 'utf8')).not.toContain(value)
})

test('CI wins even if the home file cannot be read, and a bad variable never falls back to it', async () => {
  await using made = await setup()
  const { request, path } = made
  await saveKey({ ...request, value: 'local-token' })
  const value = crypto.randomUUID()
  for (const input of ['', value, 'bücher.example ', 'wrong.example ' + value, 'ftp://books.example ' + value, 'bücher.example ' + value + '\nnext']) {
    vi.stubEnv('VOSTRIDE_CHAT__BOT', input)
    const result = await readKey(request)
    expect(result).toEqual({ problem: expect.stringContaining('VOSTRIDE_CHAT__BOT') })
    expect(JSON.stringify(result)).not.toContain(value)
  }
  vi.stubEnv('VOSTRIDE_CHAT__BOT', 'bücher.example ' + value)
  await writeFile(path, '{')
  expect(await readKey(request)).toEqual({ value, from: 'ci' })
  expect(await readFile(path, 'utf8')).toBe('{')
})

test('the boundary between the extension and the key is unambiguous', async () => {
  await using made = await setup()
  vi.stubEnv('VOSTRIDE_TEAM_CHAT__BOT', 'bücher.example first')
  vi.stubEnv('VOSTRIDE_TEAM__CHAT_BOT', 'bücher.example second')
  expect(await readKey({ ...made.request, extension: 'team-chat' })).toEqual({ value: 'first', from: 'ci' })
  expect(await readKey({ ...made.request, extension: 'team', key: 'chat-bot' })).toEqual({ value: 'second', from: 'ci' })
  // With one of these two keys could share a variable: team- and bot, or team and -bot.
  for (const bad of [{ extension: 'team_chat' }, { key: 'chat_bot' }, { extension: 'team-' }, { key: '-bot' }, { extension: 'team--chat' }]) {
    const request = { ...made.request, ...bad }
    expect(await readKey(request)).toHaveProperty('problem')
    await expect(saveKey({ ...request, value: 'unused' })).rejects.toThrow('hyphens')
  }
})

test('writers in separate processes keep all keys and leave only the published file', async () => {
  await using made = await setup()
  const keys = ['day', 'night', 'dawn', 'dusk']
  const script = `
    import { saveKey } from './keys.ts'
    await saveKey({ ...${JSON.stringify(made.request)}, key: process.argv[1], value: crypto.randomUUID() })
  `
  await Promise.all(keys.map(async key => {
    const output = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, key], {
      cwd: import.meta.dirname, env: { HOME: made.home, PATH: process.env.PATH },
    })
    expect(output.stdout + output.stderr).toBe('')
  }))
  expect(await readdir(made.folder)).toEqual(['keys.json'])
  for (const key of keys) {
    vi.stubEnv('VOSTRIDE_CHAT__' + key.toUpperCase(), undefined)
    expect(await readKey({ ...made.request, key })).toEqual({ value: expect.any(String), from: 'home' })
  }
})

test('a bad file is neither printed nor overwritten, and a rejected key leaves the old one alone', async () => {
  await using made = await setup()
  const { path, request } = made
  const value = crypto.randomUUID()
  await saveKey({ ...request, value })
  for (const wrong of ['', '  ', 'first\nsecond']) {
    await expect(saveKey({ ...request, value: wrong })).rejects.toThrow('one line')
  }
  expect(await readKey(request)).toEqual({ value, from: 'home' })
  await writeFile(path + '.part', '{', { mode: 0o600 })
  expect(await readKey(request)).toEqual({ value, from: 'home' })
  await rm(path + '.part')
  for (const bad of [value, JSON.stringify([value]), JSON.stringify([{ ...request, value: '' }])]) {
    await writeFile(path, bad)
    const result = await readKey(request)
    expect(result).toEqual({ problem: expect.stringContaining('keys.json') })
    expect(JSON.stringify(result)).not.toContain(value)
    const write = saveKey({ ...request, value: 'replacement' })
    await expect(write).rejects.toThrow(/^Cannot read ~\/\.vostride\/keys\.json\./)
    await expect(write).rejects.not.toHaveProperty('cause')
    expect(await readFile(path, 'utf8')).toBe(bad)
    expect(await readdir(made.folder)).toEqual(['keys.json'])
  }
})

test('a link to the project cannot redirect a key, and a shared key file is refused', async () => {
  await using made = await setup()
  const { path, folder, request } = made
  const refuse = async () => {
    expect(await readKey(request)).toHaveProperty('problem')
    await expect(saveKey({ ...request, value: crypto.randomUUID() })).rejects.toThrow()
  }
  await symlink(request.project, folder)
  await refuse()
  await expect(saveKey({ ...request, value: 'unused' })).rejects.not.toThrow('chmod')
  await rm(folder)
  await mkdir(folder, { mode: 0o700 })
  await symlink(join(request.project, 'notes'), path)
  await refuse()
  expect(await readdir(request.project)).toEqual([])
  await rm(path)
  await saveKey({ ...request, value: 'private-token' })
  await link(path, join(folder, 'other'))
  await refuse()
  await rm(join(folder, 'other'))
  await chmod(path, 0o644)
  await refuse()
  await chmod(path, 0o600)
  await chmod(folder, 0o755)
  await refuse()
  await expect(saveKey({ ...request, value: 'unused' })).rejects.toThrow('chmod 700')
})

test('a home inside a plain build cannot put keys in the build', async () => {
  await using made = await setup()
  const home = join(made.request.project, 'home')
  await mkdir(home)
  vi.stubEnv('HOME', home)
  await expect(saveKey({ ...made.request, value: crypto.randomUUID() })).rejects.toThrow('outside the project')
  expect(await readdir(home)).toEqual([])
})
