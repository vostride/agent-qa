import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { link, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Seed } from '@vostride/protocol/facts'
import { directory, regular } from '../store/files.ts'
import { docker, DockerError } from './docker.ts'

export const parentFolder = '/var/tmp'
export const dataFolder = parentFolder + '/data'
export const serviceFolder = '/service'
export type Archive = { path: string, hash: string }
export class RestoreError extends DockerError {}

// Never unpack app or service data on the host. Publish only a complete archive.
async function save<Path extends string>(id: string, folder: string, run: string, path: Path, signal: AbortSignal) {
  const part = join(run, `${path}.${crypto.randomUUID()}.part`)
  const digest = createHash('sha256')
  try {
    await docker(['cp', '--quiet', `${id}:${folder}`, '-'], {
      signal, seconds: 300,
      receive(archive) {
        archive.on('data', chunk => digest.update(chunk))
        return pipeline(archive, createWriteStream(part, { flags: 'wx', mode: 0o400 }), { signal })
      },
    })
    await link(part, join(run, path))
    return { path, hash: digest.digest('hex') }
  } finally {
    await rm(part, { force: true })
  }
}

type Services = { containers: Map<string, string>, seeds: Map<string, Archive> }

export async function saveSeed(id: string, run: string, signal: AbortSignal, services?: Services): Promise<Seed | undefined> {
  const saved = new Map<string, Archive>()
  try {
    for (const [name, container] of services?.containers ?? []) {
      const used = await docker(['exec', container, 'node', '--print', `require('node:fs').readdirSync('${serviceFolder}').length`], { signal })
      if (used === '0') continue
      if (!saved.size) {
        await mkdir(join(run, 'seeds'), { mode: 0o700 })
        await directory(join(run, 'seeds'))
      }
      saved.set(name, await save(container, serviceFolder + '/.', run, `seeds/${name}.tar`, signal))
    }
    let seed: Seed | undefined
    try {
      seed = await save(id, dataFolder, run, 'seed.tar', signal)
    } catch (error) {
      // An app with no persistent state need never create the directory.
      if (!(error instanceof DockerError && error.message === `Error response from daemon: Could not find the file ${dataFolder} in container ${id}`)) throw error
    }
    if (services) for (const [name, archive] of saved) services.seeds.set(name, archive)
    return seed
  } catch (error) {
    for (const { path } of saved.values()) await rm(join(run, path), { force: true })
    signal.throwIfAborted()
    if (error instanceof DockerError) throw error
    throw new DockerError(`Cannot save the original data. ${(error as Error).message}`, { cause: error })
  }
}

export async function restore(data: Archive, id: string, run: string, signal: AbortSignal, folder = parentFolder) {
  const digest = createHash('sha256')
  try {
    await using file = await regular(join(run, data.path))
    const input = file.createReadStream({ autoClose: false, signal })
    input.on('data', chunk => digest.update(chunk))
    await docker(['cp', '--quiet', '-a', '-', `${id}:${folder}`], { signal, input, seconds: 300 })
    if (digest.digest('hex') !== data.hash) throw new DockerError('The saved data has changed.')
  } catch (error) {
    signal.throwIfAborted()
    const reason = (error as Error).message
    const message = folder === parentFolder && error instanceof DockerError ? reason : `Cannot restore ${data.path}. ${reason}`
    throw new RestoreError(message, { cause: error })
  }
}
