import { hash } from 'node:crypto'
import { chmod, mkdir, mkdtempDisposable, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Recipe } from '@vostride/protocol/base'
import { read, step } from '@vostride/protocol/extension'
import { startRun } from '../store.ts'
import { openBuild, prepareBuilds, type ActiveBuild } from './builds.ts'
import { docker, findImage, remove, withoutProxies } from './docker.ts'

const till = `
  import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
  import { createServer } from 'node:http'
  export default api => {
    const sales = []
    let item, original, catalog
    api.on('test_start', async ({ app, folder, port }) => {
      if (folder !== '/service' || app.data !== '/var/tmp/data') throw Error('Wrong folder')
      original = existsSync(app.data) ? readFileSync(app.data + '/item', 'utf8') : 'empty'
      catalog = folder + '/catalog'
      if (!existsSync(catalog)) {
        mkdirSync(catalog)
        writeFileSync(catalog + '/item', crypto.randomUUID(), { mode: 0o600 })
      }
      item = readFileSync(catalog + '/item', 'utf8')
      if (original !== 'empty' && readFileSync(catalog + '/revision', 'utf8') !== readFileSync(app.data + '/revision', 'utf8')) {
        throw Error('Different revisions')
      }
      process.on('exit', () => {
        const revision = crypto.randomUUID()
        writeFileSync(catalog + '/revision', revision)
        if (existsSync(app.data)) writeFileSync(app.data + '/revision', revision)
      })
      createServer(({ url }, reply) => {
        if (url === '/buy') sales.push(item)
        reply.end(item)
      }).listen(port)
    })
    api.registerReading('receipt', {
      description: 'The register and the shop',
      execute(_, { app }) {
        return [{
          item: readFileSync(catalog + '/item', 'utf8'), original,
          stock: existsSync(app.data) ? readFileSync(app.data + '/item', 'utf8') : 'empty',
          sales: sales.length, user: process.getuid(), group: process.getgid(),
        }]
      }
    })
    api.registerStep('pack', {
      description: 'Leave a packing slip for the shop',
      execute(_, { app }) { writeFileSync(app.data + '/packed', sales[0]) }
    })
  }
`

const store = (edition: string, keeps: boolean) => `
  import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
  import { createServer } from 'node:http'
  const [data, address] = process.argv.slice(2)
  if (existsSync('/app/.vostride') || existsSync('/service/catalog')) throw Error('Unexpected files')
  const item = await (await fetch(address)).text()
  if (${keeps} && !existsSync(data)) {
    mkdirSync(data, { mode: 0o700 })
    writeFileSync(data + '/item', item, { mode: 0o600 })
  }
  if (existsSync(data) && readFileSync(data + '/item', 'utf8') !== item) throw Error('Catalog changed')
  createServer(async ({ url }, reply) => {
    if (url === '/buy') await fetch(address + url)
    const packed = existsSync(data + '/packed') && readFileSync(data + '/packed', 'utf8')
    reply.end(JSON.stringify({ item, address, packed, edition: '${edition}', user: process.getuid(), group: process.getgid() }))
  }).listen(8080, () => console.log('Trading'))
`

async function shop(keeps = true, image = 'node:24') {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'catalog-'))
  const folders = { before: join(path, 'old'), after: join(path, 'new') }
  for (const [edition, folder] of Object.entries(folders)) {
    const extensions = join(folder, '.vostride/extensions')
    await mkdir(extensions, { recursive: true })
    await writeFile(join(folder, 'shop.mjs'), store(edition, keeps))
    await writeFile(join(extensions, 'till.ts'), till)
    await writeFile(join(extensions, 'unused.ts'), "export default api => api.on('test_start', () => { throw Error('Unexpected start') })")
    await writeFile(join(extensions, 'audit.ts'), `
      import { existsSync } from 'node:fs'
      export default api => api.on('test_start', ({ folder }) => {
        if (existsSync(folder + '/catalog')) throw Error('Register folder is visible')
      })
    `)
  }
  const recipe = Recipe.parse({ image, start: ['node', 'shop.mjs', '{data}', 'http://{till.host}:{till.port}'], ready: 'Trading' })
  const input = JSON.stringify({ version: 1, before: 'old', after: 'new', message: 'Keep sales', recipe })
  const { signal } = new AbortController()
  const run = await startRun(path, input, folders, signal)
  const setup = { recipe, run, image: await findImage(image, signal, () => {}), signal }
  const prepared = await prepareBuilds(setup)
  expect(prepared.result, JSON.stringify(prepared.probes)).toEqual({ answer: 'works' })
  expect(prepared.probes.map(probe => probe.data)).toEqual([undefined, undefined, 'seed', 'seed'])
  const options = { ...setup, build: 'before' as const, seed: prepared.seed, attempt: { id: 'a5', purpose: 'first' as const } }
  async function open(id: string, data?: 'empty') {
    const result = await openBuild({ ...options, attempt: { id, purpose: 'look' }, data, uses: ['audit'] })
    if ('stop' in result) throw new Error(JSON.stringify(result.stop))
    return result
  }
  return { run, options, open, [Symbol.asyncDispose]: remove }
}

const receipt = (app: ActiveBuild) => app.services!.call('till')(read, { name: 'receipt', as: 'visitor', input: {} })
const request = async (app: ActiveBuild, path = '/') => JSON.parse(await docker([
  'exec', app.id, 'node', '--eval', 'fetch(process.argv[1]).then(r => r.text()).then(console.log)', app.address + path,
]))

test('an update keeps the service, its files and the live app data, while a second shop starts fresh', { timeout: 120_000 }, async () => {
  await using sample = await shop()
  const { run } = sample
  expect(await readdir(join(run.folder, 'seeds'))).toEqual(['till.tar'])
  expect(await readFile(join(run.folder, run.builds.before.folder, '.vostride/extensions/till.ts'), 'utf8')).toBe(till)
  await using first = await sample.open('a5')
  const initial = await request(first, '/buy')
  const { item, user, group } = initial
  expect(first.services?.app).toBe(first.id)
  expect(first.services?.addresses.keys().toArray()).toEqual(['till', 'audit'])
  expect(await receipt(first)).toEqual([{ item, original: item, stock: item, user, group, sales: 1 }])
  await first.services!.call('till')(step, { name: 'pack', as: 'visitor', input: {} })
  const original = first.id
  expect(await first.update('after')).toMatchObject({ build: 'after' })
  expect(first.id).not.toBe(original)
  expect(first.services?.app).toBe(first.id)
  expect(await request(first)).toEqual({ ...initial, packed: item, edition: 'after' })
  expect(await first.restart()).toMatchObject({ build: 'after' })
  expect(await request(first)).toEqual({ ...initial, packed: item, edition: 'after' })

  await using other = await sample.open('a6')
  expect(await request(other)).toEqual(initial)
  expect(await receipt(other)).toMatchObject([{ item, sales: 0 }])
  expect(await first.stopApp()).toBeUndefined()
  expect(first.services?.app).toBeUndefined()
  expect(await receipt(first)).toMatchObject([{ item, stock: item, sales: 1 }])
  expect(await first.health(true)).toMatchObject({ stopped: true })
  expect(await request(other)).toEqual(initial)

  await using empty = await sample.open('a7', 'empty')
  expect(await receipt(empty)).toMatchObject([{ item: expect.not.stringMatching(item), original: 'empty', sales: 0 }])
})

test('a service has its own checked archive even when the app stores nothing', { timeout: 120_000 }, async () => {
  await using sample = await shop(false)
  const { run, options } = sample
  expect(options.seed).toBeUndefined()
  expect(await readdir(run.folder)).not.toContain('seed.tar')
  const path = join(run.folder, 'seeds/till.tar')
  expect((await stat(path)).mode & 0o222).toBe(0)
  const saved = hash('sha256', await readFile(path))
  await using first = await sample.open('a5')
  await using second = await sample.open('a6')
  const { item } = await request(first, '/buy')
  expect(await receipt(second)).toMatchObject([{ item, original: 'empty', sales: 0 }])
  expect(hash('sha256', await readFile(path))).toBe(saved)
  await chmod(path, 0o600)
  await writeFile(path, '')
  const result = await openBuild({ ...options, attempt: { id: 'a7', purpose: 'again' } })
  if (!('stop' in result)) await result.close()
  expect(result).toMatchObject({ stop: { stage: 'data', cause: 'docker', lastLines: [expect.stringContaining('till.tar')] } })
})

test('a different node account can share private files with its extensions', { timeout: 120_000 }, async () => {
  await using cleanup = new AsyncDisposableStack()
  const source = await docker(['create', '--network', 'none', ...withoutProxies, 'node:24', 'sh', '-ec', 'groupmod -g 1651 node && usermod -u 1650 -g 1651 node'])
  cleanup.defer(() => remove(source))
  await docker(['start', '--attach', source])
  const image = await docker(['commit', source])
  cleanup.defer(async () => { await docker(['image', 'rm', image]) })
  await using sample = await shop(true, image)
  await using app = await sample.open('a5')
  const { item } = await request(app, '/buy')
  expect(await receipt(app)).toMatchObject([{ item, original: item, user: 1650, group: 1651 }])
  await app.services!.call('till')(step, { name: 'pack', as: 'visitor', input: {} })
  expect(await request(app)).toMatchObject({ packed: item })
})
