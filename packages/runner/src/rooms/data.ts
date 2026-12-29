import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { link, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Seed } from '@vostride/protocol/facts'
import { docker, DockerError } from './docker.ts'

export type Data = Seed | { from: string }

// Never unpack app data on the host.
async function copyFrom(id: string, signal: AbortSignal, receive: (archive: Readable) => Promise<void>) {
  try {
    await docker(['cp', '--quiet', `${id}:/tmp/data`, '-'], { signal, receive, seconds: 300 })
    return true
  } catch (error) {
    // An app with no persistent state need never create the directory.
    if (error instanceof DockerError && error.message === `Error response from daemon: Could not find the file /tmp/data in container ${id}`) return false
    throw error
  }
}

export async function saveSeed(id: string, run: string, signal: AbortSignal): Promise<Seed | undefined> {
  const path = 'seed.tar'
  const part = join(run, `${path}.${crypto.randomUUID()}.part`)
  const digest = createHash('sha256')
  try {
    const present = await copyFrom(id, signal, (archive) => {
      archive.on('data', (chunk) => digest.update(chunk))
      return pipeline(archive, createWriteStream(part, { flags: 'wx', mode: 0o400 }), { signal })
    })
    if (!present) return
    await link(part, join(run, path))
    return { path, hash: digest.digest('hex') }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof DockerError) throw error
    throw new DockerError(`Cannot save the original data. ${(error as Error).message}`, { cause: error })
  } finally {
    await rm(part, { force: true })
  }
}

export async function restore(data: Data, id: string, run: string, signal: AbortSignal) {
  const send = async (input: Readable) => {
    await docker(['cp', '--quiet', '-a', '-', `${id}:/tmp`], { signal, input, seconds: 300 })
  }
  if ('from' in data) {
    await copyFrom(data.from, signal, send)
    return
  }
  const digest = createHash('sha256')
  const archive = createReadStream(join(run, data.path))
  archive.on('data', (chunk) => digest.update(chunk))
  await send(archive)
  if (digest.digest('hex') !== data.hash) throw new DockerError('The saved data has changed.')
}
