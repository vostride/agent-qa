import { execFile } from 'node:child_process'
import { chmod, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { inspect, promisify } from 'node:util'
import { expect, test, vi } from 'vitest'
import { press } from '../../../../tests/connections/project.ts'
import { projectOf } from '../extensions/git.ts'
import { allow } from './grants.ts'
import { addConnection, configured, privateConnection, removeConnection } from './settings.ts'

const endpoint = 'https://work.example.com/Press/mcp?version=2'
const page = (connection: string, uri = 'manual://shop/shipping') => ({ purpose: 'read', audience: 'private', connection, uri })
const madeUp = () => 'made-up-' + crypto.randomUUID()

test('both worktrees see one connection with its whole address, and no list shows a key', async () => {
  await using made = await press()
  const { home, shop, feature, clone, git, project } = made
  const [key, token] = [madeUp(), madeUp()]
  const image = 'manual@sha256:' + 'd'.repeat(64)
  const work = await addConnection(project, { name: 'work', endpoint, key })
  await addConnection(project, { name: 'other-team', endpoint: 'HTTPS://Work.example.com:443/Other/mcp' })
  await addConnection(project, { name: 'book', image, args: ['--shelf', '/books'], environment: { BOOK_TOKEN: token } })
  const list = await configured(await projectOf(feature))
  expect(list).toEqual({
    connections: [
      { id: work.id, name: 'work', endpoint, hasKey: true },
      { id: expect.any(String), name: 'other-team', endpoint: 'https://work.example.com/Other/mcp', hasKey: false },
      { id: expect.any(String), name: 'book', image, args: ['--shelf', '/books'], variables: ['BOOK_TOKEN'] },
    ],
    grants: [],
  })
  expect(JSON.stringify(list)).not.toContain('made-up-')
  expect(await privateConnection(project, 'work')).toEqual({ id: work.id, name: 'work', endpoint, key })
  expect(await privateConnection(project, 'book')).toMatchObject({ image, environment: { BOOK_TOKEN: token } })
  expect(await configured(await projectOf(clone))).toEqual({ connections: [], grants: [] })

  const folder = join(home, '.vostride')
  expect(await readdir(folder)).toEqual(['connections.json'])
  expect([(await stat(folder)).mode & 0o777, (await stat(join(folder, 'connections.json'))).mode & 0o777]).toEqual([0o700, 0o600])
  for (const checkout of [shop, feature]) expect(git(checkout, 'status', '--porcelain', '--ignored')).toBe('')
  vi.stubEnv('HOME', shop)
  expect(await configured(project)).toEqual({ connections: [], grants: [] })
  await expect(addConnection(project, { name: 'work', endpoint, key })).rejects.toThrow('outside the project')
  expect(await readdir(shop)).toEqual(['.git', 'server.mjs'])
})

test('settings that a repository, another program or the shell brings along are never taken', async () => {
  await using made = await press()
  const { home, shop, project } = made
  const servers = JSON.stringify({ mcpServers: { work: { type: 'http', url: endpoint, headers: { Authorization: 'Bearer ' + madeUp() } } } })
  for (const path of [
    join(shop, '.mcp.json'), join(shop, '.vostride/connections.json'), join(shop, '.cursor/mcp.json'),
    join(home, '.claude.json'), join(home, '.mcp.json'), join(home, '.config/mcp.json'),
  ]) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, servers)
  }
  await writeFile(join(home, '.zshrc'), 'export WORK_API_KEY=' + madeUp())
  for (const name of ['WORK_API_KEY', 'WORK_TOKEN', 'MCP_SERVERS', 'VOSTRIDE_WORK__KEY']) vi.stubEnv(name, servers)
  expect(await configured(project)).toEqual({ connections: [], grants: [] })
  await expect(privateConnection(project, 'work')).rejects.toThrow('This project has no connection “work”.')
  await expect(allow(project, 'shipping', page('work'), {})).rejects.toThrow('not the one that was inspected')
  expect(await readdir(join(home, '.vostride'))).toEqual([])
})

test('folders and names with separators never share a key', async () => {
  await using made = await press()
  const { path } = made
  const projects = ['a', 'a:work', 'a work', 'a/work', 'a--work', 'Bücher “a”', 'a\nwork'].map(name => join(path, name))
  for (const project of projects) await addConnection(project, { name: 'work', endpoint, key: 'key-' + projects.indexOf(project) })
  for (const project of projects) expect(await privateConnection(project, 'work')).toHaveProperty('key', 'key-' + projects.indexOf(project))
  for (const name of ['', 'a--work', 'a/work', 'a_work', 'a.work', 'a:work', 'Work', '../work', 'work ', '__proto__']) {
    await expect(addConnection(projects[0]!, { name, endpoint }), name).rejects.toThrow('single hyphens')
    await expect(privateConnection(projects[0]!, name)).rejects.toThrow('no connection')
  }
  expect((await configured(projects[0]!)).connections).toHaveLength(1)
})

test('programs that save at the same time lose nothing of each other', async () => {
  await using made = await press()
  const { home, project } = made
  const { id } = await addConnection(project, { name: 'work', endpoint })
  await addConnection(project, { name: 'old', endpoint })
  const script = `
    import { allow } from './grants.ts'
    import { addConnection, removeConnection } from './settings.ts'
    const [project, connected, what, name] = process.argv.slice(1)
    if (what === 'add') await addConnection(project, { name, endpoint: ${JSON.stringify(endpoint)}, key: name })
    if (what === 'allow') await allow(project, name, { ...${JSON.stringify(page('work'))}, uri: 'manual://shop/' + name }, { connected })
    if (what === 'remove') await removeConnection(project, name)
  `
  const names = ['day', 'night', 'dawn']
  await Promise.all([...names.flatMap(name => [['add', name], ['allow', name]]), ['remove', 'old']].map(async ([what, name]) => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, project, id, what!, name!], {
      cwd: import.meta.dirname, env: { HOME: home, PATH: process.env.PATH },
    })
    expect(stdout + stderr).toBe('')
  }))
  const { connections, grants } = await configured(project)
  expect(connections.map(({ name }) => name).toSorted()).toEqual(['dawn', 'day', 'night', 'work'])
  expect(grants.map(grant => grant.id).toSorted()).toEqual(['dawn', 'day', 'night'])
  expect(await readdir(join(home, '.vostride'))).toEqual(['connections.json'])
})

test('a replaced or removed connection takes its own grants along, and the last one leaves no trace', async () => {
  await using made = await press()
  const { home, project } = made
  const work = await addConnection(project, { name: 'work', endpoint, key: madeUp() })
  const book = await addConnection(project, { name: 'book', endpoint: 'https://book.example.com/mcp' })
  await allow(project, 'shipping', page('work'), { connected: work.id })
  await allow(project, 'returns', page('work', 'manual://shop/returns'), { connected: work.id })
  await allow(project, 'opening', page('book'), { connected: book.id })
  // Not even the same address with a new key keeps them. That key may open more.
  const again = await addConnection(project, { name: 'work', endpoint, key: madeUp() })
  expect(again).toEqual({ id: expect.not.stringContaining(work.id), revoked: ['shipping', 'returns'] })
  expect((await configured(project)).grants.map(({ id }) => id)).toEqual(['opening'])
  await expect(allow(project, 'shipping', page('work'), { connected: work.id })).rejects.toThrow('“work” is not the one that was inspected')
  expect(await removeConnection(project, 'book')).toEqual({ revoked: ['opening'] })
  await expect(removeConnection(project, 'book')).rejects.toThrow('This project has no connection “book”.')
  expect(await removeConnection(project, 'work')).toEqual({ revoked: [] })
  expect(JSON.parse(await readFile(join(home, '.vostride/connections.json'), 'utf8'))).toEqual([])
})

test('a file that is damaged, linked or open to others is neither used, printed nor replaced', async () => {
  await using made = await press()
  const { home, project, path } = made
  const key = madeUp()
  const { id } = await addConnection(project, { name: 'work', endpoint, key })
  await allow(project, 'shipping', page('work'), { connected: id })
  const file = join(home, '.vostride', 'connections.json')
  const good = await readFile(file, 'utf8')
  const refuse = async (text: string) => {
    for (const use of [
      () => configured(project), () => privateConnection(project, 'work'), () => addConnection(project, { name: 'next', endpoint }),
      () => removeConnection(project, 'work'), () => allow(project, 'next', page('work'), { connected: id }),
    ]) {
      const [result] = await Promise.allSettled([use()])
      const message = expect.stringMatching(/^(?:Cannot read ~\/\.vostride\/connections\.json|Make ~\/\.vostride private)/)
      expect(result).toMatchObject({ status: 'rejected', reason: { message } })
      expect(inspect(result)).not.toContain(key)
    }
    expect(await readFile(file, 'utf8')).toBe(text)
  }
  for (const text of [key, good.slice(0, -4), '{}', good.replace('https:', 'http:'), good.replace('"uri"', '"url"'), good.replace('"name"', '"Name"')]) {
    await writeFile(file, text)
    await refuse(text)
  }
  await writeFile(file, good)
  await chmod(file, 0o640)
  await refuse(good)
  await chmod(file, 0o600)
  await chmod(dirname(file), 0o750)
  await refuse(good)
  await chmod(dirname(file), 0o700)
  await rename(file, join(path, 'connections.json'))
  await symlink(join(path, 'connections.json'), file)
  await refuse(good)
  await rm(file)
  await rename(join(path, 'connections.json'), file)
  expect((await configured(project)).grants).toHaveLength(1)
})
